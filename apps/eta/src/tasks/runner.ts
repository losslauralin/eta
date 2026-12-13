import type {
  ArtifactRef,
  BoardTaskDetail,
  BoardTaskStatus,
  MessageView,
  PromptImage,
  RunFailureView,
  RunOutcome,
  RunPendingView,
  RuntimeRelease,
  TaskActivityView,
  TaskActor,
  TaskCommentRoute,
  TaskPullRequestBadge,
  TaskPullRequestCheck,
  TaskPullRequestCheckStatus,
  TaskPullRequestState,
  TaskPullRequestView,
  TaskQueueReason,
  TaskWatchDetailView,
  TaskWatchSummaryView,
} from "@eta/client-contracts";
import type { SshTransport } from "@eta/ssh";
/**
 * Running tasks: the executor's runs, from the queue to the end.
 *
 * A run is one attempt of the agent that made the task, in a session of its own: opened fresh, so
 * it remembers nothing of the conversation the task came from (the task says what that was), and
 * made the way the agent's conversation sessions are (its model, persona, instructions, tools,
 * skills, MCP servers and memory), on the machine the agent works on: the one it is pinned
 * to, else the one the task's project is on. A run on another machine than the project's has no
 * project directory or worktree there: it starts in that machine's home and is told so. The
 * session's transcript is the run's log; there is no second record of what it did.
 *
 * - **A run is a row, and the table is the queue.** A run starts when its machine is online with a
 *   free slot (`machine.maxActiveRuns` runs at once) and the task's previous run has ended; until
 *   then it says which it waits for. `pump` looks at the queue and is called by everything that can
 *   change the answer (a run asked for, a run ended, a machine came up, the limit moved, a task's
 *   status or dependencies moved).
 * - **A run that starts the work waits for the task's dependencies** (its first run, a rerun:
 *   `waitsForDeps`). Whether they are resolved is the graph's answer (`graph.ts`), asked through the
 *   board; a comment's wake and a mentioned agent's answer do not wait for them.
 * - **A run ends with `finish_task`.** The executor calls it to say what it did: the task moves to
 *   review (or `blocked`), its summary is a comment, and the same words are posted in the task's
 *   linked group (else the conversation it came from), as the agent. There the result @-mentions
 *   the maker (with `tasks.reactToResults` on) and the members `notify` names, who wake in the
 *   group with its history, within the task's group wake budget (`group-wake.ts`). A run that goes
 *   quiet without it is reminded once, then fails.
 * - **A comment is always read.** A run that is going gets it as a user message and carries on;
 *   between two turns it waits in the run and goes in with the next. With no run going the comment
 *   is a prompt: it wakes the executor with another run, in the session the task already has, so it
 *   carries on from what it did rather than learning the project again. A task that is not worked
 *   on any more (`backlog`, `done`, `cancelled`) only records the comment.
 * - **Comments are speech** (the board's `routeComment`), the same for the user and for agents.
 *   Without @ a comment goes to the executor; with @ it goes only to the agents it mentions. Each
 *   mentioned agent is woken in a run of its own on the task (its lane: `agentId` on the run), in a
 *   session of its own that it carries on the next time it is mentioned; it reads the task and the
 *   work, answers in the thread and is done — it does not take the task over or move it. An agent's
 *   own comment never wakes itself, `wake: false` wakes nobody, and agents' comments wake agents a
 *   bounded number of times between two of the user's.
 * - **Stopping.** Interrupting a run stops its session; so does moving the task to done or
 *   cancelled. A restart ends the runs it interrupted as failures that say so; queued runs wait.
 *   A run that was only waiting on its runtime's background work when the host went ends as
 *   completed, with a note: the work died with the host, and the session's next prompt tells the
 *   agent so (`lostBackgroundNote`), so a comment picks the task up again.
 * - **Background work.** A turn that ends with work left running in the background (a long build)
 *   does not end the run, the executor's or a mentioned agent's: it waits for the turn the runtime
 *   opens itself when that work ends, at most an hour. A comment or a stop ends the wait.
 * - **The worktree stays.** What a run left in its worktree is the work under review, and the next
 *   run of the task finds it again.
 *
 * One session per task is the price of an executor that remembers: its context grows with every
 * comment and every run, and it is `packages/eta-compaction` that keeps that bounded. Starting over
 * with the memory of what was learned is a different thing again, and is not what a comment does:
 * a comment continues, `tasks.rerun` forgets.
 */
import type { AgentStore } from "../agents/store";
import type { BudgetCheckpoint } from "../captain/budget-checkpoint";
import type {
  AttachmentRecord,
  AttachmentStore,
} from "../conversations/attachments";
import type { RunHooks, RunInfo } from "../conversations/engine";
import type { Backgrounded, SessionHandle } from "../conversations/places";
import type { ConversationStore } from "../conversations/store";
import type { Timeline } from "../conversations/timeline";
import type { MachineRecord, MachineStore } from "../machines/store";
import type { ProjectStore } from "../projects/store";
import type {
  EventCheck,
  EventWatch,
  EventWatchReader,
} from "../watches/event";
import type { EsmWatchDryRun, WatchBoardAdapter } from "../watches/realm";
import type { WatchEnding, WatchSchedulerProbe } from "../watches/scheduler";
import type { WatchRecord, WatchStore } from "../watches/store";
import type { WatchDryRun } from "../watches/tree";
import type { TaskBoard, TaskRuns, TaskRunState } from "./board";
import type { JjDownstreamWorkspace, JjTaskDependency } from "./jj/lifecycle";
import type { JjPromptState } from "./jj/prompts";
import type { JjProjectConfig, JjStore } from "./jj/store";
import type { RunRecord, TaskRunStore } from "./runs";
import type { TaskRecord, TaskStore } from "./store";
import type { TaskUsageStore } from "./usage";
import type { Undelivered } from "./workspace";
import { homedir } from "node:os";
import { join } from "node:path";
import { isExternalRuntime } from "@eta/client-contracts";
import { LinkError } from "@eta/daemon";
import { externalAgentProjectError } from "../agents/bounds";
import { explainRunError } from "../agents/model";
import {
  buildConversationProgressLog,
  buildTaskProgressLog,
} from "../captain/budget-checkpoint";
import { mentionKey, sessionKeyOf, taskKey } from "../session-owner";
import {
  GROUP_WAKE_BUDGET,
  groupMembersNamed,
  groupWakesSpent,
  linkedGroup,
  taskGroupWakeScope,
} from "./group-wake";
import {
  JjSettlementRefused,
  jjHead,
  settleJjTaskOnReview,
} from "./jj/lifecycle";
import { JjWorkspaceError } from "./jj/primitives";
import {
  jjConflicts,
  jjDelivering,
  jjUndeliveredNote,
  jjUpstreamNotice,
  jjWorkingIn,
} from "./jj/prompts";
import { workable } from "./status";
import { executorOf, workingAgentOf } from "./store";
import {
  checkEventWatch,
  EVENT_WAITING,
  eventSummaryOf,
  eventWatchOf,
  isEventWatchInput,
  metPatch,
  onTimeoutOf,
  repliesSeen,
  replyMatches,
  replyOfComment,
  validateEventWatch,
} from "../watches/event";
import { validateWatchUrl, watchLinkOf } from "../watches/link";
import { dryRunEsmWatch, fitWatchExtract } from "../watches/realm";
import { machineOfWatch } from "../watches/scheduler";
import { WatchError } from "../watches/store";
import {
  isTimerWatchInput,
  TIMER_WAITING,
  validateTimerWatch,
} from "../watches/timer";
import { dryRunWatch, WATCH_MAX_TIMEOUT_MS } from "../watches/tree";
import { resolveTaskBranch } from "./branch";
import { prepareWorktree, removeWorktree } from "./workspace";

/**
 * What a run says when the agent that is to execute the task is not in the registry. It names the
 * role the missing id holds and the id itself: the executor is the assignee, and the maker only
 * when nobody else was assigned, so a missing assignee must not read as a missing maker.
 */
function executorGoneText(task: {
  assigneeAgentId: string | null;
  createdBy: { agentId: string | null };
}): string {
  const assignee = task.assigneeAgentId;
  const maker = task.createdBy.agentId;
  if (assignee !== null && assignee !== maker)
    return `the agent assigned to execute this task (${assignee}) is not registered (this is the assignee, not the agent that made the task)`;
  return `the agent that made this task and was to execute it (${maker ?? assignee}) is not registered`;
}

const capitalized = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** What a run says when the process died under it. */
const RUN_RESTART_TEXT = "The server restarted before this run finished.";

/** What a run that was waiting on background work says when the host stopped under it. */
const RUN_RESTART_BACKGROUND_TEXT =
  "The server restarted while this run waited on work running in the background. That work was " +
  "lost; the agent is told so the next time it is woken, and reruns it if it is still needed.";

/**
 * The failures that are the infrastructure's and not the work's: the host restarted, the link to
 * the machine was lost or a call over it timed out, the request never reached the model. Such a
 * run is tried once more, carrying on in its session; anything else (the model, its credentials
 * or quota, the configuration, a run that stopped without reporting) blocks the task at once.
 */
const INFRA_FAILURES: ReadonlySet<string> = new Set([
  "restart",
  "link_lost",
  "dispatch_timeout",
  "network",
]);

const isInfraFailure = (run: RunRecord): boolean =>
  (run.errorCode !== null && INFRA_FAILURES.has(run.errorCode)) ||
  run.error === RUN_RESTART_TEXT;

export interface TaskRunnerDeps {
  reported?: (task: TaskRecord, runId: string, summary: string) => void;
  board: TaskBoard;
  tasks: TaskStore;
  runs: TaskRunStore;
  agents: AgentStore;
  machines: MachineStore;
  projects: ProjectStore;
  conversations: ConversationStore;
  timeline: Timeline;
  /** Where sessions are made; the engine knows the places. */
  engine: {
    openRunSession: (input: {
      /** What the session is held in (`session-owner.ts`). */
      key: string;
      /** The session to carry on in; null opens a new one. */
      existing: string | null;
      title: string;
      agent: NonNullable<ReturnType<AgentStore["get"]>>;
      machine: MachineRecord;
      cwd: string;
      created: (sessionId: string) => void;
      /** The machine the task's project is on, when the session is made on another one. */
      awayFrom?: MachineRecord | undefined;
    }) => Promise<SessionHandle>;
    /**
     * Write a message in an agent's name into a conversation, waking `wake` of the members it
     * names there (`Engine.postFrom`): how a task's result reaches its group.
     */
    postFrom: (input: {
      conversationId: string;
      agentId: string;
      text: string;
      mentions: readonly string[];
      wake: readonly string[];
      data: Record<string, unknown>;
      wokeData?: Record<string, unknown> | undefined;
    }) => { message: MessageView; woke: string[] };
    /** Queue wakes for an already-posted message once Captain advances a paused wake checkpoint. */
    wakePostedMessage?: (input: {
      conversationId: string;
      messageId: string;
      wake: readonly string[];
      wokeData?: Record<string, unknown> | undefined;
    }) => string[];
    /**
     * Let a session's idle runtime process go, keeping the session (`SessionPlace.release`): what
     * a run that parked on an external wait does once its slot is free. Absent, nothing is let go.
     */
    releaseSession?: (
      sessionId: string,
      machine: MachineRecord,
    ) => Promise<RuntimeRelease>;
    /**
     * Files that came with a comment, as a session takes them: where it can open them (a line for
     * each), the images among them as image input when its model takes them, and whether there
     * were images it was not shown (`Engine.filesFor`).
     */
    filesFor?: (
      files: readonly AttachmentRecord[],
      handle: SessionHandle,
      machine: MachineRecord,
    ) => Promise<{
      lines: Map<string, string>;
      images: PromptImage[];
      unseen: boolean;
    }>;
    /** The machine an agent works on in a project: its own when it is pinned, else the project's. */
    machineFor: (
      agent: NonNullable<ReturnType<AgentStore["get"]>>,
      projectMachineId: string,
    ) => MachineRecord | undefined;
  };
  /** The files people attach to comments, which a comment's `data.attachments` names. */
  attachments?: Pick<AttachmentStore, "carried"> | undefined;
  /** A way to run a script on a machine: this process's shell, or the daemon over the link. */
  transport: (machine: MachineRecord) => SshTransport;
  /**
   * The `jj` state of projects and tasks (`tasks/jj/store.ts`). Absent, no task workspace is made
   * or settled through `jj` (`taskWorkspaceFor` refuses a `worktree` task in a project with no
   * repository, and a task that has one still runs in it, it is just not remembered).
   */
  jjStore?: JjStore | undefined;
  dataDir: string;
  /** The features that act around a run (memory, akhook), as they do around a reply. */
  hooks: RunHooks | undefined;
  /** These conversations' timelines moved. */
  changed: (conversations: readonly string[]) => void;
  /** Where a run on an external runtime leaves what its messages used. */
  usage?: Pick<TaskUsageStore, "fromTranscript"> | undefined;
  warn: (message: string) => void;
  /** Whether a finished task wakes its maker (`tasks.reactToResults`); asked at each `finish_task`. */
  reactToResults?: (() => boolean) | undefined;
  /** Captain makes tasks too, and its results are its own: it is never woken here. */
  isCaptain?: ((agentId: string) => boolean) | undefined;
  /** Shared Captain-gated linear wake-budget checkpoint service. */
  budgetCheckpoint?: BudgetCheckpoint | undefined;
  /** Returns Captain's agent id when posting Captain stop notices on a task timeline. */
  captainAgentId?: (() => string | undefined) | undefined;
  /** External waits (`wait_external`, #1285): where they are kept, how they probe, who checks them. */
  watches?:
    | {
        store: WatchStore;
        probe: WatchSchedulerProbe;
        board?: WatchBoardAdapter | undefined;
        /** A watch was made: the scheduler looks at when the next one is due. */
        poke: () => void;
        /** What an event watch (`mode: "event"`) reads of the board. Absent: none are kept. */
        events?: EventWatchReader | undefined;
        now?: () => number;
      }
    | undefined;
}

/** What `wait_external` asks for: the machine to wait on, and in a line what it waits for. */
export interface ParkRequest {
  watch: unknown;
  summary: string;
  url?: string | undefined;
}

type AnyWatchDryRun = WatchDryRun | EsmWatchDryRun;

/** What came of `wait_external`. */
export type ParkOutcome =
  /** The runtime still runs work in the background: that is not an external wait. */
  | { kind: "background"; pending: number }
  /** The machine does not check, or its first probe got no answer: nothing was kept. */
  | { kind: "invalid"; dryRun: Extract<AnyWatchDryRun, { ok: false }> }
  /** The first probe already reached a state that wakes: nothing to wait for. */
  | { kind: "ready"; dryRun: Extract<AnyWatchDryRun, { ok: true }> }
  /** An event watch that does not check: nothing was kept. */
  | { kind: "event_invalid"; errors: { path: string; message: string }[] }
  /** An event watch whose condition is already met: nothing to wait for. */
  | { kind: "event_ready"; check: Extract<EventCheck, { kind: "checked" }> }
  /** Waits that only timed out, with nothing seen or committed between, ran out: the task is blocked. */
  | { kind: "blocked"; timeouts: number }
  /** The watch is kept, and the run ends with this turn. */
  | {
      kind: "parked";
      watch: WatchRecord;
      /** What the static check let through but finds odd. */
      warnings: string[];
    };

/**
 * Timeout-only wakes in a row (nothing seen, nothing committed between them) after which another
 * `wait_external` blocks the task instead of waiting again.
 */
const WATCH_SELF_WAKE_LIMIT = 3;

/** The most of a check's answer a wake message carries. */
const WAKE_DATA_CHARS = 6000;

const clock = (at: number): string => new Date(at).toISOString();

/** The last answer a watch got, as a wake message shows it. */
function seenOf(watch: WatchRecord): string {
  const data = watch.lastResult?.data;
  if (data === undefined || data === null) return "(no check got an answer)";
  let json = JSON.stringify(data, null, 2);
  if (json.length > WAKE_DATA_CHARS)
    json = `${json.slice(0, WAKE_DATA_CHARS)}\n… (cut)`;
  return `\`\`\`json\n${json}\n\`\`\``;
}

/** Where a watch went, oldest first, as a list. */
function trailOf(watch: WatchRecord, initial: string): string {
  return [
    `- ${clock(watch.createdAt)}: waiting from "${initial}"`,
    ...watch.history.map(
      (move) =>
        `- ${clock(move.at)}: ${move.from} → ${move.to}${move.label === null ? "" : ` (${move.label})`}`,
    ),
    `- now: "${watch.currentState}"${watch.phaseLabel === null ? "" : ` (${watch.phaseLabel})`}`,
  ].join("\n");
}

/**
 * What the executor is told when its wait ends: why it ended, what it waited on, the states it
 * went through, what the last check saw, and the handoff it left itself.
 */
