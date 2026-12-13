import type {
  BoardTaskView,
  TaskActivityView,
  TaskActor,
  TaskCommentRoute,
  TaskDependencyView,
  TaskRefView,
  TaskWorkspaceMode,
} from "@eta/client-contracts";
import type { KernelTool } from "@eta/core";
import type { ToolResult } from "@eta/harness";
/**
 * The task tools: what an agent can do with the board.
 *
 * Registered on each session when it opens, so a tool knows which agent it speaks for and where
 * without being told. An agent in a conversation proposes work (`draft_task`) or, when asked to,
 * makes it (`create_task`); the task's executor (its `assignee`, or the maker when none is set)
 * executes it, in a session of its own (`task:` in `session-owner.ts`), and that session reports
 * with `comment_task` and `finish_task`. An agent the user mentions on a task answers in a session
 * of its own on it, with `comment_task` only.
 * Which run of the task that session is working on is asked when a tool is called, not when the
 * session opened: a session outlives its runs, since a comment that arrives later wakes another one
 * in the same session.
 * The tools are thin: the rules are the board's (`board.ts`), these only read what a model sends
 * and say, in words, what happened. What a model reads is the description and nothing else, so the
 * descriptions carry the discipline, and `draft_task` leads with the conditions that oblige a
 * model to use it rather than with what it is: work that leaves the conversation goes to the
 * board, where the user confirms it, and `create_task` is for when the user asked for a task.
 */
import type { AgentStore } from "../agents/store";
import type { SessionHooks } from "../session-hooks";
import type { TaskAsks } from "./asks";
import type { TaskBoard } from "./board";
import type { JjStore, JjTaskState } from "./jj/store";
import type { ParkOutcome, TaskRunner } from "./runner";
import type { RunRecord } from "./runs";
import type { TaskRecord } from "./store";
import {
  archivedEntry,
  dependencyEntry,
  parentEntry,
  subtaskEntry,
  TASK_AGENT_WAKES,
  TASK_DRAFT_STATUSES,
  TASK_WORKSPACE_MODES,
  unarchivedEntry,
  watchEntry,
} from "@eta/client-contracts";
import { defineTool, text, toKernelTool, toolError } from "@eta/harness";
import { Type } from "typebox";
import { resolveNamed } from "../conversations/routing";
import { heldIn, taskOf } from "../session-owner";
import { taskWatchSchema } from "../watches/schema";
import { ARCHIVED_RULE, archivedNote, archivedSaid } from "./archived";
import { GROUP_WAKE_BUDGET } from "./group-wake";
import { executorOf } from "./store";

/** A failure the model can act on, from anything the board refused. */
function failure(error: unknown): ToolResult {
  return toolError(error instanceof Error ? error.message : String(error));
}

function normalizeAssignee(assignee: string | undefined): string | undefined {
  const trimmed = assignee?.trim() ?? "";
  return trimmed === "" ? undefined : trimmed;
}

/**
 * How a comment is routed, for every agent that can comment: the rule, and when to wake nobody.
 * It is the board's `routeComment` in words.
 */
function commentRouting(scope: "conversation" | "task"): string {
  const selfRule =
    scope === "conversation"
      ? "From a conversation, commenting on a task whose executor is you still wakes that task's isolated executor session unless `wake: false` is passed."
      : "Your own comment never wakes you.";
  return (
    "Who a comment wakes: without an @mention it goes to the task's executor; with @mentions " +
    "(write @Name in the body, or list the names in `mentions`) it goes only to the agents named, " +
    "each woken in a run of its own on the task, and not to the executor unless it is one of them. " +
    `${selfRule} Pass \`wake: false\` to record it without waking anyone: do ` +
    "that when you only approve, acknowledge or thank (or say it in the group instead). When you " +
    "want rework, comment normally so the executor is woken to do it."
  );
}

const commentParameters = {
  mentions: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Agents to call in, by name: the comment goes only to them (as @Name in the body does)",
    }),
  ),
  wake: Type.Optional(
    Type.Boolean({
      description:
        "false records the comment without waking anyone (an approval, an acknowledgement). " +
        "Absent: it wakes whom the routing says",
    }),
  ),
};

/**
 * The agents a comment by `self` mentions, by id: the names it lists and the @Names in its body,
 * among the agents a comment on the task can mention. A listed name that is nobody's is refused,
 * so the agent can say it again; an @word in the body that is nobody's name is only a word.
 */
function mentionsOf(
  deps: Pick<TaskToolDeps, "board" | "agents">,
  taskId: string,
  self: string | null,
  body: string,
  names: readonly string[] | undefined,
): string[] {
  const allowed = deps.board.mentionable(taskId);
  const members = deps.agents
    .list()
    .filter((agent) => allowed === undefined || allowed.includes(agent.id))
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      systemRole: agent.systemRole,
    }));
  const listed = resolveNamed(names ?? [], members, self ?? "");
  if (listed.unknown.length > 0) {
    const others = members
      .filter((m) => self === null || m.id !== self)
      .map((m) => m.name);
    throw new Error(
      `nobody here is called ${listed.unknown.join(", ")}; the agents you can mention on this task are: ${others.join(", ") || "(none)"}`,
    );
  }
  const lower = body.toLowerCase();
  const inBody = members
    .filter((member) => {
      const at = `@${member.name.toLowerCase()}`;
      for (let i = lower.indexOf(at); i !== -1; i = lower.indexOf(at, i + 1)) {
        const before = i === 0 ? "" : lower[i - 1]!;
        const after = lower[i + at.length] ?? "";
        if (!/[\w@]/.test(before) && !/[\w-]/.test(after)) return true;
      }
      return false;
    })
    .map((member) => member.id)
    .filter((id) => self === null || id !== self);
  return [...new Set([...listed.ids, ...inBody])];
}

/** What a comment did, for the agent that wrote it. */
function routeSaid(
  route: TaskCommentRoute,
  nameOf: (agentId: string) => string,
  executor: string | null,
  budget?: {
    limit: number;
    hardCap: number;
    checkpointPending: boolean;
    halted: boolean;
    stopReason?: string | undefined;
  },
): string {
  if (route.recipients.length === 0) {
    const budgetText =
      budget?.checkpointPending === true
        ? `wake checkpoint reached (${budget.limit}/${budget.hardCap}) and is paused pending Captain review`
        : budget?.halted === true
          ? `Captain stopped automatic wake-ups after ${budget.limit} wakes${budget.stopReason ? ` (${budget.stopReason})` : ""}`
          : `agents' comments have woken agents ${budget?.limit ?? TASK_AGENT_WAKES} times since the user last commented; the user's next comment starts again`;
    const why: Record<NonNullable<TaskCommentRoute["quiet"]>, string> = {
      wake_off: "you passed wake: false",
      own_comment: "you are the only one it would go to",
      no_executor: "no agent executes the task",
      not_worked:
        "the task is not being worked on (backlog, done, cancelled, or it has subtasks)",
      budget: budgetText,
    };
    return ` It wakes nobody: ${why[route.quiet ?? "wake_off"]}.`;
  }
  const names = route.recipients.map(({ agentId }) =>
    agentId === executor
      ? `${nameOf(agentId)} (the executor)`
      : nameOf(agentId),
  );
  return ` It goes to ${names.join(", ")}.`;
}

/**
 * What a coordinator-side task tool says about an isolated `worktree` task: that workspace only
 * produces its own change, so landing and `main`/shared-bookmark moves stay in the main checkout.
 * Limited to `worktree`: a `local` task works in the project directory itself, and ordinary
 * repository operations (such as `jj git init`) are unaffected.
 */
const WORKTREE_LANDING_NOTE =
  " A task with `workspace: worktree` runs in an isolated jj workspace (`eta-task-<N>`) that only " +
  "produces its own change: do not tell its executor to move `main` or a shared bookmark, or to " +
  "run landing there — landing belongs in the project's main checkout. This applies only to " +
  "`worktree` tasks: `local` tasks work in the project directory itself, and ordinary repository " +
  "operations (such as `jj git init`) are unaffected.";

/** What the tools need to know about the places tasks run in. */
export interface WorkspaceChoice {
  /**
   * The workspace a task proposed in a conversation gets: what the agent asked for, or, when it
   * did not say, a worktree for a project that is a git repository and the directory itself for
   * one that is not. Refuses a worktree in a project that has no repository.
   */
  (
    conversationId: string,
    requested: TaskWorkspaceMode | undefined,
  ): Promise<TaskWorkspaceMode>;
}

