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
  jjHead,
  prepareJjWorkspace,
  removeJjWorkspace,
  settleJjTaskOnReview,
} from "../src/tasks/jj/lifecycle";
import {
  captureTaskRevision,
  checkIntegrationCleanliness,
  detachFromMegamerge,
  findJjPrefix,
  findJjRoot,
  hasDivergentChanges,
  inspectStatus,
  isAbandonableMegamerge,
  listChangedFiles,
  megamergeParents,
  PRIVATE_MEGAMERGE_PREFIX,
  readRevisions,
  readWorkingCopy,
  resolveEffectiveBase,
  restackProject,
  runJj,
} from "../src/tasks/jj/primitives";
import { jjDelivering, jjWorkingIn } from "../src/tasks/jj/prompts";
import { DEFAULT_JJ_PROJECT_CONFIG, JjStore } from "../src/tasks/jj/store";
import { jjMegamergeTool } from "../src/tasks/jj/tools";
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
  dependencies?: string[];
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
    dependencyTaskIds: input.dependencies ?? [],
    jjStore: input.store,
  });
}

/** A repository whose `trunk()` is a real remote `main`, for the persistent-megamerge suite. */
async function repoWithRemote(): Promise<{
  repo: string;
  initial: JjRevision;
}> {
  const remote = await tempDir("eta-jj-remote-");
  await shell(`cd ${q(remote)} && git init -q --bare .`);
  const repo = await jjRepo();
  const initial = await commitFile(repo, "README.md", "base\n", "base");
  await runJj(transport, repo, ["bookmark", "create", "main", "-r", "@-"]);
  await runJj(transport, repo, ["git", "remote", "add", "origin", remote]);
  await runJj(transport, repo, ["git", "push", "-b", "main"]);
  await runJj(transport, repo, ["git", "fetch"]);
  return { repo, initial };
}