function wakeMessageOf(
  task: { number: number },
  watch: WatchRecord,
  end: WatchRecord["status"],
  /** Comments the wait held back (a reply wait's, from others than it waited for). */
  held: readonly string[] = [],
): string {
  let initial = watch.currentState;
  try {
    initial =
      watch.mode === "timer"
        ? TIMER_WAITING
        : watch.mode === "event"
          ? EVENT_WAITING
          : machineOfWatch(watch).initial;
  } catch {
    // A machine that no longer reads still has its row to tell from.
  }
  const why =
    end === "woken"
      ? watch.mode === "timer"
        ? `your timer reached ${clock(watch.nextCheckAt)}`
        : watch.mode === "event"
          ? `what you waited for happened${watch.phaseLabel === null ? "" : ` (${watch.phaseLabel})`}`
          : `it reached "${watch.currentState}"${watch.phaseLabel === null ? "" : ` (${watch.phaseLabel})`}, a state you said to wake on`
      : end === "timed_out"
        ? `it ran out of time (${clock(watch.expiresAt)}) while still in "${watch.currentState}"`
        : end === "failed"
          ? `ALERT: its checks failed ${watch.consecutiveFailures} times in a row, so the host stopped checking. Last error: ${watch.lastError ?? "unknown"}`
          : watch.lastError === "Cancelled by the user."
            ? "the user cancelled the wait"
            : "a comment on the task ended it (the comment is below)";
  return [
    `Your external wait on task #${task.number} is over: ${why}.`,
    `## What you waited on\n\n${watch.summary}`,
    `## State trail\n\n${trailOf(watch, initial)}`,
    `## What the last check saw\n\n${seenOf(watch)}`,
    held.length === 0
      ? undefined
      : `## Also said on the task while you waited\n\n${held.join("\n\n")}`,
    watch.handoff.trim() === ""
      ? undefined
      : `## Your handoff\n\n${watch.handoff.trim()}`,
    "## Carrying on\n\nThis is the same session and the same workspace. Act on what the wait found. To wait again, call wait_external again; when the task is done, or you need the user, call finish_task.",
  ]
    .filter((part) => part !== undefined)
    .join("\n\n");
}

function probeSummaryOf(watch: WatchRecord): string | null {
  const result = watch.lastResult;
  if (result === null) return watch.lastError;
  if (result.ok === false) {
    return typeof result.error === "string"
      ? result.error
      : (watch.lastError ?? "Probe failed");
  }
  const adapter = result.adapter;
  const data = result.data as Record<string, unknown> | null | undefined;
  if (adapter === "github_pr" && data && typeof data === "object") {
    const number = data.number;
    const state = data.state;
    const mergeable = data.mergeable;
    const mergeableState =
      typeof data.mergeableState === "string" && data.mergeableState !== ""
        ? data.mergeableState
        : null;
    const mergeStatus =
      mergeable === false || mergeableState === "dirty"
        ? `conflict (${mergeableState ?? "dirty"})`
        : mergeableState !== null
          ? mergeableState
          : typeof mergeable === "boolean"
            ? mergeable
              ? "mergeable"
              : "conflict"
            : null;
    const summary = data.summary as Record<string, number> | undefined;
    const checks = summary
      ? [
          summary.pass ? `${summary.pass} pass` : undefined,
          summary.fail ? `${summary.fail} fail` : undefined,
          summary.pending ? `${summary.pending} pending` : undefined,
        ]
          .filter(Boolean)
          .join(", ")
      : "";
    return `PR #${number} (${state})${mergeStatus ? ` · ${mergeStatus}` : ""}${checks ? ` · ${checks}` : ""}`;
  }
  if (adapter === "http" && data && typeof data === "object") {
    return `HTTP ${data.status} ${data.url}`;
  }
  if (data !== undefined && data !== null) {
    const text = JSON.stringify(data);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  }
  return watch.lastError;
}

function pullRequestCheckStatus(summary?: {
  pass: number;
  fail: number;
  pending: number;
  total: number;
}): TaskPullRequestCheckStatus {
  if (!summary || summary.total === 0) return "none";
  if (summary.fail > 0) return "fail";
  if (summary.pending > 0) return "pending";
  if (summary.pass > 0) return "pass";
  return "none";
}

function pullRequestFromWatch(
  watch: WatchRecord,
  workspaceBranch?: string | null,
): TaskPullRequestView | undefined {
  const result = watch.lastResult;
  if (!result || result.ok === false || result.adapter !== "github_pr") {
    return undefined;
  }
  const data = result.data as Record<string, unknown> | null | undefined;
  if (!data || typeof data !== "object") return undefined;
  const repo = typeof data.repo === "string" ? data.repo : "";
  const number = typeof data.number === "number" ? data.number : 0;
  const url = typeof data.url === "string" ? data.url : "";
  if (!repo || !number || !url) return undefined;
  const rawState = typeof data.state === "string" ? data.state : "open";
  const state: TaskPullRequestState =
    rawState === "merged"
      ? "merged"
      : rawState === "closed"
        ? "closed"
        : data.draft === true
          ? "draft"
          : "open";
  const headBranch =
    typeof data.headBranch === "string" && data.headBranch !== ""
      ? data.headBranch
      : null;
  const baseBranch =
    typeof data.baseBranch === "string" && data.baseBranch !== ""
      ? data.baseBranch
      : null;
  const additions = typeof data.additions === "number" ? data.additions : null;
  const deletions = typeof data.deletions === "number" ? data.deletions : null;
  const rawSummary = data.summary as Record<string, unknown> | undefined;
  const checksSummary =
    rawSummary && typeof rawSummary === "object"
      ? {
          pass: typeof rawSummary.pass === "number" ? rawSummary.pass : 0,
          fail: typeof rawSummary.fail === "number" ? rawSummary.fail : 0,
          pending:
            typeof rawSummary.pending === "number" ? rawSummary.pending : 0,
          total: typeof rawSummary.total === "number" ? rawSummary.total : 0,
        }
      : undefined;
  const checks: TaskPullRequestCheck[] | undefined = Array.isArray(data.checks)
    ? (data.checks as Record<string, unknown>[]).map((check) => ({
        name: typeof check.name === "string" ? check.name : "",
        workflow: typeof check.workflow === "string" ? check.workflow : null,
        bucket:
          check.bucket === "pass" ||
          check.bucket === "fail" ||
          check.bucket === "pending" ||
          check.bucket === "skipping" ||
          check.bucket === "cancel"
            ? check.bucket
            : "pending",
        state: typeof check.state === "string" ? check.state : "",
        url: typeof check.url === "string" ? check.url : null,
      }))
    : undefined;
  return {
    url,
    repo,
    number,
    title:
      typeof data.title === "string" && data.title ? data.title : undefined,
    state,
    baseBranch,
    headBranch,
    additions,
    deletions,
    checksSummary,
    checks,
    source:
      workspaceBranch && headBranch === workspaceBranch ? "branch" : "watch",
  };
}

function watchSummaryOf(watch: WatchRecord): TaskWatchSummaryView {
  return {
    id: watch.id,
    summary: watch.summary,
    currentState: watch.currentState,
    phaseLabel: watch.phaseLabel,
    nextCheckAt: watch.nextCheckAt,
    expiresAt: watch.expiresAt,
    consecutiveFailures: watch.consecutiveFailures,
    lastError: watch.lastError,
    link: watchLinkOf(watch),
  };
}

function watchDetailOf(watch: WatchRecord): TaskWatchDetailView {
  return {
    ...watchSummaryOf(watch),
    mode: watch.mode,
    status: watch.status,
    handoff: watch.handoff,
    history: watch.history.map((move) => ({ ...move })),
    lastEffects: watch.lastEffects.map((effect) => ({
      name: effect.name,
      status: effect.status,
      ms: effect.ms,
      detail: effect.detail,
    })),
    lastProbeSummary: probeSummaryOf(watch),
    createdAt: watch.createdAt,
    updatedAt: watch.updatedAt,
    finishedAt: watch.finishedAt,
  };
}

/** What `finish_task` is told. */
export interface Submission {
  summary: string;
  /** Where the task goes: to review (the work is done) or `blocked` (the user must act). */
  status: Extract<BoardTaskStatus, "in_review" | "blocked">;
  /** Members of the task's linked group the result @-mentions and wakes, by name or id. */
  notify?: readonly string[] | undefined;
}

/**
 * Something said to a run: a comment's words, and the files that came with it (which the run is
 * handed as files, its images as images when its model takes them). `activityId` is the comment's,
 * which says so when its images could not be shown.
 */
interface Said {
  text: string;
  files?: AttachmentRecord[] | undefined;
  activityId?: string | undefined;
}

/** A run that is going, as far as this process knows. */
interface Live {
  handle?: SessionHandle | undefined;
  /** The machine its session is on, and the agent it is, once it has one: where files go. */
  machine?: MachineRecord | undefined;
  agentId?: string | undefined;
  /** Whether a turn of the session is in flight, which a comment can join. */
  inFlight: boolean;
  /** The run parked on this watch (`wait_external`): it ends with its turn, and the host waits. */
  watch?: string | undefined;
  /** The last `ask_group` posted in this run, so `wait_external` (`reply`) watches that group too. */
  askedGroup?: { conversationId: string; at: number; seq?: number } | undefined;
  /**
   * The run is waiting on work its runtime runs in the background, no turn in flight: what is
   * said to it, or a stop, ends the wait.
   */
  parked?: AbortController | undefined;
  /** Stops listening to the session's background work (`SessionHandle.onPending`). */
  unwatchPending?: (() => void) | undefined;
  /** The host stopped while the run was parked: it ends as completed, not as a failure. */
  parkedAtClose?: boolean | undefined;
  /** Comments that arrived when no turn was in flight; they go in with the next. */
  pending: Said[];
  /** The steers handed to the turn in flight, one after another, so they arrive in order. */
  steering: Promise<void>;
  /** The run has been told what was said on the task; anything said later waits for it or for the next. */
  read: boolean;
  /** The executor called `finish_task`; a mentioned agent answered in the thread. */
  reported: boolean;
  /** Why the session was stopped from outside, if it was. */
  stopped: "interrupt" | "closing" | "failed" | undefined;
  /** The reason given when `stopped` is `"failed"` or `"interrupt"`. */
  stopError?: string | undefined;
  /** What the session last said, for the features that remember. */
  said: string;
}

/**
 * A `finish_task` that passed every refusal, with the run, its task and the words already worked
 * out: what `submit` writes and `report` writes once the workspace is settled.
 */
interface CheckedSubmission {
  run: RunRecord;
  live: Live;
  task: TaskRecord;
  executor: TaskActor;
  summary: string;
  notify: string[];
}

interface Ended {
  status: "completed" | "failed" | "interrupted";
  error?: string | undefined;
  /** What a completed run's end says about itself. */
  note?: string | undefined;
  failure?: RunFailureView | undefined;
}

const ACTIVITY_POLL_MS = 10_000;
const ACTIVITY_STREAM_STALE_MS = ACTIVITY_POLL_MS * 2;

export function streamActivityCoversPoll(
  lastStreamedAt: number,
  now: number,
): boolean {
  return (
    lastStreamedAt !== 0 && now - lastStreamedAt < ACTIVITY_STREAM_STALE_MS
  );
}

const REVIEW_EVIDENCE = `## Evidence for review

For each acceptance criterion, name the behavior and its verdict (passed, failed, or needs evidence). Give the expected behavior, version and conditions tested, and the observation that supports the verdict. For new behavior, compare expected with observed; no before image is needed.

For a reported regression, capture its baseline before making changes when possible. Label user reports as references. If the affected version or matching state is unavailable, say what passed on the tested build and mark the claim that the regression was fixed as needing evidence.

Keep a simple result in the finish_task summary. When an artifact helps, organize one review artifact into sections by criterion, not by capture order:
- For a visual fix, lead with the affected region before and after, matched in scale, viewport, data and interaction state. Show labeled callouts or measurement guides by default so the change is visible without hunting; never draw in the behavior being tested. Fit both crops side by side, or switch them in the same space on narrow screens. Make unmarked captures and supporting detail available separately.
- For an interaction, show the action and resulting state; use key frames, or a short clip if timing matters. For an API, permission or background task, show the relevant input and observed response or side effect instead of a screenshot. Redact private data from all evidence, including originals.

Evidence guides the user's review; publishing an artifact is not a prerequisite for finish_task.`;

const NUDGE =
  "You stopped without calling finish_task. If the task is done, or you cannot go on without " +
  "the user, call finish_task now with a summary of where it stands; otherwise carry on.";

/** The nudge after waiting on work the runtime ran in the background, and no turn came of it. */
const NUDGE_BACKGROUND =
  "You stopped without calling finish_task, and the work you left running in the background " +
  "has not brought you back. Check on it: if the task is done, or you cannot go on without the " +
  "user, call finish_task now with a summary of where it stands; otherwise carry on.";

/**
 * How long a run whose turn ended with work in the background waits for the runtime's own turn
 * when that work ends. Generous, for a long build; a bound all the same, so a notification that
 * never comes cannot hold the task's slot for ever.
 */
const BACKGROUND_LIMIT_MS = 60 * 60_000;

/**
 * How many comments wait for a run that has not started. A comment is a turn of the task, not a
 * queue with no end: what a run that finally starts is told is what people said lately.
 */
const PARK_LIMIT = 20;

/**
 * One line of work on a task: its executor's runs (`agentId` null) or a mentioned agent's. A run
 * waits for the previous run of its own lane, and what was said waits for the next one of it.
 */
interface Lane {
  taskId: string;
  agentId: string | null;
}

const laneKey = (lane: Lane): string =>
  lane.agentId === null ? lane.taskId : `${lane.taskId}:${lane.agentId}`;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function failureFromThrown(error: unknown): RunFailureView | undefined {
  if (typeof error !== "object" || error === null || !("code" in error))
    return undefined;
  const code = error.code;
  if (typeof code !== "string") return undefined;
  if (code === "ENOENT")
    return {
      code: "configuration_missing",
      attempt: 1,
      retryable: false,
      providerMessage: messageOf(error),
    };
  if (code === "EACCES" || code === "EPERM")
    return {
      code: "permission",
      attempt: 1,
      retryable: false,
      providerMessage: messageOf(error),
    };
  return undefined;
}

/**
 * Where a run works, in the words it is told. A run on another machine than the project's has no
 * project directory there: it is told where it starts and nothing it cannot know (its system prompt
 * says whose machine the context is). The words are the `jj` kernel's (`./jj/prompts.ts`).
 */
const workingIn = (
  cwd: string,
  branch: string | null,
  elsewhere: boolean,
  state?: JjPromptState | undefined,
): string => jjWorkingIn(cwd, branch, elsewhere, state);

/**
 * What the delivery block says besides the change itself: eta's own rule for everything that is
 * not code (an artifact, a short answer, the summary's link). The `jj` kernel's words are about the
 * change; these are the platform's, and they hold in every workspace.
 */
const ARTIFACT_DELIVERY = [
  "- Anything else (research, an investigation, a design, a document, a review): publish it as an artifact on the task with publish_artifact. Files the user needs go into the artifact, or to the user with send_file when you have it. What you wrote only to build the artifact is not part of the work: do not commit it, and remove it once it is published.",
  "- A short answer or a decision: the summary itself is the delivery.",
  "- The summary names the change id or the artifact it delivered, says what to check, and states inline any decision the user has to make. finish_task with blocked needs none of this: say what you need from the user.",
].join("\n");

/**
 * How the executor puts its result where the user can see it, by whether the change is sealed
 * yet: `jj commit` on a first delivery, `jj squash` on a rework (`./jj/prompts.ts`).
 */
const delivering = (
  branch: string | null,
  elsewhere: boolean,
  again: boolean,
  state?: JjPromptState | undefined,
  projectConfig?: JjProjectConfig | undefined,
): string =>
  elsewhere
    ? // A run with no project directory on its machine delivers an artifact and nothing else, and
      // the kernel's block already says so.
      jjDelivering(branch, elsewhere, again, state, projectConfig)
    : `${jjDelivering(branch, elsewhere, again, state, projectConfig)}\n${ARTIFACT_DELIVERY}`;

/**
 * What `finish_task` adds to its result when the workspace still holds work the user cannot see.
 * The task is already in review by then; this says what to fix before the turn ends.
 */
export function undeliveredNote(
  found: Undelivered,
  path: string,
): string | undefined {
  return jjUndeliveredNote(found, path);
}

/** Shared verification & reporting invariants for executor initial and carry-on prompts. */
const REPORTING_INVARIANTS = [
  "- Verify each acceptance item using a concrete method and report PASS, ISSUES, or BLOCKED with observed evidence; explicitly mark anything unverified as a GAP (a GAP never counts as PASS).",
  "- When finding defects, reviewing, or checking, list every provable issue in one pass rather than stopping at the first one.",
  "- Keep finish_task summaries concise and structured (no raw command or log dumps; put long evidence in publish_artifact), and do not retry the same failing path indefinitely—after one failed retry, record the exact blocker or GAP and report it.",
].join("\n");

export interface TaskRunFinishedNotice {
  run: RunRecord;
  task: TaskRecord | undefined;
}

export class TaskRunner implements TaskRuns {
  readonly #deps: TaskRunnerDeps;
  readonly #live = new Map<string, Live>();
  /** Comments waiting for the next run of a lane to read, oldest first, by `laneKey`. */
  readonly #waiting = new Map<string, { lane: Lane; texts: Said[] }>();
  readonly #work = new Set<Promise<void>>();
  readonly #runFinishedListeners = new Set<
    (notice: TaskRunFinishedNotice) => void
  >();
  /** Who is told when what a task's parked run waits on changes (`onPending`). */
  readonly #pendingListeners = new Set<(taskId: string) => void>();
  #attached = false;
  #closing = false;
  /** `pump` is going; a call from inside it (a run ended, a task was blocked) asks for one more pass. */
  #pumping = false;
  #again = false;