export interface TaskToolDeps {
  board: TaskBoard;
  agents: AgentStore;
  runner: TaskRunner;
  /** Where the executor's questions go to the agent that made the task first. */
  asks?: Pick<TaskAsks, "answer" | "escalate">;
  workspaceFor: WorkspaceChoice;
  /**
   * Where a task's recorded `jj` workspace state is read. Absent (or no row for the task), task
   * tools fall back to the task's own workspace fields and say nothing about a change.
   */
  jjStore?: Pick<JjStore, "getTask"> | undefined;
  /** Describe a linked group only when this agent is still a member. */
  groupInfo: (conversationId: string, agentId: string) => string;
  captain?: {
    isCaptain: (agentId: string) => boolean;
  };
}

/** The task tools of every session that is an agent in a conversation, or the executor of a task. */
export function taskSessionTools(
  deps: TaskToolDeps,
): NonNullable<SessionHooks["sessionTools"]> {
  return ({ meta }) => {
    if (meta.agentId === undefined || meta.conversationId === undefined)
      return [];
    if (deps.captain?.isCaptain(meta.agentId)) return [];
    const taskId = taskOf(
      meta.conversationId,
      (runId) => deps.runner.runOf(runId)?.taskId,
    );
    if (taskId === undefined) {
      if (heldIn(meta.conversationId) === "routine") return [];
      return conversationTools(deps, {
        agentId: meta.agentId,
        conversationId: meta.conversationId,
      });
    }
    // A session of the task that is not its executor's is an agent mentioned on it: the
    // executor is the assignee when one was named, which is not always the maker.
    const task = deps.board.find(taskId);
    const executor = task === undefined ? undefined : executorOf(task);
    return executor === meta.agentId
      ? runTools(deps, { agentId: meta.agentId, taskId })
      : mentionedTools(deps, {
          agentId: meta.agentId,
          taskId,
          maker: task?.createdBy.agentId === meta.agentId,
        });
  };
}

/** Concise concurrency/fit guidance appended to task-creation `assignee` parameter descriptions. */
const ASSIGNEE_PARALLEL_NOTE =
  " One agent can run multiple tasks concurrently in parallel (each in its own isolated session " +
  "and worktree), so choose by capability/role/model fit rather than load-balancing or " +
  "round-robining across agents.";

const workspaceParameter = Type.Optional(
  Type.Union(
    TASK_WORKSPACE_MODES.map((mode) => Type.Literal(mode)),
    {
      description:
        "Where the executor works: `worktree` (an isolated jj workspace of the project, kept " +
        "after the run; the default for a jj repository) or `local` (the project directory " +
        "itself; the only choice when the project is not a jj repository)",
    },
  ),
);

const branchParameter = Type.Optional(
  Type.String({
    description:
      "Optional suggested bookmark name for a remote `jj git push` or PR (e.g. `feat/oauth-pkce`). " +
      "Local execution is an anonymous jj workspace (eta-task-<N>) that creates no local branch; " +
      "the name is only the suggested remote bookmark. Invalid, trunk (`main`/`master`), or " +
      "reserved names safely fall back to a sanitized or title-derived name.",
  }),
);

/** What a task waits for, as a model names it; the board checks it (`graph.ts` says what is refused). */
const dependsOnParameter = Type.Optional(
  Type.Array(
    Type.Object({
      task: Type.String({
        description: "The task waited for: its number (12 or #12) or id",
      }),
      requireDone: Type.Optional(
        Type.Boolean({
          description:
            "Only done resolves it. Defaults to false (leave unset) so JJ concurrent fan-in can " +
            "run and finish the DAG in parallel; set true only for a few foundation, contract or " +
            "high-risk gate tasks.",
        }),
      ),
    }),
    {
      description:
        "Tasks this one waits for: its work starts only once every one of them is in review or " +
        "done (done only, with requireDone). Use it to order work that builds on other work; " +
        "independent tasks run in parallel. Without a `base`, the workspace is made by " +
        "multi-parent `jj` fan-in from what they produced: every dependency in this project that " +
        "produced a change takes part, in_review or done alike, one with no code (research, a " +
        "suggestion, a `local` task) is skipped, and when a code dependency is done the project's " +
        "baseline joins too, since its code may already be squashed into it; `heads(...)` folds a " +
        "chain or a diamond into the one or two parents `@` needs, so nothing has to reach the " +
        "main line first. A cycle, or a cancelled task, is refused.",
    },
  ),
);

const updateAddDependenciesParameter = Type.Optional(
  Type.Array(
    Type.Object({
      task: Type.String({
        description: "The task waited for: its number (12 or #12) or id",
      }),
      requireDone: Type.Optional(
        Type.Boolean({
          description:
            "Only done resolves it. Defaults to false (leave unset) so JJ concurrent fan-in can " +
            "run and finish the DAG in parallel; set true only for a few foundation, contract or " +
            "high-risk gate tasks.",
        }),
      ),
    }),
    {
      description:
        "Tasks this one waits for: its work starts only once every one of them is in review or " +
        "done (done only, with requireDone). Use it to order work that builds on other work; " +
        "independent tasks run in parallel. Without a `base`, the workspace is made by " +
        "multi-parent `jj` fan-in from what they produced: every dependency in this project that " +
        "produced a change takes part, in_review or done alike, one with no code (research, a " +
        "suggestion, a `local` task) is skipped, and when a code dependency is done the project's " +
        "baseline joins too, since its code may already be squashed into it; `heads(...)` folds a " +
        "chain or a diamond into the one or two parents `@` needs, so nothing has to reach the " +
        "main line first. A cycle, or a cancelled task, is refused. If an edge is already there, " +
        "passing it here updates `requireDone` in place: there is no need to remove it first; a " +
        "batch with any refused edge changes nothing.",
    },
  ),
);

/** The task a new one is part of, as a model names it. */
const parentParameter = Type.Optional(
  Type.String({
    description:
      "The task this one is a subtask of: its number (12 or #12) or id. A task with subtasks " +
      "does not run itself; its status comes from them, and waiting for it is waiting for all of " +
      "them. A subtask waits for what its parent waits for. Use it to split work into stages: a " +
      "stage is a parent task, and a stage that depends on another holds all its subtasks back. " +
      "Make a stage's parent task with status backlog, then its subtasks under it: a parent made " +
      "todo starts running at once, before it has subtasks; made backlog, it takes its status " +
      "from them as they come.",
  }),
);

/** One edge in words: `#12 [in_review] Title (resolved, done required)`. */
const edgeLine = (edge: TaskDependencyView): string =>
  `#${edge.number} [${edge.status}] ${edge.title} (${edge.state}${edge.requireDone ? ", done required" : ""})`;