const state: JjPromptState = {
  kind: "track",
  workspaceName: "eta-task-1",
  workspacePath: "/tmp/eta-task-1",
  baseChangeIds: ["aaaa", "bbbb"],
  headChangeId: "cccc",
  megamergeChangeId: null,
  megamergeOwnedByTask: false,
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
      "tools.ts",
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
    expect(rework).toContain("jj squash");
    expect(rework).toContain("keeps the change id");
    for (const text of [first, rework]) {
      expect(text).toContain("Never run a bare `git` command");
      expect(text).toContain("Never rewrite history repo-wide");
    }
    const integration = jjDelivering(
      `${PRIVATE_MEGAMERGE_PREFIX}: #3 join`,
      false,
      false,
      { ...state, kind: "integration", megamergeChangeId: "mmmm" },
    );
    expect(integration).toContain("jj absorb");
    expect(integration).toContain("jj squash --into <upstream_change_id> -u");
    expect(integration).toContain("Never run `jj commit` above the megamerge");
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

  it("keeps project config and task state, with .eta/jj.json as a read-only fallback", async () => {
    const { store } = await openStore();
    const projectPath = await tempDir("eta-jj-project-");
    await mkdir(join(projectPath, ".eta"), { recursive: true });
    await writeFile(
      join(projectPath, ".eta", "jj.json"),
      JSON.stringify({
        defaultBaseRevset: "main",
        setupCommand: 'ln -sfn "$ETA_PROJECT_ROOT/node_modules" node_modules',
        autoAttachToMegamerge: true,
        requireRemotePush: true,
      }),
    );
    expect(store.getProjectConfig(projectId, projectPath)).toMatchObject({
      defaultBaseRevset: "main",
      setupCommand: 'ln -sfn "$ETA_PROJECT_ROOT/node_modules" node_modules',
      autoAttachToMegamerge: true,
      requireRemotePush: true,
      megamergeChangeId: null,
    });

    const saved = store.upsertProjectConfig({
      projectId,
      defaultBaseRevset: "trunk()",
      megamergeChangeId: "mmmm",
      autoAttachToMegamerge: false,
      setupCommand: null,
      requireRemotePush: false,
    });
    // The database row wins over the file, field by field.
    expect(store.getProjectConfig(projectId, projectPath)).toEqual(saved);
    expect(
      store.getProjectConfig(projectId, projectPath).defaultBaseRevset,
    ).toBe("trunk()");

    const written = store.upsertTask({
      taskId: "t1",
      projectId,
      machineId,
      taskNumber: 1,
      kind: "track",
      workspaceName: "eta-task-1",
      workspacePath: "/w/task-1",
      baseChangeIds: ["c1"],
      headChangeId: "h1",
      headCommitId: "k1",
      megamergeChangeId: null,
      megamergeOwnedByTask: false,
    });
    expect(written).toMatchObject({
      baseChangeIds: ["c1"],
      headChangeId: "h1",
      headCommitId: "k1",
      uncommittedWorkingCopy: false,
      dirtyMegamerge: false,
      strayChangeIds: [],
    });
    expect(store.getTask("t1")).toEqual(written);
    expect(store.getTaskByNumber(projectId, 1)?.taskId).toBe("t1");
    expect(
      store.listProjectTasks(projectId).map((task) => task.taskId),
    ).toEqual(["t1"]);

    store.upsertTask({
      ...written,
      headChangeId: "h2",
      headCommitId: "k2",
      uncommittedWorkingCopy: true,
      hasConflict: true,
      dirtyMegamerge: true,
      strayChangeIds: ["s1"],
    });
    expect(store.getTask("t1")).toMatchObject({
      baseChangeIds: ["c1"],
      headChangeId: "h2",
      headCommitId: "k2",
      uncommittedWorkingCopy: true,
      hasConflict: true,
      dirtyMegamerge: true,
      strayChangeIds: ["s1"],
    });
    store.deleteTask("t1");
    expect(store.getTask("t1")).toBeUndefined();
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
    store.upsertProjectConfig({ projectId, megamergeChangeId: "mmmm" });
    store.upsertTask({
      taskId: "t1",
      projectId,
      machineId,
      taskNumber: 1,
      kind: "track",
      workspaceName: "eta-task-1",
      workspacePath: "/w/task-1",
      baseChangeIds: [],
      headChangeId: null,
      headCommitId: null,
      megamergeChangeId: null,
      megamergeOwnedByTask: false,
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
    expect(store.listProjectTasks(projectId)).toEqual([]);
    expect(store.getProjectConfig(projectId).megamergeChangeId).toBeNull();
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

  it("never bases a task on a private megamerge", async () => {
    const repo = await jjRepo();
    const initial = await commitFile(repo, "README.md", "hello\n", "initial");
    await commitFile(
      repo,
      "private.ts",
      "x\n",
      `${PRIVATE_MEGAMERGE_PREFIX}: scratch`,
    );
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
      expect(prepared.kind).toBe("track");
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
        kind: "track",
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

  it("captures an unsealed working copy instead of stalling, and says how to seal it", async () => {
    const repo = await jjRepo();
    await commitFile(repo, "README.md", "base\n", "base");
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const prepared = await prepare({ repo, root, store, number: 3 });

    await writeFile(join(prepared.path, "wip.ts"), "wip\n");
    const revision = await captureTaskRevision(transport, prepared.path);
    expect(revision.uncommittedWorkingCopy).toBe(true);
    expect(revision.head?.changeId).toBe(revision.workingCopy?.changeId);

    const settled = await settleJjTaskOnReview({
      transport,
      jjStore: store,
      taskId: "t3",
    });
    expect(settled.note).toContain("jj commit -m");
    expect(settled.note).toContain("wip.ts");
    expect(store.getTask("t3")?.uncommittedWorkingCopy).toBe(true);
  });

  it("takes a working copy that holds only eta's own memory for a clean one, and attaches the sealed commit", async () => {
    const { repo } = await repoWithRemote();
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const tool = jjMegamergeTool({
      jjStore: store,
      project: (id) =>
        id === projectId ? { id: projectId, path: repo, machineId } : undefined,
      transport: () => transport,
    });
    const configured = await tool.execute(
      {
        action: "configure",
        projectId,
        create: true,
        autoAttachToMegamerge: true,
      },
      undefined as never,
    );
    expect(configured.isError, JSON.stringify(configured.content)).not.toBe(
      true,
    );
    const megamergeId = store.getProjectConfig(projectId).megamergeChangeId!;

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
    expect(settled.attached).toBe(true);
    expect(settled.revision.uncommittedWorkingCopy).toBe(false);
    expect(settled.state).toMatchObject({
      headChangeId: sealed.changeId,
      headCommitId: sealed.commitId,
      uncommittedWorkingCopy: false,
      megamergeChangeId: megamergeId,
    });
    expect(settled.note).toBeUndefined();
    // The persistent megamerge carries the sealed commit, never the working copy above it.
    expect(await megamergeParents(transport, repo, megamergeId)).toEqual([
      sealed.changeId,
    ]);
    expect(settled.revision.workingCopy?.changeId).not.toBe(sealed.changeId);
  });

  it("makes an integration workspace above a private megamerge and audits what leaks above it", async () => {
    const repo = await jjRepo();
    await commitFile(repo, "README.md", "base\n", "base");
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const track1 = await prepare({ repo, root, store, number: 1 });
    const track2 = await prepare({ repo, root, store, number: 2 });
    const change1 = await commitFile(
      track1.path,
      "one.ts",
      "one\n",
      "feat: one",
    );
    const change2 = await commitFile(
      track2.path,
      "two.ts",
      "two\n",
      "feat: two",
    );
    await settleJjTaskOnReview({ transport, jjStore: store, taskId: "t1" });
    await settleJjTaskOnReview({ transport, jjStore: store, taskId: "t2" });

    const integration = await prepare({
      repo,
      root,
      store,
      number: 3,
      title: "join tracks",
      dependencies: ["t1", "t2"],
    });
    expect(integration.kind).toBe("integration");
    expect(integration.megamergeChangeId).not.toBeNull();
    const megamergeId = integration.megamergeChangeId!;
    const [megamerge] = await readRevisions(
      transport,
      integration.path,
      megamergeId,
    );
    expect(megamerge?.description).toBe(
      `${PRIVATE_MEGAMERGE_PREFIX}: #3 join tracks`,
    );
    expect(megamerge?.empty).toBe(true);
    expect(megamerge?.conflict).toBe(false);
    expect([...(megamerge?.parentChangeIds ?? [])].sort()).toEqual(
      [change1.changeId, change2.changeId].sort(),
    );
    expect([...integration.baseChangeIds].sort()).toEqual(
      [change1.changeId, change2.changeId].sort(),
    );
    expect(store.getTask("t3")).toMatchObject({
      kind: "integration",
      megamergeChangeId: megamergeId,
      megamergeOwnedByTask: true,
    });

    const workingCopy = await readWorkingCopy(transport, integration.path);
    expect(workingCopy?.empty).toBe(true);
    expect(workingCopy?.parentChangeIds).toEqual([megamergeId]);
    const clean = await checkIntegrationCleanliness(
      transport,
      integration.path,
      megamergeId,
    );
    expect(clean).toMatchObject({
      megamergeClean: true,
      dirty: false,
      hasConflict: false,
      strayChangeIds: [],
    });
    expect(isAbandonableMegamerge(megamerge!)).toBe(true);

    // A stray commit above the megamerge: M -> C -> @(empty). Both M and @ look empty, so only
    // the descendant audit can see it.
    const strayRevision = await writeStrayCommit(integration.path);
    const dirty = await checkIntegrationCleanliness(
      transport,
      integration.path,
      megamergeId,
    );
    expect(dirty.megamergeClean).toBe(true);
    expect(dirty.dirty).toBe(true);
    expect(dirty.strayChangeIds).toEqual([strayRevision.changeId]);
    const reported = await settleJjTaskOnReview({
      transport,
      jjStore: store,
      taskId: "t3",
    });
    expect(reported.note).toContain("above the megamerge");

    // Fold the fix into the track that owns it, as the delivery prompt says.
    await runJj(transport, integration.path, ["edit", strayRevision.changeId]);
    await runJj(transport, integration.path, [
      "squash",
      "--into",
      change1.changeId,
      "-u",
    ]);
    const fixed = await checkIntegrationCleanliness(
      transport,
      integration.path,
      megamergeId,
    );
    expect(fixed).toMatchObject({
      megamergeClean: true,
      dirty: false,
      hasConflict: false,
      strayChangeIds: [],
    });
    expect([...fixed.parentChangeIds].sort()).toEqual(
      [change1.changeId, change2.changeId].sort(),
    );
    const [movedTrack1] = await readRevisions(
      transport,
      integration.path,
      change1.changeId,
    );
    expect(movedTrack1?.changeId).toBe(change1.changeId);
    expect(movedTrack1?.commitId).not.toBe(change1.commitId);

    // A clean removal forgets the workspace, deletes it and abandons only the task-owned M.
    expect(
      await removeJjWorkspace(transport, {
        machineId,
        projectPath: repo,
        workspacePath: integration.path,
        workspaceName: "eta-task-3",
        kind: "integration",
        megamergeChangeId: megamergeId,
        megamergeOwnedByTask: true,
        projectMegamergeChangeId: null,
      }),
    ).toBe("removed");
    expect(existsSync(integration.path)).toBe(false);
    // Abandoning M removes the change: reading it back is an error, not an empty log.
    await expect(readRevisions(transport, repo, megamergeId)).rejects.toThrow(
      /doesn't exist/,
    );
    expect(await readRevisions(transport, repo, change2.changeId)).toHaveLength(
      1,
    );
  });

  it("keeps an integration workspace whose megamerge is dirty instead of removing it", async () => {
    const repo = await jjRepo();
    await commitFile(repo, "README.md", "base\n", "base");
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const track1 = await prepare({ repo, root, store, number: 1 });
    const track2 = await prepare({ repo, root, store, number: 2 });
    await commitFile(track1.path, "one.ts", "one\n", "feat: one");
    await commitFile(track2.path, "two.ts", "two\n", "feat: two");
    await settleJjTaskOnReview({ transport, jjStore: store, taskId: "t1" });
    await settleJjTaskOnReview({ transport, jjStore: store, taskId: "t2" });
    const integration = await prepare({
      repo,
      root,
      store,
      number: 3,
      dependencies: ["t1", "t2"],
    });
    await writeStrayCommit(integration.path);
    expect(
      await removeJjWorkspace(transport, {
        machineId,
        projectPath: repo,
        workspacePath: integration.path,
        workspaceName: "eta-task-3",
        kind: "integration",
        megamergeChangeId: integration.megamergeChangeId,
        megamergeOwnedByTask: true,
      }),
    ).toBe("kept");
    expect(existsSync(integration.path)).toBe(true);
  });

  it("attaches settled tracks to the project's persistent megamerge, under the repo lock", async () => {
    const { repo } = await repoWithRemote();
    const { store } = await openStore();
    const root = await tempDir("eta-jj-data-");
    const tool = jjMegamergeTool({
      jjStore: store,
      project: (id) =>
        id === projectId ? { id: projectId, path: repo, machineId } : undefined,
      transport: () => transport,
    });
    const configured = await tool.execute(
      {
        action: "configure",
        projectId,
        create: true,
        autoAttachToMegamerge: true,
      },
      undefined as never,
    );
    expect(configured.isError, JSON.stringify(configured.content)).not.toBe(
      true,
    );
    const megamergeId = store.getProjectConfig(projectId).megamergeChangeId;
    expect(megamergeId).not.toBeNull();
    const [megamerge] = await readRevisions(transport, repo, megamergeId!);
    expect(megamerge?.description).toBe(`${PRIVATE_MEGAMERGE_PREFIX}: project`);
    expect(megamerge?.empty).toBe(true);
    expect(megamerge?.parentChangeIds).toHaveLength(1);

    const track1 = await prepare({ repo, root, store, number: 1 });
    const track2 = await prepare({ repo, root, store, number: 2 });
    const change1 = await commitFile(
      track1.path,
      "one.ts",
      "one\n",
      "feat: one",
    );
    const change2 = await commitFile(
      track2.path,
      "two.ts",
      "two\n",
      "feat: two",
    );
    const [settled1, settled2] = await Promise.all([
      settleJjTaskOnReview({ transport, jjStore: store, taskId: "t1" }),
      settleJjTaskOnReview({ transport, jjStore: store, taskId: "t2" }),
    ]);
    expect([settled1.attached, settled2.attached]).toEqual([true, true]);
    expect(
      [...(await megamergeParents(transport, repo, megamergeId!))].sort(),
    ).toEqual([change1.changeId, change2.changeId].sort());
    expect(await hasDivergentChanges(transport, repo)).toBe(false);

    // Removing a task's workspace never abandons the project's persistent megamerge.
    expect(
      await removeJjWorkspace(transport, {
        machineId,
        projectPath: repo,
        workspacePath: track1.path,
        workspaceName: "eta-task-1",
        kind: "track",
        megamergeChangeId: megamergeId,
        megamergeOwnedByTask: false,
        projectMegamergeChangeId: megamergeId,
      }),
    ).toBe("removed");
    expect(await readRevisions(transport, repo, megamergeId!)).toHaveLength(1);

    // Detaching drops the track from M without deleting the track.
    expect(
      await detachFromMegamerge(transport, machineId, repo, megamergeId!, [
        change1.changeId,
      ]),
    ).toEqual([change2.changeId]);
    expect(await readRevisions(transport, repo, change1.changeId)).toHaveLength(
      1,
    );

    // The tool's `attach` puts #1 back, by its task number.
    const attached = await tool.execute(
      { action: "attach", projectId, changes: ["#1"] },
      undefined as never,
    );
    expect(attached.isError, JSON.stringify(attached.content)).not.toBe(true);
    expect(
      [...(await megamergeParents(transport, repo, megamergeId!))].sort(),
    ).toEqual([change1.changeId, change2.changeId].sort());

    // Upstream moves; restack fetches it and moves the mutable stacks onto the new trunk.
    const [beforeM] = await readRevisions(transport, repo, megamergeId!);
    await runJj(transport, repo, ["new", "trunk()"]);
    await runJj(transport, repo, ["commit", "-m", "upstream work"]);
    await runJj(transport, repo, ["bookmark", "set", "main", "-r", "@-"]);
    await runJj(transport, repo, ["git", "push", "-b", "main"]);
    expect(await restackProject(transport, machineId, repo)).toEqual({
      fetched: true,
      rebased: true,
    });
    expect(await hasDivergentChanges(transport, repo)).toBe(false);
    const [afterM] = await readRevisions(transport, repo, megamergeId!);
    expect(afterM?.changeId).toBe(megamergeId);
    expect(afterM?.commitId).not.toBe(beforeM?.commitId);
    expect([...(afterM?.parentChangeIds ?? [])].sort()).toEqual(
      [change1.changeId, change2.changeId].sort(),
    );
    expect(
      await readRevisions(transport, repo, `trunk() & ::${megamergeId!}`),
    ).toHaveLength(1);

    const status = await tool.execute(
      { action: "status", projectId },
      undefined as never,
    );
    expect(status.isError).not.toBe(true);
    const statusText = status.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    expect(statusText).toContain(megamergeId!);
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
});

/**
 * A non-empty commit above the megamerge with a blank `@` on top of it: `M -> C -> @(empty)`.
 * Both `M` and `@` are empty, which is exactly the case a simple emptiness check misses.
 */
async function writeStrayCommit(workspace: string) {
  await writeFile(join(workspace, "stray.ts"), `stray ${Date.now()}\n`);
  await runJj(transport, workspace, ["commit", "-m", "stray fix"]);
  const [stray] = await readRevisions(transport, workspace, "@-");
  if (stray === undefined) throw new Error("jj reported no stray commit");
  return stray;
}
