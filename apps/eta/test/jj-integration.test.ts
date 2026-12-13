/**
 * The `jj` kernel against a real `jj` binary and a real `eta.sqlite`.
 *
 * What runs here is the product's own path, not a mock: `LocalTransport` is the transport a
 * primary host uses, `openDatabase` is the database a host opens, and every `jj` command is the
 * `jj 0.48.0` on this machine. The suites are marked as needing `jj`; a machine without it skips
 * them with a visible skip rather than failing on something it cannot run.
 *
 * The storage tests are the exception: they need no `jj` and always run.
 */
import type { Database } from "bun:sqlite";
import type { JjDownstreamNews } from "../src/tasks/jj/lifecycle";
import type { JjRevision } from "../src/tasks/jj/primitives";
import type { JjPromptState } from "../src/tasks/jj/prompts";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { LocalTransport, shellQuote } from "@eta/ssh";
import { Database as Sqlite } from "bun:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrations,
  databasePath,
  loadMigrations,
  migrationsAhead,
  openDatabase,
} from "../src/db";
import {
  JjSettlementRefused,
  headChangeIdDrift,
  jjHead,
  prepareJjWorkspace,
  resolveTaskParents,
  settleJjTaskOnReview,
} from "../src/tasks/jj/lifecycle";
import {
  JjWorkspaceError,
  captureTaskRevision,
  findJjPrefix,
  findJjRoot,
  findMixedEtaPaths,
  forgetWorkspace,
  headsOf,
  inspectStatus,
  listChangedFiles,
  lookupChanges,
  readChangedPaths,
  readConflictFiles,
  readRevisions,
  readWorkingCopy,
  resolveEffectiveBase,
  runJj,
  singleRevision,
} from "../src/tasks/jj/primitives";
import {
  jjConflicts,
  jjDelivering,
  jjStaleDownstreamNote,
  jjWorkingIn,
} from "../src/tasks/jj/prompts";
import { DEFAULT_JJ_PROJECT_CONFIG, JjStore } from "../src/tasks/jj/store";
import { tempDir } from "./support/host";