/** The reading tools every task session has, and the helpers they share. */
function reading(deps: TaskToolDeps) {
  const { board, agents } = deps;
  const jjOf = (taskId: string): JjTaskState | undefined =>
    deps.jjStore?.getTask(taskId);
  /** Who, in words: an agent by its name, the user and the system as themselves. */
  const whoIs = (by: TaskActor): string =>
    by.kind === "agent"
      ? (agents.get(by.agentId!)?.name ?? "a deleted agent")
      : by.kind === "user"
        ? "the user"
        : "the system";

  const taskOf = (idOrNumber: string): TaskRecord => {
    const task = board.find(idOrNumber);
    if (task === undefined) throw new Error(`no such task: ${idOrNumber}`);
    return task;
  };

  const nameOf = (agentId: string): string =>
    agents.get(agentId)?.name ?? "a deleted agent";

  /** Who archived the task and when, in words; undefined when it is not archived. */
  const archived = (task: BoardTaskView): string | undefined =>
    archivedSaid(task, board.activity(task.id), nameOf);

  /** The note the tools that write on a task add for an archived one (`archived.ts`). */
  const note = () => archivedNote(board, nameOf);

  /** One line: what a model can read without asking for the task. */
  const line = (task: BoardTaskView): string => {
    const waits = task.waitingOn ?? [];
    const parent =
      task.parentId == null ? undefined : board.find(task.parentId);
    const away = archived(task);
    const jj = jjOf(task.id);
    const tags: string[] = [];
    if (jj?.headChangeId != null) tags.push(`change:${jj.headChangeId}`);
    if (jj?.hasConflict === true) tags.push("[conflict]");
    if (jj?.uncommittedWorkingCopy === true) tags.push("[uncommitted]");
    return (
      `#${task.number} [${task.status}]${away === undefined ? "" : " [archived]"} ${task.title} — ` +
      `${task.runStatus === null ? "never run" : `run ${task.runStatus}`}, ` +
      `created by ${whoIs(task.createdBy)}${
        task.assigneeAgentId === null
          ? ""
          : `, assigned to ${nameOf(task.assigneeAgentId)}`
      }${parent === undefined ? "" : `; subtask of #${parent.number}`}${
        task.subtasks == null
          ? ""
          : `; subtasks ${task.subtasks.done}/${task.subtasks.total} done`
      }${
        waits.length === 0
          ? ""
          : `; waits for ${waits.map((edge) => `#${edge.number}${edge.state === "cancelled" ? " (cancelled)" : ""}${edge.via === null ? "" : ` (via #${edge.via})`}`).join(", ")}`
      }${away === undefined ? "" : `; archived: ${away}`}${
        tags.length === 0 ? "" : `; ${tags.join(" ")}`
      }`
    );
  };

  /** A `dependency` entry in words: the host writes only its data, and a model reads English. */
  const dependencySaid = (data: TaskActivityView["data"]): string | null => {
    const read = dependencyEntry(data);
    if (read === undefined) return null;
    const other = `#${read.number} "${read.title}"`;
    switch (read.action) {
      case "added":
        return `Waits for ${other}${read.requireDone ? " (only done resolves it)" : ""}.`;
      case "required":
        return read.requireDone
          ? `Waits for ${other} to be done, not only in review.`
          : `Waits for ${other} to be in review or done.`;
      case "removed":
        return `No longer waits for ${other}.`;
      case "deleted":
        return `${other} was deleted, so this task no longer waits for it.`;
      case "blocked":
        return `${other} was cancelled, and this task waits for it, so it will not start on its own. Remove the dependency to let it start, or cancel this task.`;
      case "unblocked":
        return "No dependency of this task is cancelled any more, so it goes back to todo and its work starts once what it waits for is resolved.";
    }
  };

  /** A `parent` or `subtask` entry in words, from its data, like `dependencySaid`. */
  const treeSaid = (activity: TaskActivityView): string | null => {
    const named = (ref: { number: number; title: string }) =>
      `#${ref.number} "${ref.title}"`;
    if (activity.kind === "parent") {
      const read = parentEntry(activity.data);
      if (read === undefined) return null;
      if (read.to !== null) return `A subtask of ${named(read.to)}.`;
      return read.deleted
        ? `${named(read.from!)} was deleted, so this task is no longer a subtask of it.`
        : `No longer a subtask of ${named(read.from!)}.`;
    }
    if (activity.kind !== "subtask") return null;
    const read = subtaskEntry(activity.data);
    if (read === undefined) return null;
    switch (read.action) {
      case "added":
        return `${named(read.task)} is a subtask of this task.`;
      case "removed":
        return `${named(read.task)} is no longer a subtask of this task.`;
      case "deleted":
        return `Subtask ${named(read.task)} was deleted.`;
      case "all_cancelled":
        return "Every subtask of this task is cancelled, so there is nothing left to work on. Add a subtask, or decide what becomes of this task.";
    }
  };

  /** An `archived` or `unarchived` entry in words, from its data, like `dependencySaid`. */
  const archiveSaid = (activity: TaskActivityView): string | null => {
    if (activity.kind === "archived") {
      const read = archivedEntry(activity.data);
      const why =
        read.reason === "stale"
          ? `done or cancelled and quiet for ${read.days ?? "?"} days`
          : "put away by hand";
      return `Archived (${why})${read.with === null ? "" : ` with #${read.with.number}`}: off the board's lists until something new happens on it.`;
    }
    if (activity.kind !== "unarchived") return null;
    const read = unarchivedEntry(activity.data);
    return read.cause === "manual"
      ? `Back on the board${read.with === null ? "" : ` with #${read.with.number}`}.`
      : `Back on the board: something new happened on it (${read.cause}).`;
  };

  /** A `watch` entry in words, from its structured data, for `get_task`. */
  const watchSaid = (activity: TaskActivityView): string | null => {
    if (activity.kind !== "watch") return null;
    const read = watchEntry(activity.data);
    if (read === undefined) return null;
    const woke = read.wokeExecutor ? "; the executor is woken." : ".";
    switch (read.event) {
      case "parked": {
        const until =
          read.expiresAt === undefined
            ? undefined
            : new Date(read.expiresAt).toISOString();
        if (read.mode === "event" && read.eventSummary) {
          return `Waiting for ${read.eventSummary}: ${read.summary}${until === undefined ? "" : ` (until ${until} at the latest)`}.`;
        }
        const phase = read.phaseLabel ? `, ${read.phaseLabel}` : "";
        const deadline =
          until === undefined ? "" : `; until ${until} at the latest`;
        return `Waiting on: ${read.summary} (now "${read.state}"${phase}${deadline}).`;
      }
      case "woken":
        if (read.mode === "event") {
          const phase = read.phaseLabel ? ` (${read.phaseLabel})` : "";
          return `The wait on "${read.summary}" is over${phase}${woke}`;
        }
        return `The wait on "${read.summary}" ended in "${read.state}"${woke}`;
      case "timed_out":
        return `The wait on "${read.summary}" ran out of time${woke}`;
      case "blocked":
        return `The wait on "${read.summary}" ran out of time in "${read.state}", and it was set to block the task: it needs the user.`;
      case "failed":
        return `The wait on "${read.summary}" stopped: its checks failed ${read.failures ?? "?"} times in a row (${read.error ?? "no answer"})${woke}`;
      case "cancelled":
        return `The wait on "${read.summary}" was cancelled${woke}`;
    }
  };

  const entry = (activity: TaskActivityView): string => {
    const { data } = activity;
    const said =
      (activity.kind === "dependency"
        ? dependencySaid(data)
        : (treeSaid(activity) ??
          archiveSaid(activity) ??
          watchSaid(activity))) ??
      activity.body ??
      (activity.kind === "status" || activity.kind === "title"
        ? `${String(data.from)} -> ${String(data.to)}`
        : activity.kind === "artifact"
          ? `"${String(data.title)}" version ${String(data.version)}`
          : "");
    return (
      `${new Date(activity.createdAt).toISOString()} [${activity.kind}] ` +
      `${whoIs(activity.actor)}${said === "" ? "" : `: ${said}`}`
    );
  };

  const list = defineTool({
    name: "list_tasks",
    label: "list_tasks",
    description:
      "List the tasks on the board, the one touched last first. Archived tasks (put away, usually done long ago) are left out unless `archived` asks for them; " +
      "each archived one is marked [archived] and says who archived it and when.",
    parameters: Type.Object({
      status: Type.Optional(
        Type.String({ description: "Only the tasks in this status" }),
      ),
      archived: Type.Optional(
        Type.Union([Type.Literal("only"), Type.Literal("include")], {
          description:
            "`include` lists archived tasks too, `only` lists them alone",
        }),
      ),
    }),
    execute(args) {
      const tasks = board
        .list({ archived: args.archived })
        .filter(
          (task) => args.status === undefined || task.status === args.status,
        );
      return text(
        tasks.length === 0
          ? "The board has no such tasks."
          : tasks.map(line).join("\n"),
        { tasks: tasks.map((task) => ({ id: task.id, number: task.number })) },
      );
    },
  });

  const get = defineTool({
    name: "get_task",
    label: "get_task",
    description:
      "One task in full: its description, where it is worked on, its runs and its timeline " +
      "(comments, status changes, published artifacts), and whether it is archived, by whom and when.",
    parameters: Type.Object({
      task: Type.String({ description: "The task's number (12 or #12) or id" }),
    }),
    execute(args) {
      try {
        const record = taskOf(args.task);
        const task = board.detail(record.id)!;
        const timeline = board.activity(task.id).map(entry).join("\n");
        const jj = jjOf(task.id);
        const where =
          jj !== undefined
            ? `an isolated jj workspace (\`${jj.workspaceName}\`) at ${jj.workspacePath}`
            : task.workspace.mode === "worktree"
              ? `an isolated jj workspace${task.workspace.path === null ? "" : ` at ${task.workspace.path}`}${task.workspace.branch === null ? "" : ` (suggested remote bookmark: ${task.workspace.branch}; no local branch created)`}`
              : "the project directory";
        const flags: string[] = [];
        if (jj?.uncommittedWorkingCopy === true) flags.push("uncommitted");
        if (jj?.hasConflict === true) flags.push("has_conflict");
        const jjBlock =
          jj === undefined
            ? ""
            : `\nJJ state:\nWorkspace: ${jj.workspaceName} (${jj.workspacePath})\nHead change: ${jj.headChangeId ?? "none (not sealed / no code change)"}\nBase changes: ${jj.baseChangeIds.length === 0 ? "none recorded" : jj.baseChangeIds.join(", ")}${flags.length === 0 ? "" : `\nFlags: ${flags.join(", ")}`}`;
        const runs = task.runs
          .map(
            (run) =>
              `${new Date(run.createdAt).toISOString()} ${run.status}${run.error === null ? "" : ` (${run.error})`}`,
          )
          .join("\n");
        const ref = (t: TaskRefView): string =>
          `#${t.number} [${t.status}] ${t.title}`;
        const graph = [
          (task.ancestors ?? []).length === 0
            ? undefined
            : `Part of: ${task.ancestors!.map(ref).join(" › ")}`,
          (task.children ?? []).length === 0
            ? undefined
            : `Subtasks (its status comes from them):\n${task.children!.map(ref).join("\n")}`,
          (task.dependsOn ?? []).length === 0
            ? undefined
            : `Waits for:\n${task.dependsOn!.map(edgeLine).join("\n")}`,
          (task.dependents ?? []).length === 0
            ? undefined
            : `Waited for by:\n${task.dependents!.map(edgeLine).join("\n")}`,
        ].filter((part) => part !== undefined);
        const away = archived(task);
        const archivedPart =
          away === undefined
            ? ""
            : `\nArchived: ${away}. Changing or commenting on it brings it back onto the board.`;
        return text(
          `${line(task)}${archivedPart}\nWorks in ${where}.${jjBlock}\n\n${task.description}\n\n${graph.length === 0 ? "" : `${graph.join("\n\n")}\n\n`}Runs:\n${runs === "" ? "(none)" : runs}\n\nTimeline:\n${timeline}`,
          { id: task.id, number: task.number },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  return { whoIs, taskOf, nameOf, list, get, note };
}

function conversationTools(
  deps: TaskToolDeps,
  who: { agentId: string; conversationId: string },
): KernelTool[] {
  const { board, workspaceFor } = deps;
  const actor: TaskActor = { kind: "agent", agentId: who.agentId };
  const { taskOf, nameOf, list, get, note } = reading(deps);
  const archivedNotice = note();

  // The debt this comment used to record is paid on the prompt side. The session's own list is
  // now "steps" (`create_step` / `update_step` / `delete_step` / `list_steps` / `get_step`), the
  // base prompt says a step stays in this session, and the platform block tells a model that work
  // which changes files, runs a build or tests, or needs the user to accept a result is proposed
  // here instead of being kept as a step. The kernel type is still `Task`: those names are what the
  // journal writes to disk, so they are not ours to rename.
  const draft = defineTool({
    name: "draft_task",
    label: "draft_task",
    description:
      "Work that leaves this conversation. Do not do it in chat if it will change files in the " +
      "repo, run a build or tests, need the user to accept a result, or take more than a couple of " +
      "tool rounds — draft it; the user decides. What stays in chat: reading, looking things up, " +
      "explaining, asking, taking a position, checking a command or two. `mention` is handing work " +
      "to a person; this tool hands it to the board. A draft is not your step list: it is the " +
      "board's proposal. The user edits and confirms it, then the executor (you, or `assignee` if " +
      "specified) runs it in a fresh session that cannot see this conversation — so write the goal " +
      "and acceptance for a reader " +
      "who knows nothing else, and put what you have established in `decided`. This is how work " +
      "leaves a conversation: `create_task` is for when the user named a task themselves. " +
      "By default a confirmed draft starts at once; give `status: backlog` for work to plan now " +
      "and leave for the user to start, which puts it on the board without running it." +
      WORKTREE_LANDING_NOTE,
    parameters: Type.Object({
      title: Type.String({
        description: "A short title for this piece of work",
      }),
      goal: Type.String({ description: "What it should achieve" }),
      decided: Type.Optional(
        Type.String({
          description: "What the conversation has already decided",
        }),
      ),
      acceptance: Type.String({ description: "How it will be judged done" }),
      source: Type.Optional(
        Type.String({
          description:
            "The messages it came from, as plain text, e.g. messages 12–18. Defaults to the message " +
            "that woke you through the present.",
        }),
      ),
      status: Type.Optional(
        Type.Union(
          TASK_DRAFT_STATUSES.map((status) => Type.Literal(status)),
          {
            description:
              "Where the task goes once the user confirms it: `todo` (the default) starts it at " +
              "once; `backlog` only puts it on the board, for work that is planned now and waits " +
              "for the user to start it by moving it to todo. The user can change it on the card.",
          },
        ),
      ),
      workspace: workspaceParameter,
      base: Type.Optional(
        Type.String({
          description:
            "A `jj` revset (a change id, a bookmark, `trunk()`, …) or `#N` naming another " +
            "task, that the task's workspace starts at, as its single parent. Explicit " +
            "overrides the automatic fan-in: the task still waits for its dependencies, but " +
            "starts from exactly this revision, which is how it gets a baseline of its own. " +
            "Absent inherits the code they produced (a multi-parent `jj` merge; the project's " +
            "default base when none did).",
        }),
      ),
      branch: branchParameter,
      assignee: Type.Optional(
        Type.String({
          description:
            `The agent this work is for, when it is not you: its name or its id. In a group, it ` +
            `must name a member of that group (never Captain), and is resolved to the agent's ` +
            `registry id when written; absent is you, the proposer, which executes it itself.${ASSIGNEE_PARALLEL_NOTE}`,
        }),
      ),
      dependsOn: dependsOnParameter,
      parent: parentParameter,
    }),
    async execute(args) {
      try {
        const workspace = await workspaceFor(
          who.conversationId,
          args.workspace,
        );
        const { base, branch, assignee: rawAssignee, ...rest } = args;
        const assignee = normalizeAssignee(rawAssignee);
        const row = board.draft({
          conversationId: who.conversationId,
          agentId: who.agentId,
          draft: {
            ...rest,
            workspace,
            base,
            branch,
            assignee,
          },
        });
        const later = args.status === "backlog";
        const resolvedAssignee =
          typeof row.data.assignee === "string"
            ? nameOf(row.data.assignee)
            : assignee;
        const draftBranch =
          typeof row.data.branch === "string" ? row.data.branch : undefined;
        return text(
          `Drafted "${args.title}" (draftId: ${row.id}) for the user to confirm${later ? "; once confirmed it waits in the backlog until the user starts it, and" : ";"} it will run in ${workspace === "worktree" ? "an isolated jj workspace" : "the project directory"}${draftBranch === undefined ? "" : ` (suggested remote bookmark ${draftBranch}; no local branch created)`}${base === undefined ? "" : ` based on ${base}`}${resolvedAssignee === undefined ? "" : `, executed by ${resolvedAssignee}`}.`,
          { messageId: row.id, draftId: row.id },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const editDraft = defineTool({
    name: "edit_draft_task",
    label: "edit_draft_task",
    description:
      "Review and update an existing pending task draft in this conversation in-place before " +
      "the user confirms it. Only the fields you pass change; editing a draft never confirms or " +
      "creates a task on the board. Omit `draftId` when there is only one pending draft in this " +
      "conversation; if multiple pending drafts exist, pass `draftId` to pick which one.",
    parameters: Type.Object({
      draftId: Type.Optional(
        Type.String({
          description:
            "Message ID of the pending task draft to edit. Omit when there is only one pending draft in this conversation.",
        }),
      ),
      title: Type.Optional(
        Type.String({
          description: "Updated short title for this piece of work",
        }),
      ),
      goal: Type.Optional(Type.String({ description: "Updated goal section" })),
      decided: Type.Optional(
        Type.String({ description: "Updated decided section" }),
      ),
      acceptance: Type.Optional(
        Type.String({ description: "Updated acceptance criteria section" }),
      ),
      description: Type.Optional(
        Type.String({
          description:
            "Full replacement markdown description (overrides goal/decided/acceptance if set)",
        }),
      ),
      status: Type.Optional(
        Type.Union(
          TASK_DRAFT_STATUSES.map((status) => Type.Literal(status)),
          {
            description:
              "Where the task goes once the user confirms it: `todo` or `backlog`.",
          },
        ),
      ),
      workspace: workspaceParameter,
      base: Type.Optional(
        Type.String({
          description:
            "Updated `jj` revset or `#N` naming another task (empty string clears it; explicit overrides the automatic fan-in of dependencies).",
        }),
      ),
      branch: Type.Optional(
        Type.String({
          description:
            "Updated suggested bookmark name for a remote `jj git push` or PR in a `worktree` task (empty string clears it; local execution is an anonymous jj workspace and creates no local branch).",
        }),
      ),
      assignee: Type.Optional(
        Type.String({
          description: `Updated agent this work is for, by name or id (empty string clears it so the proposer executes it).${ASSIGNEE_PARALLEL_NOTE}`,
        }),
      ),
      dependsOn: dependsOnParameter,
      parent: parentParameter,
    }),
    async execute(args) {
      try {
        let messageId = args.draftId?.trim();
        if (!messageId) {
          const pending = board
            .pendingDrafts()
            .filter((d) => d.conversationId === who.conversationId);
          if (pending.length === 0)
            return toolError("no pending task draft in this conversation");
          if (pending.length > 1) {
            const choices = pending
              .map(
                (d) =>
                  `- ${d.id}: "${String((d.data as { title?: unknown }).title ?? "")}"`,
              )
              .join("\n");
            return toolError(
              `Multiple pending task drafts exist in this conversation; specify \`draftId\` to choose one:\n${choices}`,
            );
          }
          messageId = pending[0]!.id;
        }
        const workspace =
          args.workspace === undefined
            ? undefined
            : await workspaceFor(who.conversationId, args.workspace);
        const { draftId: _draftId, workspace: _ws, ...rest } = args;
        const row = board.editDraft({
          conversationId: who.conversationId,
          messageId,
          edits: {
            ...rest,
            ...(workspace === undefined ? {} : { workspace }),
          },
        });
        const data = row.data as {
          title?: unknown;
          status?: unknown;
          workspace?: unknown;
          base?: unknown;
          branch?: unknown;
          assignee?: unknown;
        };
        const resolvedAssignee =
          typeof data.assignee === "string" ? nameOf(data.assignee) : undefined;
        const later = data.status === "backlog";
        return text(
          `Updated draft "${String(data.title ?? "")}" (draftId: ${row.id}) for the user to confirm${later ? "; once confirmed it waits in the backlog until the user starts it, and" : ";"} it will run in ${data.workspace === "worktree" ? "an isolated jj workspace" : "the project directory"}${typeof data.branch === "string" ? ` (suggested remote bookmark ${data.branch}; no local branch created)` : ""}${typeof data.base === "string" ? ` based on ${data.base}` : ""}${resolvedAssignee === undefined ? "" : `, executed by ${resolvedAssignee}`}.`,
          { messageId: row.id, draftId: row.id },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const create = defineTool({
    name: "create_task",
    label: "create_task",
    description:
      "Create a task on the board at once, linked to this conversation, and start on it: the " +
      "executor (you, or `assignee` if specified) runs it in a fresh session that does not see " +
      "this conversation. Drafting first is the rule, not a suggestion: unless the user named the " +
      "task themselves, propose it with `draft_task` and let the user decide." +
      WORKTREE_LANDING_NOTE,
    parameters: Type.Object({
      title: Type.String({ description: "A short title" }),
      description: Type.Optional(
        Type.String({
          description:
            "What it is: the goal, what is decided and how it will be judged done, for a reader who knows nothing else",
        }),
      ),
      status: Type.Optional(
        Type.String({
          description:
            "backlog (made, not started), todo, in_progress, in_review, done, blocked or cancelled; todo by default",
        }),
      ),
      workspace: workspaceParameter,
      base: Type.Optional(
        Type.String({
          description:
            "A `jj` revset (a change id, a bookmark, `trunk()`, …) or `#N` naming another " +
            "task, that the task's workspace starts at, as its single parent. Explicit " +
            "overrides the automatic fan-in: the task still waits for its dependencies, but " +
            "starts from exactly this revision, which is how it gets a baseline of its own. " +
            "Absent inherits the code they produced (a multi-parent `jj` merge; the project's " +
            "default base when none did).",
        }),
      ),
      branch: branchParameter,
      assignee: Type.Optional(
        Type.String({
          description:
            `The agent this work is for, when it is not you: its name or its id. In a group, it ` +
            `must name a member of that group (never Captain), and is resolved to the agent's ` +
            `registry id when written; absent is you, the maker, which executes it itself.${ASSIGNEE_PARALLEL_NOTE}`,
        }),
      ),
      dependsOn: dependsOnParameter,
      parent: parentParameter,
    }),
    async execute(args) {
      try {
        const workspace = await workspaceFor(
          who.conversationId,
          args.workspace,
        );
        const { base, branch, assignee: rawAssignee, ...rest } = args;
        const assignee = normalizeAssignee(rawAssignee);
        const task = board.create(
          {
            ...rest,
            workspace,
            base,
            branch,
            assignee,
            conversationId: who.conversationId,
          },
          actor,
        );
        return text(
          `Created task #${task.number} "${task.title}"${
            task.assigneeAgentId === null
              ? ""
              : `, executed by ${nameOf(task.assigneeAgentId)}`
          }.`,
          {
            id: task.id,
            number: task.number,
          },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const update = defineTool({
    name: "update_task",
    label: "update_task",
    description:
      `Change a task's title, description or status, or what it waits for. Only the fields you ` +
      `give change. This cannot change a task's assignee (ownership is set at creation). ` +
      `Moving a task to done or cancelled stops its runs; any other move changes only the ` +
      `status: say start to start its executor's run (or carry it on), or stopRun to stop a run ` +
      `that is going or queued. ${ARCHIVED_RULE}`,
    parameters: Type.Object(
      {
        task: Type.String({
          description: "The task's number (12 or #12) or id",
        }),
        title: Type.Optional(Type.String()),
        description: Type.Optional(Type.String()),
        status: Type.Optional(
          Type.String({
            description:
              "backlog, todo, in_progress, in_review, done, blocked or cancelled. Moving backlog " +
              "to todo does not create or queue a run by itself: pass start: true to queue the " +
              "executor's run.",
          }),
        ),
        parent: Type.Optional(
          Type.String({
            description:
              "Make it a subtask of this task (number or id), or of none with an empty string",
          }),
        ),
        addDependencies: updateAddDependenciesParameter,
        removeDependencies: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "Tasks this one should no longer wait for: numbers (12 or #12) or ids. Combines " +
              "with addDependencies in one atomic update.",
          }),
        ),
        start: Type.Optional(
          Type.Boolean({
            description:
              "Start the executor's run, or carry it on in its session when the task ran before. " +
              "Pass start: true when moving backlog to todo needs a run queued. A run already " +
              "going or queued is left as it is",
          }),
        ),
        stopRun: Type.Optional(
          Type.Boolean({
            description: "Stop the task's runs that are going or queued",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute(args) {
      try {
        const {
          task: which,
          parent,
          addDependencies,
          removeDependencies,
          start,
          stopRun,
          ...fields
        } = args;
        const id = taskOf(which).id;
        const archived = archivedNotice.before(id);
        if (parent !== undefined)
          board.setParent(id, parent.trim() === "" ? null : parent, actor);
        if (removeDependencies !== undefined || addDependencies !== undefined)
          board.updateDependencies(
            id,
            { remove: removeDependencies, add: addDependencies },
            actor,
          );
        const task = board.update(id, fields, actor, { start, stopRun });
        return text(
          `#${task.number} is now [${task.status}] "${task.title}".${archived?.after() ?? ""}`,
          { id: task.id, status: task.status },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const comment = defineTool({
    name: "comment_task",
    label: "comment_task",
    description:
      `Comment on a task. The comment is on its timeline and in its card, and if a run of its ` +
      `executor is working it reads the comment and carries on with it. ${commentRouting("conversation")} ${
        ARCHIVED_RULE
      }${WORKTREE_LANDING_NOTE}`,
    parameters: Type.Object({
      task: Type.String({ description: "The task's number (12 or #12) or id" }),
      body: Type.String({ description: "What to say" }),
      ...commentParameters,
    }),
    execute(args) {
      try {
        const task = taskOf(args.task);
        const mentions = mentionsOf(
          deps,
          task.id,
          null,
          args.body,
          args.mentions,
        );
        const archived = archivedNotice.before(task.id);
        const { route } = board.comment(task.id, args.body, actor, {
          mentions,
          wake: args.wake,
          fromTaskId: null,
        });
        return text(
          `Commented on #${task.number}.${routeSaid(route!, nameOf, executorOf(task), route?.quiet === "budget" ? board.budgetStatusOf(task.id) : undefined)}${archived?.after() ?? ""}`,
          { id: task.id },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  // The task tools read and write rows, not files: they need no execution environment.
  const none = (): undefined => undefined;
  return [
    toKernelTool(draft, none),
    toKernelTool(editDraft, none),
    toKernelTool(list, none),
    toKernelTool(get, none),
    toKernelTool(create, none),
    toKernelTool(update, none),
    toKernelTool(comment, none),
    ...(deps.asks === undefined
      ? []
      : taskQuestionTools(deps.asks, who.agentId)),
  ] as KernelTool[];
}

/**
 * Tools for a task maker to answer or escalate a held executor `ask_user` question.
 * Shared by group conversation sessions (primary path when the task is linked to a group)
 * and isolated task consult sessions (fallback for unlinked/non-group tasks).
 */
function taskQuestionTools(
  asks: Pick<TaskAsks, "answer" | "escalate">,
  agentId: string,
  onSettled?: () => void,
): KernelTool[] {
  const answerQuestion = defineTool({
    name: "answer_task_question",
    label: "answer_task_question",
    description:
      "Answer, for the user, a question the executor of a task you made asked. Only when the " +
      "group's history, the task's description, or the project's memory settles it; the question, " +
      "your answer and your basis are written on the task's timeline for the user to check.",
    parameters: Type.Object({
      interactionId: Type.String({ description: "The question's id" }),
      text: Type.Optional(
        Type.String({ description: "Your answer, in words" }),
      ),
      selections: Type.Optional(
        Type.Array(Type.String(), {
          description: "Your answer, as options of the question",
        }),
      ),
      basis: Type.String({
        description:
          "One sentence: what in the group, the task, or the memory settles it",
      }),
    }),
    async execute(args) {
      try {
        const reply = await asks.answer(agentId, args);
        onSettled?.();
        return text(reply);
      } catch (error) {
        return failure(error);
      }
    },
  });

  const escalateQuestion = defineTool({
    name: "escalate_task_question",
    label: "escalate_task_question",
    description:
      "Send a question of the executor of a task you made to the user, and stop. For anything that " +
      "cannot be undone, spends money, sends something outside, deletes, grants access, is the " +
      "user's own preference, or that you are not sure of.",
    parameters: Type.Object({
      interactionId: Type.String({ description: "The question's id" }),
      reason: Type.String({
        description: "Why it needs the user, in a few words",
      }),
    }),
    execute(args) {
      try {
        const reply = asks.escalate(agentId, args.interactionId, args.reason);
        onSettled?.();
        return text(reply);
      } catch (error) {
        return failure(error);
      }
    },
  });

  const none = (): undefined => undefined;
  return [
    toKernelTool(answerQuestion, none),
    toKernelTool(escalateQuestion, none),
  ] as KernelTool[];
}

/** A mentioned agent's tools: read the board, and answer in the task's thread. */
function mentionedTools(
  deps: TaskToolDeps,
  who: { agentId: string; taskId: string; maker: boolean },
): KernelTool[] {
  const { runner, asks } = deps;
  const { list, get, note, nameOf } = reading(deps);
  const archivedNotice = note();

  const answer = defineTool({
    name: "comment_task",
    label: "comment_task",
    description:
      `Answer in this task's thread, in your name: what you were asked for, said once and in ` +
      `full. The user and the executor read it there. After it, stop: you are woken again when ` +
      `you are mentioned again. ${commentRouting("task")} ${ARCHIVED_RULE}`,
    parameters: Type.Object({
      body: Type.String({ description: "Your answer" }),
      ...commentParameters,
    }),
    execute(args) {
      try {
        const mentions = mentionsOf(
          deps,
          who.taskId,
          who.agentId,
          args.body,
          args.mentions,
        );
        const archived = archivedNotice.before(who.taskId);
        const route = runner.answer(who.taskId, who.agentId, args.body, {
          mentions,
          wake: args.wake,
        });
        const task = deps.board.find(who.taskId);
        return text(
          `Your answer is in the thread of #${task?.number ?? who.taskId}.${routeSaid(route, nameOf, task === undefined ? null : executorOf(task), route.quiet === "budget" ? deps.board.budgetStatusOf(who.taskId) : undefined)}${archived?.after() ?? ""}`,
          { id: who.taskId },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const none = (): undefined => undefined;
  return [
    toKernelTool(list, none),
    toKernelTool(get, none),
    toKernelTool(answer, none),
    ...(who.maker && asks !== undefined
      ? taskQuestionTools(asks, who.agentId, () =>
          runner.markReported(who.taskId, who.agentId),
        )
      : []),
  ] as KernelTool[];
}

/** The executor's tools: read the board, say how it is going, and finish. */
function runTools(
  deps: TaskToolDeps,
  who: { agentId: string; taskId: string },
): KernelTool[] {
  const { board, runner } = deps;
  const actor: TaskActor = { kind: "agent", agentId: who.agentId };
  const { taskOf, nameOf, list, get, note } = reading(deps);
  const archivedNotice = note();

  const task = (): TaskRecord => taskOf(who.taskId);

  /**
   * The run this session is working on, asked each time: the session is the task's and outlives a
   * run, so the tools made when it was opened are still there when a later run of the same task is
   * called upon them.
   */
  const workingRun = (): RunRecord => {
    const run = runner.workingRunOf(who.taskId);
    if (run === undefined)
      throw new Error(
        "no run of this task is going, so there is nothing to report to",
      );
    return run;
  };

  const groupInfo = defineTool({
    name: "conversation_info",
    description:
      "Who is in the group currently linked to this task and the " +
      "project directory it works in. This does not include the conversation transcript. " +
      "For settled project decisions, use memory_read or memory_search.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute() {
      try {
        const conversationId = task().conversationId;
        if (conversationId === null)
          throw new Error("This task is not linked to a group conversation.");
        return text(deps.groupInfo(conversationId, who.agentId));
      } catch (error) {
        return failure(error);
      }
    },
  });

  const update = defineTool({
    name: "update_task",
    label: "update_task",
    description:
      `Change this task's title, description or status while you work (for example to blocked ` +
      `when you wait on something). Only the fields you give change. This cannot change the ` +
      `task's assignee. Moving it to review is finish_task's job, and done or cancelled is the ` +
      `user's call. ${ARCHIVED_RULE}`,
    parameters: Type.Object(
      {
        title: Type.Optional(Type.String()),
        description: Type.Optional(Type.String()),
        status: Type.Optional(
          Type.String({
            description: "backlog, todo, in_progress or blocked",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute(args) {
      try {
        if (
          args.status === "done" ||
          args.status === "cancelled" ||
          args.status === "in_review"
        )
          throw new Error(
            args.status === "in_review"
              ? "use finish_task to move the task to review"
              : `moving the task to ${args.status} is for the user to decide`,
          );
        const archived = archivedNotice.before(who.taskId);
        const updated = board.update(task().id, args, actor);
        return text(
          `#${updated.number} is now [${updated.status}] "${updated.title}".${archived?.after() ?? ""}`,
          { id: updated.id, status: updated.status },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const subtask = defineTool({
    name: "create_subtask",
    label: "create_subtask",
    description:
      "Split this task: make a subtask of it, which starts on its own (in a session of its own) " +
      "once what it waits for is resolved. Make every subtask the work needs, ordering them with " +
      "dependsOn (subtasks without dependencies on each other run in parallel; a closing subtask " +
      "that depends on the others pulls the work together). This task then does not run itself " +
      "any more: its status comes from its subtasks. When the subtasks are made, call finish_task " +
      "saying how you split the work; that ends this run.",
    parameters: Type.Object({
      title: Type.String({ description: "A short title" }),
      description: Type.String({
        description:
          "What it is: the goal, what is decided and how it will be judged done, for a reader who knows nothing else",
      }),
      dependsOn: dependsOnParameter,
      assignee: Type.Optional(
        Type.String({
          description:
            `The agent that executes it, by name or id (never Captain; when this task belongs to ` +
            `a group, it must be a member of that group). Absent is you, the executor of this task.${ASSIGNEE_PARALLEL_NOTE}`,
        }),
      ),
      base: Type.Optional(
        Type.String({
          description:
            "A `jj` revset (a change id, a bookmark, `trunk()`, …) or `#N` naming another task, its workspace starts at, as its single parent; explicit overrides the fan-in of what the subtask inherits. Absent: the code its dependencies produced, by multi-parent `jj` merge, or the project's default base when none did.",
        }),
      ),
      branch: branchParameter,
    }),
    execute(args) {
      try {
        workingRun();
        const parent = task();
        const conversationId =
          parent.conversationId ?? parent.originConversationId;
        if (conversationId === null)
          throw new Error(
            "this task is in no conversation, so it has nowhere to make subtasks",
          );
        const assignee = normalizeAssignee(args.assignee);
        const made = board.create(
          {
            title: args.title,
            description: args.description,
            status: "todo",
            conversationId,
            workspace: parent.workspaceMode,
            base: args.base,
            branch: args.branch,
            assignee,
            dependsOn: args.dependsOn,
            parent: parent.id,
            ...(parent.captainAssignmentId === null
              ? {}
              : {
                  captainAssignmentId: parent.captainAssignmentId,
                  captainMessageId: parent.captainMessageId,
                }),
          },
          actor,
        );
        const waits = made.waitingOn ?? [];
        return text(
          `Created subtask #${made.number} "${made.title}" of #${parent.number}${
            made.assigneeAgentId === null
              ? ""
              : `, executed by ${nameOf(made.assigneeAgentId)}`
          }${
            waits.length === 0
              ? "; it starts now"
              : `; it waits for ${waits.map((w) => `#${w.number}`).join(", ")}`
          }.`,
          { id: made.id, number: made.number },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const comment = defineTool({
    name: "comment_task",
    label: "comment_task",
    description:
      `Post a comment on this task: a progress note or a question for the user. It is on the ` +
      `task's timeline. It does not end your run; finish_task does. ${commentRouting("task")} You are ` +
      `the executor, so a comment without @ wakes nobody; @mention another agent to ask it ` +
      `something in the task's thread. Do not write a bare @Name here expecting to reach the ` +
      `linked group — use ask_group for that. ${ARCHIVED_RULE}`,
    parameters: Type.Object({
      body: Type.String({ description: "What to say" }),
      ...commentParameters,
    }),
    execute(args) {
      try {
        workingRun();
        const mentions = mentionsOf(
          deps,
          who.taskId,
          who.agentId,
          args.body,
          args.mentions,
        );
        const archived = archivedNotice.before(who.taskId);
        // Your own comment is not sent back to you, and does not wake you either.
        const { route } = board.comment(task().id, args.body, actor, {
          mentions,
          wake: args.wake,
          fromTaskId: who.taskId,
        });
        return text(
          `Commented on #${taskOf(who.taskId).number}.${mentions.length === 0 && args.wake !== false ? "" : routeSaid(route!, nameOf, who.agentId, route?.quiet === "budget" ? board.budgetStatusOf(who.taskId) : undefined)}${archived?.after() ?? ""}`,
          { id: who.taskId },
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const finish = defineTool({
    name: "finish_task",
    label: "finish_task",
    description:
      "Say that you are done with this task, or that you cannot go on without the user. The " +
      "summary becomes a comment on the task and is posted in the conversation the task came " +
      "from, in your name, and the task moves to review for the user to accept. Deliver first: " +
      "code as a change sealed in the task's workspace (`jj commit`, which leaves it in `@-` " +
      "with a stable change id and `@` blank, or `jj squash` on a rework), and the change id in " +
      "the summary; anything else as an artifact on the task, a short answer in the summary " +
      "itself. A push or a pull request is not part of delivery unless the project requires a " +
      "remote push; work left unsealed in `@` is not delivered. The summary names the change id " +
      "or the artifact, says what the user should check, and states any decision they have to " +
      "make. " +
      "With blocked, say what you need instead. Call it when you are done: a run that stops " +
      "without it is reminded once, then fails. When the task is linked to a group, the result " +
      "is posted there; notify @-mentions members of that group in it (including your group " +
      "session when named), who wake in the group with its whole history to look at the result " +
      "(conversation_info lists them). A task " +
      `wakes its group at most ${GROUP_WAKE_BUDGET} times initially before pausing at a Captain checkpoint (linear +${GROUP_WAKE_BUDGET} step up to the configured cap, default 10) until the user writes again; past that ` +
      "the result is posted but wakes nobody.",
    parameters: Type.Object({
      summary: Type.String({
        description: "What you did, the result, and what to check",
      }),
      status: Type.Optional(
        Type.Union([Type.Literal("in_review"), Type.Literal("blocked")], {
          description:
            "in_review (the default) when the work is done; blocked when you cannot go on without the user",
        }),
      ),
      notify: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Members of the task's linked group to @-mention in the result and wake there, by name: any current member (including your group session)",
        }),
      ),
    }),
    async execute(args) {
      try {
        const run = workingRun();
        return text(
          await runner.report(run.id, {
            summary: args.summary,
            status: args.status ?? "in_review",
            notify: args.notify,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const wait = defineTool({
    name: "wait_external",
    label: "wait_external",
    description: waitExternalDescription(),
    parameters: Type.Object({
      summary: Type.String({
        description:
          'In a line, what you wait for ("CI of PR #12", "the staging deploy")',
      }),
      watch: taskWatchSchema,
      url: Type.Optional(
        Type.String({
          description:
            "Optional http(s) URL to link from the wait card (auto-derived for GitHub PR CI watches)",
        }),
      ),
    }),
    prepareArguments: (args) => {
      // A model sends the machine as a JSON string now and then.
      if (
        typeof args === "object" &&
        args !== null &&
        typeof (args as { watch?: unknown }).watch === "string"
      ) {
        try {
          return {
            ...args,
            watch: JSON.parse((args as { watch: string }).watch) as unknown,
          };
        } catch {
          return args;
        }
      }
      return args;
    },
    async execute(args, { call }) {
      try {
        const outcome = await runner.park(
          workingRun().id,
          { watch: args.watch, summary: args.summary, url: args.url },
          call.signal,
        );
        return waitResult(outcome);
      } catch (error) {
        return failure(error);
      }
    },
  });

  const askGroup = defineTool({
    name: "ask_group",
    label: "ask_group",
    description:
      "Ask the task's currently linked group a question mid-task (for decisions or questions that " +
      "need the group's history; execution details stay on the task). Posts in the linked group " +
      "quoting this task's number, @-mentions only current members of that group (including your " +
      "group session when named), and wakes them there (conversation_info lists them). Refused when " +
      "the task has no linked group. " +
      `A task wakes its group at most ${GROUP_WAKE_BUDGET} times initially before pausing at a Captain checkpoint (linear +${GROUP_WAKE_BUDGET} step up to the configured cap, default 10) until the user writes again; past ` +
      "that the question is posted but wakes nobody. After asking, you can keep working or call " +
      'wait_external with { mode: "event", condition: { kind: "reply" }, ... } to release your ' +
      "slot and wake when someone replies in the group or comments on the task.",
    parameters: Type.Object({
      question: Type.String({
        description: "What you want to ask the linked group",
      }),
      mention: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Members of the task's linked group to @-mention and wake there, by name: any current member (including your group session)",
        }),
      ),
    }),
    execute(args) {
      try {
        return text(
          runner.askGroup(workingRun().id, {
            question: args.question,
            mention: args.mention,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  });

  const none = (): undefined => undefined;
  return [
    toKernelTool(list, none),
    toKernelTool(get, none),
    toKernelTool(groupInfo, none),
    toKernelTool(update, none),
    toKernelTool(subtask, none),
    toKernelTool(comment, none),
    toKernelTool(askGroup, none),
    toKernelTool(finish, none),
    ...(runner.waits() ? [toKernelTool(wait, none)] : []),
  ] as KernelTool[];
}

/** What a model reads of `wait_external`: when to use it, and how a watch is written. */
function waitExternalDescription(): string {
  return (
    "Wait for something outside the task (a pull request's CI, a deploy, another system's state) " +
    "without holding a slot: the host checks it for you and wakes you in this same session and " +
    "workspace when it gets somewhere. Do not sleep, poll or `gh run watch` in a shell for that.\n\n" +
    "Not for work you started yourself in the background (a build, a test run): end your turn and " +
    "the runtime wakes you when it ends.\n\n" +
    "The watch is a small state machine. `probe` is one read-only check, " +
    '`{ "adapter": "github_pr", "repo": "owner/name", "number": 12 }` (data: state, draft, mergeable, mergeableState, headSha, ' +
    "summary {pass, fail, pending, skipping, cancel, total}, checks [{name, bucket, state}]) or " +
    '`{ "adapter": "http", "url": "https://…" }` (data: status, contentType, body). Each state has ' +
    "`label`, `intervalMs` (at least 15000; default 60000), `wake` (true ends the wait) and `on`, " +
    'transitions tried in order: `{ "when": condition, "to": "state", "label"? }`. A condition uses only ' +
    "eq ne gt lt in contains (two operands), some every (a list and a condition on `{ item: path }`), " +
    'and or (lists) and not; an operand is a literal, `{ "path": "data.summary.fail" }` or ' +
    '`{ "count": [list, condition?] }`. Also: `initial`, `handoff` (what you tell yourself to do when ' +
    "woken), `timeoutMs` (required here, at most 24 h), `onTimeout` (`wake` or `block`), `maxProbeFailures`. " +
    "What the schema cannot check, and the validator refuses: `initial` must name one of the states and must not be a state with " +
    "`wake: true`; a state with `wake: true` must be reachable from `initial` through `on`, every `to` naming a state; " +
    "a script must parse and take at most 65536 bytes of UTF-8, a handoff at most 4000 characters and a label 200; " +
    "a probe `url` must be one a URL parser accepts; and an event's `task` and `from` must name something that exists.\n\n" +
    "Example, a PR's CI:\n" +
    '{ "mode": "declarative", "probe": { "adapter": "github_pr", "repo": "o/r", "number": 12 }, ' +
    '"initial": "ci", "states": { "ci": { "label": "CI running", "intervalMs": 60000, "on": [ ' +
    '{ "when": { "ne": [{ "path": "data.state" }, "open"] }, "to": "closed" }, ' +
    '{ "when": { "or": [{ "eq": [{ "path": "data.mergeable" }, false] }, { "eq": [{ "path": "data.mergeableState" }, "dirty"] }] }, "to": "conflict" }, ' +
    '{ "when": { "gt": [{ "path": "data.summary.fail" }, 0] }, "to": "red" }, ' +
    '{ "when": { "and": [{ "gt": [{ "path": "data.summary.total" }, 0] }, { "eq": [{ "path": "data.summary.pending" }, 0] }] }, "to": "green" } ] }, ' +
    '"conflict": { "label": "Merge conflict", "wake": true }, "closed": { "label": "PR closed or merged", "wake": true }, ' +
    '"red": { "label": "CI failed", "wake": true }, "green": { "label": "CI passed", "wake": true } }, ' +
    '"handoff": "Resolve conflicts, fix what failed, or report for review.", "timeoutMs": 7200000, "onTimeout": "wake" }\n\n' +
    'For a one-shot reminder, `mode: "timer"` with exactly one of `delaySeconds` or `wakeAt` ' +
    "(epoch ms or an ISO-8601 timestamp in the future) and an optional `handoff`.\n\n" +
    "To wait on eta itself, nothing to probe, use an event watch: " +
    '{ "mode": "event", "condition": …, "handoff", "timeoutMs", "onTimeout" } with condition one of ' +
    '`{ "kind": "reply", "from"?: "user" | "<agent name>" }` (a new comment on this task — or, right after ask_group, a reply in the linked group or a comment on this task; from anyone ' +
    'but you when `from` is left out), `{ "kind": "task_status", "task": 12, "status": "done" | ' +
    '"in_review" | "blocked" | "ended" }` (another task gets there; a cancelled one always wakes you) ' +
    'or `{ "kind": "subtasks_done" }` (every subtask of this task is done or cancelled). These wake ' +
    "the moment it happens.\n\n" +
    'For multi-step or custom logic, use `mode: "esm"` with `script` (ESM source exporting ' +
    "`default async function check({ state, vars, now })` returning `{ to, label?, vars?, extract? }`) " +
    "and `states` (`label`, `intervalMs`, `wake`; at least one `wake: true`). Only `eta:watch` " +
    "(`github.pr(repo, number)`, `http.get(url)`) is mounted; at most 5 adapter calls per tick; " +
    "`vars` up to 16 KiB persist in SQLite across ticks and restarts.\n\n" +
    "The watch is checked and probed once now: a mistake comes back for you to fix, and a first " +
    "answer that already wakes comes back as the result. Otherwise the wait is kept: end your turn " +
    "right after (no finish_task). The task stays in progress. A comment on the task ends the wait " +
    "and wakes you with what it had seen."
  );
}

/** What `wait_external` tells the model. */
function waitResult(outcome: ParkOutcome): ToolResult {
  switch (outcome.kind) {
    case "background":
      return text(
        `Not waiting: ${outcome.pending} task(s) you started still run in the background. That is not an external wait. End your turn now; the runtime wakes you in this session when that work ends.`,
        { waiting: false, background: outcome.pending },
      );
    case "invalid":
      return toolError(
        [
          "The watch was not kept. Fix it and call wait_external again:",
          ...outcome.dryRun.errors.map(
            (issue) => `- ${issue.path || "(the watch)"}: ${issue.message}`,
          ),
        ].join("\n"),
      );
    case "ready": {
      const { dryRun } = outcome;
      const { decision, warnings } = dryRun;
      const seen =
        "result" in dryRun
          ? dryRun.result.data
          : Object.hasOwn(dryRun, "extract")
            ? dryRun.extract
            : dryRun.vars;
      return text(
        [
          `Nothing to wait for: the first check already reached "${decision.state}"${decision.phaseLabel === null ? "" : ` (${decision.phaseLabel})`}, a state that wakes. Carry on with it.`,
          decision.moves.length === 0
            ? undefined
            : `Moves: ${decision.moves.map((move) => `${move.from} → ${move.to}`).join(", ")}`,
          `What it saw:\n${JSON.stringify(seen, null, 2)}`,
          warnings.length === 0
            ? undefined
            : `Warnings: ${warnings.join("; ")}`,
        ]
          .filter((part) => part !== undefined)
          .join("\n\n"),
        { waiting: false, state: decision.state },
      );
    }
    case "event_invalid":
      return toolError(
        [
          "The watch was not kept. Fix it and call wait_external again:",
          ...outcome.errors.map(
            (issue) => `- ${issue.path || "(the watch)"}: ${issue.message}`,
          ),
        ].join("\n"),
      );
    case "event_ready":
      return text(
        [
          `Nothing to wait for: it already happened (${outcome.check.label}). Carry on with it.`,
          `What it saw:\n${JSON.stringify(outcome.check.seen, null, 2)}`,
        ].join("\n\n"),
        { waiting: false, met: true },
      );
    case "blocked":
      return text(
        `Not waiting again: ${outcome.timeouts} waits in a row ran out of time with nothing seen and nothing committed in between. The task is now [blocked] for the user, and that is posted. End your turn now.`,
        { waiting: false, blocked: true },
      );
    case "parked": {
      const { watch, warnings } = outcome;
      const where =
        watch.mode === "timer"
          ? `timer due at ${new Date(watch.nextCheckAt).toISOString()}.`
          : watch.mode === "event"
            ? `${watch.phaseLabel ?? "waiting"}; you are woken the moment it happens, at the latest at ${new Date(watch.expiresAt).toISOString()}.`
            : `now in "${watch.currentState}"${watch.phaseLabel === null ? "" : ` (${watch.phaseLabel})`}; next check ${new Date(watch.nextCheckAt).toISOString()}, at the latest until ${new Date(watch.expiresAt).toISOString()}.`;
      return text(
        [
          `Waiting on "${watch.summary}": ${where}`,
          "End your turn now, with no more tool calls and without finish_task. This run ends with it and frees its slot; the task stays in progress. You are woken in this session when the wait ends.",
          warnings.length === 0
            ? undefined
            : `Warnings: ${warnings.join("; ")}`,
        ]
          .filter((part) => part !== undefined)
          .join("\n\n"),
        { waiting: true, watchId: watch.id, state: watch.currentState },
      );
    }
  }
}
