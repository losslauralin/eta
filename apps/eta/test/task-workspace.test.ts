import type { SshTransport } from "@eta/ssh";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { LocalTransport, shellQuote } from "@eta/ssh";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConversationStore } from "../src/conversations/store";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { MachineStore } from "../src/machines/store";
import { ProjectStore } from "../src/projects/store";
import { JjStore } from "../src/tasks/jj/store";
import { prepareWorktree, workspaceChooser } from "../src/tasks/workspace";

const transport = new LocalTransport();
const gitTimeout = process.platform === "win32" ? 60_000 : undefined;

const sh = async (cmd: string) => {
  const result = await transport.run(cmd, { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout;
};

/** A `jj` repository (colocated), with no commit unless asked. */
const initJjRepo = async (path: string, commit: boolean): Promise<void> => {
  await mkdir(path, { recursive: true });
  await sh(
    `cd ${shellQuote(path)} && jj --no-pager git init --colocate . && jj --no-pager config set --repo user.name t && jj --no-pager config set --repo user.email t@t${commit ? " && jj --no-pager commit -m init" : ""}`,
  );
};

const changeIdOf = async (cwd: string, revset: string): Promise<string> =>
  (
    await sh(
      `cd ${shellQuote(cwd)} && jj --no-pager log --no-graph -r ${shellQuote(revset)} -T 'change_id ++ "\\n"'`,
    )
  ).trim();

let dir: string;
const open: ReturnType<typeof openDatabase>[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "eta-workspace-"));
});

afterEach(async () => {
  for (const db of open.splice(0)) db.close();
  await rm(dir, { recursive: true, force: true });
});

function seedChooser(
  projectPath: string,
  customTransport: SshTransport = transport,
) {
  const db = openDatabase(":memory:");
  open.push(db);
  applyMigrations(db, loadMigrations());
  const machines = new MachineStore(db);
  const projects = new ProjectStore(db);
  const conversations = new ConversationStore(db);
  const machine = machines.ensurePrimary({
    name: "desk",
    home: dir,
    os: process.platform,
  });
  const project = projects.create({
    machineId: machine.id,
    path: projectPath,
    name: "Repo",
  });
  const conversation = conversations.create({
    projectId: project.id,
    kind: "group",
    name: "Plan",
    agentIds: [],
  });
  const store = new JjStore(db);
  return {
    conversationId: conversation.id,
    project,
    machine,
    store,
    choose: workspaceChooser({
      conversations,
      projects,
      machines,
      transport: () => customTransport,
    }),
  };
}

