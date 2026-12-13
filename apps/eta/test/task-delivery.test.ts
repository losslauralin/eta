/**
 * Before an executor reports a task done, its result has to be where the user can see it. The
 * brief says how (`jj commit` on a first delivery, `jj squash` on a rework, and nothing pushed
 * unless the project asks for it); `finish_task` with in_review then looks at the workspace and
 * notes what is still only in it (changes no remote has) and refuses a workspace that cannot be
 * delivered as it stands (unsealed work in `@`, conflicts, `.eta/` mixed into a sealed change, a
 * drifted head). `jj` runs for real, in temporary repositories.
 */
import type { BoardTaskDetail } from "@eta/client-contracts";
import type { Request } from "./support/models";
import type { World } from "./support/world";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalTransport, shellQuote } from "@eta/ssh";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jjUndelivered } from "../src/tasks/jj/lifecycle";
import {
  jjDelivering,
  jjUndeliveredNote,
  jjUpstreamNotice,
} from "../src/tasks/jj/prompts";
import { JjStore } from "../src/tasks/jj/store";
import { undeliveredNote } from "../src/tasks/runner";
import { undelivered } from "../src/tasks/workspace";
import { until } from "./support/client";
import { call, say, scriptedModels } from "./support/models";
import { world } from "./support/world";

