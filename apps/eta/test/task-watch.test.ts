/**
 * A task that waits on something outside it (#1285 stage 2): `wait_external`, the run that parks,
 * the host that checks, and the run that wakes in the same session.
 *
 * Every test is a real host with a scripted executor. The outside world is a real HTTP server the
 * watch probes with the real `http` adapter; its answer is what the test sets. Checks are made due by
 * moving a watch's `next_check_at` (or `expires_at`) into the past and asking the scheduler for a
 * pass, so nothing waits the 15 s a real interval is at least.
 */
import type { Runtime, Session } from "@botiverse/oar";
import type { ScriptedTask, ScriptedTurn } from "@botiverse/oar/testing";
import type { BoardTaskDetail } from "@eta/client-contracts";
import type { Server } from "node:http";
import type { HANG, Request } from "./support/models";
import type { World } from "./support/world";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import process from "node:process";
import { createRuntimeRegistry } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { fakeAgent } from "@eta/runtime-acp/testing";
import { createOarRuntimes } from "@eta/runtime-oar";
import { afterEach, describe, expect, it } from "vitest";
import { databasePath, openDatabase } from "../src/db";
import { until } from "./support/client";
import { tempDir } from "./support/host";
import { call, say, scriptedModels } from "./support/models";
import { world } from "./support/world";

// ---- The outside world ------------------------------------------------------------------------

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

