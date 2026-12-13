/**
 * A task's workspace, made and taken away: the thin seam `tasks/workspace.ts` over the `jj`
 * kernel, run against a real `jj` binary and a real `eta.sqlite` (the state of a workspace is
 * recorded there, and `removeWorktree` reads it for the workspace's name).
 *
 * A `jj` workspace is not a git worktree: it is a working copy of its own inside the repository,
 * the task's change is one change id, and "clean" means `@` holds nothing but eta's own files.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { LocalTransport } from "@eta/ssh";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databasePath, openDatabase } from "../src/db";
import { runJj } from "../src/tasks/jj/primitives";
import { JjStore } from "../src/tasks/jj/store";
import { prepareWorktree, removeWorktree } from "../src/tasks/workspace";

let dir: string;
let db: ReturnType<typeof openDatabase>;
let store: JjStore;
const transport = new LocalTransport();
const machineId = "m1";
const sh = async (cmd: string) => {
  const r = await transport.run(cmd, { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "eta-workspace-"));
  await sh(
    `cd '${dir}' && mkdir repo && cd repo && jj git init --colocate . && jj config set --repo user.name t && jj config set --repo user.email t@t && jj commit -m init`,
  );
  db = openDatabase(databasePath(await mkdtemp(join(tmpdir(), "eta-data-"))));
  store = new JjStore(db);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const repo = () => join(dir, "repo");

/** The commits the repository still holds as live, mutable changes. */
const mutableCommits = async (): Promise<string[]> =>
  (
    await runJj(
      transport,
      repo(),
      ["log", "--no-graph", "-r", "mutable()", "-T", 'commit_id ++ "\\n"'],
      { ignoreWorkingCopy: true },
    )
  )
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

const commitOf = async (cwd: string, revset: string): Promise<string> =>
  (
    await runJj(
      transport,
      cwd,
      ["log", "--no-graph", "-r", revset, "-T", "commit_id"],
      { ignoreWorkingCopy: true },
    )
  ).trim();

/** eta's project memory, written where the session works, as the harness writes it. */
const writeMemory = async (workspace: string): Promise<void> => {
  await mkdir(join(workspace, ".eta", "memory", "topics"), {
    recursive: true,
  });
  await writeFile(join(workspace, ".eta", "MEMORY.md"), "# memory\n");
  await writeFile(
    join(workspace, ".eta", "memory", "topics", "foo.md"),
    "# foo\n",
  );
  // Reading snapshots them: `@` now holds them, and nothing else.
  await runJj(transport, workspace, ["status"]);
};

const make = () =>
  prepareWorktree(transport, {
    projectPath: repo(),
    projectId: "p",
    number: 7,
    machineId,
    root: join(dir, "data"),
    taskId: "t7",
    title: "Seven",
    jjStore: store,
  });

