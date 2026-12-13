/**
 * The task board through a real socket: the `tasks` target and the target each task has, the
 * numbers, the timeline of changes, and what survives a restart. Runs are off here (they have
 * their own tests): a task is made the way an agent's tool makes it, and nothing starts.
 */
import type {
  BoardTaskDetail,
  BoardTaskView,
  TaskActivityView,
} from "@eta/client-contracts";
import type { Request } from "./support/models";
import type { World } from "./support/world";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TASK_ACTIONS } from "@eta/client-contracts";
import { describe, expect, it } from "vitest";
import { JjStore } from "../src/tasks/jj/store";
import { taskSessionTools } from "../src/tasks/tools";
import { connect, until } from "./support/client";
import { tempDir, testHost } from "./support/host";
import { call, gate, say, scriptedModels } from "./support/models";
import { world } from "./support/world";

/** The board as this client holds it. */
const board = (w: World): BoardTaskView[] =>
  w.client.section<BoardTaskView[]>("tasks", "list") ?? [];

const OFF = { tasks: { runs: false } } as const;

/** What the first agent of a world needs to make a task: an agent in a conversation. */
const seeded = new WeakMap<
  World,
  { agentId: string; conversationId: string }
>();

async function seed(w: World) {
  let found = seeded.get(w);
  if (found === undefined) {
    const agent = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [agent.id]);
    found = { agentId: agent.id, conversationId: group.id };
    seeded.set(w, found);
  }
  return found;
}

/** A task as an agent's tool makes it, resting in the backlog. */
async function create(
  w: World,
  args: { title: string; description?: string; status?: string },
): Promise<BoardTaskDetail> {
  const { agentId, conversationId } = await seed(w);
  return w.host.product.board.create(
    { status: "backlog", ...args, conversationId, workspace: "local" },
    { kind: "agent", agentId },
  );
}

async function activityOf(
  w: World,
  taskId: string,
): Promise<TaskActivityView[]> {
  const target = `tasks.${taskId}`;
  w.client.subscribe(target);
  await until(() => w.client.section(target, "activity") !== undefined);
  return w.client.section<TaskActivityView[]>(target, "activity")!;
}

/** Run one of the task tools the host offers an agent in a conversation, and read its text. */
async function taskToolText(
  w: World,
  name: "list_tasks" | "get_task",
  args: Record<string, unknown>,
): Promise<string> {
  const { agentId, conversationId } = await seed(w);
  const tools = new Map(
    w.host.product.sessionHooks
      .sessionTools({
        meta: {
          id: "task-72-test-session",
          createdAt: 0,
          cwd: "/",
          agentId,
          conversationId,
        },
        session: undefined as never,
      })
      .map((tool) => [tool.name, tool] as const),
  );
  const result = (await tools.get(name)!.execute(args, {
    turn: 1,
    toolCallId: `task-72-${name}`,
    signal: new AbortController().signal,
    toolContext: {},
  })) as { content: { text?: string }[] };
  return result.content.map((block) => block.text ?? "").join("");
}