/** A deploy whose status page says whatever `outside.body` is; `outside.close()` takes it down. */
async function outsideWorld(body = "PENDING") {
  const state = { body, hits: 0 };
  const server = createServer((_request, response) => {
    state.hits++;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(state.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/status`,
    state,
    set: (next: string) => {
      state.body = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The watch the executor asks for: pending → building → ready (wakes) or failed (wakes). */
const machineFor = (url: string, extra: Record<string, unknown> = {}) => ({
  mode: "declarative",
  probe: { adapter: "http", url },
  initial: "pending",
  states: {
    pending: {
      label: "Deploy queued",
      intervalMs: 15_000,
      on: [
        { when: { contains: [{ path: "data.body" }, "READY"] }, to: "ready" },
        {
          when: { contains: [{ path: "data.body" }, "BUILDING"] },
          to: "building",
        },
      ],
    },
    building: {
      label: "Deploy building",
      intervalMs: 15_000,
      on: [
        { when: { contains: [{ path: "data.body" }, "READY"] }, to: "ready" },
        { when: { contains: [{ path: "data.body" }, "FAILED"] }, to: "failed" },
      ],
    },
    ready: { label: "Deploy ready", wake: true },
    failed: { label: "Deploy failed", wake: true },
  },
  handoff: "HANDOFF: smoke-test the deploy, then report.",
  timeoutMs: 3_600_000,
  onTimeout: "wake",
  maxProbeFailures: 2,
  ...extra,
});

// ---- The executor -----------------------------------------------------------------------------

const isRun = (request: Request): boolean =>
  request.system.includes("In this task you are");

const numberOf = (request: Request): number =>
  Number(/task #(\d+)/.exec(request.transcript[0] ?? "")?.[1]);

const WAKE = "Your external wait on task";

/**
 * Ada: the task numbered `waiter` (all of them, when absent) asks to wait on the deploy; any other
 * task reports at once. Woken, it reports (or does what `onWake` says).
 */
function executor(
  url: () => string,
  options: {
    waiter?: () => number | undefined;
    onWake?: (request: Request) => ReturnType<typeof say> | undefined;
    other?: (request: Request) => ReturnType<typeof say> | typeof HANG;
    machine?: () => Record<string, unknown>;
  } = {},
) {
  return (request: Request) => {
    if (!isRun(request)) return say("ok");
    if (request.lastRole === "toolResult")
      return request.last.startsWith("Nothing to wait for")
        ? call("finish_task", { summary: "It was ready already." })
        : say(
            request.last.startsWith("Waiting on")
              ? "Parked until the deploy moves."
              : "ok",
          );
    const waits =
      options.waiter?.() === undefined ||
      options.waiter() === numberOf(request);
    if (request.last.includes(WAKE))
      return (
        options.onWake?.(request) ??
        call("finish_task", { summary: "Deploy checked." })
      );
    if (!waits)
      return (
        options.other?.(request) ?? call("finish_task", { summary: "B done." })
      );
    return call("wait_external", {
      summary: "the staging deploy",
      watch: options.machine?.() ?? machineFor(url()),
    });
  };
}

const jj = (cwd: string, ...args: string[]): string =>
  execFileSync("jj", ["--no-pager", "--color=never", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

/** A directory that is a jj repository (colocated) with one commit. */
async function repo(): Promise<string> {
  const dir = await tempDir("eta-repo-");
  jj(dir, "git", "init", "--colocate", ".");
  jj(dir, "config", "set", "--repo", "user.name", "t");
  jj(dir, "config", "set", "--repo", "user.email", "t@example.com");
  jj(dir, "commit", "-m", "init");
  return dir;
}

async function room(
  respond: Parameters<typeof scriptedModels>[0],
  options: { dataDir?: string; dir?: string } = {},
) {
  const { models, requests } = scriptedModels(respond);
  const w = await world({
    models,
    captain: false,
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
  });
  const ada = await w.agent("Ada");
  const project = await w.project(
    options.dir === undefined ? {} : { path: options.dir },
  );
  const group = await w.group(project.id, [ada.id], "deploys");
  await w.watch(group.id);
  return { w, ada, project, group, requests };
}
type Room = Awaited<ReturnType<typeof room>>;

const make = (
  r: Pick<Room, "w" | "ada" | "group">,
  title: string,
  extra: { workspace?: "local" | "worktree"; dependsOn?: string[] } = {},
): BoardTaskDetail =>
  r.w.host.product.board.create(
    {
      title,
      description: `Do ${title}`,
      status: "todo",
      conversationId: r.group.id,
      workspace: extra.workspace ?? "local",
      ...(extra.dependsOn === undefined
        ? {}
        : { dependsOn: extra.dependsOn.map((task) => ({ task })) }),
    },
    { kind: "agent", agentId: r.ada.id },
  );

interface RunRow {
  id: string;
  status: string;
  session_id: string | null;
  continues_run_id: string | null;
  queue_reason: string | null;
}

const runsOf = (w: World, taskId: string): RunRow[] =>
  w.host.db
    .query<RunRow, [string]>(
      "SELECT id, status, session_id, continues_run_id, queue_reason FROM task_run WHERE task_id = ? ORDER BY created_at, rowid",
    )
    .all(taskId);

const statuses = (w: World, taskId: string): string =>
  runsOf(w, taskId)
    .map((run) => run.status)
    .join();

const statusOf = (w: World, taskId: string) =>
  w.host.product.board.detail(taskId)!.status;

const watchesOf = (w: World, taskId: string) =>
  w.host.product.watches.store.ofTask(taskId);

/** Make every active watch due now, and let the scheduler check them. */
async function checkNow(w: World): Promise<void> {
  w.host.db.run(
    "UPDATE task_watch SET next_check_at = 0 WHERE status = 'active'",
  );
  await w.host.product.watches.scheduler.tick();
}

/** The executor's user turns after its first, in order: what woke it. */
const wakes = (requests: Request[], number: number): string[] =>
  requests
    .filter(
      (request) =>
        isRun(request) &&
        request.lastRole === "user" &&
        numberOf(request) === number &&
        request.last.includes(WAKE),
    )
    .map((request) => request.last);

/** A task parked: its first run completed, its watch active. */
async function parked(w: World, taskId: string): Promise<void> {
  await until(
    () =>
      statuses(w, taskId) === "completed" &&
      watchesOf(w, taskId).some((watch) => watch.status === "active"),
  );
}

// ---- Tests ------------------------------------------------------------------------------------

describe("wait_external parks the run and frees its slot", () => {
  it("with one slot: A parks, queued B starts at once, A's dependent stays blocked, and A wakes in its session", async () => {
    const outside = await outsideWorld("PENDING");
    let a: BoardTaskDetail | undefined;
    const r = await room(
      executor(() => outside.url, { waiter: () => a?.number }),
      { dir: await repo() },
    );
    const machine = r.w.client
      .section<{ id: string; kind: string }[]>("machines", "list")!
      .find((m) => m.kind === "primary")!;
    await r.w.client.call("machines", "setMaxActiveRuns", {
      machineId: machine.id,
      maxActiveRuns: 1,
    });
    a = make(r, "A", { workspace: "worktree" });
    const b = make(r, "B");
    const c = make(r, "C", { dependsOn: [a.id] });

    await parked(r.w, a.id);
    // B had no slot while A ran; it starts as soon as A parks, and A has not woken.
    await until(() => statuses(r.w, b.id) === "completed");
    expect(statusOf(r.w, b.id)).toBe("in_review");
    const [watch] = watchesOf(r.w, a.id);
    expect(watch!.status).toBe("active");
    expect(watch!.currentState).toBe("pending");
    expect(watch!.headCommit).toMatch(/^[0-9a-f]{40}$/);
    // A is still in progress, with its worktree, and what depends on it has not started.
    expect(statusOf(r.w, a.id)).toBe("in_progress");
    const worktree = r.w.host.product.board.detail(a.id)!.workspace!.path!;
    expect(existsSync(worktree)).toBe(true);
    expect(statuses(r.w, c.id)).toBe("queued");
    expect(runsOf(r.w, c.id)[0]!.queue_reason).toBe("waiting_deps");
    expect(
      r.w.host.product.board
        .activity(a.id)
        .some(
          (entry) =>
            entry.kind === "watch" &&
            entry.body === null &&
            entry.data.event === "parked" &&
            entry.data.summary === "the staging deploy" &&
            entry.data.state === "pending" &&
            typeof entry.data.expiresAt === "number",
        ),
    ).toBe(true);

    // The deploy moves: building, then ready. A wakes in the session its first run worked in.
    outside.set("BUILDING");
    await checkNow(r.w);
    expect(watchesOf(r.w, a.id)[0]!.currentState).toBe("building");
    expect(statuses(r.w, a.id)).toBe("completed");
    outside.set("READY v42");
    await checkNow(r.w);
    await until(() => statuses(r.w, a.id) === "completed,completed");
    const [first, second] = runsOf(r.w, a.id);
    expect(second!.continues_run_id).toBe(first!.id);
    expect(second!.session_id).toBe(first!.session_id);
    expect(watchesOf(r.w, a.id)[0]!.status).toBe("woken");
    const [woke] = wakes(r.requests, a.number);
    expect(woke).toContain('it reached "ready" (Deploy ready)');
    expect(woke).toContain("pending → building (Deploy building)");
    expect(woke).toContain("building → ready (Deploy ready)");
    expect(woke).toContain("READY v42");
    expect(woke).toContain("HANDOFF: smoke-test the deploy, then report.");
    expect(statusOf(r.w, a.id)).toBe("in_review");
    // Structured woken watch event was recorded on the timeline.
    expect(
      r.w.host.product.board
        .activity(a.id)
        .some(
          (entry) =>
            entry.kind === "watch" &&
            entry.body === null &&
            entry.data.event === "woken" &&
            entry.data.summary === "the staging deploy" &&
            entry.data.state === "ready" &&
            entry.data.wokeExecutor === true,
        ),
    ).toBe(true);
    // Reviewed, A lets C go.
    await until(() => statuses(r.w, c.id) === "completed");
  });

  it("returns at once when the first check already wakes, and keeps nothing", async () => {
    const outside = await outsideWorld("READY now");
    const r = await room(executor(() => outside.url));
    const task = make(r, "Already");
    await until(() => statuses(r.w, task.id) === "completed");
    expect(watchesOf(r.w, task.id)).toEqual([]);
    const answer = r.requests.find(
      (request) =>
        request.lastRole === "toolResult" &&
        request.last.startsWith("Nothing to wait for"),
    );
    expect(answer!.last).toContain('reached "ready"');
    expect(statusOf(r.w, task.id)).toBe("in_review");
  });

  it("refuses a machine that cannot wake, for the live run to fix", async () => {
    const outside = await outsideWorld("PENDING");
    let tries = 0;
    const r = await room(
      executor(() => outside.url, {
        machine: () => {
          tries++;
          const machine = machineFor(outside.url);
          // First a machine whose wake states nothing reaches, then the right one.
          return tries === 1
            ? {
                ...machine,
                states: { ...machine.states, pending: { label: "x", on: [] } },
              }
            : machine;
        },
      }),
    );
    // The scripted executor asks again after an error, as a model fixing its call would.
    const task = make(r, "Fixable");
    await until(() =>
      r.requests.some(
        (request) =>
          request.lastRole === "toolResult" &&
          request.last.includes("The watch was not kept"),
      ),
    );
    const refused = r.requests.find((request) =>
      request.last.includes("The watch was not kept"),
    )!;
    expect(refused.last).toMatch(/wake/);
    // Fixed, the same run's next call keeps the watch: one, from the second try.
    await parked(r.w, task.id);
    expect(watchesOf(r.w, task.id)).toHaveLength(1);
    expect(tries).toBe(2);
  });
});

describe("a watch across a restart", () => {
  it("resumes checking from the state and vars it had, and wakes the same session", async () => {
    const dataDir = await tempDir();
    const dir = await repo();
    const outside = await outsideWorld("PENDING");
    const respond = executor(() => outside.url);
    const r = await room(respond, { dataDir, dir });
    const task = make(r, "Survives", { workspace: "worktree" });
    await parked(r.w, task.id);
    outside.set("BUILDING");
    await checkNow(r.w);
    r.w.host.db.run(
      `UPDATE task_watch SET vars_json = '{"seen":1}' WHERE status = 'active'`,
    );
    const before = watchesOf(r.w, task.id)[0]!;
    expect(before.currentState).toBe("building");
    const hits = outside.state.hits;
    await r.w.host.close();

    // A new process on the same data: nothing of the watch was in the old one's memory.
    const { models, requests } = scriptedModels(respond);
    const again = await world({ dataDir, models, captain: false });
    const after = again.host.product.watches.store.get(before.id)!;
    expect(after).toMatchObject({
      status: "active",
      currentState: "building",
      phaseLabel: "Deploy building",
      vars: { seen: 1 },
      history: before.history,
      nextCheckAt: before.nextCheckAt,
    });
    // It was not due yet, so the restart checked nothing.
    expect(outside.state.hits).toBe(hits);
    outside.set("READY after restart");
    await checkNow(again);
    await until(() => statuses(again, task.id) === "completed,completed");
    const [first, second] = runsOf(again, task.id);
    expect(second!.session_id).toBe(first!.session_id);
    const woke = wakes(requests, task.number)[0]!;
    expect(woke).toContain("building → ready");
    expect(woke).toContain("READY after restart");
    // The session it woke in remembers its first run: the brief is above the wake.
    const turn = requests.find((request) => request.last === woke)!;
    expect(turn.transcript[0]).toContain(`task #${task.number}`);
  });

  it("checks a watch that fell due while the host was down as soon as it starts", async () => {
    const dataDir = await tempDir();
    const outside = await outsideWorld("PENDING");
    const respond = executor(() => outside.url);
    const r = await room(respond, { dataDir });
    const task = make(r, "Overdue");
    await parked(r.w, task.id);
    await r.w.host.close();
    outside.set("READY while down");
    // Due while nothing ran.
    const db = openDatabase(databasePath(dataDir));
    db.run("UPDATE task_watch SET next_check_at = 0");
    db.close();
    const { models } = scriptedModels(respond);
    const again = await world({ dataDir, models, captain: false });
    await until(() => statuses(again, task.id) === "completed,completed");
    expect(watchesOf(again, task.id)[0]!.status).toBe("woken");
  });
});