const jjVersion = ((): string | null => {
  try {
    return execFileSync("jj", ["--version"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
})();

/** The suites that run the `jj` binary; the storage ones below do not need it. */
const jjSuite = jjVersion === null ? describe.skip : describe;

const q = shellQuote;
const transport = new LocalTransport();

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

/** A data directory whose database has every migration this build carries. */
async function openStore(): Promise<{
  db: Database;
  store: JjStore;
  dataDir: string;
}> {
  const dataDir = await tempDir("eta-jj-db-");
  const db = openDatabase(databasePath(dataDir));
  databases.push(db);
  applyMigrations(db, loadMigrations());
  return { db, store: new JjStore(db), dataDir };
}

/** One shell script on this machine, failing loudly. */
async function shell(script: string): Promise<string> {
  const result = await transport.run(script, { timeoutMs: 120_000 });
  if (result.code !== 0) throw new Error(`${script}\n${result.stderr}`);
  return result.stdout.trim();
}

/** A fresh `jj` repository, colocated (`.jj` + `.git`) or pure `.jj`, with a test identity. */
async function jjRepo(
  kind: "colocated" | "plain" = "colocated",
): Promise<string> {
  const dir = await tempDir("eta-jj-repo-");
  const init = kind === "colocated" ? "--colocate" : "--no-colocate";
  await shell(`cd ${q(dir)} && jj git init ${init} .`);
  await shell(
    `cd ${q(dir)} && jj config set --repo user.name "eta test" && jj config set --repo user.email "eta-test@example.invalid"`,
  );
  return dir;
}

/** A file in the working copy, sealed into a new commit; the commit is returned. */
async function commitFile(
  dir: string,
  path: string,
  content: string,
  message: string,
) {
  await writeFile(join(dir, path), content);
  await runJj(transport, dir, ["commit", "-m", message]);
  const [head] = await readRevisions(transport, dir, "@-");
  if (head === undefined)
    throw new Error("jj reported no commit after `jj commit`");
  return head;
}

const projectId = "p1";
const machineId = "m1";

/** `prepareJjWorkspace` with the test's project and machine already filled in. */
async function prepare(input: {
  repo: string;
  projectPath?: string;
  root: string;
  store: JjStore;
  number: number;
  title?: string;
  base?: string | null;
  dependencies?: readonly {
    taskId: string;
    number: number;
    status: "in_review" | "done";
  }[];
  isRerun?: boolean;
}) {
  return await prepareJjWorkspace(transport, {
    machineId,
    projectId,
    projectPath: input.projectPath ?? input.repo,
    root: input.root,
    task: {
      id: `t${input.number}`,
      number: input.number,
      title: input.title ?? `task ${input.number}`,
    },
    base: input.base ?? null,
    dependencies: input.dependencies,
    isRerun: input.isRerun,
    jjStore: input.store,
  });
}

/** A task row as an earlier run would have left it, for the dependency the parents are built from. */
function recordTask(
  store: JjStore,
  number: number,
  headChangeId: string | null,
  base: { changeIds?: string[]; commitIds?: string[] } = {},
): void {
  store.upsertTask({
    taskId: `t${number}`,
    projectId,
    machineId,
    taskNumber: number,
    workspaceName: `eta-task-${number}`,
    workspacePath: `/w/task-${number}`,
    baseChangeIds: base.changeIds ?? [],
    baseCommitIds: base.commitIds ?? [],
    headChangeId,
    headCommitId: null,
  });
}

/** A commit on `base` that writes one file, sealed; the commit is returned. */
async function branchFile(
  repo: string,
  base: string,
  path: string,
  content: string,
  message: string,
): Promise<JjRevision> {
  await runJj(transport, repo, ["new", base]);
  await writeFile(join(repo, path), content);
  await runJj(transport, repo, ["commit", "-m", message]);
  const [head] = await readRevisions(transport, repo, "@-");
  if (head === undefined)
    throw new Error("jj reported no commit after `jj commit`");
  return head;
}

/** A repository whose default base is `main`, and a store that knows it. */
async function basedRepo(): Promise<{
  repo: string;
  store: JjStore;
  root: string;
  m0: JjRevision;
}> {
  const repo = await jjRepo();
  const m0 = await commitFile(repo, "README.md", "base\n", "M0");
  await runJj(transport, repo, [
    "bookmark",
    "create",
    "main",
    "-r",
    m0.changeId,
  ]);
  const { store } = await openStore();
  store.upsertProjectConfig({ projectId, defaultBaseRevset: "main" });
  return { repo, store, root: await tempDir("eta-jj-data-"), m0 };
}

const sorted = (ids: readonly string[]): string[] => [...ids].sort();

const state: JjPromptState = {
  workspaceName: "eta-task-1",
  workspacePath: "/tmp/eta-task-1",
  baseChangeIds: ["aaaa", "bbbb"],
  headChangeId: "cccc",
};

describe("the jj modules", () => {
  const dir = join(import.meta.dirname, "../src/tasks/jj");

  it("call jj only: no bare git command, no history-wide rewrite, no alias", async () => {
    const files = (await readdir(dir))
      .filter((file) => file.endsWith(".ts"))
      .sort();
    expect(files).toEqual([
      "lifecycle.ts",
      "primitives.ts",
      "prompts.ts",
      "store.ts",
    ]);
    for (const file of files) {
      const source = await readFile(join(dir, file), "utf8");
      // `jj git remote list` is a jj command; strip it before looking for a bare `git` call.
      const withoutJjGit = source.replaceAll("jj git ", "jj ");
      expect(withoutJjGit, `${file} runs git directly`).not.toMatch(
        /\bgit\s+(?:rev-parse|worktree|status|ls-files|checkout|commit|rev-list|log|diff|fetch|push|remote|init|branch|switch|clone)\b/,
      );
      expect(source, `${file} rewrites shared history`).not.toMatch(
        /\bjj\s+(?:tug|undo)\b|\bjj\s+op\s+(?:restore|undo)\b/,
      );
      expect(source, `${file} uses a jj config alias`).not.toMatch(
        /\bjj\s+(?:stack|stage|restack)\b/,
      );
    }
  });

  it("invokes jj as eta's own non-interactive call and never forgets default", async () => {
    const scripts: string[] = [];
    const recorder = {
      home: "/home/me",
      overSsh: false,
      close: async () => {},
      run: async (script: string) => {
        scripts.push(script);
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await runJj(recorder, "/repo", ["status"]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("GIT_TERMINAL_PROMPT=0");
    expect(scripts[0]).not.toContain("ui.interactive");

    // The main workspace is the project's own checkout: forgetting it is refused before any jj
    // command runs at all.
    await expect(
      forgetWorkspace(recorder, machineId, "/repo", "default"),
    ).rejects.toThrow(/default workspace/);
    expect(scripts).toHaveLength(1);
  });

  it("leave the migrations directory untouched", async () => {
    const migrations = join(import.meta.dirname, "../src/migrations");
    for (const file of await readdir(migrations)) {
      if (!file.endsWith(".sql")) continue;
      expect(
        await readFile(join(migrations, file), "utf8"),
        file,
      ).not.toContain("eta_jj_");
    }
  });

  it("tell an executor the native flow and the hard rules", () => {
    expect(jjWorkingIn("/tmp/ws", "eta/task-1", false, state)).toContain(
      "isolated jj workspace",
    );
    const first = jjDelivering("eta/task-1", false, false, state);
    expect(first).toContain('jj commit -m "<concise summary>"');
    expect(first).toContain("`@-`");
    const rework = jjDelivering("eta/task-1", false, true, state);
    expect(rework).toContain("jj squash -- ~.eta");
    expect(rework).toContain("keeps the change id");
    // A merge that conflicted says which paths, and that the resolution is its own change.
    const conflicts = jjConflicts(["f.txt", "pkg/a.ts"]);
    expect(conflicts).toContain("`f.txt`");
    expect(conflicts).toContain("`pkg/a.ts`");
    expect(conflicts).toContain("jj resolve --list");
    expect(conflicts).toContain("`jj new`");
    // A downstream left alone is told how to look, not how eta will fix it.
    const news = jjStaleDownstreamNote({
      taskNumber: 4,
      workspacePath: "/w/task-4",
      upstreamChangeId: "abc",
    });
    expect(news).toContain("#4");
    expect(news).toContain("jj evolog");
    expect(news).toContain("divergent()");
    for (const text of [first, rework]) {
      expect(text).toContain("Never run a bare `git` command");
      expect(text).toContain("Never rewrite history repo-wide");
    }
  });
});

describe("option C storage in eta.sqlite", () => {
  it("adds its tables without a migration and leaves eta_migrations untouched", async () => {
    const dataDir = await tempDir("eta-jj-store-");
    const db = openDatabase(databasePath(dataDir));
    databases.push(db);
    applyMigrations(db, loadMigrations());
    const before = db
      .query<{ id: string }, []>("SELECT id FROM eta_migrations ORDER BY id")
      .all();
    const store = new JjStore(db);
    expect(migrationsAhead(db, loadMigrations())).toEqual([]);
    expect(
      db
        .query<{ id: string }, []>("SELECT id FROM eta_migrations ORDER BY id")
        .all(),
    ).toEqual(before);
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((row) => row.name);
    expect(tables).toEqual(
      expect.arrayContaining(["eta_jj_project", "eta_jj_task"]),
    );
    expect(store.getProjectConfig("nothing")).toEqual({
      projectId: "nothing",
      ...DEFAULT_JJ_PROJECT_CONFIG,
      updatedAt: 0,
    });
  });

  it("keeps project config and task state, with .eta/jj.json standing before the row", async () => {
    const { store } = await openStore();
    const projectPath = await tempDir("eta-jj-project-");
    await mkdir(join(projectPath, ".eta"), { recursive: true });
    await writeFile(
      join(projectPath, ".eta", "jj.json"),
      JSON.stringify({
        defaultBaseRevset: "main",
        setupCommand: 'ln -sfn "$ETA_PROJECT_ROOT/node_modules" node_modules',
        requireRemotePush: true,
      }),
    );
    expect(store.getProjectConfig(projectId, projectPath)).toMatchObject({
      defaultBaseRevset: "main",
      setupCommand: 'ln -sfn "$ETA_PROJECT_ROOT/node_modules" node_modules',
      requireRemotePush: true,
    });

    const saved = store.upsertProjectConfig({
      projectId,
      defaultBaseRevset: "trunk()",
      setupCommand: null,
      requireRemotePush: false,
    });
    // The checkout's own file wins over the database row, field by field.
    expect(store.getProjectConfig(projectId, projectPath)).toEqual({
      ...saved,
      defaultBaseRevset: "main",
      setupCommand: 'ln -sfn "$ETA_PROJECT_ROOT/node_modules" node_modules',
      requireRemotePush: true,
    });
    // Without the path, the row is what is read.
    expect(store.getProjectConfig(projectId)).toEqual(saved);
    expect(store.getProjectConfig("nothing")).toEqual({
      projectId: "nothing",
      ...DEFAULT_JJ_PROJECT_CONFIG,
      updatedAt: 0,
    });

    const written = store.upsertTask({
      taskId: "t1",
      projectId,
      machineId,
      taskNumber: 1,
      workspaceName: "eta-task-1",
      workspacePath: "/w/task-1",
      baseChangeIds: ["c1"],
      baseCommitIds: ["k1b"],
      headChangeId: "h1",
      headCommitId: "k1",
    });
    expect(written).toMatchObject({
      baseChangeIds: ["c1"],
      baseCommitIds: ["k1b"],
      headChangeId: "h1",
      headCommitId: "k1",
      uncommittedWorkingCopy: false,
    });
    expect(store.getTask("t1")).toEqual(written);
    expect(store.getTaskByNumber(projectId, 1)?.taskId).toBe("t1");

    store.upsertTask({
      ...written,
      headChangeId: "h2",
      headCommitId: "k2",
      uncommittedWorkingCopy: true,
      hasConflict: true,
    });
    expect(store.getTask("t1")).toMatchObject({
      baseChangeIds: ["c1"],
      headChangeId: "h2",
      headCommitId: "k2",
      uncommittedWorkingCopy: true,
      hasConflict: true,
    });
    store.deleteTask("t1");
    expect(store.getTask("t1")).toBeUndefined();
  });

  it("adds base_commit_ids_json to a table an earlier build made, once", async () => {
    const dataDir = await tempDir("eta-jj-store-");
    const db = openDatabase(databasePath(dataDir));
    databases.push(db);
    applyMigrations(db, loadMigrations());
    // The table as an earlier build left it: no fingerprint column, and a row already in it.
    db.exec(`CREATE TABLE eta_jj_task (
      task_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      machine_id TEXT NOT NULL,
      task_number INTEGER NOT NULL,
      workspace_name TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      base_change_ids_json TEXT NOT NULL DEFAULT '[]',
      head_change_id TEXT,
      head_commit_id TEXT,
      uncommitted_working_copy INTEGER NOT NULL DEFAULT 0,
      has_conflict INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`);
    db.exec(
      `INSERT INTO eta_jj_task (task_id, project_id, machine_id, task_number, workspace_name, workspace_path, base_change_ids_json, updated_at)
       VALUES ('t1', 'p1', 'm1', 1, 'eta-task-1', '/w/1', '["c1"]', 1)`,
    );
    const store = new JjStore(db);
    // Opening it again is not a second ALTER: the column is there, and the old row keeps its value.
    const again = new JjStore(db);
    expect(again.getTask("t1")).toMatchObject({
      baseChangeIds: ["c1"],
      baseCommitIds: [],
    });
    expect(store.tasksOnProject("p1").map((task) => task.taskId)).toEqual([
      "t1",
    ]);
  });

  it("survives VACUUM INTO, keeps foreign keys clean and sweeps orphans", async () => {
    const { db, store, dataDir } = await openStore();
    db.exec(
      "INSERT INTO machine (id, kind, name, status, created_at) VALUES ('m1', 'primary', 'here', 'online', 1)",
    );
    db.exec(
      "INSERT INTO project (id, machine_id, path, name, kind, archived, created_at, updated_at) VALUES ('p1', 'm1', '/repo', 'repo', 'project', 0, 1, 1)",
    );
    db.exec(
      "INSERT INTO task (number, id, title, description, status, created_at, updated_at) VALUES (1, 't1', 'one', '', 'todo', 1, 1)",
    );
    store.upsertProjectConfig({ projectId, defaultBaseRevset: "main" });
    store.upsertTask({
      taskId: "t1",
      projectId,
      machineId,
      taskNumber: 1,
      workspaceName: "eta-task-1",
      workspacePath: "/w/task-1",
      baseChangeIds: [],
      baseCommitIds: [],
      headChangeId: null,
      headCommitId: null,
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

    const copy = join(dataDir, "snapshot.sqlite");
    db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
    const backup = new Sqlite(copy, { readonly: true });
    try {
      expect(
        backup
          .query<{ projects: number; tasks: number }, []>(
            "SELECT (SELECT COUNT(*) FROM eta_jj_project) AS projects, (SELECT COUNT(*) FROM eta_jj_task) AS tasks",
          )
          .get(),
      ).toEqual({ projects: 1, tasks: 1 });
      expect(
        backup
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM eta_migrations")
          .get()?.n,
      ).toBe(loadMigrations().length);
    } finally {
      backup.close();
    }

    db.exec("DELETE FROM task WHERE id = 't1'");
    db.exec("DELETE FROM project WHERE id = 'p1'");
    expect(store.sweepOrphans()).toEqual({ tasks: 1, projects: 1 });
    expect(store.getTask("t1")).toBeUndefined();
    // The project is gone, so its row is swept and the defaults are what is left.
    expect(store.getProjectConfig(projectId)).toEqual({
      projectId,
      ...DEFAULT_JJ_PROJECT_CONFIG,
      updatedAt: 0,
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

jjSuite(`the jj kernel (${jjVersion ?? "no jj"})`, () => {
  it("resolves a base without a remote: trunk() is root(), so the newest real change is used", async () => {
    for (const kind of ["colocated", "plain"] as const) {
      const repo = await jjRepo(kind);
      const initial = await commitFile(repo, "README.md", "hello\n", "initial");
      const [trunk] = await readRevisions(transport, repo, "trunk()");
      expect(trunk?.commitId).toMatch(/^0+$/);
      expect(await resolveEffectiveBase(transport, repo, "trunk()")).toEqual({
        kind: "parents",
        changeIds: [initial.changeId],
      });
      expect(await resolveEffectiveBase(transport, repo, "auto")).toEqual({
        kind: "parents",
        changeIds: [initial.changeId],
      });
      expect(await resolveEffectiveBase(transport, repo, "main")).toEqual({
        kind: "revset",
        revset: "main",
      });

      const empty = await jjRepo(kind);
      expect(await resolveEffectiveBase(transport, empty, "trunk()")).toEqual({
        kind: "revset",
        revset: "root()",
      });
    }
  });

  it("never bases a task on a private bookkeeping commit", async () => {
    const repo = await jjRepo();
    const initial = await commitFile(repo, "README.md", "hello\n", "initial");
    await commitFile(repo, "private.ts", "x\n", "private: scratch");
    expect(await resolveEffectiveBase(transport, repo, "trunk()")).toEqual({
      kind: "parents",
      changeIds: [initial.changeId],
    });
  });

  it("makes a track workspace, runs the setup command and ignores a symlinked node_modules", async () => {
    for (const kind of ["colocated", "plain"] as const) {
      const repo = await jjRepo(kind);
      await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
      await writeFile(
        join(repo, "node_modules", "pkg", "index.js"),
        "module.exports = 1;\n",
      );
      await writeFile(join(repo, ".gitignore"), "node_modules\n");
      const base = await commitFile(repo, "app.ts", "export {};\n", "app");
      const { store } = await openStore();
      const root = await tempDir("eta-jj-data-");
      store.upsertProjectConfig({
        projectId,
        setupCommand: 'ln -sfn "$ETA_PROJECT_ROOT/node_modules" node_modules',
      });

      const prepared = await prepare({ repo, root, store, number: 1 });
      expect(prepared.path).toBe(`${root}/worktrees/${projectId}/task-1`);
      expect(prepared.cwd).toBe(prepared.path);
      expect(prepared.branch).toBe("eta/task-1");
      expect(prepared.baseChangeIds).toEqual([base.changeId]);
      expect(existsSync(join(prepared.path, "node_modules"))).toBe(true);
      expect(existsSync(join(prepared.path, "app.ts"))).toBe(true);
      expect(await inspectStatus(transport, prepared.path)).toMatchObject({
        clean: true,
        hasConflict: false,
      });
      expect(await runJj(transport, repo, ["workspace", "list"])).toContain(
        "eta-task-1",
      );
      expect(store.getTask("t1")).toMatchObject({
        workspacePath: prepared.path,
        baseChangeIds: [base.changeId],
      });

      // A rerun finds the workspace it made instead of resetting the work in it.
      await writeFile(join(prepared.path, "app.ts"), "export const x = 1;\n");
      const again = await prepare({ repo, root, store, number: 1 });
      expect(again.path).toBe(prepared.path);
      expect(
        (await captureTaskRevision(transport, prepared.path))
          .uncommittedWorkingCopy,
      ).toBe(true);
    }
  });

  it("seals with jj commit, keeps the change id through jj squash, and refreshes a dependent workspace", async () => {
    const repo = await jjRepo();
    const base = await commitFile(repo, "README.md", "base\n", "base");
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const prepared = await prepare({ repo, root, store, number: 1 });
    expect(prepared.baseChangeIds).toEqual([base.changeId]);

    const sealedCommit = await commitFile(
      prepared.path,
      "part1.ts",
      "export const part1 = 1;\n",
      "feat: part 1",
    );
    const sealed = await captureTaskRevision(transport, prepared.path);
    expect(sealed.uncommittedWorkingCopy).toBe(false);
    expect(sealed.workingCopy?.empty).toBe(true);
    expect(sealed.head?.description).toBe("feat: part 1");
    expect(sealed.head?.changeId).toBe(sealedCommit.changeId);
    expect(await jjHead(transport, prepared.path)).toBe(sealed.head?.commitId);

    const first = await settleJjTaskOnReview({
      transport,
      jjStore: store,
      taskId: "t1",
    });
    expect(first.note).toBeUndefined();
    expect(first.state.headChangeId).toBe(sealed.head?.changeId);
    expect(first.state.headCommitId).toBe(sealed.head?.commitId);

    const dependent = await prepare({
      repo,
      root,
      store,
      number: 2,
      base: "eta/task-1",
    });
    expect(dependent.baseChangeIds).toEqual([sealed.head!.changeId]);

    // The rework: edit the blank @, then fold it into @- with `jj squash`.
    await writeFile(
      join(prepared.path, "part1.ts"),
      "export const part1 = 2;\n",
    );
    await runJj(transport, prepared.path, ["squash"]);
    const reworked = await captureTaskRevision(transport, prepared.path);
    expect(reworked.head?.changeId).toBe(sealed.head?.changeId);
    expect(reworked.head?.commitId).not.toBe(sealed.head?.commitId);
    expect(reworked.workingCopy?.empty).toBe(true);
    expect(reworked.uncommittedWorkingCopy).toBe(false);

    // The dependent workspace points at the old commit, so it is stale until the settle looks.
    const stale = await transport.run(`cd ${q(dependent.path)} && jj status`);
    expect(stale.code).not.toBe(0);
    expect(stale.stderr).toMatch(/stale/i);

    const second = await settleJjTaskOnReview({
      transport,
      jjStore: store,
      taskId: "t1",
      downstream: [{ taskId: "t2", workspacePath: dependent.path }],
    });
    expect(second.refreshed).toEqual(["t2"]);
    expect(await inspectStatus(transport, dependent.path)).toMatchObject({
      clean: true,
    });
    expect(
      (await readWorkingCopy(transport, dependent.path))?.parentChangeIds,
    ).toEqual([reworked.head!.changeId]);
    expect(store.getTask("t1")?.headCommitId).toBe(reworked.head?.commitId);
  });

  it("refuses an unsealed working copy and says how to seal it", async () => {
    const repo = await jjRepo();
    await commitFile(repo, "README.md", "base\n", "base");
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const prepared = await prepare({ repo, root, store, number: 3 });

    await writeFile(join(prepared.path, "wip.ts"), "wip\n");
    const revision = await captureTaskRevision(transport, prepared.path);
    expect(revision.uncommittedWorkingCopy).toBe(true);
    expect(revision.head?.changeId).toBe(revision.workingCopy?.changeId);

    const refused = await settleJjTaskOnReview({
      transport,
      jjStore: store,
      taskId: "t3",
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(JjSettlementRefused);
    expect(refused).toMatchObject({ kind: "uncommitted" });
    const message = (refused as Error).message;
    expect(message).toContain("wip.ts");
    expect(message).toContain('jj commit -m "<summary>" -- ~.eta');
    expect(message).toContain("jj squash -- ~.eta");
    // The refused settle wrote nothing: the record still carries the state prepare left it in.
    expect(store.getTask("t3")).toMatchObject({
      headChangeId: null,
      headCommitId: null,
      uncommittedWorkingCopy: false,
    });
  });

  it("takes a working copy that holds only eta's own memory for a clean one", async () => {
    const repo = await jjRepo();
    await commitFile(repo, "README.md", "base\n", "base");
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const prepared = await prepare({ repo, root, store, number: 5 });
    const sealed = await commitFile(
      prepared.path,
      "feature.ts",
      "export const feature = 1;\n",
      "feat: sealed code",
    );

    // eta's memory writes where the session works, so jj snapshots it into `@` — which then holds
    // nothing but `.eta/` paths. That is not the work, and `@-` is what the task produced.
    await mkdir(join(prepared.path, ".eta", "memory", "topics"), {
      recursive: true,
    });
    await writeFile(join(prepared.path, ".eta", "MEMORY.md"), "# memory\n");
    await writeFile(
      join(prepared.path, ".eta", "memory", "topics", "foo.md"),
      "# foo\n",
    );

    const captured = await captureTaskRevision(transport, prepared.path);
    expect(captured.workingCopy?.empty).toBe(false);
    expect(captured.workingCopy?.changeId).not.toBe(sealed.changeId);
    expect(await listChangedFiles(transport, prepared.path)).toEqual([]);
    expect(captured.uncommittedWorkingCopy).toBe(false);
    expect(captured.head?.changeId).toBe(sealed.changeId);
    expect(captured.head?.commitId).toBe(sealed.commitId);

    const settled = await settleJjTaskOnReview({
      transport,
      jjStore: store,
      taskId: "t5",
    });
    expect(settled.revision.uncommittedWorkingCopy).toBe(false);
    expect(settled.state).toMatchObject({
      headChangeId: sealed.changeId,
      headCommitId: sealed.commitId,
      uncommittedWorkingCopy: false,
    });
    expect(settled.note).toBeUndefined();
    expect(settled.revision.workingCopy?.changeId).not.toBe(sealed.changeId);
  });

  it("finds the repository root and prefix for a project in a subdirectory", async () => {
    const repo = await jjRepo();
    await mkdir(join(repo, "pkg", "app"), { recursive: true });
    await writeFile(join(repo, "pkg", "app", "main.ts"), "export {};\n");
    await runJj(transport, repo, ["commit", "-m", "monorepo"]);
    const projectPath = join(repo, "pkg", "app");
    expect(await findJjRoot(transport, projectPath)).toBe(await realpath(repo));
    expect(await findJjPrefix(transport, projectPath)).toBe("pkg/app");

    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const prepared = await prepare({
      repo,
      projectPath,
      root,
      store,
      number: 4,
    });
    expect(prepared.cwd).toBe(`${prepared.path}/pkg/app`);
    expect(existsSync(join(prepared.cwd, "main.ts"))).toBe(true);

    await writeFile(join(prepared.cwd, "extra.ts"), "extra\n");
    await mkdir(join(prepared.path, ".eta"), { recursive: true });
    await writeFile(join(prepared.path, ".eta", "MEMORY.md"), "# memory\n");
    const changed = await listChangedFiles(transport, prepared.path);
    expect(changed).toContain("pkg/app/extra.ts");
    expect(changed).not.toContain(".eta/MEMORY.md");
  });

  describe("the parents of a task with mixed dependencies", () => {
    it("takes the code dependencies only, and never pulls the mainline in for a research or suggestion dependency", async () => {
      const { repo, store, m0 } = await basedRepo();
      const a = await branchFile(repo, m0.changeId, "a.ts", "a\n", "A");
      // The mainline moves on while A is in review: unrelated work nobody asked this task to have.
      const moved = await branchFile(
        repo,
        m0.changeId,
        "other.ts",
        "o\n",
        "other",
      );
      await runJj(transport, repo, [
        "bookmark",
        "move",
        "main",
        "--to",
        moved.changeId,
      ]);
      recordTask(store, 1, a.changeId);
      recordTask(store, 2, null);
      recordTask(store, 3, null);

      const parents = await resolveTaskParents(transport, {
        projectPath: repo,
        projectId,
        projectConfig: store.getProjectConfig(projectId),
        dependencies: [
          { taskId: "t1", number: 1, status: "in_review" },
          { taskId: "t2", number: 2, status: "done" },
          { taskId: "t3", number: 3, status: "done" },
        ],
        jjStore: store,
      });
      expect(parents.baseChangeIds).toEqual([a.changeId]);
      expect(parents.baseCommitIds).toEqual([a.commitId]);
    });

    it("takes both an already merged dependency and one still in review, from the baseline and the change", async () => {
      const { repo, store, m0 } = await basedRepo();
      const a = await branchFile(repo, m0.changeId, "a.ts", "a\n", "A");
      const b = await branchFile(repo, m0.changeId, "b.ts", "b\n", "B");
      // A was merged into the mainline: a commit with its content, and its own change dropped.
      await runJj(transport, repo, ["new", m0.changeId]);
      await writeFile(join(repo, "a.ts"), "a\n");
      await runJj(transport, repo, ["commit", "-m", "merge A"]);
      const [merged] = await readRevisions(transport, repo, "@-");
      await runJj(transport, repo, [
        "bookmark",
        "move",
        "main",
        "--to",
        merged!.changeId,
      ]);
      await runJj(transport, repo, ["abandon", a.changeId]);
      recordTask(store, 1, a.changeId);
      recordTask(store, 2, b.changeId);
      recordTask(store, 3, null);

      const dependencies = [
        { taskId: "t1", number: 1, status: "done" as const },
        { taskId: "t2", number: 2, status: "in_review" as const },
        { taskId: "t3", number: 3, status: "done" as const },
      ];
      const parents = await resolveTaskParents(transport, {
        projectPath: repo,
        projectId,
        projectConfig: store.getProjectConfig(projectId),
        dependencies,
        jjStore: store,
      });
      expect(sorted(parents.baseChangeIds)).toEqual(
        sorted([merged!.changeId, b.changeId]),
      );

      // And the workspace really has both sides of it: one file from each parent.
      const prepared = await prepare({
        repo,
        root: await tempDir("eta-jj-data-"),
        store,
        number: 4,
        dependencies,
      });
      expect(existsSync(join(prepared.path, "a.ts"))).toBe(true);
      expect(existsSync(join(prepared.path, "b.ts"))).toBe(true);
      expect(sorted(prepared.baseChangeIds)).toEqual(
        sorted([merged!.changeId, b.changeId]),
      );
    });

    it("keeps a done dependency that was reviewed but never merged into the baseline", async () => {
      const { repo, store, m0 } = await basedRepo();
      const a = await branchFile(repo, m0.changeId, "a.ts", "a\n", "A");
      recordTask(store, 1, a.changeId);
      recordTask(store, 2, null);

      const parents = await resolveTaskParents(transport, {
        projectPath: repo,
        projectId,
        projectConfig: store.getProjectConfig(projectId),
        dependencies: [
          { taskId: "t1", number: 1, status: "done" },
          { taskId: "t2", number: 2, status: "done" },
        ],
        jjStore: store,
      });
      // `heads(a | main)` is A: the baseline is its ancestor, so both are in and one comes out.
      expect(parents.baseChangeIds).toEqual([a.changeId]);
    });

    it("starts from the baseline alone when no dependency produced code, and dedupes a chain", async () => {
      const { repo, store, m0 } = await basedRepo();
      recordTask(store, 1, null);
      recordTask(store, 2, null);
      const none = await resolveTaskParents(transport, {
        projectPath: repo,
        projectId,
        projectConfig: store.getProjectConfig(projectId),
        dependencies: [
          { taskId: "t1", number: 1, status: "done" },
          { taskId: "t2", number: 2, status: "in_review" },
        ],
        jjStore: store,
      });
      expect(none.baseChangeIds).toEqual([m0.changeId]);

      const a = await branchFile(repo, m0.changeId, "a.ts", "a\n", "A");
      const b = await branchFile(repo, a.changeId, "b.ts", "b\n", "B");
      recordTask(store, 3, a.changeId);
      recordTask(store, 4, b.changeId);
      const chain = await resolveTaskParents(transport, {
        projectPath: repo,
        projectId,
        projectConfig: store.getProjectConfig(projectId),
        dependencies: [
          { taskId: "t3", number: 3, status: "in_review" },
          { taskId: "t4", number: 4, status: "in_review" },
        ],
        jjStore: store,
      });
      expect(chain.baseChangeIds).toEqual([b.changeId]);
    });

    it("lets a named base be the escape hatch, whatever the dependencies produced", async () => {
      const { repo, store, m0 } = await basedRepo();
      const a = await branchFile(repo, m0.changeId, "a.ts", "a\n", "A");
      recordTask(store, 1, a.changeId);
      const parents = await resolveTaskParents(transport, {
        projectPath: repo,
        projectId,
        projectConfig: store.getProjectConfig(projectId),
        base: "main",
        dependencies: [{ taskId: "t1", number: 1, status: "in_review" }],
        jjStore: store,
      });
      expect(parents.baseChangeIds).toEqual([m0.changeId]);
    });

    it("refuses a divergent dependency, a missing live one and an empty revset, instead of guessing", async () => {
      const { repo, store, m0 } = await basedRepo();
      const a = await branchFile(repo, m0.changeId, "a.ts", "a\n", "A");
      // Two commits for one change id, as a concurrent rewrite leaves them.
      const op = await shell(
        `cd ${q(repo)} && jj op log --no-graph -T 'id ++ "\\n"' | head -1`,
      );
      await runJj(transport, repo, ["describe", a.changeId, "-m", "one"]);
      await runJj(transport, repo, [
        "--at-op",
        op,
        "describe",
        a.changeId,
        "-m",
        "two",
      ]);
      recordTask(store, 1, a.changeId);
      const lookup = await lookupChanges(transport, repo, [a.changeId], {
        ignoreWorkingCopy: true,
      });
      expect(lookup.divergent).toEqual([a.changeId]);

      await expect(
        resolveTaskParents(transport, {
          projectPath: repo,
          projectId,
          projectConfig: store.getProjectConfig(projectId),
          dependencies: [{ taskId: "t1", number: 1, status: "in_review" }],
          jjStore: store,
        }),
      ).rejects.toThrow(/divergent/);

      // A live dependency whose change is gone is an error, not a silent skip.
      const { repo: other, store: otherStore } = await basedRepo();
      recordTask(otherStore, 1, "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk");
      await expect(
        resolveTaskParents(transport, {
          projectPath: other,
          projectId,
          projectConfig: otherStore.getProjectConfig(projectId),
          dependencies: [{ taskId: "t1", number: 1, status: "in_review" }],
          jjStore: otherStore,
        }),
      ).rejects.toThrow(/no commit carries/);

      // An empty revset and a base that names nothing say so.
      await expect(
        headsOf(
          transport,
          other,
          ['present(change_id("kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"))'],
          { ignoreWorkingCopy: true },
        ),
      ).rejects.toThrow(/is empty/);
      await expect(
        resolveTaskParents(transport, {
          projectPath: other,
          projectId,
          projectConfig: otherStore.getProjectConfig(projectId),
          base: "no-such-revset",
          jjStore: otherStore,
        }),
      ).rejects.toThrow(/cannot be used/);
      await expect(
        singleRevision(transport, other, "no-such-revset", {
          ignoreWorkingCopy: true,
        }),
      ).rejects.toThrow();
    });
  });

  describe("settling what a workspace produced", () => {
    it("starts from a conflicting merge of its parents, and takes the resolution and the work as one result", async () => {
      const { repo, store, m0 } = await basedRepo();
      const a = await branchFile(repo, m0.changeId, "f.txt", "a\n", "A");
      const b = await branchFile(repo, m0.changeId, "f.txt", "b\n", "B");
      recordTask(store, 1, a.changeId);
      recordTask(store, 2, b.changeId);
      const dependencies = [
        { taskId: "t1", number: 1, status: "in_review" as const },
        { taskId: "t2", number: 2, status: "in_review" as const },
      ];
      const prepared = await prepare({
        repo,
        root: await tempDir("eta-jj-data-"),
        store,
        number: 3,
        dependencies,
      });
      expect(sorted(prepared.baseChangeIds)).toEqual(
        sorted([a.changeId, b.changeId]),
      );
      expect(prepared.conflictFiles).toEqual(["f.txt"]);
      expect((await inspectStatus(transport, prepared.path)).hasConflict).toBe(
        true,
      );
      expect(store.getTask("t3")?.hasConflict).toBe(true);

      // Finishing before resolving is refused with the conflicted path, before anything is
      // recorded or refreshed.
      const refused = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t3",
      }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(JjSettlementRefused);
      expect(refused).toMatchObject({ kind: "conflict" });
      expect((refused as Error).message).toContain("f.txt");
      expect((refused as Error).message).toContain("jj resolve --list");
      expect(store.getTask("t3")).toMatchObject({
        headChangeId: null,
        hasConflict: true,
      });

      // Resolve in `@`, check it, layer a clean change on it, then write the task's work.
      await writeFile(join(prepared.path, "f.txt"), "both\n");
      expect(await readConflictFiles(transport, prepared.path)).toEqual([]);
      await runJj(transport, prepared.path, ["new"]);
      const [resolution] = await readRevisions(transport, prepared.path, "@-");
      await writeFile(join(prepared.path, "feature.ts"), "export {};\n");
      await runJj(transport, prepared.path, ["commit", "-m", "the work"]);
      // eta's own memory arrives where the session works, after the work was sealed.
      await mkdir(join(prepared.path, ".eta"), { recursive: true });
      await writeFile(join(prepared.path, ".eta", "MEMORY.md"), "# memory\n");

      const captured = await captureTaskRevision(transport, prepared.path, {
        baseChangeIds: prepared.baseChangeIds,
      });
      expect(captured.head?.description).toBe("the work");
      expect(captured.headParentChangeIds).toEqual([resolution!.changeId]);
      expect(captured.uncommittedWorkingCopy).toBe(false);
      expect(captured.conflictFiles).toEqual([]);
      // The resolution is its own change, and holds no `.eta/` and none of the work.
      expect(
        await readChangedPaths(transport, prepared.path, resolution!.changeId),
      ).toEqual(new Map([[resolution!.changeId, ["f.txt"]]]));

      const settled = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t3",
      });
      expect(settled.state.headChangeId).toBe(captured.head?.changeId);
      expect(settled.state.headCommitId).toBe(captured.head?.commitId);
      expect(settled.state.hasConflict).toBe(false);
      expect(settled.note).toBeUndefined();
    });

    it("never repairs a running downstream's workspace, and tells it instead", async () => {
      const { repo, store, m0 } = await basedRepo();
      const one = await prepare({
        repo,
        root: await tempDir("eta-jj-data-"),
        store,
        number: 1,
      });
      expect(one.baseChangeIds).toEqual([m0.changeId]);
      await commitFile(one.path, "base.ts", "export const one = 1;\n", "one");
      const first = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      const head = first.state.headChangeId!;
      const headCommit = first.state.headCommitId!;

      const dependencies = [
        { taskId: "t1", number: 1, status: "in_review" as const },
      ];
      recordTask(store, 2, null, {
        changeIds: [head],
        commitIds: [headCommit],
      });
      const running = await prepare({
        repo,
        root: await tempDir("eta-jj-data-"),
        store,
        number: 2,
        dependencies,
      });
      expect(running.baseChangeIds).toEqual([head]);
      await writeFile(
        join(running.path, "mine.ts"),
        "export const mine = 1;\n",
      );
      const before = (
        await readRevisions(transport, running.path, "@", {
          ignoreWorkingCopy: true,
        })
      )[0]!;

      recordTask(store, 3, null, {
        changeIds: [head],
        commitIds: [headCommit],
      });
      const idle = await prepare({
        repo,
        root: await tempDir("eta-jj-data-"),
        store,
        number: 3,
        dependencies,
      });

      // The upstream reworks its change in place: same change id, new commit id.
      await writeFile(join(one.path, "base.ts"), "export const one = 2;\n");
      await runJj(transport, one.path, ["squash"]);
      const news: JjDownstreamNews[] = [];
      const settled = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
        downstream: [
          {
            taskId: "t2",
            taskNumber: 2,
            workspacePath: running.path,
            status: "in_progress",
          },
          {
            taskId: "t3",
            taskNumber: 3,
            workspacePath: idle.path,
            status: "in_review",
          },
        ],
        notifyDownstream: (item) => {
          news.push(item);
        },
      });
      expect(settled.state.headCommitId).not.toBe(headCommit);
      // The running one was left alone and told; the reviewed one was refreshed.
      expect(settled.stale.map((item) => [item.taskId, item.status])).toEqual([
        ["t2", "in_progress"],
      ]);
      expect(settled.refreshed).toEqual(["t3"]);
      // One note for the running one whose workspace was left alone, one for the reviewed one
      // whose workspace was refreshed under its result.
      expect(news.map((item) => [item.taskId, item.status])).toEqual([
        ["t2", "in_progress"],
        ["t3", "in_review"],
      ]);
      expect(news[0]!.note).toContain("jj evolog");
      expect(news[1]!.note).toContain("jj diff -r @-");

      // Its disk is untouched: what it had written was never snapshotted into a commit, and its
      // working copy was not repaired (`jj` moves the commit it records for a stale workspace, but
      // nothing here accepted that for it).
      const after = (
        await readRevisions(transport, running.path, "@", {
          ignoreWorkingCopy: true,
        })
      )[0]!;
      expect(after.changeId).toBe(before.changeId);
      expect(after.empty).toBe(true);
      expect(await readFile(join(running.path, "mine.ts"), "utf8")).toBe(
        "export const mine = 1;\n",
      );
      const stale = await transport.run(`cd ${q(running.path)} && jj status`);
      expect(stale.code).not.toBe(0);
      expect(stale.stderr).toMatch(/stale/i);
      // Its recorded base fingerprint still names the commit it was built on.
      expect(store.getTask("t2")?.baseCommitIds).toEqual([headCommit]);

      // The reviewed workspace is not running, so it was refreshed and has the new content.
      expect(await inspectStatus(transport, idle.path)).toMatchObject({
        clean: true,
      });
      expect(await readFile(join(idle.path, "base.ts"), "utf8")).toBe(
        "export const one = 2;\n",
      );
    });
  });

  describe("refusing what cannot be delivered", () => {
    const refusalOf = async (promise: Promise<unknown>): Promise<unknown> => {
      try {
        await promise;
      } catch (error) {
        return error;
      }
      throw new Error("expected settlement to refuse");
    };

    it("detects .eta/ mixed into sealed business changes, refuses, and passes once cleaned", async () => {
      const { repo, store, root } = await basedRepo();
      const prepared = await prepare({ repo, root, store, number: 1 });
      // The worker forgot `-- ~.eta`: eta's memory is sealed into the task's first change.
      await writeFile(
        join(prepared.path, "part1.ts"),
        "export const part1 = 1;\n",
      );
      await mkdir(join(prepared.path, ".eta"), { recursive: true });
      await writeFile(join(prepared.path, ".eta", "MEMORY.md"), "# memory\n");
      await runJj(transport, prepared.path, ["commit", "-m", "feat: part 1"]);
      const [first] = await readRevisions(transport, prepared.path, "@-");
      expect(first).toBeDefined();

      // A later business change with no `.eta/` in it does not hide the mixed one below it: the
      // whole baseChangeIds..head range is what is checked, not the head alone.
      await writeFile(
        join(prepared.path, "part2.ts"),
        "export const part2 = 2;\n",
      );
      await runJj(transport, prepared.path, ["commit", "-m", "feat: part 2"]);
      const [head] = await readRevisions(transport, prepared.path, "@-");
      expect(head?.changeId).not.toBe(first?.changeId);

      expect(
        await findMixedEtaPaths(transport, prepared.path, [head!.changeId]),
      ).toEqual([]);
      const captured = await captureTaskRevision(transport, prepared.path, {
        baseChangeIds: prepared.baseChangeIds,
      });
      expect(captured.mixedEtaPaths).toEqual([".eta/MEMORY.md"]);
      expect(captured.mixedEtaChangeIds).toEqual([first!.changeId]);

      const refused = await refusalOf(
        settleJjTaskOnReview({ transport, jjStore: store, taskId: "t1" }),
      );
      expect(refused).toBeInstanceOf(JjSettlementRefused);
      expect(refused).toMatchObject({ kind: "eta-mixed" });
      const message = (refused as Error).message;
      expect(message).toContain(".eta/MEMORY.md");
      expect(message).toContain(first!.changeId);
      expect(message).toContain("jj restore");
      expect(message).toContain("jj squash");
      expect(store.getTask("t1")).toMatchObject({
        headChangeId: null,
        headCommitId: null,
      });

      // Removing `.eta/` from the change it landed in makes the same head deliverable; a first
      // head with no recorded predecessor is not drift.
      await runJj(transport, prepared.path, [
        "restore",
        "--changes-in",
        first!.changeId,
        "--",
        ".eta",
      ]);
      const settled = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      expect(settled.state.headChangeId).toBe(head!.changeId);
      expect(settled.revision.mixedEtaPaths).toEqual([]);
      expect(settled.note).toBeUndefined();
    });

    it("does not call a change that holds only .eta/ a mixed business change", async () => {
      const { repo, store, root } = await basedRepo();
      const prepared = await prepare({ repo, root, store, number: 1 });
      await mkdir(join(prepared.path, ".eta"), { recursive: true });
      await writeFile(join(prepared.path, ".eta", "MEMORY.md"), "# memory\n");
      await runJj(transport, prepared.path, ["commit", "-m", "memory only"]);
      const captured = await captureTaskRevision(transport, prepared.path, {
        baseChangeIds: prepared.baseChangeIds,
      });
      expect(captured.mixedEtaPaths).toEqual([]);
      expect(captured.mixedEtaChangeIds).toEqual([]);
      expect(captured.head).toBeNull();
      const settled = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      expect(settled.state.headChangeId).toBeNull();
      expect(settled.note).toBeUndefined();
    });

    it("refuses a rework that committed a new head change, and reports both change ids", async () => {
      const { repo, store, root } = await basedRepo();
      const prepared = await prepare({ repo, root, store, number: 1 });
      await writeFile(
        join(prepared.path, "work.ts"),
        "export const work = 1;\n",
      );
      await runJj(transport, prepared.path, ["commit", "-m", "work"]);
      const first = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      const delivered = first.state.headChangeId!;
      expect(delivered).not.toBeNull();

      // The rework was sealed with `jj commit` instead of `jj squash`: a second change is layered
      // on top of the delivered one, so the task's head change id drifts.
      await writeFile(
        join(prepared.path, "work.ts"),
        "export const work = 2;\n",
      );
      await runJj(transport, prepared.path, ["commit", "-m", "rework"]);
      const [rework] = await readRevisions(transport, prepared.path, "@-");
      expect(rework?.changeId).not.toBe(delivered);

      const refused = await refusalOf(
        settleJjTaskOnReview({ transport, jjStore: store, taskId: "t1" }),
      );
      expect(refused).toBeInstanceOf(JjSettlementRefused);
      expect(refused).toMatchObject({ kind: "head-drift" });
      const message = (refused as Error).message;
      expect(message).toContain(delivered);
      expect(message).toContain(rework!.changeId);
      expect(message).toContain(`jj squash --into ${delivered} -- ~.eta`);
      // Nothing was overwritten: the delivered head is still on record.
      expect(store.getTask("t1")).toMatchObject({
        headChangeId: delivered,
        headCommitId: first.state.headCommitId,
      });

      // Folding the rework back into the delivered change restores the stable change id and
      // delivers again.
      await runJj(transport, prepared.path, [
        "squash",
        "--from",
        rework!.changeId,
        "--into",
        delivered,
        "-m",
        "work",
        "--",
        "~.eta",
      ]);
      const second = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      expect(second.state.headChangeId).toBe(delivered);
      expect(second.state.headCommitId).not.toBe(first.state.headCommitId);
    });

    it("allows a first head when no head was recorded, and an in-place squash", async () => {
      // A recorded head of null is the first production of code (or of a merged task's work), not
      // drift: null -> newId passes.
      expect(headChangeIdDrift(null, "newId")).toBeUndefined();
      expect(headChangeIdDrift("old", "old")).toBeUndefined();
      expect(headChangeIdDrift("old", null)).toBeUndefined();
      expect(headChangeIdDrift("old", "new")).toEqual({
        previous: "old",
        next: "new",
      });

      const { repo, store, root } = await basedRepo();
      const prepared = await prepare({ repo, root, store, number: 1 });
      await writeFile(
        join(prepared.path, "work.ts"),
        "export const work = 1;\n",
      );
      await runJj(transport, prepared.path, ["commit", "-m", "work"]);
      const first = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      const delivered = first.state.headChangeId!;

      // A proper rework edits the blank `@` and folds it into `@-` with `jj squash`: the change id
      // stays the same and settlement passes.
      await writeFile(
        join(prepared.path, "work.ts"),
        "export const work = 2;\n",
      );
      await runJj(transport, prepared.path, ["squash", "--", "~.eta"]);
      const reworked = await captureTaskRevision(transport, prepared.path, {
        baseChangeIds: prepared.baseChangeIds,
      });
      expect(reworked.head?.changeId).toBe(delivered);
      expect(reworked.workingCopy?.empty).toBe(true);
      const second = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      expect(second.state.headChangeId).toBe(delivered);
      expect(second.state.headCommitId).not.toBe(first.state.headCommitId);
    });

    it("refuses a stale workspace as a JjWorkspaceError and leaves the record alone", async () => {
      const { repo, store, root, m0 } = await basedRepo();
      const prepared = await prepare({ repo, root, store, number: 1 });
      await writeFile(
        join(prepared.path, "work.ts"),
        "export const work = 1;\n",
      );
      await runJj(transport, prepared.path, ["commit", "-m", "work"]);
      // The base this workspace sits on is rewritten with different content from the project's own
      // checkout, so the workspace's files no longer match the commit it was moved onto.
      await writeFile(join(repo, "README.md"), "changed\n");
      await runJj(transport, repo, [
        "squash",
        "--into",
        m0.changeId,
        "-m",
        "changed base",
      ]);
      const refused = await refusalOf(
        settleJjTaskOnReview({ transport, jjStore: store, taskId: "t1" }),
      );
      expect(refused).toBeInstanceOf(JjWorkspaceError);
      expect((refused as Error).message).toMatch(/stale/i);
      expect(store.getTask("t1")).toMatchObject({
        headChangeId: null,
        headCommitId: null,
      });
    });
  });

  describe("rerun", () => {
    it("cuts the workspace from the latest parents and drops the old work nothing sits on", async () => {
      const { repo, store, m0, root } = await basedRepo();
      const prepared = await prepare({ repo, root, store, number: 1 });
      const old = await commitFile(
        prepared.path,
        "work.ts",
        "export const work = 1;\n",
        "work",
      );
      const settled = await settleJjTaskOnReview({
        transport,
        jjStore: store,
        taskId: "t1",
      });
      expect(settled.state.headChangeId).toBe(old.changeId);

      const again = await prepare({
        repo,
        root,
        store,
        number: 1,
        isRerun: true,
      });
      expect(again.baseChangeIds).toEqual([m0.changeId]);
      expect(
        (await readWorkingCopy(transport, prepared.path))?.parentChangeIds,
      ).toEqual([m0.changeId]);
      expect(store.getTask("t1")).toMatchObject({
        baseChangeIds: [m0.changeId],
        baseCommitIds: [m0.commitId],
      });
      // The old change is gone, from the store's view and from the repository.
      expect(
        (await lookupChanges(transport, repo, [old.changeId])).missing,
      ).toEqual([old.changeId]);
      expect(
        (await readRevisions(transport, prepared.path, "all()")).some(
          (revision) => revision.changeId === old.changeId,
        ),
      ).toBe(false);
    });

    it("keeps the old work when another task's workspace is built on it", async () => {
      const { repo, store, root } = await basedRepo();
      const prepared = await prepare({ repo, root, store, number: 1 });
      const old = await commitFile(
        prepared.path,
        "work.ts",
        "export const work = 1;\n",
        "work",
      );
      await settleJjTaskOnReview({ transport, jjStore: store, taskId: "t1" });
      recordTask(store, 2, null, { changeIds: [old.changeId] });

      await prepare({
        repo,
        root,
        store,
        number: 1,
        isRerun: true,
      });
      expect(
        (await lookupChanges(transport, repo, [old.changeId])).missing,
      ).toEqual([]);
    });
  });

  it("reads the project's checkout without snapshotting it into the commit graph", async () => {
    const { repo, store, m0 } = await basedRepo();
    const a = await branchFile(repo, m0.changeId, "a.ts", "a\n", "A");
    recordTask(store, 1, a.changeId);
    // What the user has on disk and has not committed.
    await writeFile(join(repo, "unsaved.txt"), "not committed\n");
    const before = (
      await readRevisions(transport, repo, "@", { ignoreWorkingCopy: true })
    )[0]!;
    const countBefore = (
      await readRevisions(transport, repo, "all()", { ignoreWorkingCopy: true })
    ).length;

    await resolveTaskParents(transport, {
      projectPath: repo,
      projectId,
      projectConfig: store.getProjectConfig(projectId),
      dependencies: [{ taskId: "t1", number: 1, status: "in_review" }],
      jjStore: store,
    });
    await resolveEffectiveBase(transport, repo, "trunk()", {
      ignoreWorkingCopy: true,
    });

    const after = (
      await readRevisions(transport, repo, "@", { ignoreWorkingCopy: true })
    )[0]!;
    expect(after.commitId).toBe(before.commitId);
    expect(
      (
        await readRevisions(transport, repo, "all()", {
          ignoreWorkingCopy: true,
        })
      ).length,
    ).toBe(countBefore);

    // The control: the same read without the flag is what a snapshot looks like, and it is what
    // every query would have done to the user's checkout.
    const snapshotted = (await readRevisions(transport, repo, "@"))[0]!;
    expect(snapshotted.commitId).not.toBe(before.commitId);
  });
});