describe("prepareWorktree", () => {
  it(
    "makes a jj workspace of its own, outside the project, and records it",
    async () => {
      const made = await make();
      expect(made.path).toBe(join(dir, "data", "worktrees", "p", "task-7"));
      expect(made.cwd).toBe(made.path);
      expect(made.branch).toBe("eta/task-7");
      expect(existsSync(made.path)).toBe(true);
      // A workspace in the repository, not a second clone of it, and the project is untouched.
      expect(await sh(`cd '${repo()}' && jj workspace list`)).toContain(
        "eta-task-7",
      );
      // The project's own working copy keeps its place: the workspace has its own.
      expect(
        await sh(
          `cd '${repo()}' && jj log --no-graph -r @ -T 'empty ++ "\\n"'`,
        ),
      ).toContain("true");
      expect(store.getTask("t7")).toMatchObject({
        workspaceName: "eta-task-7",
        workspacePath: made.path,
      });
      // A rerun finds its way back to the same files.
      expect((await make()).path).toBe(made.path);
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it(
    "starts the task's change at the base the task named",
    async () => {
      await sh(`cd '${repo()}' && jj bookmark create side-line -r @-`);
      const base = (
        await sh(
          `cd '${repo()}' && jj log --no-graph -r side-line -T 'commit_id ++ "\\n"'`,
        )
      ).trim();
      const made = await prepareWorktree(transport, {
        projectPath: repo(),
        projectId: "p",
        number: 8,
        machineId,
        root: join(dir, "data"),
        taskId: "t8",
        title: "Eight",
        base: "side-line",
        jjStore: store,
      });
      const parent = await sh(
        `cd '${made.path}' && jj log --no-graph -r @- -T 'commit_id ++ "\\n"'`,
      );
      expect(parent.trim()).toBe(base);
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it("refuses a project that is not a jj repository", async () => {
    await sh(`cd '${dir}' && mkdir plain`);
    await expect(
      prepareWorktree(transport, {
        projectPath: join(dir, "plain"),
        projectId: "p",
        number: 9,
        machineId,
        root: join(dir, "data"),
        taskId: "t9",
        title: "Nine",
        jjStore: store,
      }),
    ).rejects.toThrow(/not a jj repository/);
  });
});

describe("removeWorktree", () => {
  it(
    "removes a clean workspace and keeps the change it produced",
    async () => {
      const made = await make();
      await writeFile(join(made.path, "done.txt"), "done");
      await runJj(transport, made.path, ["commit", "-m", "feat: done"]);
      const said = await removeWorktree(transport, {
        projectPath: repo(),
        path: made.path,
        machineId,
        taskId: "t7",
        jjStore: store,
      });
      expect(said).toBe("removed");
      expect(existsSync(made.path)).toBe(false);
      // The workspace is gone from the repository's registry; the change it sealed is not.
      expect(await sh(`cd '${repo()}' && jj workspace list`)).not.toContain(
        "eta-task-7",
      );
      expect(
        await sh(`cd '${repo()}' && jj log -r 'description(glob:"feat*")'`),
      ).toContain("feat: done");
      // A task brought back makes its workspace again.
      expect(existsSync((await make()).path)).toBe(true);
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it(
    "leaves a workspace with unsealed work",
    async () => {
      const made = await make();
      await writeFile(join(made.path, "wip.txt"), "unsaved");
      const said = await removeWorktree(transport, {
        projectPath: repo(),
        path: made.path,
        machineId,
        taskId: "t7",
        jjStore: store,
      });
      expect(said).toBe("kept");
      expect(existsSync(join(made.path, "wip.txt"))).toBe(true);
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it(
    "removes a workspace whose only change is eta's own memory",
    async () => {
      const made = await make();
      await sh(`mkdir -p '${join(made.path, ".eta")}'`);
      await writeFile(join(made.path, ".eta", "MEMORY.md"), "# eta memory");
      expect(
        await removeWorktree(transport, {
          projectPath: repo(),
          path: made.path,
          machineId,
          taskId: "t7",
          jjStore: store,
        }),
      ).toBe("removed");
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it(
    "drops the `.eta/`-only snapshot a forgotten workspace leaves behind",
    async () => {
      const made = await make();
      await writeFile(
        join(made.path, "feature.ts"),
        "export const feature = 1;\n",
      );
      await runJj(transport, made.path, ["commit", "-m", "feat: sealed"]);
      const sealed = await commitOf(made.path, "@-");

      await writeMemory(made.path);
      const etaOnly = await commitOf(made.path, "@");
      expect(etaOnly).not.toBe(sealed);
      expect(await mutableCommits()).toContain(etaOnly);

      expect(
        await removeWorktree(transport, {
          projectPath: repo(),
          path: made.path,
          machineId,
          taskId: "t7",
          jjStore: store,
        }),
      ).toBe("removed");

      // The sealed work survives; the snapshot of eta's own files does not stay as a commit of its
      // own in the repository.
      const mutable = await mutableCommits();
      expect(mutable).toContain(sealed);
      expect(mutable).not.toContain(etaOnly);
      expect(
        await runJj(
          transport,
          repo(),
          ["log", "-r", 'description(glob:"feat*")'],
          { ignoreWorkingCopy: true },
        ),
      ).toContain("feat: sealed");
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it(
    "keeps an `.eta/`-only snapshot a bookmark points at",
    async () => {
      const made = await make();
      await writeMemory(made.path);
      const etaOnly = await commitOf(made.path, "@");
      await runJj(transport, repo(), [
        "bookmark",
        "create",
        "keep-me",
        "-r",
        etaOnly,
      ]);

      expect(
        await removeWorktree(transport, {
          projectPath: repo(),
          path: made.path,
          machineId,
          taskId: "t7",
          jjStore: store,
        }),
      ).toBe("removed");

      expect(await mutableCommits()).toContain(etaOnly);
      expect(
        await runJj(transport, repo(), ["bookmark", "list"], {
          ignoreWorkingCopy: true,
        }),
      ).toContain("keep-me");
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it(
    "keeps an `.eta/`-only snapshot something is built on",
    async () => {
      const made = await make();
      await writeMemory(made.path);
      const etaOnly = await commitOf(made.path, "@");
      await runJj(transport, repo(), ["new", etaOnly, "-m", "built on it"]);

      expect(
        await removeWorktree(transport, {
          projectPath: repo(),
          path: made.path,
          machineId,
          taskId: "t7",
          jjStore: store,
        }),
      ).toBe("removed");

      expect(await mutableCommits()).toContain(etaOnly);
      expect(
        await runJj(
          transport,
          repo(),
          ["log", "-r", 'description(glob:"built*")'],
          { ignoreWorkingCopy: true },
        ),
      ).toContain("built on it");
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it(
    "keeps an `.eta/`-only snapshot another workspace has checked out",
    async () => {
      const made = await make();
      await writeMemory(made.path);
      const etaOnly = await commitOf(made.path, "@");
      // A second workspace, brought to the same commit: `jj edit` is how a workspace's `@` becomes
      // a commit another workspace's `@` already is.
      const second = join(dir, "data", "worktrees", "p", "second");
      await runJj(transport, repo(), [
        "workspace",
        "add",
        second,
        "--name",
        "eta-task-8",
        "-r",
        "@",
      ]);
      await runJj(transport, second, ["edit", etaOnly]);

      expect(
        await removeWorktree(transport, {
          projectPath: repo(),
          path: made.path,
          machineId,
          taskId: "t7",
          jjStore: store,
        }),
      ).toBe("removed");

      expect(await mutableCommits()).toContain(etaOnly);
      expect(
        await runJj(
          transport,
          repo(),
          ["log", "--no-graph", "-r", "working_copies()", "-T", "commit_id"],
          { ignoreWorkingCopy: true },
        ),
      ).toContain(etaOnly);
    },
    process.platform === "win32" ? 60_000 : undefined,
  );

  it("says absent when there is nothing to remove", async () => {
    expect(
      await removeWorktree(transport, {
        projectPath: repo(),
        path: join(dir, "nowhere"),
        machineId,
        jjStore: store,
      }),
    ).toBe("absent");
  });
});