describe("what ends a wait besides its checks", () => {
  it("a comment cancels the watch and wakes the executor with the comment and what the wait saw", async () => {
    const outside = await outsideWorld("PENDING");
    const r = await room(executor(() => outside.url));
    const task = make(r, "Talked to");
    await parked(r.w, task.id);
    outside.set("BUILDING");
    await checkNow(r.w);
    await r.w.client.call("tasks", "comment", {
      taskId: task.id,
      body: "Skip the deploy, ship it.",
    });
    expect(watchesOf(r.w, task.id)[0]!.status).toBe("cancelled");
    await until(() => statuses(r.w, task.id) === "completed,completed");
    const woke = wakes(r.requests, task.number)[0]!;
    expect(woke).toContain("Skip the deploy, ship it.");
    expect(woke).toContain("a comment on the task ended it");
    expect(woke).toContain('now: "building" (Deploy building)');
    expect(woke).toContain("HANDOFF: smoke-test the deploy, then report.");
    // The ended watch is not checked again.
    const hits = outside.state.hits;
    await checkNow(r.w);
    expect(outside.state.hits).toBe(hits);
  });

  it("done and cancelled cancel the watch; other status moves leave it", async () => {
    const outside = await outsideWorld("PENDING");
    const r = await room(executor(() => outside.url));
    const [one, two] = [make(r, "One"), make(r, "Two")];
    await parked(r.w, one.id);
    await parked(r.w, two.id);
    for (const status of ["blocked", "in_review", "todo", "in_progress"]) {
      await r.w.client.call("tasks", "update", { taskId: one.id, status });
      expect(watchesOf(r.w, one.id)[0]!.status).toBe("active");
    }
    await r.w.client.call("tasks", "update", {
      taskId: one.id,
      status: "done",
    });
    expect(watchesOf(r.w, one.id)[0]!.status).toBe("cancelled");
    await r.w.client.call("tasks", "update", {
      taskId: two.id,
      status: "cancelled",
    });
    expect(watchesOf(r.w, two.id)[0]!.status).toBe("cancelled");
    // Neither wakes later, whatever the deploy does.
    outside.set("READY");
    await checkNow(r.w);
    expect(statuses(r.w, one.id)).toBe("completed");
    expect(statuses(r.w, two.id)).toBe("completed");
  });

  it("a rerun cancels the watch", async () => {
    const outside = await outsideWorld("PENDING");
    let waitOnce = true;
    const r = await room(
      executor(() => outside.url, {
        waiter: () => (waitOnce ? undefined : -1),
      }),
    );
    const task = make(r, "Again");
    await parked(r.w, task.id);
    waitOnce = false;
    await r.w.client.call("tasks", "rerun", { taskId: task.id });
    expect(watchesOf(r.w, task.id)[0]!.status).toBe("cancelled");
    await until(() => statuses(r.w, task.id) === "completed,completed");
    expect(runsOf(r.w, task.id)[1]!.continues_run_id).toBeNull();
  });
});