describe("workspaceChooser and prepareWorktree", () => {
  it(
    "keeps worktree mode and makes a workspace for an empty jj repository (no commits yet)",
    async () => {
      const repoDir = join(dir, "empty-repo");
      const dataDir = join(dir, "data");
      await initJjRepo(repoDir, false);

      const { conversationId, project, machine, store, choose } =
        seedChooser(repoDir);

      await expect(choose(conversationId, undefined)).resolves.toBe("worktree");
      await expect(choose(conversationId, "worktree")).resolves.toBe(
        "worktree",
      );
      await expect(choose(conversationId, "local")).resolves.toBe("local");

      const made = await prepareWorktree(transport, {
        projectPath: repoDir,
        projectId: project.id,
        number: 1,
        machineId: machine.id,
        root: dataDir,
        taskId: "t1",
        title: "First",
        branch: "feat/empty-repo",
        jjStore: store,
      });
      expect(existsSync(made.path)).toBe(true);
      expect(made.branch).toBe("feat/empty-repo");
      expect(made.conflictFiles).toEqual([]);
      // A workspace of the project, starting on `root()`: no commits are required.
      expect(
        await sh(`cd ${shellQuote(repoDir)} && jj --no-pager workspace list`),
      ).toContain("eta-task-1");
      expect(
        await sh(
          `cd ${shellQuote(made.path)} && jj --no-pager log --no-graph -r @- -T 'change_id'`,
        ),
      ).toContain("zzzzzzzzzzzz");
      // Route X: the semantic branch is only a suggested remote bookmark; no local bookmark.
      expect(
        await sh(`cd ${shellQuote(repoDir)} && jj --no-pager bookmark list`),
      ).not.toContain("feat/empty-repo");
    },
    gitTimeout,
  );

  it(
    "falls back to local mode and rejects explicit worktree requests for a non-jj directory",
    async () => {
      const plainDir = join(dir, "plain");
      const dataDir = join(dir, "data");
      await mkdir(plainDir, { recursive: true });

      const { conversationId, project, machine, store, choose } =
        seedChooser(plainDir);

      await expect(choose(conversationId, undefined)).resolves.toBe("local");
      await expect(choose(conversationId, "worktree")).rejects.toThrow(
        /is not a jj repository/,
      );
      await expect(
        prepareWorktree(transport, {
          projectPath: plainDir,
          projectId: project.id,
          number: 2,
          machineId: machine.id,
          root: dataDir,
          taskId: "t2",
          title: "Plain",
          branch: "feat/plain",
          jjStore: store,
        }),
      ).rejects.toThrow(/is not a jj repository/);
    },
    gitTimeout,
  );

  it(
    "keeps worktree default and creation for a jj repository with commits",
    async () => {
      const repoDir = join(dir, "repo");
      const dataDir = join(dir, "data");
      await initJjRepo(repoDir, true);

      const { conversationId, project, machine, store, choose } =
        seedChooser(repoDir);

      await expect(choose(conversationId, undefined)).resolves.toBe("worktree");
      await expect(choose(conversationId, "worktree")).resolves.toBe(
        "worktree",
      );
      await expect(choose(conversationId, "local")).resolves.toBe("local");

      const made = await prepareWorktree(transport, {
        projectPath: repoDir,
        projectId: project.id,
        number: 3,
        machineId: machine.id,
        root: dataDir,
        taskId: "t3",
        title: "Init repo",
        branch: "feat/init-repo",
        jjStore: store,
      });
      expect(existsSync(made.path)).toBe(true);
      expect(made.branch).toBe("feat/init-repo");
      expect(
        await sh(`cd ${shellQuote(repoDir)} && jj --no-pager workspace list`),
      ).toContain("eta-task-3");
      // Route X: no local bookmark is created or moved for the semantic branch.
      expect(
        await sh(`cd ${shellQuote(repoDir)} && jj --no-pager bookmark list`),
      ).not.toContain("feat/init-repo");

      // A missing explicit base is a jj revset error, not a no-commits error.
      let missingBaseMessage = "";
      try {
        await prepareWorktree(transport, {
          projectPath: repoDir,
          projectId: project.id,
          number: 4,
          machineId: machine.id,
          root: dataDir,
          taskId: "t4",
          title: "Missing base",
          branch: "feat/missing-base",
          base: "no-such-branch",
          jjStore: store,
        });
      } catch (error) {
        missingBaseMessage =
          error instanceof Error ? error.message : String(error);
      }
      expect(missingBaseMessage).not.toBe("");
      expect(missingBaseMessage).not.toContain("has no commits yet");
      expect(missingBaseMessage).toMatch(/cannot be used/);

      // A resolvable explicit base (a jj bookmark) still starts the workspace there.
      await sh(
        `cd ${shellQuote(repoDir)} && jj --no-pager bookmark create side-line -r @-`,
      );
      const side = await changeIdOf(repoDir, "side-line");
      const fromBase = await prepareWorktree(transport, {
        projectPath: repoDir,
        projectId: project.id,
        number: 5,
        machineId: machine.id,
        root: dataDir,
        taskId: "t5",
        title: "From base",
        branch: "feat/from-base",
        base: "side-line",
        jjStore: store,
      });
      expect(existsSync(fromBase.path)).toBe(true);
      expect(fromBase.branch).toBe("feat/from-base");
      expect(await changeIdOf(fromBase.path, "@-")).toBe(side);
    },
    gitTimeout,
  );

  it(
    "resolves a `#N` and a legacy `eta/task-N` base to the change the task produced",
    async () => {
      const repoDir = join(dir, "repo");
      const dataDir = join(dir, "data");
      await initJjRepo(repoDir, true);
      await sh(`cd ${shellQuote(repoDir)} && jj --no-pager new -m "task work"`);
      const produced = await changeIdOf(repoDir, "@");
      const producedCommit = (
        await sh(
          `cd ${shellQuote(repoDir)} && jj --no-pager log --no-graph -r @ -T 'commit_id ++ "\\n"'`,
        )
      ).trim();

      const { project, machine, store } = seedChooser(repoDir);
      store.upsertTask({
        taskId: "produced",
        projectId: project.id,
        machineId: machine.id,
        taskNumber: 42,
        workspaceName: "eta-task-42",
        workspacePath: join(dataDir, "worktrees", project.id, "task-42"),
        baseChangeIds: [],
        baseCommitIds: [],
        headChangeId: produced,
        headCommitId: producedCommit,
      });

      for (const [number, base] of [
        [1, "#42"],
        [2, "eta/task-42"],
      ] as const) {
        const made = await prepareWorktree(transport, {
          projectPath: repoDir,
          projectId: project.id,
          number,
          machineId: machine.id,
          root: dataDir,
          taskId: `t${number}`,
          title: `Base ${base}`,
          base,
          jjStore: store,
        });
        expect(existsSync(made.path)).toBe(true);
        expect(await changeIdOf(made.path, "@-")).toBe(produced);
      }
    },
    gitTimeout,
  );

  it("keeps the choice when the machine cannot be reached", async () => {
    const offline: SshTransport = {
      overSsh: false,
      home: dir,
      async run() {
        return { code: 127, stdout: "", stderr: "offline" };
      },
      async close() {},
    };
    const { conversationId, choose } = seedChooser(
      join(dir, "remote"),
      offline,
    );

    await expect(choose(conversationId, undefined)).resolves.toBe("worktree");
    await expect(choose(conversationId, "worktree")).resolves.toBe("worktree");
  });
});