describe("the tasks target", () => {
  it("offers its actions and puts the board in hello", async () => {
    const w = await world(OFF);
    const hello = await w.client.hello();
    expect(hello.ops.map((op) => op.name)).toEqual(
      expect.arrayContaining(TASK_ACTIONS.map((action) => `tasks.${action}`)),
    );
    expect(hello.state.tasks?.sections.list).toEqual([]);
    expect(hello.mounted.map((plugin) => plugin.name)).toContain("tasks");
    // The user makes a task only through the form (`tasks.create`, task-create.test.ts), which
    // names everything a task needs: a bare title is not a task.
    await expect(
      w.client.call("tasks", "create", { title: "By hand" }),
    ).rejects.toThrow(/tasks must be a list/);
    expect(w.host.db.query("SELECT COUNT(*) AS n FROM task").get()).toEqual({
      n: 0,
    });
  });

  it("makes a task, changes it field by field, and keeps a timeline of what happened", async () => {
    const w = await world(OFF);
    w.client.subscribe("tasks");

    const made = await create(w, {
      title: "  Ship the release  ",
      description: "Cut 1.0",
      status: "todo",
    });
    const { agentId, conversationId } = await seed(w);
    expect(made).toMatchObject({
      number: 1,
      title: "Ship the release",
      description: "Cut 1.0",
      status: "todo",
      // The agent that made it is its executor, working in the conversation's project.
      createdBy: { kind: "agent", agentId },
      conversationId,
      originConversationId: conversationId,
      runStatus: null,
      runs: [],
      workspace: { mode: "local", path: null, branch: null },
      comments: 0,
      artifacts: [],
    });
    await until(() => board(w).length === 1);
    expect(board(w)[0]).toMatchObject({ id: made.id, number: 1 });
    // The board's list leaves out what only the task's own page shows.
    expect(board(w)[0]).not.toHaveProperty("description");

    const { task: moved } = (await w.client.call("tasks", "update", {
      taskId: made.id,
      title: "Ship 1.0",
      status: "in_progress",
    })) as { task: BoardTaskDetail };
    expect(moved).toMatchObject({
      title: "Ship 1.0",
      status: "in_progress",
    });
    expect(moved.updatedAt).toBeGreaterThanOrEqual(made.updatedAt);

    // Nothing changes, nothing is written: not an entry, and the task is not touched.
    const { task: same } = (await w.client.call("tasks", "update", {
      taskId: made.id,
      status: "in_progress",
    })) as { task: BoardTaskDetail };
    expect(same.updatedAt).toBe(moved.updatedAt);

    const commented = (await w.client.call("tasks", "comment", {
      taskId: made.id,
      body: "Blocked on the signing key",
    })) as { task: BoardTaskDetail; activity: TaskActivityView };
    expect(commented.task.comments).toBe(1);
    expect(commented.activity).toMatchObject({
      kind: "comment",
      body: "Blocked on the signing key",
      actor: { kind: "user", agentId: null },
    });
    await until(() => board(w)[0]?.comments === 1);

    // One entry per field that changed, in the order they happened.
    const activity = await activityOf(w, made.id);
    expect(activity.map((entry) => entry.kind)).toEqual([
      "created",
      "title",
      "status",
      "comment",
    ]);
    expect(activity[0]!.data).toMatchObject({ status: "todo" });
    expect(activity[1]!.data).toEqual({
      from: "Ship the release",
      to: "Ship 1.0",
    });
    expect(activity[2]!.data).toEqual({ from: "todo", to: "in_progress" });

    // The task's own target carries the detail and the activity, and follows a change.
    const target = `tasks.${made.id}`;
    expect(w.client.section<BoardTaskDetail>(target, "task")).toMatchObject({
      description: "Cut 1.0",
      comments: 1,
    });
    await w.client.call("tasks", "update", {
      taskId: made.id,
      status: "done",
    });
    await until(
      () =>
        w.client.section<BoardTaskDetail>(target, "task")?.status === "done",
    );
    await until(
      () =>
        w.client.section<TaskActivityView[]>(target, "activity")!.length === 5,
    );
  });

  it("adds a comment once however often the same client id is sent", async () => {
    const w = await world(OFF);
    const made = await create(w, { title: "Retry" });
    const send = (body: string, clientId?: string) =>
      w.client.call("tasks", "comment", {
        taskId: made.id,
        body,
        ...(clientId === undefined ? {} : { clientId }),
      }) as Promise<{ task: BoardTaskDetail; activity: TaskActivityView }>;

    const first = await send("Ping", "c1");
    const retry = await send("Ping", "c1");
    expect(retry.activity.id).toBe(first.activity.id);
    expect(retry.task.comments).toBe(1);

    // Another id, or none, is another comment.
    expect((await send("Ping", "c2")).task.comments).toBe(2);
    expect((await send("Ping")).task.comments).toBe(3);
    expect((await send("Ping")).task.comments).toBe(4);
    const comments = (await activityOf(w, made.id)).filter(
      (entry) => entry.kind === "comment",
    );
    expect(comments).toHaveLength(4);
  });

  it("refuses what is not a task, a status or a title, and says which", async () => {
    const w = await world(OFF);
    const made = await create(w, { title: "Real" });
    await expect(
      w.client.call("tasks", "update", { taskId: made.id, status: "finished" }),
    ).rejects.toThrow(/status must be one of/);
    await expect(
      w.client.call("tasks", "update", { taskId: made.id, title: " " }),
    ).rejects.toThrow(/needs a title/);
    await expect(
      w.client.call("tasks", "update", { taskId: "nope", title: "x" }),
    ).rejects.toThrow(/no such task/);
    await expect(
      w.client.call("tasks", "comment", { taskId: made.id, body: " " }),
    ).rejects.toThrow(/needs some text/);
    await expect(
      w.client.call("tasks", "delete", { taskId: "nope" }),
    ).rejects.toThrow(/no such task/);
    expect(() =>
      w.host.product.board.create(
        { title: "x", conversationId: "nowhere", workspace: "local" },
        { kind: "agent", agentId: "ada" },
      ),
    ).toThrow(/no such conversation/);
    // None of that left a task behind.
    expect(w.host.db.query("SELECT COUNT(*) AS n FROM task").get()).toEqual({
      n: 1,
    });
  });

  it("numbers tasks from 1 and never gives a number out twice, not even after a delete", async () => {
    const w = await world(OFF);
    const numbers: number[] = [];
    for (const title of ["a", "b", "c"])
      numbers.push((await create(w, { title })).number);
    expect(numbers).toEqual([1, 2, 3]);

    const newest = w.host.db
      .query<{ id: string }, []>("SELECT id FROM task WHERE number = 3")
      .get()!;
    await w.client.call("tasks", "delete", { taskId: newest.id });
    // The newest is gone, and its number goes with it: the next task is #4, not #3 again.
    expect((await create(w, { title: "d" })).number).toBe(4);
  });

  it("links a task to a conversation and takes the link away", async () => {
    const w = await world(OFF);
    const { conversationId } = await seed(w);
    const project = await w.project();
    const other = await w.group(project.id, [(await w.agent("Bob")).id]);
    const group = other;
    const made = await create(w, { title: "Linked" });

    const { task: linked } = (await w.client.call("tasks", "link", {
      taskId: made.id,
      conversationId: group.id,
    })) as { task: BoardTaskDetail };
    expect(linked.conversationId).toBe(group.id);
    const { task: unlinked } = (await w.client.call("tasks", "link", {
      taskId: made.id,
      conversationId: null,
    })) as { task: BoardTaskDetail };
    expect(unlinked.conversationId).toBeNull();

    const entries = (await activityOf(w, made.id)).filter(
      (entry) => entry.kind === "conversation",
    );
    expect(entries.map((entry) => entry.data)).toEqual([
      { from: conversationId, to: group.id },
      { from: group.id, to: null },
    ]);
    // Where it came from stays, wherever it is discussed now.
    expect(
      w.client.section<BoardTaskDetail>(`tasks.${made.id}`, "task")
        ?.originConversationId,
    ).toBe(conversationId);
    await expect(
      w.client.call("tasks", "link", { taskId: made.id }),
    ).rejects.toThrow(/needs conversationId/);
    await expect(
      w.client.call("tasks", "link", { taskId: made.id, conversationId: "x" }),
    ).rejects.toThrow(/no such conversation/);
  });

  it("takes a deleted task off the board and its target off the wire", async () => {
    const w = await world(OFF);
    w.client.subscribe("tasks");
    const made = await create(w, { title: "Short lived" });
    const target = `tasks.${made.id}`;
    expect(w.host.server.wire.targets().map((t) => t.name)).toContain(target);

    await w.client.call("tasks", "delete", { taskId: made.id });
    await until(() => board(w).length === 0);
    expect(w.host.server.wire.targets().map((t) => t.name)).not.toContain(
      target,
    );
    // Its timeline went with it.
    expect(
      w.host.db.query("SELECT COUNT(*) AS n FROM task_activity").get(),
    ).toEqual({ n: 0 });
  });

  it("answers target:missing to a subscription for a task that is not there, and to the page of a task deleted under it", async () => {
    const w = await world(OFF);
    const missing = (target: string) =>
      w.client.frames.filter(
        (frame) =>
          frame.type === "event" &&
          frame.target === target &&
          frame.name === "target:missing",
      ).length;
    w.client.subscribe("tasks.nope");
    await until(() => missing("tasks.nope") === 1);

    const made = await create(w, { title: "Short lived" });
    const target = `tasks.${made.id}`;
    w.client.subscribe(target);
    await until(() => w.client.section(target, "task") !== undefined);
    expect(missing(target)).toBe(0);
    await w.client.call("tasks", "delete", { taskId: made.id });
    await until(() => missing(target) === 1);
  });

  it("shows a task's recorded jj workspace, head change, bases and flags without its old branch label", async () => {
    const w = await world(OFF);
    const made = await create(w, { title: "Jj work", status: "todo" });
    new JjStore(w.host.db).upsertTask({
      taskId: made.id,
      projectId: "project-1",
      machineId: "machine-1",
      taskNumber: made.number,
      workspaceName: "eta-task-1",
      workspacePath: "/tmp/eta-worktrees/project-1/task-1",
      baseChangeIds: ["bbbbbbbb11112222", "cccccccc33334444"],
      baseCommitIds: ["11111111", "22222222"],
      headChangeId: "aaaaaaaa1234567890",
      headCommitId: "33333333",
      uncommittedWorkingCopy: true,
      hasConflict: true,
    });
    // The old task row still carries a Git-style branch label: the tool must not show it.
    w.host.db
      .query(
        "UPDATE task SET workspace_mode = 'worktree', worktree_path = ?, worktree_branch = ? WHERE id = ?",
      )
      .run("/tmp/legacy-worktree", "eta/task-1", made.id);

    const got = await taskToolText(w, "get_task", {
      task: String(made.number),
    });
    expect(got).toContain(
      "Works in an isolated jj workspace (`eta-task-1`) at /tmp/eta-worktrees/project-1/task-1.",
    );
    expect(got).not.toContain("eta/task-1");
    expect(got).not.toContain("/tmp/legacy-worktree");
    expect(got).toContain("Head change: aaaaaaaa1234567890");
    expect(got).toContain("Base changes: bbbbbbbb11112222, cccccccc33334444");
    expect(got).toContain("Flags: uncommitted, has_conflict");
  });

  it("says none for an unsealed head and empty bases, and omits Flags when clean", async () => {
    const w = await world(OFF);
    const made = await create(w, { title: "Fresh workspace", status: "todo" });
    new JjStore(w.host.db).upsertTask({
      taskId: made.id,
      projectId: "project-1",
      machineId: "machine-1",
      taskNumber: made.number,
      workspaceName: "eta-task-1",
      workspacePath: "/tmp/eta-worktrees/project-1/task-1",
      baseChangeIds: [],
      baseCommitIds: [],
      headChangeId: null,
      headCommitId: null,
      uncommittedWorkingCopy: false,
      hasConflict: false,
    });
    const got = await taskToolText(w, "get_task", { task: "1" });
    expect(got).toContain("Head change: none (not sealed / no code change)");
    expect(got).toContain("Base changes: none recorded");
    expect(got).not.toContain("Flags:");
  });

  it("lists a short jj change and its flags next to the task, leaving tasks without one unchanged", async () => {
    const w = await world(OFF);
    const flagged = await create(w, { title: "Flagged", status: "todo" });
    const plain = await create(w, { title: "Plain", status: "todo" });
    new JjStore(w.host.db).upsertTask({
      taskId: flagged.id,
      projectId: "project-1",
      machineId: "machine-1",
      taskNumber: flagged.number,
      workspaceName: "eta-task-1",
      workspacePath: "/tmp/eta-worktrees/project-1/task-1",
      baseChangeIds: [],
      baseCommitIds: [],
      headChangeId: "1234567890abcdef1234567890abcdef",
      headCommitId: "33333333",
      uncommittedWorkingCopy: true,
      hasConflict: true,
    });

    const listed = await taskToolText(w, "list_tasks", {});
    const lines = listed.split("\n");
    const flaggedLine = lines.find((line) => line.startsWith("#1 "))!;
    const plainLine = lines.find((line) => line.startsWith("#2 "))!;
    expect(flaggedLine).toContain("change:1234567890abcdef1234567890abcdef");
    expect(flaggedLine).toContain("[conflict]");
    expect(flaggedLine).toContain("[uncommitted]");
    expect(plainLine).toBe("#2 [todo] Plain — never run, created by Ada");
    expect(plainLine).not.toContain("change:");
    expect(plainLine).not.toContain("[conflict]");
    expect(plainLine).not.toContain("[uncommitted]");
    expect(new JjStore(w.host.db).getTask(plain.id)).toBeUndefined();
  });

  it("falls back to the task's own workspace fields when there is no jj record or no jjStore", async () => {
    const w = await world(OFF);
    await create(w, { title: "No jj record", status: "todo" });

    const got = await taskToolText(w, "get_task", { task: "1" });
    expect(got).toContain("Works in the project directory.");
    expect(got).not.toContain("JJ state:");
    expect(got).not.toContain("Head change:");
    const listed = await taskToolText(w, "list_tasks", {});
    expect(listed).toBe("#1 [todo] No jj record — never run, created by Ada");

    // The same tools built without a jjStore at all still answer without failing.
    const { agentId, conversationId } = await seed(w);
    const bare = taskSessionTools({
      board: w.host.product.board,
      agents: { get: () => undefined, list: () => [] } as never,
      runner: {} as never,
      workspaceFor: async () => "local",
      groupInfo: () => "",
    })({
      meta: {
        id: "task-72-bare-session",
        createdAt: 0,
        cwd: "/",
        agentId,
        conversationId,
      },
      session: undefined as never,
    });
    const bareGet = bare.find((tool) => tool.name === "get_task")!;
    const bareResult = (await bareGet.execute(
      { task: "1" },
      {
        turn: 1,
        toolCallId: "task-72-bare-get",
        signal: new AbortController().signal,
        toolContext: {},
      },
    )) as { content: { text?: string }[] };
    const bareText = bareResult.content
      .map((block) => block.text ?? "")
      .join("");
    expect(bareText).toContain("Works in the project directory.");
    expect(bareText).not.toContain("JJ state:");
  });

  it("orders the board by what was touched last", async () => {
    const w = await world(OFF);
    w.client.subscribe("tasks");
    const first = await create(w, { title: "first" });
    await create(w, { title: "second" });
    await new Promise((resolve) => setTimeout(resolve, 3));
    await w.client.call("tasks", "comment", { taskId: first.id, body: "ping" });
    await until(() => board(w)[0]?.id === first.id);
    expect(board(w).map((task) => task.title)).toEqual(["first", "second"]);
  });

  it("is the same board after a restart, and every task has its target again", async () => {
    const dataDir = await tempDir();
    const first = await world({ dataDir, ...OFF });
    const made = await create(first, { title: "Kept" });
    await first.client.call("tasks", "comment", {
      taskId: made.id,
      body: "still here",
    });
    await first.host.close();

    const second = await testHost({ dataDir, ...OFF });
    const client = await connect(`ws://127.0.0.1:${second.port}/ws`);
    const hello = await client.hello();
    expect(hello.state.tasks?.sections.list).toMatchObject([
      { id: made.id, number: 1, title: "Kept", comments: 1 },
    ]);
    client.subscribe(`tasks.${made.id}`);
    await until(
      () => client.section(`tasks.${made.id}`, "activity") !== undefined,
    );
    expect(
      client
        .section<TaskActivityView[]>(`tasks.${made.id}`, "activity")!
        .map((entry) => entry.kind),
    ).toEqual(["created", "comment"]);
    client.close();
  });
});