describe("probe failures", () => {
  it("wake the executor with an alert once maxProbeFailures in a row is reached", async () => {
    const outside = await outsideWorld("PENDING");
    const r = await room(executor(() => outside.url));
    const task = make(r, "Unreachable");
    await parked(r.w, task.id);
    await outside.close();
    await checkNow(r.w);
    const once = watchesOf(r.w, task.id)[0]!;
    expect(once).toMatchObject({ status: "active", consecutiveFailures: 1 });
    expect(once.lastError).not.toBeNull();
    expect(once.lastEffects[0]).toMatchObject({ name: "probe.http" });
    expect(statuses(r.w, task.id)).toBe("completed");
    await checkNow(r.w);
    expect(watchesOf(r.w, task.id)[0]!).toMatchObject({
      status: "failed",
      consecutiveFailures: 2,
    });
    await until(() => statuses(r.w, task.id) === "completed,completed");
    const woke = wakes(r.requests, task.number)[0]!;
    expect(woke).toContain("ALERT: its checks failed 2 times in a row");
  });

  it("an answer between failures resets the count", async () => {
    const outside = await outsideWorld("PENDING");
    const r = await room(executor(() => outside.url));
    const task = make(r, "Flaky");
    await parked(r.w, task.id);
    const url = outside.url;
    await outside.close();
    await checkNow(r.w);
    expect(watchesOf(r.w, task.id)[0]!.consecutiveFailures).toBe(1);
    // The same address answers again.
    const port = Number(new URL(url).port);
    const back = createServer((_q, s) => s.end("BUILDING"));
    servers.push(back);
    await new Promise<void>((resolve) =>
      back.listen(port, "127.0.0.1", resolve),
    );
    await checkNow(r.w);
    expect(watchesOf(r.w, task.id)[0]!).toMatchObject({
      status: "active",
      consecutiveFailures: 0,
      currentState: "building",
    });
  });
});

