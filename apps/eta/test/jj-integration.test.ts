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
  settleJjTaskOnReview,
} from "../src/tasks/jj/lifecycle";
import {
  captureTaskRevision,
  findJjPrefix,
  findJjRoot,
  forgetWorkspace,
  inspectStatus,
  listChangedFiles,
  readRevisions,
  readWorkingCopy,
  resolveEffectiveBase,
  runJj,
} from "../src/tasks/jj/primitives";
import { jjDelivering, jjWorkingIn } from "../src/tasks/jj/prompts";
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
    jjStore: input.store,
  });
}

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

  it("invokes jj as eta's own raw, non-interactive call and never forgets default", async () => {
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
    expect(scripts[0]).toContain("ETA_JJ_RAW=1");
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
    expect(rework).toContain("jj squash");
    expect(rework).toContain("keeps the change id");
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
      headChangeId: "h1",
      headCommitId: "k1",
    });
    expect(written).toMatchObject({
      baseChangeIds: ["c1"],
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
});