/* ------------------------------------------- finish_task refuses what cannot be delivered */

/** A `jj` command as eta itself runs one: the system `jj`, with no pager or colour. */
const jjCli = (cwd: string, ...args: string[]): string =>
  execFileSync("jj", ["--no-pager", "--color=never", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

/** A fresh colocated `jj` repository with one commit: its `@` stays a blank child of it. */
async function jjRepoDir(): Promise<string> {
  const dir = await tempDir("eta-repo-");
  jjCli(dir, "git", "init", "--colocate", ".");
  jjCli(dir, "config", "set", "--repo", "user.name", "t");
  jjCli(dir, "config", "set", "--repo", "user.email", "t@example.com");
  // A non-empty initial commit: the project's effective base is its newest non-empty change.
  await writeFile(join(dir, "README.md"), "base\n");
  jjCli(dir, "commit", "-m", "init");
  return dir;
}

const isRunRequest = (request: Request): boolean =>
  request.system.includes("In this task you are");

/** The workspace path the executor was told it works in, from its brief. */
const workspacePathIn = (request: Request): string => {
  const brief = request.transcript[0] ?? "";
  const where = /You work in (\S+), an isolated jj workspace/.exec(brief);
  if (where === null)
    throw new Error(`no workspace path in the brief: ${brief.slice(0, 200)}`);
  return where[1]!.replace(/,$/, "");
};

const detailOf = (w: World, taskId: string): BoardTaskDetail => {
  const task = w.host.product.board.detail(taskId);
  if (task === undefined) throw new Error(`no task ${taskId}`);
  return task;
};

const runStatesOf = (w: World, taskId: string): string[] =>
  w.host.db
    .query<{ status: string }, [string]>(
      "SELECT status FROM task_run WHERE task_id = ? ORDER BY created_at, rowid",
    )
    .all(taskId)
    .map((row) => row.status);

/** A task has at least one run and none of them is still going. */
const idleOf = (w: World, taskId: string): boolean => {
  const states = runStatesOf(w, taskId);
  return (
    states.length > 0 &&
    states.every(
      (status) => !["queued", "starting", "running"].includes(status),
    )
  );
};

type ScriptedModels = ReturnType<typeof scriptedModels>["models"];

/**
 * A host with a worktree task, started, and optionally a downstream task waiting for it. The main
 * task is made in the backlog and started only after the downstream exists, so the downstream is
 * genuinely waiting when the main task reports.
 */
async function worktreeTask(options: {
  models: ScriptedModels;
  repoPath: string;
  requireRemotePush?: boolean;
  downstream?: boolean;
}) {
  const w = await world({ models: options.models });
  const ada = await w.agent("Ada");
  const project = await w.project({ path: options.repoPath });
  if (options.requireRemotePush === true)
    new JjStore(w.host.db).upsertProjectConfig({
      projectId: project.id,
      requireRemotePush: true,
    });
  const group = await w.group(project.id, [ada.id], "work");
  const actor = { kind: "agent" as const, agentId: ada.id };
  const task = w.host.product.board.create(
    {
      title: "Do it",
      description: "Do the thing.",
      status: "backlog",
      conversationId: group.id,
      workspace: "worktree",
    },
    actor,
  );
  const downstream =
    options.downstream === true
      ? w.host.product.board.create(
          {
            title: "Wait for it",
            description: "Wait for the first task.",
            status: "todo",
            conversationId: group.id,
            workspace: "worktree",
            dependsOn: [{ task: task.id }],
          },
          actor,
        )
      : undefined;
  w.host.product.board.update(task.id, { status: "todo" }, actor, {
    start: true,
  });
  return { w, ada, project, group, actor, task, downstream };
}

/** A refusal leaves the task in progress, writes nothing, and never wakes a downstream task. */
function expectRefused(r: Awaited<ReturnType<typeof worktreeTask>>): void {
  expect(detailOf(r.w, r.task.id).status).toBe("in_progress");
  expect(new JjStore(r.w.host.db).getTask(r.task.id)).toMatchObject({
    headChangeId: null,
    headCommitId: null,
  });
  expect(detailOf(r.w, r.task.id).comments).toBe(0);
  if (r.downstream !== undefined) {
    expect(detailOf(r.w, r.downstream.id).status).toBe("todo");
    expect(
      runStatesOf(r.w, r.downstream.id).filter((status) => status !== "queued"),
    ).toEqual([]);
  }
}

describe("finish_task refuses a workspace that cannot be delivered", () => {
  it("refuses a stale workspace as a JjWorkspaceError, keeping the task and its downstream still", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    const hold = gate();
    let called = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        // Keep the run open: the task must still be in progress while we look at it.
        await hold.opened;
        return say("finished");
      }
      if (called) return say("finished");
      called = true;
      // Rewrite the base this task's workspace sits on from the project's own checkout.
      const base = jjCli(
        repoPath,
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        "change_id",
      );
      await writeFile(join(repoPath, "README.md"), "changed\n");
      jjCli(repoPath, "squash", "--into", base, "-m", "changed base");
      return call("finish_task", { summary: "Did it." });
    });
    const r = await worktreeTask({ models, repoPath, downstream: true });
    await until(() => results.length > 0, 15_000);
    expect(results[0]).toMatch(/stale/i);
    expect(results[0]).toContain("jj workspace update-stale");
    expectRefused(r);
    hold.open();
    await until(() => idleOf(r.w, r.task.id), 15_000);
  });

  it("refuses unresolved conflicts with the conflicted paths and resolve instructions", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    const hold = gate();
    let called = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        await hold.opened;
        return say("finished");
      }
      if (called) return say("finished");
      called = true;
      const path = workspacePathIn(request);
      const base = jjCli(
        path,
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        "change_id",
      );
      jjCli(path, "new", base);
      await writeFile(join(path, "f.txt"), "one\n");
      jjCli(path, "commit", "-m", "one");
      const one = jjCli(
        path,
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        "change_id",
      );
      jjCli(path, "new", base);
      await writeFile(join(path, "f.txt"), "two\n");
      jjCli(path, "commit", "-m", "two");
      const two = jjCli(
        path,
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        "change_id",
      );
      // Rebase the second change onto the first: one chain, one head, conflicted at f.txt.
      jjCli(path, "rebase", "-s", two, "-d", one);
      return call("finish_task", { summary: "Did it." });
    });
    const r = await worktreeTask({ models, repoPath, downstream: true });
    await until(() => results.length > 0, 15_000);
    expect(results[0]).toContain("Refusing to finish");
    expect(results[0]).toContain("unresolved conflicts");
    expect(results[0]).toContain("f.txt");
    expect(results[0]).toContain("jj resolve --list");
    expectRefused(r);
    hold.open();
    await until(() => idleOf(r.w, r.task.id), 15_000);
  });

  it("refuses a sealed change that mixes .eta/ into the work", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    const hold = gate();
    let called = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        await hold.opened;
        return say("finished");
      }
      if (called) return say("finished");
      called = true;
      const path = workspacePathIn(request);
      await writeFile(join(path, "done.txt"), "done\n");
      await mkdir(join(path, ".eta"), { recursive: true });
      await writeFile(join(path, ".eta", "MEMORY.md"), "# memory\n");
      // No `-- ~.eta`: eta's memory is sealed into the task's change.
      jjCli(path, "commit", "-m", "work");
      return call("finish_task", { summary: "Did it." });
    });
    const r = await worktreeTask({ models, repoPath, downstream: true });
    await until(() => results.length > 0, 15_000);
    expect(results[0]).toContain("Refusing to finish");
    expect(results[0]).toContain(".eta/MEMORY.md");
    expect(results[0]).toContain("jj restore");
    expect(results[0]).toContain("jj squash");
    expectRefused(r);
    hold.open();
    await until(() => idleOf(r.w, r.task.id), 15_000);
  });

  it("refuses unsealed business edits in @ and names the sealing commands", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    const hold = gate();
    let called = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        await hold.opened;
        return say("finished");
      }
      if (called) return say("finished");
      called = true;
      const path = workspacePathIn(request);
      await writeFile(join(path, "wip.txt"), "wip\n");
      return call("finish_task", { summary: "Did it." });
    });
    const r = await worktreeTask({ models, repoPath, downstream: true });
    await until(() => results.length > 0, 15_000);
    expect(results[0]).toContain("Refusing to finish");
    expect(results[0]).toContain("wip.txt");
    expect(results[0]).toContain('jj commit -m "<summary>" -- ~.eta');
    expect(results[0]).toContain("jj squash -- ~.eta");
    expectRefused(r);
    expect(new JjStore(r.w.host.db).getTask(r.task.id)).toMatchObject({
      uncommittedWorkingCopy: false,
    });
    hold.open();
    await until(() => idleOf(r.w, r.task.id), 15_000);
  });

  it("refuses a rework whose head change id drifted, naming both ids, and writes nothing", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    let workspace = "";
    const hold = gate();
    let firstRun = false;
    let reworkRun = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        // The first delivery ends normally; the refused rework keeps its run open so the task is
        // still in progress when the test checks it.
        if (reworkRun) {
          await hold.opened;
          return say("finished");
        }
        return say("finished");
      }
      if (!firstRun) {
        firstRun = true;
        workspace = workspacePathIn(request);
        await writeFile(join(workspace, "work.txt"), "first\n");
        jjCli(workspace, "commit", "-m", "first work");
        return call("finish_task", { summary: "First delivery." });
      }
      if (!reworkRun) {
        reworkRun = true;
        await writeFile(join(workspace, "work.txt"), "second\n");
        // Wrong for a rework: a new change on top instead of folding into @-.
        jjCli(workspace, "commit", "-m", "rework");
        return call("finish_task", { summary: "Reworked." });
      }
      return say("finished");
    });
    const r = await worktreeTask({ models, repoPath });
    await until(
      () =>
        results.length >= 1 &&
        detailOf(r.w, r.task.id).status === "in_review" &&
        idleOf(r.w, r.task.id),
      15_000,
    );
    const before = new JjStore(r.w.host.db).getTask(r.task.id)!;
    expect(before.headChangeId).not.toBeNull();

    await r.w.client.call("tasks", "comment", {
      taskId: r.task.id,
      body: "Please rework it.",
    });
    await until(
      () =>
        results.length >= 2 &&
        detailOf(r.w, r.task.id).status === "in_progress",
      15_000,
    );
    const newId = jjCli(
      workspace,
      "log",
      "--no-graph",
      "-r",
      "@-",
      "-T",
      "change_id",
    );
    expect(newId).not.toBe(before.headChangeId);
    expect(results[1]).toContain("Refusing to finish");
    expect(results[1]).toContain(before.headChangeId!);
    expect(results[1]).toContain(newId);
    expect(results[1]).toContain(
      `jj squash --into ${before.headChangeId} -- ~.eta`,
    );
    expect(detailOf(r.w, r.task.id).status).toBe("in_progress");
    expect(new JjStore(r.w.host.db).getTask(r.task.id)).toMatchObject({
      headChangeId: before.headChangeId,
      headCommitId: before.headCommitId,
    });
    // Only the first delivery's summary and the user's rework comment are on the timeline.
    expect(detailOf(r.w, r.task.id).comments).toBe(2);
    hold.open();
    await until(() => idleOf(r.w, r.task.id), 15_000);
  });

  it("passes a first delivery and keeps an unpushed change as a soft note", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    let called = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        return say("finished");
      }
      if (called) return say("finished");
      called = true;
      const path = workspacePathIn(request);
      await writeFile(join(path, "work.txt"), "work\n");
      jjCli(path, "commit", "-m", "work");
      return call("finish_task", { summary: "Did it." });
    });
    const r = await worktreeTask({
      models,
      repoPath,
      requireRemotePush: true,
    });
    await until(
      () =>
        results.length > 0 &&
        detailOf(r.w, r.task.id).status === "in_review" &&
        idleOf(r.w, r.task.id),
      15_000,
    );
    expect(results[0]).toContain("is now [in_review]");
    expect(results[0]).toContain("Not delivered yet");
    expect(results[0]).toContain("The repository has no remote");
    expect(
      new JjStore(r.w.host.db).getTask(r.task.id)?.headChangeId,
    ).not.toBeNull();
  });

  it("lets a blocked report through even with unsealed work", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    let called = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        return say("finished");
      }
      if (called) return say("finished");
      called = true;
      const path = workspacePathIn(request);
      await writeFile(join(path, "wip.txt"), "wip\n");
      return call("finish_task", { summary: "Need help.", status: "blocked" });
    });
    const r = await worktreeTask({ models, repoPath });
    await until(
      () =>
        results.length > 0 &&
        detailOf(r.w, r.task.id).status === "blocked" &&
        idleOf(r.w, r.task.id),
      15_000,
    );
    expect(results[0]).toContain("is now [blocked]");
    expect(results[0]).not.toContain("Refusing to finish");
    expect(detailOf(r.w, r.task.id).status).toBe("blocked");
  });

  it("passes a rework that folds into the delivered change with jj squash", async () => {
    const repoPath = await jjRepoDir();
    const results: string[] = [];
    let workspace = "";
    let firstRun = false;
    let reworkRun = false;
    const { models } = scriptedModels(async (request) => {
      if (!isRunRequest(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        return say("finished");
      }
      if (!firstRun) {
        firstRun = true;
        workspace = workspacePathIn(request);
        await writeFile(join(workspace, "work.txt"), "first\n");
        jjCli(workspace, "commit", "-m", "first work");
        return call("finish_task", { summary: "First delivery." });
      }
      if (!reworkRun) {
        reworkRun = true;
        await writeFile(join(workspace, "work.txt"), "second\n");
        jjCli(workspace, "squash");
        return call("finish_task", { summary: "Reworked in place." });
      }
      return say("finished");
    });
    const r = await worktreeTask({ models, repoPath });
    await until(
      () =>
        results.length >= 1 &&
        detailOf(r.w, r.task.id).status === "in_review" &&
        idleOf(r.w, r.task.id),
      15_000,
    );
    const before = new JjStore(r.w.host.db).getTask(r.task.id)!;
    expect(before.headChangeId).not.toBeNull();

    await r.w.client.call("tasks", "comment", {
      taskId: r.task.id,
      body: "Rework it, please.",
    });
    await until(
      () =>
        results.length >= 2 &&
        detailOf(r.w, r.task.id).status === "in_review" &&
        idleOf(r.w, r.task.id),
      15_000,
    );
    expect(results[1]).toContain("is now [in_review]");
    expect(results[1]).not.toContain("Refusing to finish");
    const after = new JjStore(r.w.host.db).getTask(r.task.id)!;
    expect(after.headChangeId).toBe(before.headChangeId);
    expect(after.headCommitId).not.toBe(before.headCommitId);
  });
});