describe("one wake per watch", () => {
  it("concurrent passes, an event and a late comment make one woken run", async () => {
    const outside = await outsideWorld("PENDING");
    const r = await room(executor(() => outside.url));
    const task = make(r, "Once");
    await parked(r.w, task.id);
    outside.set("READY");
    r.w.host.db.run(
      "UPDATE task_watch SET next_check_at = 0 WHERE status = 'active'",
    );
    const { scheduler } = r.w.host.product.watches;
    const concerned = scheduler.ingestExternalEvent({
      source: "http",
      url: outside.url,
    });
    expect(concerned).toBe(1);
    await Promise.all([scheduler.tick(), scheduler.tick(), scheduler.tick()]);
    await until(() => statuses(r.w, task.id) === "completed,completed");
    await checkNow(r.w);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(statuses(r.w, task.id)).toBe("completed,completed");
    expect(watchesOf(r.w, task.id).map((watch) => watch.status)).toEqual([
      "woken",
    ]);
    expect(wakes(r.requests, task.number)).toHaveLength(1);
    // The ended watch is not cancelled by a comment that comes after it: that is only a comment.
    expect(r.w.host.product.watches.store.cancelOf(task.id)).toBeUndefined();
  });
});

describe("the self-wake fuse", () => {
  it("blocks the task after three waits in a row that only timed out, with nothing committed", async () => {
    const outside = await outsideWorld("PENDING");
    // Woken by a timeout, Ada waits again.
    const r = await room(
      executor(() => outside.url, {
        onWake: () =>
          call("wait_external", {
            summary: "the staging deploy",
            watch: machineFor(outside.url),
          }),
      }),
    );
    const task = make(r, "Stuck");
    for (let round = 1; round <= 3; round++) {
      await until(
        () =>
          watchesOf(r.w, task.id).length === round &&
          watchesOf(r.w, task.id).at(-1)!.status === "active" &&
          runsOf(r.w, task.id).every((run) => run.status === "completed"),
      );
      expect(watchesOf(r.w, task.id).at(-1)!.consecutiveTimeouts).toBe(
        round - 1,
      );
      r.w.host.db.run(
        "UPDATE task_watch SET expires_at = 0 WHERE status = 'active'",
      );
      await r.w.host.product.watches.scheduler.tick();
      expect(watchesOf(r.w, task.id).at(-1)!.status).toBe("timed_out");
    }
    await until(() => statusOf(r.w, task.id) === "blocked");
    expect(watchesOf(r.w, task.id)).toHaveLength(3);
    await until(() =>
      runsOf(r.w, task.id).every((run) => run.status === "completed"),
    );
    const refusal = r.requests.find(
      (request) =>
        request.lastRole === "toolResult" &&
        request.last.startsWith("Not waiting again"),
    );
    expect(refusal).toBeDefined();
    expect(
      r.w.host.product.board
        .activity(task.id)
        .some((entry) => entry.body?.startsWith("Blocked: 3 waits in a row")),
    ).toBe(true);
  });

  it("a wait that saw the outside move does not count toward it", async () => {
    const outside = await outsideWorld("PENDING");
    const r = await room(
      executor(() => outside.url, {
        onWake: () =>
          call("wait_external", {
            summary: "the staging deploy",
            watch: machineFor(outside.url),
          }),
      }),
    );
    const task = make(r, "Moving");
    await parked(r.w, task.id);
    outside.set("BUILDING");
    await checkNow(r.w);
    r.w.host.db.run(
      "UPDATE task_watch SET expires_at = 0 WHERE status = 'active'",
    );
    outside.set("PENDING");
    await r.w.host.product.watches.scheduler.tick();
    await until(
      () =>
        watchesOf(r.w, task.id).length === 2 &&
        watchesOf(r.w, task.id)[1]!.status === "active",
    );
    expect(watchesOf(r.w, task.id)[1]!.consecutiveTimeouts).toBe(0);
  });
});