  constructor(deps: TaskRunnerDeps) {
    this.#deps = deps;
    deps.board.attach(this);
  }

  /** Be told after a task run finishes in storage, until the returned function is called. */
  onRunFinished(listener: (notice: TaskRunFinishedNotice) => void): () => void {
    this.#runFinishedListeners.add(listener);
    return () => this.#runFinishedListeners.delete(listener);
  }

  /**
   * The work the task's live run has its runtime run in the background, turn or no turn (a parked
   * run waits on it, `#background`). Undefined while no run of the task has any. It is the run's
   * state, not the task's: the board shows it beside the status, not instead of it.
   */
  pendingOf(taskId: string): RunPendingView | undefined {
    for (const [runId, live] of this.#live) {
      if (this.#deps.runs.get(runId)?.taskId !== taskId) continue;
      const pending = live.handle?.pending?.();
      if (pending !== undefined && pending.background > 0)
        return {
          runId,
          background: pending.background,
          tasks: pending.tasks.map((task) => ({ ...task })),
        };
    }
    return undefined;
  }

  /** Be told when `pendingOf` of a task may have changed, until the returned call. */
  onPending(listener: (taskId: string) => void): () => void {
    this.#pendingListeners.add(listener);
    return () => this.#pendingListeners.delete(listener);
  }

  #pendingChanged(runId: string): void {
    const taskId = this.#deps.runs.get(runId)?.taskId;
    if (taskId === undefined) return;
    for (const listener of this.#pendingListeners) listener(taskId);
  }

  /** The active external wait (`wait_external`) this task is parked on, if any. */
  activeWatchOf(taskId: string): TaskWatchSummaryView | undefined {
    const watch = this.#deps.watches?.store.activeOf(taskId);
    return watch === undefined ? undefined : watchSummaryOf(watch);
  }

  /** The active (or latest) external wait detail for this task, if any. */
  watchDetailOf(taskId: string): TaskWatchDetailView | undefined {
    const watch = this.#deps.watches?.store.lastOf(taskId);
    return watch === undefined ? undefined : watchDetailOf(watch);
  }

  /** Structured pull request deliverables from the task's latest `github_pr` watch probe. */
  pullRequestsOf(
    taskId: string,
    workspaceBranch?: string | null,
  ): TaskPullRequestView[] {
    const watch = this.#deps.watches?.store.lastOf(taskId);
    if (watch === undefined) return [];
    const effectiveBranch =
      workspaceBranch === undefined
        ? this.#deps.tasks.get(taskId)?.worktreeBranch
        : workspaceBranch;
    const pr = pullRequestFromWatch(watch, effectiveBranch);
    return pr ? [pr] : [];
  }

  /** Compact pull request badge for `BoardTaskView` from the task's latest `github_pr` probe. */
  pullRequestBadgeOf(taskId: string): TaskPullRequestBadge | undefined {
    const [pr] = this.pullRequestsOf(taskId);
    if (!pr) return undefined;
    return {
      repo: pr.repo,
      number: pr.number,
      state: pr.state,
      checks: pullRequestCheckStatus(pr.checksSummary),
    };
  }

  /** Be told whenever a task's external wait is created, updated, or finished. */
  onWatch(listener: (taskId: string) => void): () => void {
    return (
      this.#deps.watches?.store.onChange((watch) => {
        if (watch.ownerKind === "task" && watch.taskId !== null)
          listener(watch.taskId);
      }) ?? (() => undefined)
    );
  }

  /** Cancel the task's active external wait and wake the executor in its session. */
  cancelWatch(taskId: string): BoardTaskDetail {
    const task = this.#task(taskId);
    const ended = this.#cancelWatch(task.id, "Cancelled by the user.");
    if (ended === undefined)
      throw new Error("this task has no active external wait");
    const willWake =
      workable(task.status) && !this.#deps.board.isParent(task.id);
    this.#deps.board.watchEvent(
      task.id,
      {
        event: "cancelled",
        summary: ended.summary,
        state: ended.currentState,
        mode: ended.mode,
        wokeExecutor: willWake,
      },
      ended.runId ?? undefined,
    );
    if (willWake) {
      const text = wakeMessageOf(task, ended, "cancelled");
      this.#hand({ taskId: task.id, agentId: null }, { text }, true);
    }
    return this.#deps.board.detail(task.id)!;
  }

  /** Begin taking runs: the queue is looked at now, and every time something changes. */
  attach(): void {
    this.#attached = true;
    this.#closing = false;
    this.pump();
  }

  /**
   * Stop starting runs and let the ones under way go: their sessions are told to stop, and they
   * end as failures that say the server restarted. Resolves when nothing of this runner is going.
   */
  async detach(): Promise<void> {
    this.#closing = true;
    this.#attached = false;
    for (const live of this.#live.values()) {
      live.stopped = "closing";
      live.parkedAtClose = live.parked !== undefined;
      live.handle?.abort();
      live.parked?.abort();
    }
    await Promise.allSettled([...this.#work]);
  }

  /** Runs the last process left going cannot be going: they end, failed. Before anything starts. */
  recover(): void {
    for (const run of this.#deps.runs.recover(RUN_RESTART_TEXT)) {
      this.#deps.board.runEvent(run.taskId, {
        kind: "run_failed",
        runId: run.id,
        body: RUN_RESTART_TEXT,
        actor: this.#actorOf(run),
      });
      this.#failed(run);
    }
  }

  /* ---------------------------------------------------------------- asking for runs */

  /** The task's first run (it was made in todo, confirmed, or unblocked by its dependencies). */
  start(taskId: string): void {
    if (!this.#attached) return;
    // A task with subtasks does not run itself: that is the design, not something to warn about.
    if (this.#deps.board.isParent(taskId)) return;
    try {
      this.#queue(taskId);
    } catch (error) {
      // A task that cannot run (no executor, no project) stays a note on the board.
      this.#deps.warn(
        `[eta] task ${taskId} was not queued: ${messageOf(error)}`,
      );
    }
  }

  /**
   * The executor's work, asked for outright (`start` on a move): a run of it that is going or
   * queued is left alone; else it carries on in the task's session when it ran before, or starts.
   * A task that cannot run says why.
   */
  proceed(taskId: string): void {
    const task = this.#task(taskId);
    if (this.#openIn({ taskId: task.id, agentId: null }).length > 0) return;
    const ran = this.#deps.runs.lastSessionOf(task.id) !== undefined;
    this.#queue(task.id, ran ? { continues: true } : {});
  }

  state(taskId: string): TaskRunState {
    const open = this.#deps.runs.openOf(taskId);
    return {
      going: open.some(
        (run) => run.status === "starting" || run.status === "running",
      ),
      queued: open.some((run) => run.status === "queued"),
      background: open.some(
        (run) => this.#live.get(run.id)?.parked !== undefined,
      ),
      waiting:
        (this.#waiting.get(laneKey({ taskId, agentId: null }))?.texts.length ??
          0) > 0,
    };
  }

  /**
   * A new run of a task, in a session of its own that remembers nothing. Refused while the task has
   * a run that has not ended. What was said on the task and never got read still goes: a rerun
   * forgets what the executor did, not what was asked of it.
   */
  rerun(taskId: string): { task: BoardTaskDetail; run: RunRecord } {
    const task = this.#task(taskId);
    if (this.#openIn({ taskId: task.id, agentId: null }).length > 0)
      throw new Error("this task already has a run that has not ended");
    // A rerun starts over: what the last run was waiting on is not this one's.
    this.#cancelWatch(task.id, "The task was rerun.");
    const run = this.#queue(task.id);
    return {
      task: this.#deps.board.detail(task.id)!,
      run: { ...run, workingAgentId: workingAgentOf(task, run) },
    };
  }

  /** Stop a run: one that waits never starts, one that works is told to stop and ends `interrupted`. */
  interrupt(taskId: string, runId: string): BoardTaskDetail {
    const task = this.#task(taskId);
    const run = this.#deps.runs.get(runId);
    if (run === undefined || run.taskId !== task.id)
      throw new Error(`no such run: ${runId}`);
    if (
      run.status !== "queued" &&
      run.status !== "starting" &&
      run.status !== "running"
    )
      throw new Error("this run has already ended");
    this.#stop(run, "Stopped by the user.");
    return this.#deps.board.detail(task.id)!;
  }

  /** The task is done or cancelled: its runs stop, and so does anything waiting to wake one. */
  stop(taskId: string, why: string): void {
    this.#forget(taskId);
    for (const run of this.#deps.runs.openOf(taskId)) this.#stop(run, why);
    // A parent made done by its subtasks while its executor waits for exactly that: the wait is
    // met, and wakes it, rather than ending with the task.
    if (this.#subtasksMet(taskId)) return;
    this.#cancelWatch(taskId, why);
  }

  /**
   * The task's active watch is a `subtasks_done` one whose condition holds now: it ends `woken`, and
   * the executor is woken (`wakeFromWatch`). Returns whether it did.
   */
  #subtasksMet(taskId: string): boolean {
    const watches = this.#deps.watches;
    const events = watches?.events;
    if (watches === undefined || events === undefined) return false;
    const watch = watches.store.activeOf(taskId);
    if (watch === undefined || watch.mode !== "event") return false;
    if (this.#deps.tasks.get(taskId)?.status === "cancelled") return false;
    let spec: EventWatch;
    try {
      spec = eventWatchOf(watch.spec);
    } catch {
      return false;
    }
    if (spec.condition.kind !== "subtasks_done") return false;
    const check = checkEventWatch(spec, watch, events);
    if (check.kind !== "checked" || !check.holds) return false;
    const done = watches.store.finish(
      watch.id,
      "woken",
      metPatch(watch, check, watches.now?.() ?? Date.now()),
    );
    if (done === undefined) return false;
    watches.poke();
    this.wakeFromWatch({ watch: done, end: "woken" });
    return true;
  }

  /**
   * An agent is being deleted: fail all open runs belonging to it (either as a mentioned lane or as
   * the task executor) and clear any parked comments waiting to wake it.
   */
  stopAgent(agentId: string, reason: string): void {
    for (const [key, { lane }] of this.#waiting) {
      if (lane.agentId === agentId) {
        this.#waiting.delete(key);
        continue;
      }
      if (lane.agentId === null) {
        const task = this.#deps.tasks.get(lane.taskId);
        if (task !== undefined && this.#executorOf(task) === agentId)
          this.#waiting.delete(key);
      }
    }
    const open = this.#deps.runs.openOfAgent(agentId);
    for (const run of open) this.#failOpen(run, reason);
    if (open.length > 0) this.pump();
  }

  /**
   * A machine is being removed: fail all open runs targeting it or belonging to any pinned agent
   * deleted with it, and clear any parked comments targeting that machine or those agents.
   */
  stopForMachine(
    machineId: string,
    agentIds: readonly string[],
    reason: string,
  ): void {
    const goneAgents = new Set(agentIds);
    for (const [key, { lane }] of this.#waiting) {
      if (lane.agentId !== null && goneAgents.has(lane.agentId)) {
        this.#waiting.delete(key);
        continue;
      }
      const task = this.#deps.tasks.get(lane.taskId);
      if (task === undefined) {
        this.#waiting.delete(key);
        continue;
      }
      const project =
        task.projectId === null
          ? undefined
          : this.#deps.projects.get(task.projectId);
      if (project?.machineId === machineId) {
        this.#waiting.delete(key);
        continue;
      }
      if (lane.agentId === null) {
        const executor = this.#executorOf(task);
        if (executor !== null && goneAgents.has(executor))
          this.#waiting.delete(key);
      }
    }
    const open = this.#deps.runs.openForMachineOrAgents(machineId, agentIds);
    for (const run of open) this.#failOpen(run, reason);
    if (open.length > 0) this.pump();
  }

  /**
   * The task is finished, archived or deleted: take its worktree away if it is clean. A run still
   * winding down is waited for (a minute at most); a failure is only logged, since the files are
   * only tidied, never needed.
   */
  release(
    task: {
      id: string;
      projectId: string | null;
      worktreePath: string | null;
    },
    attempt = 0,
  ): void {
    if (task.worktreePath === null || task.projectId === null) return;
    if (this.active(task.id) && attempt < 12) {
      setTimeout(() => this.release(task, attempt + 1), 5000).unref();
      return;
    }
    const project = this.#deps.projects.get(task.projectId);
    const machine =
      project === undefined
        ? undefined
        : this.#deps.machines.get(project.machineId);
    if (project === undefined || machine === undefined) return;
    removeWorktree(this.#deps.transport(machine), {
      projectPath: project.path,
      path: task.worktreePath,
      machineId: machine.id,
      taskId: task.id,
      jjStore: this.#deps.jjStore,
    }).catch((error: unknown) => {
      console.warn(
        `[eta] could not remove a task's worktree: ${messageOf(error)}`,
      );
    });
  }

  withdraw(taskId: string, which: "start" | "executor" = "start"): void {
    for (const run of this.#deps.runs.openOf(taskId))
      if (
        run.status === "queued" &&
        run.agentId === null &&
        (which === "executor" || run.waitsForDeps)
      )
        this.#stop(run);
  }

  active(taskId: string): boolean {
    return this.#deps.runs
      .openOf(taskId)
      .some((run) => run.status === "starting" || run.status === "running");
  }

  /**
   * A comment arrived on the task, and it is read: a run that is going gets it as a user message
   * and carries on; a lane with no run going is woken by it when the comment is meant for it, and
   * the comment is what the run that wakes it is asked to work on.
   *
   * Who it wakes is the board's answer (`routeComment`): the agents it mentions, each in its own
   * lane to answer it, or else the executor. A run of the executor that is going reads it even when
   * it is not meant for it (it mentions only others, or wakes nobody), unless the executor wrote it
   * from inside that same task (`fromTaskId === undefined || fromTaskId === taskId`): nobody is
   * handed their own same-session words.
   */
  deliver(
    taskId: string,
    activity: TaskActivityView,
    route: TaskCommentRoute,
    options?: { fromTaskId?: string | null },
  ): void {
    if (activity.body === null || activity.actor.kind === "system") return;
    const task = this.#deps.tasks.get(taskId);
    if (task === undefined) return;
    const who =
      activity.actor.kind === "user"
        ? "the user"
        : (this.#deps.agents.get(activity.actor.agentId ?? "")?.name ??
          "another agent");
    const said: Said = {
      text: `A comment from ${who} on task #${task.number}:\n\n${activity.body}`,
      files: this.#deps.attachments?.carried(activity.data) ?? [],
      activityId: activity.id,
    };
    const executor = this.#executorOf(task);
    const author =
      activity.actor.kind === "agent" ? activity.actor.agentId : null;
    const sameTask =
      options?.fromTaskId === undefined || options.fromTaskId === taskId;
    let toExecutor = false;
    for (const { agentId } of route.recipients) {
      if (agentId === executor) {
        toExecutor = true;
        continue;
      }
      if (this.#deps.agents.get(agentId) === undefined) {
        this.#deps.warn(
          `[eta] task ${taskId} mentions agent ${agentId}, which is gone`,
        );
        continue;
      }
      this.#hand({ taskId, agentId }, said, true);
    }
    if (sameTask && executor !== null && executor === author) return;
    // A wait for a reply (#1285 H): a comment it waits for wakes the executor with it, whoever the
    // comment was meant for (a mentioned agent's answer too); one from another agent is left for the
    // executor to read when it wakes, and the wait goes on. The user's words always end a wait.
    const reply = this.#replyTo(task, activity);
    if (reply.kind === "woken") {
      const text = `${said.text}\n\n${wakeMessageOf(task, reply.watch, "woken", this.#heldBy(task, reply.watch, activity.id))}`;
      if (this.#deps.board.isParent(task.id))
        this.#wakeParent(task, { ...said, text });
      else this.#hand({ taskId, agentId: null }, { ...said, text }, true);
      return;
    }
    const wakesExecutor = toExecutor && reply.kind !== "held";
    // A comment for the executor while it waits on something outside: the wait is over, and the
    // comment wakes it with what the wait had seen, for it to decide what comes next.
    const cancelled = wakesExecutor
      ? this.#cancelWatch(task.id, "A comment ended the wait.")
      : undefined;
    this.#hand(
      { taskId, agentId: null },
      cancelled === undefined
        ? said
        : {
            ...said,
            text: `${said.text}\n\n${wakeMessageOf(task, cancelled, "cancelled")}`,
          },
      wakesExecutor,
    );
  }

  /* ---------------------------------------------------------------- external waits */

  /**
   * A comment on a task that waits for a reply: `woken` when it is the reply (the watch ended
   * `woken` here, and the board says so), `held` when the wait is for someone else's and this is
   * not the user's, `none` when the task waits for no reply on itself or lost the race to end it.
   */
  #replyTo(
    task: TaskRecord,
    activity: TaskActivityView,
  ):
    | { kind: "none" }
    | { kind: "held" }
    | { kind: "woken"; watch: WatchRecord } {
    const none = { kind: "none" } as const;
    const watches = this.#deps.watches;
    if (watches === undefined) return none;
    const watch = watches.store.activeOf(task.id);
    if (watch === undefined || watch.mode !== "event") return none;
    let condition: EventWatch["condition"];
    try {
      condition = eventWatchOf(watch.spec).condition;
    } catch {
      return none;
    }
    if (condition.kind !== "reply") return none;
    const reply = replyOfComment(
      activity,
      (id) => this.#deps.agents.get(id)?.name,
    );
    if (reply === undefined) return none;
    if (!replyMatches(condition, reply, this.#executorOf(task)))
      return reply.author.kind === "user" ? none : { kind: "held" };
    const done = watches.store.finish(
      watch.id,
      "woken",
      metPatch(
        watch,
        { label: `${reply.name} replied`, seen: repliesSeen([reply]) },
        watches.now?.() ?? Date.now(),
      ),
    );
    if (done === undefined) return none;
    this.#unwatch(done.id);
    watches.poke();
    this.#announceWake(task, done, "woken");
    return { kind: "woken", watch: done };
  }

  /** Whether this host keeps external waits (`wait_external` is offered). */
  waits(): boolean {
    return this.#deps.watches !== undefined;
  }

  /**
   * The task's active watch ends `cancelled`, if it has one, and a run parked on it no longer is.
   * Returns the watch as it ended (the comment that cancelled it hands that on), or undefined.
   */
  #cancelWatch(taskId: string, why: string): WatchRecord | undefined {
    const watches = this.#deps.watches;
    if (watches === undefined) return undefined;
    const ended = watches.store.cancelOf(taskId, why);
    if (ended === undefined) return undefined;
    this.#unwatch(ended.id);
    watches.poke();
    return ended;
  }

  /** A run still going that parked on `watchId` is a run like any other again. */
  #unwatch(watchId: string): void {
    for (const live of this.#live.values())
      if (live.watch === watchId) live.watch = undefined;
  }

  /**
   * `wait_external`: the executor's run waits on something outside the task (a PR's CI, a deploy).
   *
   * - A session whose runtime still runs work in the background is not waiting on the outside: it
   *   is told to end its turn, and the runtime wakes it (`#background`).
   * - The machine is checked and probed once, now, while the run can still fix it: a mistake comes
   *   back as one; a first answer that already wakes comes back as the answer.
   * - Otherwise the watch is kept and the run ends with this turn (completed, without reporting):
   *   its slot is free for the next queued run, the task stays `in_progress` (what depends on it
   *   still waits), its worktree and session stay. The host checks the watch from here on and
   *   wakes the task, in this session, when it ends (`wakeFromWatch`).
   * - Waits that only ran out of time, {@link WATCH_SELF_WAKE_LIMIT} in a row with nothing seen and
   *   nothing committed between them, block the task for the user instead of waiting again.
   */
  async park(
    runId: string,
    request: ParkRequest,
    signal?: AbortSignal,
  ): Promise<ParkOutcome> {
    const watches = this.#deps.watches;
    if (watches === undefined)
      throw new Error("this host does not keep external waits");
    const run = this.#deps.runs.get(runId);
    const live = this.#live.get(runId);
    if (run === undefined || live === undefined || run.status === "queued")
      throw new Error("this run is not going, so it has nothing to wait in");
    if (run.agentId !== null)
      throw new Error("only the task's executor waits on the outside");
    if (live.reported)
      throw new Error("this run has already finished the task");
    if (live.watch !== undefined)
      throw new Error(
        "this run is already waiting: end your turn, and you will be woken",
      );
    const summary = request.summary.trim();
    if (summary === "")
      throw new Error("say in a line what you are waiting for (summary)");
    const urlCheck = validateWatchUrl(request.url);
    if (!urlCheck.ok) throw new Error(`invalid url: ${urlCheck.message}`);
    const explicitUrl = urlCheck.url;
    const pending = live.handle?.pendingBackground?.() ?? 0;
    if (pending > 0) return { kind: "background", pending };
    const machine = live.machine;
    const task = this.#task(run.taskId);
    const now = () => watches.now?.() ?? Date.now();
    // What the watch is kept as: checked, and found not met yet, while the run can still fix it.
    let kept: Omit<
      Parameters<WatchStore["create"]>[0],
      | "taskId"
      | "runId"
      | "machineId"
      | "summary"
      | "consecutiveTimeouts"
      | "headCommit"
    >;
    let warnings: string[];
    if (isTimerWatchInput(request.watch)) {
      const at = now();
      const checked = validateTimerWatch(request.watch, {
        now: at,
        maxTimeoutMs: WATCH_MAX_TIMEOUT_MS,
        allowOnTimeout: true,
      });
      if (!checked.ok) return { kind: "event_invalid", errors: checked.errors };
      const spec = checked.watch;
      kept = {
        mode: "timer",
        handoff: spec.handoff,
        spec,
        initialState: TIMER_WAITING,
        phaseLabel: `wake at ${clock(spec.wakeAt)}`,
        lastResult: {
          data: { kind: "timer", wakeAt: spec.wakeAt, delayMs: spec.delayMs },
        },
        nextCheckAt: spec.wakeAt,
        expiresAt: spec.wakeAt,
        createdAt: at,
      };
      warnings = [];
    } else if (isEventWatchInput(request.watch)) {
      const events = watches.events;
      if (events === undefined)
        throw new Error("this host does not keep waits on eta's own events");
      const checked = validateEventWatch(request.watch, {
        taskId: task.id,
        agent: (name) => {
          const agent =
            this.#deps.agents.get(name) ??
            this.#deps.agents
              .list()
              .find(
                (candidate) =>
                  candidate.name.toLowerCase() === name.toLowerCase(),
              );
          return agent === undefined
            ? undefined
            : { id: agent.id, name: agent.name };
        },
        task: (ref) => this.#deps.board.find(ref),
        subtasks: (id) => events.subtasks(id).length,
      });
      if (!checked.ok) return { kind: "event_invalid", errors: checked.errors };
      const spec = checked.watch;
      if (
        spec.condition.kind === "reply" &&
        live.askedGroup !== undefined &&
        linkedGroup(task, this.#deps.conversations)?.id ===
          live.askedGroup.conversationId
      ) {
        spec.condition.group = {
          conversationId: live.askedGroup.conversationId,
          ...(live.askedGroup.seq === undefined
            ? {}
            : { afterSeq: live.askedGroup.seq }),
        };
        spec.condition.since ??= live.askedGroup.at;
      }
      const at = now();
      const check = checkEventWatch(
        spec,
        { taskId: task.id, createdAt: at },
        events,
      );
      if (check.kind === "gone")
        return {
          kind: "event_invalid",
          errors: [{ path: "condition", message: check.error }],
        };
      if (check.holds) {
        live.askedGroup = undefined;
        return { kind: "event_ready", check };
      }
      live.askedGroup = undefined;
      kept = {
        mode: "event",
        handoff: spec.handoff,
        spec: explicitUrl === undefined ? spec : { ...spec, url: explicitUrl },
        initialState: EVENT_WAITING,
        phaseLabel: check.label,
        lastResult: { data: check.seen },
        // Nothing polls an event watch: an event brings it due, else its expiry does.
        nextCheckAt: at + spec.timeoutMs,
        expiresAt: at + spec.timeoutMs,
      };
      warnings = [];
    } else {
      const probe = (
        spec: Parameters<WatchSchedulerProbe>[0],
        options: { signal?: AbortSignal | undefined },
      ) =>
        watches.probe(spec, machine?.id ?? run.machineId, {
          signal: options.signal ?? new AbortController().signal,
        });
      const isEsm =
        typeof request.watch === "object" &&
        request.watch !== null &&
        !Array.isArray(request.watch) &&
        (request.watch as { mode?: unknown }).mode === "esm";
      const dryRun: AnyWatchDryRun = isEsm
        ? await dryRunEsmWatch(request.watch, probe, {
            signal,
            now: watches.now?.(),
            ...(watches.board === undefined ? {} : { board: watches.board }),
          })
        : await dryRunWatch(request.watch, probe, { signal });
      if (!dryRun.ok) return { kind: "invalid", dryRun };
      if (dryRun.decision.wake) return { kind: "ready", dryRun };
      const at = now();
      const { machine: spec, decision } = dryRun;
      const specWithLink =
        explicitUrl !== undefined
          ? { ...spec, url: explicitUrl }
          : "probedLink" in dryRun &&
              dryRun.probedLink !== undefined &&
              (spec as { url?: string }).url === undefined
            ? { ...spec, probedLink: dryRun.probedLink }
            : spec;
      kept = {
        mode: spec.mode,
        handoff: spec.handoff,
        spec: specWithLink,
        initialState: decision.state,
        phaseLabel: decision.phaseLabel,
        vars: "vars" in dryRun ? dryRun.vars : {},
        history: decision.moves.map((move) => ({ ...move, at })),
        lastEffects: "effects" in dryRun ? dryRun.effects : [],
        lastResult:
          "result" in dryRun
            ? (dryRun.result as unknown as Record<string, unknown>)
            : Object.hasOwn(dryRun, "extract")
              ? fitWatchExtract(dryRun.extract)
              : null,
        nextCheckAt: at + decision.intervalMs,
        expiresAt: at + spec.timeoutMs,
      };
      warnings = dryRun.warnings;
    }
    // Re-read: the dry run took time, and the run may have been stopped or reported meanwhile.
    if (this.#live.get(runId) !== live || live.reported || live.stopped)
      throw new Error("this run ended while the watch was being checked");
    const head =
      machine === undefined ? null : await this.#head(machine, run.workspace);
    const previous = watches.store.lastOf(task.id);
    const timeouts =
      previous !== undefined &&
      previous.status === "timed_out" &&
      previous.history.length === 0 &&
      previous.headCommit === head
        ? previous.consecutiveTimeouts + 1
        : 0;
    if (timeouts >= WATCH_SELF_WAKE_LIMIT) {
      const executor: TaskActor = {
        kind: "agent",
        agentId: this.#executorOf(task),
      };
      const said = `Blocked: ${timeouts} waits in a row on "${previous!.summary}" ran out of time with nothing seen and nothing committed in between. The host stopped waiting again; the task needs the user.`;
      this.#deps.board.comment(task.id, said, executor, { deliver: false });
      if (!this.#deps.board.isParent(task.id))
        this.#deps.board.update(task.id, { status: "blocked" }, executor);
      live.reported = true;
      this.#post(task, executor, said, [], []);
      return { kind: "blocked", timeouts };
    }
    let watch: WatchRecord;
    try {
      watch = watches.store.create({
        ...kept,
        taskId: task.id,
        runId: run.id,
        machineId: machine?.id ?? run.machineId,
        summary,
        consecutiveTimeouts: timeouts,
        headCommit: head,
      });
    } catch (error) {
      if (error instanceof WatchError && error.code === "active_exists")
        throw new Error("this task is already waiting on something outside");
      throw error;
    }
    live.watch = watch.id;
    this.#deps.board.watchEvent(
      task.id,
      {
        event: "parked",
        summary,
        state: watch.currentState,
        mode: watch.mode,
        ...(watch.phaseLabel === null ? {} : { phaseLabel: watch.phaseLabel }),
        ...(watch.mode === "event"
          ? { eventSummary: eventSummaryOf(eventWatchOf(watch.spec)) }
          : {}),
        expiresAt: watch.expiresAt,
        wokeExecutor: false,
      },
      run.id,
    );
    watches.poke();
    return { kind: "parked", watch, warnings };
  }

  /**
   * A watch ended by its checks (the scheduler won the compare-and-set, so this is called once per
   * watch). The executor is woken in the task's session with what the wait found; a watch whose
   * machine says `onTimeout: "block"` blocks the task instead. A task nobody works on any more is
   * left alone.
   */
  wakeFromWatch({ watch, end }: WatchEnding): void {
    this.#unwatch(watch.id);
    const task = this.#deps.tasks.get(watch.taskId ?? watch.ownerId);
    if (task === undefined) return;
    // A spec that no longer reads wakes the task, which is the safe way to end.
    const onTimeout = onTimeoutOf(watch.spec);
    const system: TaskActor = { kind: "system", agentId: null };
    const executor: TaskActor = {
      kind: "agent",
      agentId: this.#executorOf(task),
    };
    if (end === "timed_out" && onTimeout === "block") {
      const said = `The wait on "${watch.summary}" ran out of time in "${watch.currentState}", and it was set to block the task: it needs the user.`;
      this.#deps.board.watchEvent(
        task.id,
        {
          event: "blocked",
          summary: watch.summary,
          state: watch.currentState,
          mode: watch.mode,
          ...(watch.phaseLabel === null
            ? {}
            : { phaseLabel: watch.phaseLabel }),
          wokeExecutor: false,
        },
        watch.runId ?? undefined,
      );
      if (workable(task.status) && !this.#deps.board.isParent(task.id))
        this.#deps.board.update(task.id, { status: "blocked" }, system);
      this.#post(task, executor, said, [], []);
      return;
    }
    this.#announceWake(task, watch, end);
    const text = wakeMessageOf(task, watch, end, this.#heldBy(task, watch));
    if (this.#deps.board.isParent(task.id)) {
      this.#wakeParent(task, { text });
      return;
    }
    if (!workable(task.status)) return;
    this.#hand({ taskId: task.id, agentId: null }, { text }, true);
  }

  /**
   * The comments a reply wait held back: other agents' words on the task while it waited for
   * someone else's, which woke nobody then and are read now, from the timeline (so a restart loses
   * none). `except` is the comment that ended the wait, which the wake carries already.
   */
  #heldBy(task: TaskRecord, watch: WatchRecord, except?: string): string[] {
    if (watch.mode !== "event") return [];
    let condition: EventWatch["condition"];
    try {
      condition = eventWatchOf(watch.spec).condition;
    } catch {
      return [];
    }
    if (condition.kind !== "reply") return [];
    const since = condition.since ?? watch.createdAt;
    const executor = this.#executorOf(task);
    const until = watch.finishedAt ?? Number.POSITIVE_INFINITY;
    const held: string[] = [];
    for (const entry of this.#deps.board.activity(task.id)) {
      if (
        entry.id === except ||
        entry.createdAt < since ||
        entry.createdAt > until
      )
        continue;
      const reply = replyOfComment(
        entry,
        (id) => this.#deps.agents.get(id)?.name,
      );
      if (reply === undefined || reply.author.kind === "user") continue;
      if (
        reply.author.kind === "agent" &&
        reply.author.agentId === executor &&
        !(
          executor !== null &&
          Array.isArray(reply.wakes) &&
          reply.wakes.includes(executor)
        )
      )
        continue;
      if (replyMatches(condition, reply, executor)) continue;
      held.push(`${reply.name} (${clock(reply.at)}):\n\n${reply.text}`);
    }
    return held;
  }

  /** What the board says when a wait ends and its executor is woken. */
  #announceWake(
    task: TaskRecord,
    watch: WatchRecord,
    end: WatchEnding["end"],
  ): void {
    const wokeExecutor = this.#deps.board.isParent(task.id)
      ? task.status !== "cancelled"
      : workable(task.status);
    this.#deps.board.watchEvent(
      task.id,
      end === "woken"
        ? {
            event: "woken",
            summary: watch.summary,
            state: watch.currentState,
            mode: watch.mode,
            ...(watch.phaseLabel === null
              ? {}
              : { phaseLabel: watch.phaseLabel }),
            wokeExecutor,
          }
        : end === "timed_out"
          ? {
              event: "timed_out",
              summary: watch.summary,
              state: watch.currentState,
              mode: watch.mode,
              ...(watch.phaseLabel === null
                ? {}
                : { phaseLabel: watch.phaseLabel }),
              wokeExecutor,
            }
          : {
              event: "failed",
              summary: watch.summary,
              state: watch.currentState,
              mode: watch.mode,
              failures: watch.consecutiveFailures,
              ...(watch.lastError === null ? {} : { error: watch.lastError }),
              wokeExecutor,
            },
      watch.runId ?? undefined,
    );
  }

  /**
   * A task that split itself into subtasks does not run itself, and its status is theirs (done once
   * they all are). But its executor parked on a wait (most often `subtasks_done`) and asked to be
   * woken when it ended, so it is, once, whatever that status: a run that continues its session,
   * which `#pass` lets start (`#mayRunParent`). A cancelled task is not woken.
   */
  #wakeParent(task: TaskRecord, said: Said): void {
    const lane: Lane = { taskId: task.id, agentId: null };
    if (task.status === "cancelled") return;
    if (this.#openIn(lane).length > 0) {
      this.#hand(lane, said, true);
      return;
    }
    this.#park(lane, said);
    try {
      this.#queue(task.id, { continues: true, parent: true });
    } catch (error) {
      this.#waiting.delete(laneKey(lane));
      this.#deps.warn(
        `[eta] task ${task.id} was not woken by its subtasks: ${messageOf(error)}`,
      );
    }
  }

  /**
   * Whether a queued run of a task with subtasks may start: only the executor's continuation, woken
   * by the end of its wait (the task's newest watch ended, not cancelled, before the run was
   * queued). Read from the rows, so it holds across a restart.
   */
  #mayRunParent(run: RunRecord): boolean {
    if (run.agentId !== null || run.waitsForDeps) return false;
    const last = this.#deps.watches?.store.lastOf(run.taskId);
    return (
      last !== undefined &&
      last.status !== "active" &&
      last.status !== "cancelled" &&
      last.finishedAt !== null &&
      last.finishedAt <= run.createdAt
    );
  }

  /** The change a workspace is at, or null when it is not a `jj` workspace or cannot be asked. */
  async #head(
    machine: MachineRecord,
    cwd: string | null,
  ): Promise<string | null> {
    if (cwd === null) return null;
    try {
      return await jjHead(this.#deps.transport(machine), cwd);
    } catch {
      return null;
    }
  }

  /**
   * Hand words to a lane: into its run that is going (steering the turn in flight, or with the
   * next), or — when `wake` — left for its next run, which this asks for if none is waiting.
   */
  #hand(lane: Lane, said: Said, wake: boolean): void {
    const going = this.#openIn(lane).find(
      (run) => run.status === "starting" || run.status === "running",
    );
    const live = going === undefined ? undefined : this.#live.get(going.id);
    if (going !== undefined && live !== undefined) {
      if (live.inFlight && live.handle !== undefined) {
        const handle = live.handle;
        // In order: a comment with files is ready a moment later than one without.
        live.steering = live.steering.then(async () => {
          try {
            // The turn ended while an earlier one was put in: this one goes in with the next.
            if (!live.inFlight) throw new Error("the turn ended");
            const told = await this.#told(going.taskId, [said], live);
            await handle.steer(told.text, told.images);
          } catch (error) {
            // It could not join the turn (the turn ended under it): it goes in with the next.
            this.#deps.warn(
              `[eta] could not steer run ${going.id}: ${messageOf(error)}`,
            );
            live.pending.push(said);
          }
        });
      } else {
        live.pending.push(said);
        live.parked?.abort();
      }
      return;
    }
    if (!wake) return;
    // Nobody is reading it now. Leave it with the lane and let the queue decide who reads it: the
    // run already waiting there, or one this comment has to ask for. For the executor that is a
    // continuation, not a restart: the task's session holds what it did, and the comment usually
    // reads as an answer to it. It waits its turn like any run (offline machine, a full machine)
    // and the comment waits with it. `pump` is where a parked comment turns into a run.
    this.#park(lane, said);
    this.pump();
  }

  /**
   * What a run is told of things said to it: their words, each followed by its files (where the
   * session can open them), and the images among the files when its model takes them. A comment
   * whose images it was not shown says so on the task's timeline.
   */
  async #told(
    taskId: string,
    said: readonly Said[],
    live: Live,
  ): Promise<{ text: string; images: PromptImage[] | undefined }> {
    const files = said.flatMap((item) => item.files ?? []);
    const { engine } = this.#deps;
    const handed =
      files.length === 0 ||
      engine.filesFor === undefined ||
      live.handle === undefined ||
      live.machine === undefined
        ? undefined
        : await engine.filesFor(files, live.handle, live.machine);
    if (handed?.unseen === true && live.agentId !== undefined)
      for (const item of said)
        if (
          item.activityId !== undefined &&
          (item.files ?? []).some((file) =>
            file.contentType.startsWith("image/"),
          )
        )
          this.#deps.board.imagesUnseen(taskId, item.activityId, live.agentId);
    const text = said
      .map((item) =>
        [
          item.text,
          ...(item.files ?? []).map(
            (file) =>
              handed?.lines.get(file.id) ?? `[attachment: ${file.name}]`,
          ),
        ].join("\n"),
      )
      .join("\n\n");
    const images = handed?.images ?? [];
    return { text, images: images.length > 0 ? images : undefined };
  }

  /**
   * Put a question to an agent in its lane of the task, as a mentioned agent is called in: it is
   * woken in a session of its own on the task and reads `text`.
   */
  consult(taskId: string, agentId: string, text: string): void {
    this.#hand({ taskId, agentId }, { text }, true);
  }

  /** The lane's runs that have not ended. */
  #openIn(lane: Lane): RunRecord[] {
    return this.#deps.runs
      .openOf(lane.taskId)
      .filter((run) => run.agentId === lane.agentId);
  }

  /** Everything left to read on a task, in every lane of it, goes. */
  #forget(taskId: string): void {
    for (const [key, { lane }] of this.#waiting)
      if (lane.taskId === taskId) this.#waiting.delete(key);
  }

  /**
   * Ask for a run of each task whose comments found nobody to read them. Part of `pump` because
   * that is where the answer to "should something run?" is worked out, and because there are
   * moments other than a comment that change it: a run ending, a machine coming back.
   */
  #wakeWaiting(): void {
    for (const [key, { lane, texts }] of [...this.#waiting]) {
      if (texts.length === 0) {
        this.#waiting.delete(key);
        continue;
      }
      // A run of the lane is in the queue or going: it will read what is waiting.
      if (this.#openIn(lane).length > 0) continue;
      const task = this.#deps.tasks.get(lane.taskId);
      // A mentioned agent answers whatever the task's status; the executor works only a workable one.
      if (
        task === undefined ||
        (lane.agentId === null && !workable(task.status))
      ) {
        this.#waiting.delete(key);
        continue;
      }
      try {
        // The words stay parked for that run to be told, so a wake that got as far as queueing has
        // its answer in the table and survives a restart; only a refusal empties the park.
        this.#queue(lane.taskId, { continues: true, agentId: lane.agentId });
      } catch (error) {
        this.#waiting.delete(key);
        this.#deps.warn(
          `[eta] task ${lane.taskId} was not woken by a comment: ${messageOf(error)}`,
        );
      }
    }
  }

  /** Leave a comment for the next run of the lane to be told. */
  #park(lane: Lane, said: Said): void {
    this.#parkAll(lane, [said]);
  }

  /** Leave several, in order, for the next run of the lane to be told. Nothing to tell is nothing to leave. */
  #parkAll(lane: Lane, texts: Said[]): void {
    if (texts.length === 0) return;
    const key = laneKey(lane);
    const waiting = [...(this.#waiting.get(key)?.texts ?? []), ...texts];
    this.#waiting.set(key, { lane, texts: waiting.slice(-PARK_LIMIT) });
  }

  /** The comments a run takes over as it starts. */
  #unpark(lane: Lane): Said[] {
    const key = laneKey(lane);
    const waiting = this.#waiting.get(key);
    this.#waiting.delete(key);
    return waiting?.texts ?? [];
  }

  /* ---------------------------------------------------------------- the executor's tools */

  /** The run a session works in, when it works in one. */
  runOf(runId: string): RunRecord | undefined {
    return this.#deps.runs.get(runId);
  }

  /**
   * The run of this task that is going now, which is what a session's tools speak for. A session is
   * the task's and outlives a run, so the tools of a session that was opened by an earlier run are
   * asked again each time, and answer with the run that is reading them.
   */
  workingRunOf(
    taskId: string,
    agentId: string | null = null,
  ): RunRecord | undefined {
    const open = this.#openIn({ taskId, agentId }).filter(
      (run) => run.status === "starting" || run.status === "running",
    );
    const liveOpen = open.find((run) => this.#live.has(run.id));
    if (liveOpen !== undefined) return liveOpen;
    for (const runId of this.#live.keys()) {
      const run = this.#deps.runs.get(runId);
      if (
        run !== undefined &&
        run.taskId === taskId &&
        run.agentId === agentId &&
        run.status !== "queued"
      )
        return run;
    }
    return open[0];
  }

  /**
   * A mentioned agent answers in the thread. The answer is a comment in its name, routed as any
   * comment is (`routeComment`): without @ it goes to the executor, with @ to the agents it names,
   * and with `wake: false` it wakes nobody. Returns whom it went to.
   */
  answer(
    taskId: string,
    agentId: string,
    body: string,
    options: { mentions?: readonly string[]; wake?: boolean } = {},
  ): TaskCommentRoute {
    const run = this.workingRunOf(taskId, agentId);
    const live = run === undefined ? undefined : this.#live.get(run.id);
    if (run === undefined || live === undefined)
      throw new Error(
        "you are not answering on this task now, so there is nothing to answer",
      );
    const task = this.#task(taskId);
    const { route } = this.#deps.board.comment(
      task.id,
      body,
      { kind: "agent", agentId },
      { mentions: options.mentions, wake: options.wake, fromTaskId: task.id },
    );
    live.reported = true;
    return route ?? { reason: "none", recipients: [] };
  }

  /** Mark a mentioned/consulted agent's active run as having already posted its outcome. */
  markReported(taskId: string, agentId: string): void {
    const run = this.workingRunOf(taskId, agentId);
    const live = run === undefined ? undefined : this.#live.get(run.id);
    if (live !== undefined) live.reported = true;
  }

  /**
   * The executor says it is done (or stuck). The summary becomes a comment, the task moves to
   * review, and the same words are posted in the conversation the task came from, as the agent.
   * Returns what to tell the model, or throws what it should hear as an error. `report` is what the
   * tool calls: it settles the workspace before the task moves.
   */
  submit(runId: string, submission: Submission): string {
    return this.#submitChecked(
      this.#checkSubmission(runId, submission),
      submission,
    );
  }

  /**
   * `finish_task` as the tool runs it: the workspace is settled first, so the change the task
   * produced is on record before the task moves — the move to review is what starts the tasks
   * waiting for it, and a task's workspace is cut from the change its dependency reported.
   *
   * Everything `submit` refuses is refused before the workspace is touched, so a `finish_task`
   * with no summary or a name that is not the group's still writes nothing at all. A workspace
   * that cannot be delivered as it stands (stale, divergent, conflicted, unsealed work in `@`,
   * `.eta/` mixed into a sealed change, or a rework that moved the head to a new change id)
   * refuses the whole report with the instructions to fix it: no comment, no status change, no
   * record write and no downstream wake happen. A `blocked` report settles nothing and passes.
   */
  async report(runId: string, submission: Submission): Promise<string> {
    // Everything `submit` refuses, refused before the workspace is touched: a call that is going
    // to be turned away settles nothing.
    this.#checkSubmission(runId, submission);
    // Only a report of finished work settles: a `blocked` run leaves its workspace alone.
    const note =
      submission.status === "in_review"
        ? await this.undelivered(runId)
        : undefined;
    // Checked again, because settling is a wait: what was true before it may not be now.
    const said = this.#submitChecked(
      this.#checkSubmission(runId, submission),
      submission,
    );
    return note === undefined ? said : `${said}\n\n${note}`;
  }

  /** Everything that can refuse a `finish_task`, before anything is written. */
  #checkSubmission(runId: string, submission: Submission): CheckedSubmission {
    const run = this.#deps.runs.get(runId);
    const live = this.#live.get(runId);
    if (run === undefined || live === undefined || run.status === "queued")
      throw new Error("this run is not going, so there is nothing to finish");
    if (live.reported)
      throw new Error("this run has already finished the task");
    const task = this.#task(run.taskId);
    const executor: TaskActor = {
      kind: "agent",
      agentId: this.#executorOf(task),
    };
    const summary = submission.summary.trim();
    if (summary === "") throw new Error("finish_task needs a summary");
    // Checked before anything is written: a name that is not the group's refuses the whole call.
    const notify = this.#notifyOf(task, submission.notify ?? []);
    return { run, live, task, executor, summary, notify };
  }

  /** A checked `finish_task` said and written: the comment, the status, and the words posted. */
  #submitChecked(
    { run, live, task, executor, summary, notify }: CheckedSubmission,
    submission: Submission,
  ): string {
    // Reporting is the end of waiting: what the run parked on is not waited for any more.
    if (live.watch !== undefined)
      this.#cancelWatch(task.id, "The task was reported.");
    // The comment is the executor's own words: the run that wrote it does not read it back.
    this.#deps.board.comment(task.id, summary, executor, { deliver: false });
    // A task the executor split into subtasks takes its status from them, not from this run.
    const split = this.#deps.board.isParent(task.id);
    if (!split)
      this.#deps.board.update(task.id, { status: submission.status }, executor);
    live.reported = true;
    // A mentioned agent's run answers in the thread; only the executor's run reports a result,
    // and only a result wakes the maker.
    const maker =
      run.agentId === null && !split ? this.#makerToWake(task) : undefined;
    const posted = this.#post(
      task,
      executor,
      summary,
      this.#runArtifacts(task.id, run, executor),
      [...(maker === undefined ? [] : [maker]), ...notify],
    );
    if (run.agentId === null && !split)
      this.#deps.reported?.(task, run.id, summary);
    const said = split
      ? `Your summary is posted. Task #${task.number} has subtasks, so its status comes from them: it is [${this.#task(task.id).status}].`
      : `Task #${task.number} is now [${submission.status}] and your summary is posted.`;
    return `${said}${posted}`;
  }

  /**
   * Ask the task's linked group a question mid-task (`ask_group`): quotes the task number,
   * @-mentions only current members of that group (including the executor's group session when
   * named), wakes them there within the task's group wake budget, and remembers the question so a
   * following `wait_external` (`reply`) wakes on a reply in the group or a comment on the task.
   * Refused when unlinked.
   */
  askGroup(
    runId: string,
    request: { question: string; mention?: readonly string[] | undefined },
  ): string {
    const run = this.#deps.runs.get(runId);
    const live = this.#live.get(runId);
    if (run === undefined || live === undefined || run.status === "queued")
      throw new Error("this run is not going, so it cannot ask the group");
    if (run.agentId !== null)
      throw new Error("only the task's executor can ask the group");
    if (live.reported)
      throw new Error("this run has already finished the task");
    const question = request.question.trim();
    if (question === "") throw new Error("ask_group needs a question");
    const task = this.#task(run.taskId);
    const executorId = this.#executorOf(task);
    if (executorId === null)
      throw new Error("this task has no executor to speak for it");
    const group = linkedGroup(task, this.#deps.conversations);
    if (group === undefined)
      throw new Error("this task is not linked to a group");
    const named = this.#groupMembersNamed(task, group, request.mention ?? []);
    const posted = this.#postToGroup({
      task,
      conversationId: group.id,
      executorId,
      body: question,
      wake: named,
      event: "task_question",
    });
    if (posted.createdAt !== undefined)
      live.askedGroup = {
        conversationId: group.id,
        at: posted.createdAt,
        ...(posted.seq === undefined ? {} : { seq: posted.seq }),
      };
    return `Posted your question to "${group.name}".${posted.note} You can keep working, or call wait_external with { mode: "event", condition: { kind: "reply" }, ... } to park and wake when someone replies in the group or on the task.`;
  }

  /** The members `finish_task`'s `notify` names, checked against the task's linked group. */
  #notifyOf(task: TaskRecord, names: readonly string[]): string[] {
    const group = linkedGroup(task, this.#deps.conversations);
    return this.#groupMembersNamed(task, group, names);
  }

  #groupMembersNamed(
    _task: TaskRecord,
    group: ReturnType<typeof linkedGroup>,
    names: readonly string[],
  ): string[] {
    const members =
      group === undefined
        ? []
        : this.#deps.conversations.participants(group.id).flatMap((member) => {
            const agent = this.#deps.agents.get(member.agentId);
            return agent === undefined
              ? []
              : [
                  {
                    id: agent.id,
                    name: agent.name,
                    systemRole: agent.systemRole,
                  },
                ];
          });
    return groupMembersNamed(names, group, members);
  }

  /**
   * Settles the `jj` workspace of a task whose executor reports it done, and says what of it the user
   * cannot see yet: unsealed work in `@`, or changes no remote has when the project requires a push.
   *
   * This is also the write of the task's head (`eta_jj_task.head_change_id`), which is what a task
   * waiting for this one is cut from, so `report` runs it before the status moves. A workspace
   * that cannot be delivered as it stands throws (`JjWorkspaceError` or `JjSettlementRefused`),
   * which refuses the report before anything is written; only what is still soft (changes no
   * remote has) comes back as a note for `finish_task` to add to what it says. A task in local
   * mode, a run on another machine than the project's, a task no `jj` workspace is recorded for,
   * and a failure to ask all give nothing.
   */
  async undelivered(runId: string): Promise<string | undefined> {
    try {
      const run = this.#deps.runs.get(runId);
      if (run === undefined) return undefined;
      const task = this.#task(run.taskId);
      if (
        task.workspaceMode !== "worktree" ||
        task.worktreePath === null ||
        task.projectId === null
      )
        return undefined;
      const project = this.#deps.projects.get(task.projectId);
      if (project === undefined || run.machineId !== project.machineId)
        return undefined;
      const machine = this.#deps.machines.get(project.machineId);
      if (machine === undefined) return undefined;
      const jjStore = this.#deps.jjStore;
      if (jjStore === undefined || jjStore.getTask(task.id) === undefined)
        return undefined;
      const settled = await settleJjTaskOnReview({
        transport: this.#deps.transport(machine),
        jjStore,
        taskId: task.id,
        downstream: this.#jjDownstreamOf(task.id),
        projectConfig: jjStore.getProjectConfig(project.id, project.path),
        notifyDownstream: (news) => {
          // Not a wake: it lands on the other task's timeline, which is what tells a running
          // executor, or a reviewer, what moved under the work while it was there.
          this.#deps.board.comment(
            news.taskId,
            news.note,
            { kind: "system", agentId: null },
            { wake: false },
          );
        },
      });
      const leftStale =
        settled.stale.length === 0
          ? undefined
          : `Related work left alone: ${settled.stale
              .map(
                (news) =>
                  `#${news.taskNumber ?? news.taskId} is running on a change this task moved`,
              )
              .join(
                ", ",
              )}. It was told without being woken; do not repair its workspace from here.`;
      return (
        [settled.note, leftStale]
          .filter((part): part is string => part !== undefined)
          .join("\n\n") || undefined
      );
    } catch (error) {
      // A workspace that cannot be delivered as it stands is refused, with the instructions that
      // let the executor fix it: the report throws this before any comment, status change,
      // record write or downstream wake. Anything else that stopped the check from running gives
      // nothing, so a soft note never fails a report on its own.
      if (
        error instanceof JjWorkspaceError ||
        error instanceof JjSettlementRefused
      )
        throw error;
      return undefined;
    }
  }

  /**
   * The tasks that wait for this one, as far as their workspaces go: the ones with a `jj` workspace
   * still open, which are the ones that go stale when this task's change moves.
   */
  #jjDownstreamOf(taskId: string): JjDownstreamWorkspace[] {
    const jjStore = this.#deps.jjStore;
    if (jjStore === undefined) return [];
    return this.#deps.board
      .graph()
      .dependentsOf(taskId)
      .flatMap((edge) => {
        const state = jjStore.getTask(edge.taskId);
        const task = this.#deps.tasks.get(edge.taskId);
        if (state === undefined || task === undefined) return [];
        if (task.status === "done" || task.status === "cancelled") return [];
        return [
          {
            taskId: state.taskId,
            taskNumber: state.taskNumber,
            workspacePath: state.workspacePath,
            status: task.status,
          },
        ];
      });
  }

  /**
   * The tasks whose workspaces are built on this one's change, for the warning a rework of it is
   * given: they are the ones a rewrite would leave stale.
   */
  #jjDependentsOf(taskId: string): { number: number; status: string }[] {
    return this.#deps.board
      .graph()
      .dependentsOf(taskId)
      .flatMap((edge) => {
        const task = this.#deps.tasks.get(edge.taskId);
        // Only a task that has a workspace of its own sits on this one's change.
        if (
          task === undefined ||
          (task.status !== "in_progress" &&
            task.status !== "in_review" &&
            task.status !== "blocked")
        )
          return [];
        return [{ number: task.number, status: task.status }];
      });
  }

  /** The task's dependencies in its own project, as the parents of its workspace. */
  #jjDependenciesOf(task: TaskRecord): JjTaskDependency[] {
    const graph = this.#deps.board.graph();
    return graph.dependenciesOf(task.id).flatMap((edge) => {
      const dependency = this.#deps.tasks.get(edge.dependsOnId);
      if (dependency === undefined || dependency.projectId !== task.projectId)
        return [];
      // A task with subtasks has no change of its own: the work is its subtasks'.
      if (graph.hasChildren(dependency.id)) return [];
      return [
        {
          taskId: dependency.id,
          number: dependency.number,
          status: dependency.status,
        },
      ];
    });
  }

  /**
   * The task's `jj` workspace, in the words a prompt may use, or undefined when none is recorded
   * (a task in local mode, a task of a plain directory, a task made before `jj` was wired in).
   */
  #jjStateOf(taskId: string): JjPromptState | undefined {
    const state = this.#deps.jjStore?.getTask(taskId);
    if (state === undefined) return undefined;
    return {
      workspaceName: state.workspaceName,
      workspacePath: state.workspacePath,
      baseChangeIds: state.baseChangeIds,
      headChangeId: state.headChangeId,
    };
  }

  /** The `jj` config of the task's project, or undefined when the task has no project. */
  #jjConfigOf(task: TaskRecord): JjProjectConfig | undefined {
    const project =
      task.projectId === null
        ? undefined
        : this.#deps.projects.get(task.projectId);
    if (project === undefined || this.#deps.jjStore === undefined)
      return undefined;
    return this.#deps.jjStore.getProjectConfig(project.id, project.path);
  }

  /**
   * The artifacts published for this task during `run`, deduplicated by `artifactId` keeping the
   * latest version published in this run, in first-publish order.
   */
  #runArtifacts(
    taskId: string,
    run: RunRecord,
    executor: TaskActor,
  ): ArtifactRef[] {
    const startAt = run.startedAt ?? run.createdAt;
    const byArtifact = new Map<string, ArtifactRef>();
    for (const entry of this.#deps.board.activity(taskId)) {
      if (entry.kind !== "artifact") continue;
      if (typeof entry.data.runId === "string") {
        if (entry.data.runId !== run.id) continue;
      } else if (
        entry.createdAt < startAt ||
        entry.actor.kind !== "agent" ||
        executor.agentId === null ||
        entry.actor.agentId !== executor.agentId
      ) {
        continue;
      }
      const { artifactId, title, version } = entry.data as {
        artifactId?: unknown;
        title?: unknown;
        version?: unknown;
      };
      if (
        typeof artifactId !== "string" ||
        artifactId === "" ||
        typeof title !== "string" ||
        typeof version !== "number" ||
        !Number.isInteger(version) ||
        version < 1
      )
        continue;
      const previous = byArtifact.get(artifactId);
      if (previous === undefined || version >= previous.version)
        byArtifact.set(artifactId, {
          id: entry.id,
          artifactId,
          title,
          version,
        });
    }
    return [...byArtifact.values()];
  }

  /**
   * The result goes to the task's linked group (else where the task came from), in the executor's
   * name. In the group it @-mentions `wake`, who wake there with its history, unless the task has
   * used its group wakes since the user last wrote: then it mentions them and wakes nobody, and a
   * notice says so. Returns what to add to the executor's answer.
   */
  #post(
    task: TaskRecord,
    executor: TaskActor,
    summary: string,
    artifacts: readonly ArtifactRef[],
    wake: readonly string[],
  ): string {
    const group = linkedGroup(task, this.#deps.conversations);
    const conversationId = group?.id ?? task.originConversationId;
    if (conversationId === null || executor.agentId === null) return "";
    const named = group === undefined ? [] : [...new Set(wake)];
    return this.#postToGroup({
      task,
      conversationId,
      executorId: executor.agentId,
      body: summary,
      wake: named,
      event: "task_result",
      artifacts,
    }).note;
  }

  #postToGroup(input: {
    task: TaskRecord;
    conversationId: string;
    executorId: string;
    body: string;
    wake: readonly string[];
    event: "task_result" | "task_question";
    artifacts?: readonly ArtifactRef[] | undefined;
  }): { createdAt?: number; seq?: number; note: string } {
    const { task, conversationId, executorId, body, event } = input;
    const { agents, timeline, conversations, board } = this.#deps;
    const named = [...new Set(input.wake)];
    const names = named.map((id) => agents.get(id)?.name ?? id);
    const noun = event === "task_question" ? "question" : "result";
    const artifacts = input.artifacts ?? [];
    const currentSpent = () =>
      groupWakesSpent(
        { timeline, tasks: this.#deps.tasks },
        task.id,
        conversationId,
      );
    const emitHardStop = (limit: number): void => {
      const notice = timeline.system(
        conversationId,
        `Task #${task.number} has used its ${limit} automatic wake-ups of this group since the user last wrote here or on the task: its ${noun} is posted but woke nobody (${names.join(", ")}). The next message of the user starts a new budget.`,
        {
          event: "task_wake_budget",
          taskId: task.id,
          taskNumber: task.number,
          budget: limit,
        },
      );
      this.#deps.changed([notice.conversationId]);
    };
    const postRow = (wake: readonly string[]) =>
      this.#deps.engine.postFrom({
        conversationId,
        agentId: executorId,
        text: [
          `#${task.number} ${task.title}`,
          body,
          ...(names.length === 0
            ? []
            : [names.map((name) => `@${name}`).join(" ")]),
        ].join("\n\n"),
        mentions: named,
        wake,
        data: {
          event,
          taskId: task.id,
          ...(artifacts.length > 0 ? { artifacts } : {}),
        },
        wokeData: { taskWake: task.id },
      });

    try {
      if (named.length === 0) {
        const { message } = postRow([]);
        return { createdAt: message.createdAt, seq: message.seq, note: "" };
      }

      const spent = currentSpent();
      const budget = this.#deps.budgetCheckpoint;
      if (budget === undefined) {
        const over = spent >= GROUP_WAKE_BUDGET;
        const { message, woke } = postRow(over ? [] : named);
        if (over) {
          emitHardStop(GROUP_WAKE_BUDGET);
          return {
            createdAt: message.createdAt,
            seq: message.seq,
            note: ` It mentions ${names.join(", ")} but woke nobody: the task has used its ${GROUP_WAKE_BUDGET} automatic wake-ups of the group since the user last wrote.`,
          };
        }
        const wokeNames = woke.map((id) => agents.get(id)?.name ?? id);
        return {
          createdAt: message.createdAt,
          seq: message.seq,
          note:
            woke.length === 0
              ? ""
              : ` It woke ${wokeNames.join(", ")} in the group, who will answer there.`,
        };
      }

      const group = conversations.get(conversationId) ?? {
        id: conversationId,
        name: conversationId,
      };
      const scope = taskGroupWakeScope(
        { timeline, tasks: this.#deps.tasks },
        task,
        group,
      );
      let postedMessageId: string | undefined;
      const outcome = budget.gate({
        scope,
        spent,
        progressLog: () => [
          ...buildConversationProgressLog(
            timeline.window(conversationId, 4).messages,
            (id) => agents.get(id)?.name,
            4,
          ),
          ...buildTaskProgressLog(
            board.activity(task.id),
            (id) => agents.get(id)?.name,
            4,
          ),
        ],
        wake: {
          currentSpent,
          onResume: () => {
            if (postedMessageId === undefined) return;
            this.#deps.engine.wakePostedMessage?.({
              conversationId,
              messageId: postedMessageId,
              wake: named,
              wokeData: { taskWake: task.id },
            });
          },
          stopNoticeKey: `task_group_wake:${task.id}:${conversationId}`,
          postStopNotice: (reason, limit) => {
            const notice = timeline.system(
              conversationId,
              `Captain stopped automatic group wake-ups for Task #${task.number} after ${limit} wakes: ${reason}`,
              {
                event: "captain_wake_stop",
                scope: "task_group_wake",
                taskId: task.id,
                taskNumber: task.number,
                budget: limit,
                reason,
              },
            );
            this.#deps.changed([notice.conversationId]);
            const captainId = this.#deps.captainAgentId?.();
            board.comment(
              task.id,
              `Captain stopped automatic group wake-ups after ${limit} wakes: ${reason}`,
              captainId === undefined
                ? { kind: "system", agentId: null }
                : { kind: "agent", agentId: captainId },
              { deliver: false },
            );
          },
          onHardStop: (limit) => {
            emitHardStop(limit);
          },
        },
      });

      if (outcome.action === "allow") {
        const { message, woke } = postRow(named);
        postedMessageId = message.id;
        const wokeNames = woke.map((id) => agents.get(id)?.name ?? id);
        return {
          createdAt: message.createdAt,
          seq: message.seq,
          note:
            woke.length === 0
              ? ""
              : ` It woke ${wokeNames.join(", ")} in the group, who will answer there.`,
        };
      }

      const { message } = postRow([]);
      postedMessageId = message.id;
      if (outcome.action === "paused") {
        return {
          createdAt: message.createdAt,
          seq: message.seq,
          note: ` It mentions ${names.join(", ")}; waking them is paused at wake checkpoint (${outcome.currentLimit}/${outcome.hardCap}) pending Captain review.`,
        };
      }
      if (outcome.reason === "captain_stopped") {
        return {
          createdAt: message.createdAt,
          seq: message.seq,
          note: ` It mentions ${names.join(", ")} but woke nobody: Captain stopped automatic group wake-ups after ${outcome.currentLimit} wakes${outcome.stopReason ? ` (${outcome.stopReason})` : ""}.`,
        };
      }
      emitHardStop(outcome.currentLimit);
      return {
        createdAt: message.createdAt,
        seq: message.seq,
        note: ` It mentions ${names.join(", ")} but woke nobody: the task has used its ${outcome.currentLimit} automatic wake-ups of the group since the user last wrote.`,
      };
    } catch (error) {
      if (event === "task_question") throw error;
      // A conversation that is gone is not the run's to mourn; the summary is on the task.
      this.#deps.warn(
        `[eta] task ${task.id} could not post its result: ${messageOf(error)}`,
      );
      return { note: "" };
    }
  }

  /**
   * With `tasks.reactToResults` on, the agent that made the task is woken by its result, in the
   * linked group, to follow it up there with the group's whole history (even when it also executed
   * the task, since the task and group run in separate sessions). The user's tasks, Captain's, an
   * agent that is gone or cannot work in the task's project, and tasks with no group to come back
   * to are left as they are.
   */
  #makerToWake(task: TaskRecord): string | undefined {
    const makerId = task.createdBy.agentId;
    if (
      this.#deps.reactToResults?.() !== true ||
      makerId === null ||
      this.#deps.isCaptain?.(makerId) === true
    )
      return undefined;
    const group = linkedGroup(task, this.#deps.conversations);
    if (
      group === undefined ||
      !this.#deps.conversations
        .participants(group.id)
        .some((member) => member.agentId === makerId)
    )
      return undefined;
    const maker = this.#deps.agents.get(makerId);
    if (maker === undefined) return undefined;
    const project =
      task.projectId === null
        ? undefined
        : this.#deps.projects.get(task.projectId);
    if (
      project !== undefined &&
      externalAgentProjectError(maker, project, this.#deps.machines) !==
        undefined
    )
      return undefined;
    return makerId;
  }

  /* ---------------------------------------------------------------- the queue */

  #task(taskId: string): TaskRecord {
    const task = this.#deps.tasks.find(taskId);
    if (task === undefined) throw new Error(`no such task: ${taskId}`);
    return task;
  }

  /**
   * The agent that executes a task: the assignee when one was named (a draft can be written on
   * someone else's behalf), else the maker. A task made before assignees existed has none, so it
   * keeps its maker, as it always was.
   */
  #executorOf(task: TaskRecord): string | null {
    return executorOf(task);
  }

  /**
   * Who a run's events are by: the agent that works in the run. A mentioned agent's run is its
   * own; the executor's run is the executor's (the assignee, else the maker); a task no agent
   * executes has the system. What a failed run reads as is who ran it, so this never falls back to
   * the task's maker or its last commenter as such.
   */
  #actorOf(run: RunRecord): TaskActor | undefined {
    const task = this.#deps.tasks.get(run.taskId);
    const agentId =
      task === undefined ? run.agentId : workingAgentOf(task, run);
    return agentId === null ? undefined : { kind: "agent", agentId };
  }

  /**
   * Queue a run of a task, or say why it cannot have one. A run that continues the task carries on
   * in the session of the newest run that made one; a rerun and a task's first run open their own.
   */
  #queue(
    taskId: string,
    options: {
      continues?: boolean;
      agentId?: string | null;
      /** A task with subtasks, woken by its wait on them (`#wakeParent`). */
      parent?: boolean;
    } = {},
  ): RunRecord {
    const { runs, board, projects, agents } = this.#deps;
    const task = this.#task(taskId);
    const agentId = options.agentId ?? null;
    if (agentId !== null) {
      if (agents.get(agentId) === undefined)
        throw new Error(
          `the agent mentioned on this task (${agentId}) is not registered`,
        );
    } else {
      const executor = this.#executorOf(task);
      // A task the user made runs too, once it names its executor (`TaskBoard.make`).
      if (executor === null)
        throw new Error("this task has no executor: only an agent's task runs");
      if (board.isParent(task.id) && options.parent !== true)
        throw new Error(
          `#${task.number} has subtasks: it does not run itself, and its status comes from them. Run or comment on a subtask instead`,
        );
      if (agents.get(executor) === undefined)
        throw new Error(executorGoneText(task));
    }
    const project =
      task.projectId === null ? undefined : projects.get(task.projectId);
    if (project === undefined)
      throw new Error("this task's project is gone, so it has nowhere to run");
    const continued =
      options.continues === true
        ? runs.lastSessionOf(task.id, agentId)
        : undefined;
    // The run is on the machine of the agent that works in it — the mentioned agent, else the
    // executor (the assignee before the maker) — external runtimes use only their pinned machine,
    // while eta agents fall back to the project's machine.
    const runner = agents.get(agentId ?? this.#executorOf(task) ?? "");
    const machineId =
      runner === undefined
        ? project.machineId
        : isExternalRuntime(runner.runtime)
          ? runner.machineId
          : (this.#deps.engine.machineFor(runner, project.machineId)?.id ??
            project.machineId);
    // The executor's run that starts the work (a first run, a rerun) waits for the task's
    // dependencies; one woken by a comment carries on work that started, and a mentioned agent
    // only answers.
    const run = runs.create(
      task.id,
      machineId,
      continued?.id ?? null,
      agentId,
      agentId === null && options.continues !== true,
    );
    board.runEvent(task.id, {
      kind: "run_queued",
      runId: run.id,
      actor: this.#actorOf(run),
    });
    this.pump();
    return runs.get(run.id)!;
  }

  /**
   * Start the runs that can start. Cheap, and safe to call whenever anything may have changed,
   * from inside a pass too: such a call (a run withdrawn, a task blocked) asks for one more pass
   * after this one rather than a pass inside it.
   */
  pump(): void {
    if (!this.#attached || this.#closing) return;
    if (this.#pumping) {
      this.#again = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#again = false;
        this.#pass();
      } while (this.#again && this.#attached && !this.#closing);
    } finally {
      this.#pumping = false;
    }
  }

  /**
   * One look at the queue, oldest first. The order of the reasons is the order of the questions: is
   * the machine there, is the task's lane free, is what the task waits for resolved, is there a
   * slot. A run that waits for its dependencies takes no slot, so a later run whose are resolved
   * starts in its place.
   */
  #pass(): void {
    // A comment is such a moment: it is a request for the executor to look at the task again.
    this.#wakeWaiting();
    const { runs, machines, board } = this.#deps;
    const graph = board.graph();
    for (const run of runs.queued()) {
      const machine =
        run.machineId === null ? undefined : machines.get(run.machineId);
      if (
        run.agentId === null &&
        graph.hasChildren(run.taskId) &&
        !this.#mayRunParent(run)
      ) {
        // A task with subtasks does not run itself; this run should have been withdrawn with it
        // (its `subtask` entries say why).
        this.withdraw(run.taskId, "executor");
        continue;
      }
      const gate = run.waitsForDeps ? graph.gate(run.taskId) : undefined;
      if (gate?.state === "broken") {
        // It will never start on its own: the board blocks the task and withdraws this run.
        board.blockOnCancelled(run.taskId);
        continue;
      }
      const task = this.#deps.tasks.get(run.taskId);
      const project =
        task?.projectId == null
          ? undefined
          : this.#deps.projects.get(task.projectId);
      const runnerAgent =
        task === undefined
          ? undefined
          : this.#deps.agents.get(run.agentId ?? this.#executorOf(task) ?? "");
      const boundProblem =
        runnerAgent !== undefined && project !== undefined
          ? (externalAgentProjectError(runnerAgent, project, machines) ??
            (isExternalRuntime(runnerAgent.runtime) &&
            run.machineId !== runnerAgent.machineId
              ? `${runnerAgent.name} runs on ${runnerAgent.runtime} and may only run on its pinned machine`
              : undefined))
          : undefined;
      if (boundProblem !== undefined) {
        if (runs.start(run.id)) {
          const done = runs.finish(run.id, "failed", boundProblem);
          board.runEvent(run.taskId, {
            kind: "run_failed",
            runId: run.id,
            actor: this.#actorOf(run),
            body: boundProblem,
          });
          this.#waiting.delete(laneKey(run));
          if (done !== undefined) {
            this.#emitRunFinished(done);
            this.#failed(done);
          }
        }
        continue;
      }
      if (machine === undefined) {
        const error =
          run.machineId === null
            ? "This run has no machine to run on."
            : "The machine for this run was removed.";
        const done = runs.finish(run.id, "failed", error);
        if (done !== undefined) {
          board.runEvent(run.taskId, {
            kind: "run_failed",
            runId: run.id,
            actor: this.#actorOf(run),
            body: error,
          });
          this.#waiting.delete(laneKey(run));
          this.#emitRunFinished(done);
          this.#failed(done);
        }
        continue;
      }
      let reason: TaskQueueReason | null = null;
      if (machine.status !== "online") reason = "machine_offline";
      else if (runs.busy(run)) reason = "task_busy";
      else if (gate?.state === "waiting") reason = "waiting_deps";
      else if (runs.activeOn(machine.id) >= machine.maxActiveRuns)
        reason = "machine_full";
      if (reason !== null) {
        if (runs.setQueueReason(run.id, reason)) board.runEvent(run.taskId);
        continue;
      }
      if (!runs.start(run.id)) continue;
      board.runEvent(run.taskId);
      const work = this.#execute(runs.get(run.id)!, machine)
        .catch((error: unknown) =>
          this.#deps.warn(
            `[eta] run ${run.id} could not be settled: ${messageOf(error)}`,
          ),
        )
        .finally(() => this.#work.delete(work));
      this.#work.add(work);
    }
  }

  /**
   * Stop a run, saying why. A run withdrawn by the board has no words of its own (`why` absent):
   * the board's entry next to it says why, in the reader's language.
   */
  #stop(run: RunRecord, why?: string): void {
    const live = this.#live.get(run.id);
    if (live === undefined) {
      // It never started: it never will. Nothing is going to read what was left for it, and the
      // user asked for the task to stop, so the words stay on the timeline and the queue is clear.
      this.#waiting.delete(laneKey(run));
      const done = this.#deps.runs.finish(run.id, "interrupted", why ?? null);
      if (done !== undefined) {
        this.#deps.board.runEvent(run.taskId, {
          kind: "run_interrupted",
          runId: run.id,
          body: why,
          actor: this.#actorOf(run),
        });
        this.#emitRunFinished(done);
        this.pump();
      }
      return;
    }
    live.stopped ??= "interrupt";
    if (live.inFlight) live.handle?.abort();
    live.parked?.abort();
  }

  /**
   * Fail an open run immediately because its agent or machine is gone, aborting any live session
   * handle and recording the failure synchronously so nothing remains queued/starting/running.
   */
  #failOpen(run: RunRecord, reason: string): void {
    this.#waiting.delete(laneKey(run));
    const live = this.#live.get(run.id);
    if (live !== undefined) {
      live.stopped ??= "failed";
      live.stopError ??= reason;
      live.handle?.abort();
    }
    const done = this.#deps.runs.finish(run.id, "failed", reason);
    if (done !== undefined) {
      this.#deps.board.runEvent(run.taskId, {
        kind: "run_failed",
        runId: run.id,
        body: reason,
        actor: this.#actorOf(run),
      });
      this.#emitRunFinished(done);
      this.#failed(done);
    }
  }

  /**
   * The executor's run ended failed. An infrastructure failure (`INFRA_FAILURES`) is tried once
   * more, carrying on in the task's session; a second one in a row, or any other failure, blocks
   * the task with the failure named, for the user (one blocked already stays as it is). A mentioned
   * agent's run, and a task nobody works on any more, are left alone. Nothing else retries: a
   * failure is not worked around in silence.
   */
  #failed(run: RunRecord): void {
    if (run.status !== "failed" || run.agentId !== null) return;
    const task = this.#deps.tasks.get(run.taskId);
    if (task === undefined || !workable(task.status)) return;
    if (this.#deps.board.isParent(task.id)) return;
    const error = run.error ?? "The run failed.";
    const infra = isInfraFailure(run);
    const lane = this.#deps.runs
      .ofTask(task.id)
      .filter((other) => other.agentId === null);
    const before = lane[lane.findIndex((other) => other.id === run.id) - 1];
    const retried =
      infra &&
      before !== undefined &&
      before.status === "failed" &&
      isInfraFailure(before);
    if (infra && !retried) {
      try {
        this.#queue(task.id, { continues: true });
        return;
      } catch (queued) {
        this.#deps.warn(
          `[eta] task ${task.id} could not be tried again: ${messageOf(queued)}`,
        );
      }
    }
    // Words left for the executor would wake it on the blocked task at once; they are on the
    // timeline, and a comment from the user wakes it when they have looked.
    this.#waiting.delete(laneKey({ taskId: task.id, agentId: null }));
    this.#deps.board.blockOnRunFailure(task.id, {
      runId: run.id,
      error,
      retried,
    });
  }

  /* ---------------------------------------------------------------- a run */

  async #execute(run: RunRecord, machine: MachineRecord): Promise<void> {
    const live: Live = {
      inFlight: false,
      pending: [],
      steering: Promise.resolve(),
      read: false,
      reported: false,
      stopped: undefined,
      said: "",
    };
    this.#live.set(run.id, live);
    let ended: Ended;
    let info: RunInfo | undefined;
    try {
      const made = await this.#drive(run, machine, live);
      ended = made.ended;
      info = made.info;
    } catch (error) {
      // A link cut under the run, or a call over it that timed out: what the machine did is
      // unknown. It is the infrastructure's failure, which is tried once more (`#failed`).
      const lost =
        error instanceof LinkError &&
        (error.kind === "lost" || error.kind === "timeout");
      ended = {
        status: "failed",
        error: lost
          ? `The link to ${machine.name} failed while this run was working, so what it did there is unknown. (${error.message})`
          : messageOf(error),
        ...(lost
          ? {
              failure: {
                code: error.kind === "lost" ? "link_lost" : "dispatch_timeout",
                attempt: 1,
                retryable: true,
              },
            }
          : failureFromThrown(error)),
      };
    }
    if (live.stopped === "closing")
      ended =
        live.parkedAtClose === true
          ? { status: "completed", note: RUN_RESTART_BACKGROUND_TEXT }
          : {
              status: "failed",
              error: RUN_RESTART_TEXT,
              failure: { code: "restart", attempt: 1, retryable: true },
            };
    else if (live.stopped === "failed" && ended.status !== "completed")
      ended = {
        status: "failed",
        error: live.stopError ?? "The run failed.",
      };
    else if (live.stopped === "interrupt" && ended.status !== "completed")
      ended = {
        status: "interrupted",
        error: live.stopError ?? "Stopped by the user.",
      };
    this.#live.delete(run.id);
    live.unwatchPending?.();
    this.#pendingChanged(run.id);
    const done = this.#deps.runs.finish(
      run.id,
      ended.status,
      ended.error ?? null,
      ended.failure,
    );
    if (done !== undefined) {
      this.#deps.board.runEvent(run.taskId, {
        kind: `run_${ended.status}`,
        runId: run.id,
        actor: this.#actorOf(run),
        ...(ended.error === undefined || ended.status === "completed"
          ? ended.note === undefined
            ? {}
            : { body: ended.note }
          : { body: ended.error }),
      });
      this.#emitRunFinished(done);
    }
    // What was said on the task and this run never told to anyone. A stop is a full stop, and a run
    // that died before it was briefed is not asked again by the same comment — a task that cannot
    // start would else wake itself forever. The words are on the task's timeline either way, and a
    // comment that arrives later asks again.
    if (live.stopped === undefined && live.read)
      this.#parkAll(run, live.pending.splice(0));
    else this.#waiting.delete(laneKey(run));
    if (done !== undefined) this.#failed(done);
    this.#after(info, ended, live.said);
    // A comment left unread, a run that has now ended, a task still being worked on: that is a run.
    this.pump();
    // Parked on a watch: the slot is free, and the runtime's process need not wait with the task.
    const parkedOn = live.watch;
    if (ended.status === "completed" && parkedOn !== undefined)
      await this.#releaseParked(run, live, parkedOn);
  }

  /**
   * A run that parked on an external wait ended (D4 of #1285): let its session's runtime process
   * go (a Claude Code, a Codex, an ACP agent idle until the watch wakes the task), keeping the
   * session, whose journal and id the wake carries on in (`continues`, `openRunSession` with it
   * as `existing`). Not when the watch already ended (the wake is on its way into the same
   * session), and never while the runtime still runs tasks in the background for the agent: they
   * would die with its process, so the place refuses and the process stays.
   */
  async #releaseParked(
    run: RunRecord,
    live: Live,
    watchId: string,
  ): Promise<void> {
    const { engine } = this.#deps;
    const { handle, machine } = live;
    if (
      engine.releaseSession === undefined ||
      handle === undefined ||
      machine === undefined
    )
      return;
    if (this.#closing) return;
    if (this.#deps.watches?.store.get(watchId)?.status !== "active") return;
    let outcome: RuntimeRelease;
    try {
      outcome = await engine.releaseSession(handle.id, machine);
    } catch (error) {
      this.#deps.warn(
        `[eta] run ${run.id} parked; could not let the runtime of session ${handle.id} go: ${messageOf(error)}`,
      );
      return;
    }
    if (outcome.kind === "released")
      this.#deps.warn(
        `[eta] run ${run.id} parked: let the runtime process of session ${handle.id} go; the wake resumes it`,
      );
    else if (outcome.kind === "background")
      this.#deps.warn(
        `[eta] run ${run.id} parked: kept the runtime process of session ${handle.id}, which still runs ${outcome.pending} task(s) in the background`,
      );
    else if (outcome.kind === "kept")
      this.#deps.warn(
        `[eta] run ${run.id} parked: the runtime of session ${handle.id} kept its process (busy, or it could not resume the session)`,
      );
  }

  /** Everything between "the run may start" and "the session is quiet for good". */
  async #drive(
    run: RunRecord,
    machine: MachineRecord,
    live: Live,
  ): Promise<{ ended: Ended; info?: RunInfo | undefined }> {
    const { board, runs, tasks, agents, projects } = this.#deps;
    const task = tasks.get(run.taskId);
    if (task === undefined)
      return { ended: { status: "failed", error: "The task is gone." } };
    // The executor, or the agent this lane is: a mentioned agent answers, it does not execute.
    const mentioned = run.agentId !== null;
    const agentId = run.agentId ?? this.#executorOf(task);
    const agent = agentId === null ? undefined : agents.get(agentId);
    if (agent === undefined)
      return {
        ended: {
          status: "failed",
          error: mentioned
            ? `The agent mentioned on this task (${agentId}) is not registered.`
            : `${capitalized(executorGoneText(task))}.`,
        },
      };
    const project =
      task.projectId === null ? undefined : projects.get(task.projectId);
    if (project === undefined)
      return {
        ended: { status: "failed", error: "The task's project is gone." },
      };
    const boundProblem = externalAgentProjectError(
      agent,
      project,
      this.#deps.machines,
    );
    if (boundProblem !== undefined)
      return { ended: { status: "failed", error: boundProblem } };
    if (isExternalRuntime(agent.runtime) && machine.id !== agent.machineId)
      return {
        ended: {
          status: "failed",
          error: `${agent.name} runs on ${agent.runtime} and may only run on its pinned machine.`,
        },
      };

    // Where it works. A run on another machine than the project's (its agent is pinned there) has
    // no project directory to work in: it starts in that machine's home and is told so.
    const elsewhere = machine.id !== project.machineId;
    const awayFrom = elsewhere
      ? this.#deps.machines.get(project.machineId)
      : undefined;
    let cwd = elsewhere
      ? (machine.home ?? (machine.kind === "primary" ? homedir() : "/"))
      : project.path;
    let branch: string | null = null;
    let conflictFiles: readonly string[] = [];
    if (task.workspaceMode === "worktree" && !elsewhere) {
      // The base is worked out now: the dependencies' changes, or the one the task named.
      const { why } = board.baseFor(task);
      const candidateBranch =
        task.worktreeBranch?.trim() ||
        resolveTaskBranch({
          title: task.title,
          taskId: task.id,
          base: task.baseBranch,
        });
      // A `jj` workspace lives in the machine's own eta data: the primary knows its data
      // directory, a daemon's is `~/.eta` in the account it runs as.
      const root =
        machine.kind === "primary"
          ? this.#deps.dataDir
          : machine.home === null
            ? null
            : join(machine.home, ".eta");
      if (root === null)
        throw new Error(
          `${machine.name} has no known home directory, so the task's workspace cannot be placed on it`,
        );
      // A run that starts over (a rerun) cuts its workspace from the latest parents and drops the
      // work the last attempt left; a first run makes it. One woken by a comment keeps it as it is.
      const rerun =
        run.agentId === null &&
        run.continuesRunId === null &&
        runs.lastSessionOf(task.id) !== undefined;
      const made = await prepareWorktree(this.#deps.transport(machine), {
        projectPath: project.path,
        projectId: project.id,
        number: task.number,
        branch: candidateBranch,
        base: task.baseBranch,
        dependencies: this.#jjDependenciesOf(task),
        isRerun: rerun,
        machineId: machine.id,
        root,
        taskId: task.id,
        title: task.title,
        jjStore: this.#deps.jjStore,
      }).catch((error: unknown) => {
        if (why === undefined) throw error;
        throw new Error(
          `The worktree could not be made: ${why}. (${messageOf(error)})`,
        );
      });
      cwd = made.cwd;
      branch = made.branch;
      conflictFiles = made.conflictFiles;
      if (
        task.worktreePath !== made.path ||
        task.worktreeBranch !== made.branch
      )
        board.setWorktree(task.id, made.path, made.branch);
    }
    if (live.stopped !== undefined) return { ended: { status: "interrupted" } };

    // The session: the one this run continues, or a new one of the agent — none of what it said in
    // the conversation. A session is the task's, so a continuation is told the key the session was
    // made under, which is what the machine holding it files its journal, prompt and tools under.
    const continued =
      run.continuesRunId === null ? undefined : runs.get(run.continuesRunId);
    // The session lives on the machine it was made on; a task whose project moved does not reach
    // for one that is no longer there — it starts afresh.
    const reused =
      continued?.sessionId == null || continued.machineId !== run.machineId
        ? undefined
        : continued;
    const key =
      reused !== undefined
        ? sessionKeyOf(reused)
        : run.agentId === null
          ? taskKey(task.id)
          : mentionKey(task.id, run.agentId);
    const handle = await this.#deps.engine.openRunSession({
      key,
      existing: reused?.sessionId ?? null,
      title: `#${task.number} ${task.title}`,
      agent,
      machine,
      cwd,
      created: (sessionId) => runs.setSession(run.id, sessionId, cwd, key),
      awayFrom,
    });
    runs.setSession(run.id, handle.id, cwd, key);
    live.machine = machine;
    live.agentId = agent.id;
    // Whether there is something to carry on from: a session whose journal was lost comes back as a
    // new one, and a run with nothing above it is told the whole brief again.
    const carriesOn = reused !== undefined && handle.id === reused.sessionId;
    live.handle = handle;
    live.unwatchPending?.();
    live.unwatchPending = handle.onPending?.(() =>
      this.#pendingChanged(run.id),
    );
    if (live.stopped !== undefined) return { ended: { status: "interrupted" } };

    runs.running(run.id);
    if (!mentioned && task.status !== "in_progress" && !board.isParent(task.id))
      board.update(
        task.id,
        { status: "in_progress" },
        { kind: "system", agentId: null },
      );
    board.runEvent(task.id, {
      kind: "run_started",
      runId: run.id,
      data: { workspace: cwd },
      actor: this.#actorOf(run),
    });

    // What was said on the task: while the session was being made, and (for a run woken by a
    // comment, or queued while comments arrived) whatever waited for this run to start. From here
    // on, anything said is this run's to read or the next one's.
    const words = [...this.#unpark(run), ...live.pending.splice(0)];
    live.read = true;
    const told = mentioned
      ? // The work is in the project, whichever machine this agent answers from.
        this.#mentionedOf(
          task,
          agent.name,
          elsewhere ? project.path : cwd,
          branch,
          carriesOn,
        )
      : carriesOn === true
        ? this.#carryOnOf(task, cwd, branch, words.length > 0, elsewhere, {
            conflicts: conflictFiles,
            dependents: this.#jjDependentsOf(task.id),
          })
        : this.#promptOf(task, cwd, branch, elsewhere, {
            conflicts: conflictFiles,
            dependents: this.#jjDependentsOf(task.id),
          });
    const conversationId = task.originConversationId ?? key;
    const info: RunInfo = {
      conversationId,
      agentId: agent.id,
      replyId: run.id,
      sessionId: handle.id,
      cwd: machine.kind === "primary" ? cwd : undefined,
      told,
      trigger: {
        id: run.id,
        conversationId,
        seq: 0,
        kind: "message",
        author: "user",
        agentId: null,
        text: told,
        thinking: "",
        status: "done",
        revision: 1,
        mentions: [],
        rootMessageId: null,
        replyToId: null,
        data: {},
        createdAt: run.createdAt,
        updatedAt: run.createdAt,
      },
    };
    const extra = await this.#before(info);
    let prompt = extra === undefined ? told : `${extra}\n\n${told}`;
    let images: PromptImage[] | undefined;
    if (words.length > 0) {
      const said = await this.#told(task.id, words, live);
      prompt = `${prompt}\n\n${said.text}`;
      images = said.images;
    }

    /** A turn the runtime opened itself while the run waited on its background work. */
    let woken: RunOutcome | undefined;
    /** What a mentioned agent's run last posted as its answer, so it is not posted twice. */
    let answered = "";
    for (;;) {
      if (live.stopped !== undefined)
        return { ended: { status: "interrupted" }, info };
      let result: RunOutcome;
      if (woken !== undefined) {
        result = woken;
        woken = undefined;
      } else {
        live.inFlight = true;
        const stopActivity = this.#watchActivity(run.id, handle);
        try {
          result = await handle.run(prompt, () => !this.#closing, images);
        } finally {
          stopActivity();
          live.inFlight = false;
        }
      }
      // A steer still being put together lands in `pending` now, for the next turn.
      await live.steering;
      // Before the run can end: it ends with these counted, and its end is what tells the clients.
      if (result.usage !== undefined) {
        try {
          this.#deps.usage?.fromTranscript(run, result.usage);
        } catch (error) {
          this.#deps.warn(
            `[eta] could not count what run ${run.id} used: ${messageOf(error)}`,
          );
        }
      }
      if (result.text.trim() !== "") live.said = result.text;
      if (live.stopped !== undefined || result.status === "aborted")
        return { ended: { status: "interrupted" }, info };
      if (result.status === "failed")
        return {
          ended: {
            status: "failed",
            error:
              result.error === undefined
                ? "The run failed."
                : explainRunError(result.error),
            failure: result.failure,
          },
          info,
        };
      // Comments that came while the turn was ending go in with the next.
      if (live.pending.length > 0) {
        ({ text: prompt, images } = await this.#told(
          task.id,
          live.pending.splice(0),
          live,
        ));
        continue;
      }
      if (mentioned) {
        // An answer that never went to the thread goes there now: what it said last is it.
        if (!live.reported && live.said.trim() !== "" && live.said !== answered)
          board.comment(
            task.id,
            live.said,
            { kind: "agent", agentId: agent.id },
            { wake: false, fromTaskId: task.id },
          );
        answered = live.said;
        // Work it left running in the background brings it back to answer again, as an
        // executor's does: the runtime's own turn when it ends is this run's.
        const waited = await this.#background(run.id, handle, live);
        if (waited.kind === "turn") {
          woken = waited.outcome;
          live.reported = false;
          continue;
        }
        if (live.stopped !== undefined)
          return { ended: { status: "interrupted" }, info };
        if (live.pending.length > 0) {
          ({ text: prompt, images } = await this.#told(
            task.id,
            live.pending.splice(0),
            live,
          ));
          continue;
        }
        return { ended: { status: "completed" }, info };
      }
      if (live.reported) return { ended: { status: "completed" }, info };
      // The run parked on a watch: it ends here, and the host waits in its place.
      if (live.watch !== undefined)
        return { ended: { status: "completed" }, info };
      // The turn ended with work left running in the background (a long build): the run is not
      // over. The runtime opens a turn of its own when that work ends, and that turn is this run's.
      const waited = await this.#background(run.id, handle, live);
      if (waited.kind === "turn") {
        woken = waited.outcome;
        continue;
      }
      if (live.stopped !== undefined)
        return { ended: { status: "interrupted" }, info };
      if (live.pending.length > 0) {
        ({ text: prompt, images } = await this.#told(
          task.id,
          live.pending.splice(0),
          live,
        ));
        continue;
      }
      const current = runs.get(run.id);
      if (current?.nudged !== true) {
        runs.nudged(run.id);
        board.runEvent(task.id, {
          kind: "run_nudged",
          runId: run.id,
          actor: this.#actorOf(run),
        });
        prompt = waited.kind === "quiet" ? NUDGE_BACKGROUND : NUDGE;
        images = undefined;
        continue;
      }
      return {
        ended: {
          status: "failed",
          error: "The run ended without calling finish_task.",
        },
        info,
      };
    }
  }

  /**
   * Wait while the run's runtime still runs work in the background: until it opens its own turn
   * on that work's end, the work ends without one, the limit passes, or somebody says something
   * to the run or stops it. The runtime's turn is in flight like one of the run's own meanwhile:
   * a comment steers it and a stop aborts it.
   */
  async #background(
    runId: string,
    handle: SessionHandle,
    live: Live,
  ): Promise<Backgrounded> {
    if (handle.backgrounded === undefined) return { kind: "none" };
    const parked = new AbortController();
    live.parked = parked;
    this.#pendingChanged(runId);
    let stopActivity: (() => void) | undefined;
    try {
      return await handle.backgrounded({
        limitMs: BACKGROUND_LIMIT_MS,
        signal: parked.signal,
        following: () => {
          live.parked = undefined;
          this.#pendingChanged(runId);
          live.inFlight = true;
          stopActivity = this.#watchActivity(runId, handle);
        },
      });
    } finally {
      stopActivity?.();
      live.inFlight = false;
      if (live.parked === parked) {
        live.parked = undefined;
        this.#pendingChanged(runId);
      }
      // A steer still being put together lands in `pending` now, for the next turn.
      await live.steering;
    }
  }

  /** What the executor is told first: the task, where it works, and how it reports. */
  #promptOf(
    task: TaskRecord,
    cwd: string,
    branch: string | null,
    elsewhere: boolean,
    extras: {
      conflicts: readonly string[];
      dependents: readonly { number: number; status: string }[];
    },
  ): string {
    const conversation =
      task.originConversationId === null
        ? undefined
        : this.#deps.conversations.get(task.originConversationId);
    return [
      `You are the executor of task #${task.number}, "${task.title}". This is a session of its own: you have no memory of the conversation the task came from, and everything you need is here.`,
      `## The task\n\n${task.description.trim() === "" ? "(no description)" : task.description.trim()}`,
      conversation === undefined
        ? undefined
        : `It came from the conversation "${conversation.name}" (id ${conversation.id}); your result is posted there.`,
      `## Where you work\n\n${workingIn(cwd, branch, elsewhere, this.#jjStateOf(task.id))}`,
      extras.conflicts.length === 0 ? undefined : jjConflicts(extras.conflicts),
      jjUpstreamNotice(extras.dependents),
      REVIEW_EVIDENCE,
      delivering(
        branch,
        elsewhere,
        false,
        this.#jjStateOf(task.id),
        this.#jjConfigOf(task),
      ),
      `## Reporting\n\n- Execution details and artifacts stay on the task; the linked group is for decisions and acceptance. Do not write a bare @Name in task comments expecting to reach the group: task comments only wake an agent in the task's own thread (without the group's history). Use \`ask_group\` to ask members in the linked group mid-task (and \`wait_external\` with \`condition: { kind: "reply" }\` if you want to wait for their reply).\n- comment_task posts a progress note or a question on the task. Your own comment wakes nobody; @mention another agent (@Name) to ask it something in the task's thread, and its answer comes back to you here.\n- When the work is done and delivered, or you cannot go on without the user, call finish_task with a summary: what you did, where the result is, and what the user should check. It moves the task to review and posts the summary in the conversation. A run that stops without calling it is reminded once, then fails.\n${REPORTING_INVARIANTS}\n- The user may comment on the task while you work; their comments reach you as messages, and a comment left once this run has ended wakes another one, in this session. Other agents mentioned on the task answer in its thread; their answers reach you while you work, or wake you again when they ask for more.\n- get_task shows the whole task with its timeline.`,
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
  }

  /**
   * What a run that continues the task's session is told instead of the brief: the task and the
   * project are already above it, so it is told where the task stands now, that what was said on it
   * follows below, and how to report again. Repeating the brief would only bury the comment it is
   * here for. Nothing below it happens when the host was restarted between the comment and this
   * run — what is left to read is on the task, and it is told to look.
   */
  #carryOnOf(
    task: TaskRecord,
    cwd: string,
    branch: string | null,
    hasWords: boolean,
    elsewhere: boolean,
    extras: {
      conflicts: readonly string[];
      dependents: readonly { number: number; status: string }[];
    },
  ): string {
    const standing: Record<string, string> = {
      in_review:
        "It is in review: you reported it, and what follows is the user's answer to that — a change " +
        "they want on top of what you did, or the thing you asked them for.",
      blocked:
        "You stopped because you needed the user. What follows is what they said, which may be the " +
        "answer you were waiting for.",
    };
    return [
      `You are the executor of task #${task.number}, "${task.title}", again. This is the session your earlier run worked in: what you read, changed and reported above is your own work, and the task came back to you because something was said on it.`,
      `## Where the task stands\n\n${
        standing[task.status] ??
        `It is [${task.status}] and being worked on: what follows is what people on the task want of it now.`
      }\n\nRead what is above before you read the project again, and do not redo what you already did. get_task shows the whole task with its timeline, including anything changed since you were first briefed.`,
      `## Where you work\n\n${workingIn(cwd, branch, elsewhere, this.#jjStateOf(task.id))}`,
      extras.conflicts.length === 0 ? undefined : jjConflicts(extras.conflicts),
      jjUpstreamNotice(extras.dependents),
      REVIEW_EVIDENCE,
      delivering(
        branch,
        elsewhere,
        true,
        this.#jjStateOf(task.id),
        this.#jjConfigOf(task),
      ),
      `## Reporting\n\n- Execution details and artifacts stay on the task; the linked group is for decisions and acceptance. Do not write a bare @Name in task comments expecting to reach the group; use \`ask_group\` to reach members in the linked group.\n- comment_task posts a progress note or a question on the task. Your own comment wakes nobody; @mention another agent (@Name) to ask it something in the task's thread, and its answer comes back to you here.\n- When this round is done and delivered, or you cannot go on without the user, call finish_task with a summary: what you did, where the result is, and what the user should check. It moves the task to review and posts the summary in the conversation. A run that stops without calling it is reminded once, then fails.\n${REPORTING_INVARIANTS}`,
      hasWords
        ? "What was said on the task is below."
        : "Nothing was left for you to read below it: open get_task, and answer what its timeline last asked of the task.",
    ].join("\n\n");
  }

  /**
   * What a mentioned agent is told: whose task it is, that it is asked for its view and not to take
   * the work over, where the work is, and how to answer. The comment that called it in follows.
   */
  #mentionedOf(
    task: TaskRecord,
    name: string,
    cwd: string,
    branch: string | null,
    carriesOn: boolean,
  ): string {
    const executor =
      this.#executorOf(task) === null
        ? undefined
        : this.#deps.agents.get(this.#executorOf(task)!)?.name;
    return [
      carriesOn
        ? `You were mentioned on task #${task.number}, "${task.title}", again. This is the session you answered in before: what is above is your own reading and your own answers.`
        : `You are ${name}, and you were mentioned on task #${task.number}, "${task.title}". ${executor === undefined ? "Another agent" : executor} is its executor and does the work; the user asked for you in the task's thread. You are not taking the task over: read it, look at the work if that helps, and answer.`,
      carriesOn
        ? undefined
        : `## The task\n\n${task.description.trim() === "" ? "(no description)" : task.description.trim()}`,
      `## Where the work is\n\n${cwd}${branch === null ? "" : ` (the branch ${branch})`}. The executor works there too: change nothing unless the comment asks you to.`,
      `## Answering\n\n- comment_task posts your answer in the task's thread, in your name; the user and the executor read it there. When you have answered, stop: there is nothing to finish, and you are woken again in this session the next time you are mentioned.\n- Without an @mention your answer goes to the executor and wakes it: do that when you ask for rework. When you only approve, acknowledge or answer the user, pass \`wake: false\` (or say it in the group). An @mention goes only to the agents named.\n- If you stop without comment_task, what you said last is posted as your answer.\n- When reviewing, checking, or answering, list every provable issue in one pass rather than stopping at the first one; explicitly mark anything unverified as a GAP (a GAP never counts as PASS), and keep your answer concise without pasting raw command or log dumps.\n- get_task shows the whole task with its timeline.`,
      "What you were asked is below.",
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
  }

  async #before(info: RunInfo): Promise<string | undefined> {
    try {
      const extra = await this.#deps.hooks?.beforeRun?.(info);
      return extra === undefined || extra.trim() === "" ? undefined : extra;
    } catch (error) {
      this.#deps.warn(`[eta] beforeRun failed: ${messageOf(error)}`);
      return undefined;
    }
  }

  #watchActivity(runId: string, handle: SessionHandle): () => void {
    let stopped = false;
    let seen = -1;
    let lastStreamedAt = 0;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = (): void => {
      if (!stopped) this.#deps.runs.touch(runId);
    };
    const off = handle.onActivity?.(() => {
      // Only a new event is progress. An in-flight tool that never updates is exactly the silent
      // hang the Supervisor needs to catch, so the start event must not keep renewing the run.
      lastStreamedAt = Date.now();
      touch();
    });
    // Starting the run is itself progress. Until an activity stream proves it is available, the
    // sequence poll below remains the fallback for daemons and session hosts that cannot stream.
    touch();
    let look: () => Promise<void>;
    const schedule = (delay: number): void => {
      if (stopped) return;
      timer = setTimeout(() => void look(), delay);
      timer.unref?.();
    };
    look = async (): Promise<void> => {
      if (stopped) return;
      let delay = ACTIVITY_POLL_MS;
      try {
        if (streamActivityCoversPoll(lastStreamedAt, Date.now())) {
          // The session's event stream is live: polling another machine's journal would only add
          // an RPC every ten seconds while the stream already carries the liveness evidence.
        } else {
          // A dead event stream must not disable the fallback permanently.
          lastStreamedAt = 0;
          const seq = await handle.lastSeq();
          if (stopped) return;
          if (seq > seen) {
            seen = seq;
            touch();
          }
        }
        failures = 0;
      } catch (error) {
        failures += 1;
        delay = Math.min(
          5 * 60_000,
          ACTIVITY_POLL_MS * 2 ** Math.min(failures - 1, 6),
        );
        if (failures === 1 || (failures & (failures - 1)) === 0)
          this.#deps.warn(
            `[eta] could not read run activity (failure ${failures}): ${messageOf(error)}`,
          );
      }
      schedule(delay);
    };
    schedule(ACTIVITY_POLL_MS);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      off?.();
    };
  }

  /** Tell the features how the run ended, without waiting for them or letting them fail it. */
  #after(info: RunInfo | undefined, ended: Ended, said: string): void {
    const hook = this.#deps.hooks?.afterRun;
    if (info === undefined || hook === undefined) return;
    void Promise.resolve()
      .then(() =>
        hook({
          ...info,
          status:
            ended.status === "completed"
              ? "done"
              : ended.status === "interrupted"
                ? "stopped"
                : "failed",
          said,
        }),
      )
      .catch((error: unknown) =>
        this.#deps.warn(`[eta] afterRun failed: ${messageOf(error)}`),
      );
  }

  #emitRunFinished(run: RunRecord): void {
    if (this.#runFinishedListeners.size === 0) return;
    const task = this.#deps.tasks.get(run.taskId);
    const notice: TaskRunFinishedNotice = { run, task };
    for (const listener of [...this.#runFinishedListeners]) {
      try {
        listener(notice);
      } catch (error) {
        this.#deps.warn(
          `[eta] task run finished listener failed: ${messageOf(error)}`,
        );
      }
    }
  }
}