const transport = new LocalTransport();
/** One shell command as eta itself runs it: the system `jj`, with a timeout. */
const sh = async (cmd: string): Promise<string> => {
  const r = await transport.run(cmd, {
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout;
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "eta-delivery-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A `jj` repository (colocated) with one commit, at `dir/repo`. */
async function repository(): Promise<string> {
  const path = join(dir, "repo");
  await sh(
    `cd ${shellQuote(dir)} && jj git init --colocate repo && cd repo && jj config set --repo user.name t && jj config set --repo user.email t@t && jj commit -m init`,
  );
  return path;
}

describe("what a workspace has not delivered", () => {
  it("notes the work left unsealed in @", async () => {
    const repo = await repository();
    await writeFile(join(repo, "a.txt"), "a");
    await writeFile(join(repo, "b.txt"), "b");
    const found = await undelivered(transport, repo);
    expect(found).toMatchObject({
      uncommitted: true,
      changes: 2,
      changed: ["a.txt", "b.txt"],
      unpushed: 0,
      hasRemote: false,
    });
    const note = undeliveredNote(found!, repo)!;
    expect(note).toContain("Not delivered yet");
    expect(note).toContain("holds 2 unsealed changes (a.txt, b.txt)");
    expect(note).not.toContain("no remote");
  });

  it("leaves eta's own project memory out", async () => {
    const repo = await repository();
    await mkdir(join(repo, ".eta"));
    await writeFile(join(repo, ".eta", "MEMORY.md"), "# eta memory");
    const found = await undelivered(transport, repo);
    expect(found).toMatchObject({
      uncommitted: false,
      changes: 0,
      unpushed: 0,
    });
    expect(undeliveredNote(found!, repo)).toBeUndefined();
  });

  it("says nothing once the change is sealed", async () => {
    const repo = await repository();
    await writeFile(join(repo, "a.txt"), "a");
    await sh(`cd ${shellQuote(repo)} && jj commit -m a`);
    const found = await undelivered(transport, repo);
    expect(found).toMatchObject({ uncommitted: false, changes: 0 });
    expect(undeliveredNote(found!, repo)).toBeUndefined();
  });

  it("counts the changes no remote has when the project requires a push", async () => {
    const repo = await repository();
    await writeFile(join(repo, "a.txt"), "a");
    await sh(`cd ${shellQuote(repo)} && jj commit -m a`);
    const found = await jjUndelivered(transport, repo, {
      projectId: "p",
      defaultBaseRevset: "trunk()",
      setupCommand: null,
      requireRemotePush: true,
      updatedAt: 0,
    });
    // The initial commit and the task's own: with no remote at all, no bookmark contains either.
    expect(found).toMatchObject({ uncommitted: false, hasRemote: false });
    expect(found!.unpushed).toBeGreaterThan(0);
    expect(undeliveredNote({ ...found!, branch: null }, repo)).toContain(
      "The repository has no remote, so",
    );
  });

  it("gives nothing for a directory that is not a jj workspace, or is not there", async () => {
    expect(await undelivered(transport, dir)).toBeNull();
    expect(await undelivered(transport, join(dir, "nowhere"))).toBeNull();
  });
});

describe("what an executor is told about isolation", () => {
  const state = {
    workspaceName: "eta-task-1",
    workspacePath: "/w/task-1",
    baseChangeIds: ["base"],
    headChangeId: "head",
  };
  const pushConfig = {
    projectId: "p",
    defaultBaseRevset: "trunk()",
    setupCommand: null,
    requireRemotePush: true,
    updatedAt: 0,
  };
  const first = jjDelivering("eta/task-1", false, false, state);
  const rework = jjDelivering("eta/task-1", false, true, state);
  const local = jjDelivering(null, false, false, undefined);

  it("gives a worktree executor the four isolation guardrails", () => {
    for (const text of [first, rework]) {
      // Main line and landing are not the task workspace's.
      expect(text).toContain("isolated task workspace (`eta-task-<N>`)");
      expect(text).toContain(
        "never move or rewrite `main`, `trunk()` or any shared bookmark",
      );
      expect(text).toContain("never run landing here");
      // No absorb and no rewriting ancestors or another task's commits.
      expect(text).toContain("Never run `jj absorb`");
      expect(text).toContain(
        "`jj rebase` over ancestors or another task's commit",
      );
      // Other workspaces and the main checkout's `default@` are off-limits.
      expect(text).toContain(
        "`jj workspace add`, `jj workspace forget`, `jj workspace rename`",
      );
      expect(text).toContain("`default@`");
      // Nothing injects `JJ_EDITOR=false` any more, so every command runs
      // non-interactively.
      expect(text).toContain("--no-pager --color=never");
      expect(text).toContain("never use `-i`");
      expect(text).toContain("without `-m`");
    }
  });

  it("leaves a local task out of the worktree-only isolation rules", () => {
    expect(local).toContain("Never run a bare `git` command");
    expect(local).toContain("Never rewrite history repo-wide");
    expect(local).not.toContain("isolated task workspace");
    expect(local).not.toContain("eta-task-<N>");
    expect(local).not.toContain("`jj absorb`");
    expect(local).not.toContain("`default@`");
  });

  it("drops the merge backdoor and allows only this task's own bookmark on push", () => {
    const push = jjDelivering("eta/task-1", false, false, state, pushConfig);
    const localPush = jjDelivering(null, false, false, undefined, pushConfig);
    for (const text of [push, localPush]) {
      expect(text).not.toContain("unless the task says to");
      expect(text).not.toContain("do not merge unless");
    }
    expect(push).toContain("This is an anonymous jj workspace");
    expect(push).toContain("`jj bookmark create eta/task-1 -r @-`");
    expect(push).toContain("`jj git push --bookmark eta/task-1`");
    expect(push).toContain(
      "Never move, rewrite or push over `main`, `trunk()` or any other shared bookmark",
    );
    expect(push).toContain("do not run landing");
    expect(localPush).toContain(
      "never move `main`, `trunk()` or any shared bookmark",
    );
    expect(first).toContain(
      "never merge and never move `main`, `trunk()` or any shared bookmark",
    );
  });

  it("keeps .eta/ out of a first delivery and an undelivered workspace", () => {
    expect(first).toContain("`-- ~.eta`");
    expect(first).toContain("`jj show -r @- --stat`");
    expect(rework).toContain("`-- ~.eta`");
    const note = jjUndeliveredNote(
      {
        hasConflict: false,
        conflictFiles: [],
        uncommitted: true,
        changes: 1,
        changed: ["a.txt"],
        hasRemote: false,
        unpushed: 0,
        headChangeId: null,
        headCommitId: null,
      },
      "/w/task-1",
    );
    expect(note).toContain("`-- ~.eta`");
    expect(note).toContain("`jj show -r @- --stat`");
    expect(note).toContain("`.eta/`");
  });

  it("says an in_review dependent is refreshed, not left where it is", () => {
    const notice = jjUpstreamNotice([{ number: 7, status: "in_review" }]) ?? "";
    expect(notice).toContain("`jj workspace update-stale`");
    expect(notice).toContain("refreshes its workspace onto the new commit");
    expect(notice).not.toContain("stays where it is");
  });
});

/* ------------------------------------------------------------------ on a host */

const onTask = (request: Request): boolean =>
  request.system.includes("In this task you are");

/**
 * A host whose executor, Ada, leaves `leave` in its workspace (if anything) and then reports.
 * Every result `finish_task` gave is kept, and so is the brief.
 */
async function room(options: {
  workspace: "worktree" | "local";
  repository: boolean;
  leave?: "dirty" | "sealed";
  status?: "in_review" | "blocked";
  requireRemotePush?: boolean;
}) {
  const results: string[] = [];
  const briefs: string[] = [];
  const { models } = scriptedModels(async (request) => {
    if (!onTask(request)) return say("ok");
    if (request.lastRole === "toolResult") {
      results.push(request.last);
      return say("done");
    }
    const brief = request.transcript[0] ?? "";
    briefs.push(brief);
    const where =
      /You work in (\S+), an isolated jj workspace/.exec(brief)?.[1] ??
      /the project's directory, (\S+), itself/.exec(brief)?.[1];
    if (where !== undefined) {
      const path = where.replace(/,$/, "");
      if (options.leave === "dirty")
        await writeFile(join(path, "wip.txt"), "wip");
      if (options.leave === "sealed") {
        await writeFile(join(path, "done.txt"), "done");
        await sh(`cd ${shellQuote(path)} && jj commit -m work`);
      }
    }
    return call("finish_task", {
      summary: "Did it.",
      status: options.status ?? "in_review",
    });
  });
  const w: World = await world({ models });
  const ada = await w.agent("Ada");
  const path = options.repository ? await repository() : undefined;
  const project = await w.project(path === undefined ? {} : { path });
  if (options.requireRemotePush === true) {
    new JjStore(w.host.db).upsertProjectConfig({
      projectId: project.id,
      requireRemotePush: true,
    });
  }
  const group = await w.group(project.id, [ada.id], "work");
  const task: BoardTaskDetail = w.host.product.board.create(
    {
      title: "Do it",
      description: "Do the thing.",
      status: "todo",
      conversationId: group.id,
      workspace: options.workspace,
    },
    { kind: "agent", agentId: ada.id },
  );
  await until(() => results.length > 0, 15_000);
  return { w, task, results, briefs };
}

describe("finish_task in a workspace", () => {
  it("refuses a finish_task with unsealed work, and leaves the task in progress", async () => {
    const r = await room({
      workspace: "worktree",
      repository: true,
      leave: "dirty",
    });
    expect(r.w.host.product.board.detail(r.task.id)?.status).toBe(
      "in_progress",
    );
    expect(r.results[0]).toContain("Refusing to finish");
    expect(r.results[0]).toContain("wip.txt");
    expect(r.results[0]).toContain('jj commit -m "<summary>" -- ~.eta');
    expect(r.results[0]).toContain("jj squash -- ~.eta");
    // Nothing was written as the report: no summary comment and no status move.
    expect(r.w.host.product.board.detail(r.task.id)?.comments).toBe(0);
  });

  it("says when the project requires a push and the change is on no remote", async () => {
    const r = await room({
      workspace: "worktree",
      repository: true,
      leave: "sealed",
      requireRemotePush: true,
    });
    expect(r.results[0]).toContain("Not delivered yet");
    expect(r.results[0]).toContain(
      "The repository has no remote, so the change up to",
    );
  });

  it("adds nothing when the change is sealed and no push is required", async () => {
    const r = await room({
      workspace: "worktree",
      repository: true,
      leave: "sealed",
    });
    expect(r.results[0]).toContain("is now [in_review]");
    expect(r.results[0]).not.toContain("Not delivered");
  });

  it("does not check a blocked report", async () => {
    const r = await room({
      workspace: "worktree",
      repository: true,
      leave: "dirty",
      status: "blocked",
    });
    expect(r.results[0]).toContain("is now [blocked]");
    expect(r.results[0]).not.toContain("Not delivered");
  });

  it("briefs the executor to seal its change, and not to push", async () => {
    const r = await room({
      workspace: "worktree",
      repository: true,
      leave: "sealed",
    });
    expect(r.briefs[0]).toContain("## Delivering the result");
    expect(r.briefs[0]).toContain(
      'seal it with `jj commit -m "<concise summary>"`',
    );
    expect(r.briefs[0]).toContain(
      "do not push to a remote and do not open a pull request",
    );
    expect(r.briefs[0]).toContain("Never run a bare `git` command");
    expect(r.briefs[0]).toContain("publish it as an artifact on the task");
  });
});

describe("finish_task in the project's own directory", () => {
  it("does not check a task in local mode, even in a dirty repository", async () => {
    const r = await room({
      workspace: "local",
      repository: true,
      leave: "dirty",
    });
    expect(r.results[0]).toContain("is now [in_review]");
    expect(r.results[0]).not.toContain("Not delivered");
    expect(r.briefs[0]).toContain("the project's directory, ");
    expect(r.briefs[0]).toContain("Finish locally: do not push to a remote");
  });

  it("does not check a project that is not a jj repository", async () => {
    const r = await room({ workspace: "local", repository: false });
    expect(r.results[0]).toContain("is now [in_review]");
    expect(r.results[0]).not.toContain("Not delivered");
  });
});

/* --------------------------------------------- one task's report is the next one's base */

/**
 * `R1 -> R2` with `requireDone: false`: R2 waits with a run queued, and R1's move to review is what
 * starts it. That move runs `pump`, which starts the run at once, and the run's workspace is cut
 * from what R1 produced (`resolveTaskParents` reads `eta_jj_task.head_change_id`). So R1's head has
 * to be settled before the status moves: settled after, R2 is cut from the baseline and silently
 * lacks the work it was told it depends on.
 */
describe("a task that waits for another's report", () => {
  it("starts on the change the other task reported, not on the baseline", async () => {
    const repo = await repository();
    await writeFile(join(repo, "baseline.txt"), "baseline");
    await sh(`cd ${shellQuote(repo)} && jj commit -m "the baseline"`);
    const changeOf = async (path: string, revset: string): Promise<string> =>
      (
        await sh(
          `cd ${shellQuote(path)} && jj log --no-graph -r "${revset}" -T 'change_id'`,
        )
      ).trim();
    // The baseline alone is where a task with nothing to build on starts.
    const baseline = await changeOf(repo, "@-");

    const results: string[] = [];
    const { models } = scriptedModels(async (request) => {
      if (!onTask(request)) return say("ok");
      if (request.lastRole === "toolResult") {
        results.push(request.last);
        return say("done");
      }
      const brief = request.transcript[0] ?? "";
      const number = Number(/task #(\d+)/.exec(brief)?.[1]);
      // The first task seals a change of its own; the second one has nothing to do.
      const where = /You work in (\S+), an isolated jj workspace/.exec(brief);
      if (number === 1 && where !== null) {
        const path = where[1]!.replace(/,$/, "");
        await writeFile(join(path, "from-r1.txt"), "r1");
        await sh(`cd ${shellQuote(path)} && jj commit -m "R1 work"`);
      }
      return call("finish_task", { summary: `#${number} done.` });
    });
    const w = await world({ models });
    const ada = await w.agent("Ada");
    const project = await w.project({ path: repo });
    const group = await w.group(project.id, [ada.id], "chain");
    const detail = (id: string): BoardTaskDetail =>
      w.host.product.board.detail(id)!;
    const make = (
      title: string,
      extra: { dependsOn?: { task: string }[] } = {},
    ): BoardTaskDetail =>
      w.host.product.board.create(
        {
          title,
          description: `Do ${title}`,
          status: "todo",
          conversationId: group.id,
          workspace: "worktree",
          dependsOn: extra.dependsOn,
        },
        { kind: "agent", agentId: ada.id },
      );

    const first = make("First");
    const second = make("Second", { dependsOn: [{ task: first.id }] });
    // The second one waits: its run is queued and it has no workspace yet.
    await until(
      () => detail(second.id).runs.at(-1)?.queueReason === "waiting_deps",
    );
    expect(detail(second.id).runs.at(-1)?.status).toBe("queued");
    expect(
      existsSync(join(w.host.dataDir, "worktrees", project.id, "task-2")),
    ).toBe(false);

    await until(() => detail(second.id).status === "in_review");

    // What the first one reported was on record when the second one was cut from it.
    const store = new JjStore(w.host.db);
    const reported = store.getTask(first.id)!;
    const started = store.getTask(second.id)!;
    expect(reported.headChangeId).not.toBeNull();
    expect(reported.headChangeId).not.toBe(baseline);
    expect(started.baseChangeIds).toEqual([reported.headChangeId]);
    expect(started.baseChangeIds).not.toContain(baseline);
    // And the workspace really sits on it: the second task's change is parented by the first's.
    expect(await changeOf(started.workspacePath, "@-")).toBe(
      reported.headChangeId,
    );
    expect(existsSync(join(started.workspacePath, "from-r1.txt"))).toBe(true);
    expect(results).toHaveLength(2);
  });
});

describe("coordinator task tools state the worktree landing boundary", () => {
  it("tells draft_task, create_task and comment_task to keep landing in the main checkout", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "conv-isolation-session",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    for (const name of ["draft_task", "create_task", "comment_task"]) {
      const description = tools.get(name)?.description ?? "";
      expect(description, name).toContain("`workspace: worktree`");
      expect(description, name).toContain("isolated jj workspace");
      expect(description, name).toContain(
        "do not tell its executor to move `main` or a shared bookmark",
      );
      expect(description, name).toContain("run landing there");
      expect(description, name).toContain(
        "landing belongs in the project's main checkout",
      );
      expect(description, name).toContain(
        "This applies only to `worktree` tasks",
      );
      expect(description, name).toContain(
        "`local` tasks work in the project directory itself",
      );
      expect(description, name).toContain(
        "ordinary repository operations (such as `jj git init`) are unaffected",
      );
    }
  });
});