// ---- Background work is not an external wait --------------------------------------------------

/** Call one of eta's tools the way Claude Code does: over the MCP server the session was given. */
async function callHostTool(
  turn: ScriptedTurn,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const server = turn.options.mcpServers?.find((entry) => entry.name === "eta");
  if (server === undefined || !("url" in server))
    throw new Error("the session was not given eta's tools");
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      ...server.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const reply = (await response.json()) as {
    result?: { content: { text?: string }[] };
    error?: { message: string };
  };
  if (reply.result === undefined)
    throw new Error(reply.error?.message ?? "no result");
  return reply.result.content.map((part) => part.text ?? "").join("");
}

describe("background work pending", () => {
  it("is not parked: the run is told to end its turn and let the runtime wake it", async () => {
    const outside = await outsideWorld("PENDING");
    const answers: string[] = [];
    const builds: ScriptedTask[] = [];
    const sessions: Session[] = [];
    const NOTIFICATION =
      "<task-notification>build completed</task-notification>";
    const scripted = scriptedRuntime({
      id: "claude",
      turn: async (turn) => {
        if (turn.input === NOTIFICATION) {
          await turn.tool("mcp__eta__finish_task", "{}", async () =>
            callHostTool(turn, "finish_task", { summary: "Built." }),
          );
          return;
        }
        builds.push(
          turn.task({
            taskType: "shell",
            description: "make build",
            background: true,
          }),
        );
        await turn.tool("mcp__eta__wait_external", "{}", async () => {
          const answer = await callHostTool(turn, "wait_external", {
            summary: "the build",
            watch: machineFor(outside.url),
          });
          answers.push(answer);
          return answer;
        });
        turn.say("Ending my turn; the build will wake me.");
      },
    });
    const runtime: Runtime = {
      ...scripted,
      session: async (installation, options, context) => {
        const session = await scripted.session(installation, options, context);
        sessions.push(session);
        return session;
      },
    };
    const w = await world({
      captain: false,
      runtimes: createOarRuntimes({
        registry: createRuntimeRegistry([runtime]),
      }),
    });
    const agent = await w.agent("Ada", { runtime: "claude" });
    const project = await w.project();
    const group = await w.group(project.id, [agent.id]);
    await w.watch(group.id);
    const task = w.host.product.board.create(
      {
        title: "Build",
        description: "Run the build",
        status: "todo",
        conversationId: group.id,
        workspace: "local",
      },
      { kind: "agent", agentId: agent.id },
    );
    await until(() => answers.length === 1);
    expect(answers[0]).toMatch(
      /^Not waiting: 1 task\(s\) you started still run in the background\. That is not an external wait\. End your turn now; the runtime wakes you/,
    );
    expect(watchesOf(w, task.id)).toEqual([]);
    // The run is not parked: it waits on the runtime, and the build's own turn finishes it.
    // Wait until the first turn has settled into `waitBackground` before ending the build.
    await until(
      () =>
        sessions.at(-1)?.status().value.kind === "idle" &&
        !w.host.server.sessions
          .openSessions()
          .some((entry) => entry.session.runner.running),
    );
    expect(statuses(w, task.id)).toBe("running");
    builds[0]!.end("completed", { summary: "done" });
    await sessions.at(-1)!.queue(NOTIFICATION);
    await until(() => statuses(w, task.id) === "completed");
    expect(statusOf(w, task.id)).toBe("in_review");
  });
});

// ---- The runtime's process while the task waits (D4) ------------------------------------------

/** Whether a process is there (signal 0 asks without sending anything). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A line the fake ACP agent acts on: call this host tool with these arguments. */
const directive = (name: string, args: Record<string, unknown>): string =>
  `[[call ${name} ${Buffer.from(JSON.stringify(args)).toString("base64url")}]]`;

describe("the runtime's process while the task waits", () => {
  it("is let go once the run parks (its pid exits), and the wake resumes the same session", async () => {
    const outside = await outsideWorld("PENDING");
    const warnings: string[] = [];
    const { models } = scriptedModels(() => {
      throw new Error("an eta model was asked");
    });
    const w = await world({
      models,
      captain: false,
      warn: (message) => warnings.push(message),
    });
    const fake = fakeAgent("fake");
    await w.client.call("acp", "save", { agent: fake.config });
    const ace = await w.agent("Ace", { runtime: "acp.fake" });
    const project = await w.project();
    const group = await w.group(project.id, [ace.id], "deploys");
    await w.watch(group.id);
    // Woken, the agent reads the handoff and reports: the directive rides in it.
    const report = directive("finish_task", { summary: "Deploy checked." });
    const task = w.host.product.board.create(
      {
        title: "Deploy",
        description: `Wait for the staging deploy. ${directive(
          "wait_external",
          {
            summary: "the staging deploy",
            watch: machineFor(outside.url, { handoff: `Then: ${report}` }),
          },
        )}`,
        status: "todo",
        conversationId: group.id,
        workspace: "local",
      },
      { kind: "agent", agentId: ace.id },
    );

    await parked(w, task.id);
    // The run's session (saving the agent checked it with a session of its own first).
    const opened = fake
      .log()
      .find((entry) => entry.method === "session/prompt")!;
    expect(opened.pid).toBeGreaterThan(0);
    // The run parked and its slot is free; the agent's process goes too.
    await until(
      () =>
        !alive(opened.pid) &&
        warnings.some((message) => message.includes("parked: let")),
    );
    expect(warnings.join("\n")).toMatch(
      /parked: let the runtime process of session \S+ go; the wake resumes it/,
    );
    expect(fake.log().filter((entry) => entry.method === "eta/tool")).toEqual([
      expect.objectContaining({
        name: "wait_external",
        answer: expect.stringMatching(/^Waiting on/),
      }),
    ]);

    outside.set("READY v42");
    await checkNow(w);
    await until(() => statuses(w, task.id) === "completed,completed");
    const [first, second] = runsOf(w, task.id);
    expect(second!.continues_run_id).toBe(first!.id);
    expect(second!.session_id).toBe(first!.session_id);
    // A new process picked the agent's own session up again, and the wake was said into it.
    const resumed = fake
      .log()
      .find((entry) => entry.method === "session/resume")!;
    expect(resumed.sessionId).toBe(opened.sessionId);
    expect(resumed.pid).not.toBe(opened.pid);
    const prompts = fake
      .log()
      .filter((entry) => entry.method === "session/prompt");
    expect(prompts.map((entry) => entry.sessionId)).toEqual([
      opened.sessionId,
      opened.sessionId,
    ]);
    expect(prompts[1]!.text).toContain(WAKE);
    expect(prompts[1]!.pid).toBe(resumed.pid);
    expect(
      fake
        .log()
        .filter(
          (entry) =>
            entry.method === "session/new" &&
            entry.sessionId === opened.sessionId,
        ),
    ).toHaveLength(1);
    expect(statusOf(w, task.id)).toBe("in_review");
    expect(watchesOf(w, task.id)[0]!.status).toBe("woken");
  });

  it("is kept while the runtime still runs work in the background", async () => {
    const outside = await outsideWorld("PENDING");
    const warnings: string[] = [];
    const sessions: Session[] = [];
    const builds: ScriptedTask[] = [];
    const scripted = scriptedRuntime({
      id: "claude",
      turn: async (turn) => {
        // It parks first, then starts a build in the background before its turn ends.
        await turn.tool("mcp__eta__wait_external", "{}", async () =>
          callHostTool(turn, "wait_external", {
            summary: "the staging deploy",
            watch: machineFor(outside.url),
          }),
        );
        builds.push(
          turn.task({
            taskType: "shell",
            description: "make build",
            background: true,
          }),
        );
        turn.say("Parked, with a build going.");
      },
    });
    const runtime: Runtime = {
      ...scripted,
      session: async (installation, options, context) => {
        const session = await scripted.session(installation, options, context);
        sessions.push(session);
        return session;
      },
    };
    const w = await world({
      captain: false,
      warn: (message) => warnings.push(message),
      runtimes: createOarRuntimes({
        registry: createRuntimeRegistry([runtime]),
      }),
    });
    const agent = await w.agent("Ada", { runtime: "claude" });
    const project = await w.project();
    const group = await w.group(project.id, [agent.id]);
    await w.watch(group.id);
    const task = w.host.product.board.create(
      {
        title: "Deploy",
        description: "Wait for the deploy",
        status: "todo",
        conversationId: group.id,
        workspace: "local",
      },
      { kind: "agent", agentId: agent.id },
    );
    await parked(w, task.id);
    await until(() =>
      warnings.some((message) => message.includes("parked: kept")),
    );
    expect(warnings.join("\n")).toMatch(
      /parked: kept the runtime process of session \S+, which still runs 1 task\(s\) in the background/,
    );
    expect(warnings.join("\n")).not.toContain("parked: let the runtime");
    const exited = sessions[0]!
      .records()
      .some(
        (record) => record.kind === "response" && record.body.kind === "exited",
      );
    expect(exited).toBe(false);
    expect(sessions).toHaveLength(1);
    expect(builds).toHaveLength(1);
  });
});
