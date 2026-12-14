/**
 * The guard on the `jj` migration's promises, checked statically: no upstream file of the task
 * pipeline shells out to `git` any more, the kernel runs no forbidden `jj` command, the fork has
 * not squatted on `migrations/`, a `.jj` directory is ignored everywhere a `.git` one is, and the
 * v2 refactor left no way back to a megamerge tool or to a setting `jj 0.48` does not have.
 *
 * It reads the sources, so it fails on the merge that brings a stale `git` command back, before
 * any test has to run a repository to find out. It needs no `jj` and no database, which is also
 * its limit: `jj-integration.test.ts` proves the revsets and `jj-wrapper.test.ts` runs the
 * generated wrapper against the real binary.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { describe, expect, it } from "vitest";

/** The repository root: these tests run from `apps/eta`. */
const root = process.cwd().endsWith(join("apps", "eta"))
  ? join(process.cwd(), "..", "..")
  : process.cwd();
const etaSrc = join(root, "apps", "eta", "src");

async function read(path: string): Promise<string> {
  return await readFile(path, "utf8");
}

/** Every `.ts` file under `dir`, recursively, as repository-relative paths. */
async function typescript(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      found.push(...(await typescript(path)));
    } else if (entry.name.endsWith(".ts")) {
      found.push(path);
    }
  }
  return found;
}

/** A `git` invocation in a string a shell would run: `git <subcommand>`, and `git -C <dir> …`. */
const GIT_CALL =
  /\bgit\s+(?:-C\s+\S+\s+|-c\s+\S+\s+)*(?:rev-parse|worktree|status|ls-files|ls-tree|checkout|switch|commit|rev-list|symbolic-ref|show-ref|for-each-ref|remote|log|diff|apply|stash|merge|rebase|fetch|add)\b/;

/**
 * What the guard reads: the task pipeline (the kernel included), the files a task and a captain
 * tool are mounted from, and the file listing the composer completes from. These are the paths the
 * migration moved off `git` (the `jj` fields, the workspace seam and the tools above it), and the
 * ones an upstream merge is most likely to bring a `git` command back into.
 */
const gitFreeSources = async (): Promise<string[]> => [
  ...(await typescript(join(etaSrc, "tasks"))),
  join(etaSrc, "projects", "files.ts"),
  join(etaSrc, "product.ts"),
  join(etaSrc, "captain", "tools.ts"),
];

/** The kernel: the only place `jj` commands are written. */
const kernel = async (): Promise<string[]> =>
  await typescript(join(etaSrc, "tasks", "jj"));

describe("no bare git CLI in the task pipeline", () => {
  it("runs no git command from tasks/ or projects/files.ts", async () => {
    const offenders: string[] = [];
    for (const path of await gitFreeSources()) {
      const source = await read(path);
      source.split("\n").forEach((line, index) => {
        if (GIT_CALL.test(line))
          offenders.push(
            `${path.slice(root.length + 1)}:${index + 1}: ${line.trim()}`,
          );
      });
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the kernel on jj alone", async () => {
    for (const path of await kernel()) {
      expect(await read(path), path).not.toMatch(GIT_CALL);
    }
  });
});

describe("no forbidden jj command", () => {
  /** A literal subcommand handed to `jj`: the kernel's `runJj` argument lists. */
  const subcommand = (name: string): RegExp =>
    new RegExp(`["'\`]${name}["'\`]`);

  it("does not run tug, undo or op restore", async () => {
    for (const path of await kernel()) {
      const source = await read(path);
      for (const forbidden of ["tug", "undo", "restore"]) {
        expect(source, `${path} runs jj ${forbidden}`).not.toMatch(
          subcommand(forbidden),
        );
      }
    }
  });

  it("does not run the user's stacking aliases", async () => {
    for (const path of await kernel()) {
      const source = await read(path);
      // Only the argument lists matter: a subcommand is what `runJj` is handed as the first word of
      // its list.
      const calls = source.matchAll(/runJj\([^;]*?\[\s*("[^"]*"\s*,\s*)?/g);
      for (const call of calls) {
        const first = /\[\s*"([^"]*)"/.exec(call[0])?.[1];
        expect(
          ["stack", "stage", "restack", "tug", "undo"].includes(first ?? ""),
          `${path} runs jj ${String(first)}`,
        ).toBe(false);
      }
    }
  });
});

describe("the fork's tables stay out of migrations/", () => {
  it("has no migration of its own", async () => {
    const dir = join(etaSrc, "migrations");
    const offenders: string[] = [];
    for (const file of await readdir(dir)) {
      const source = await read(join(dir, file));
      if (source.includes("eta_jj_")) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the jj tables in the database the migrations built", async () => {
    const store = await read(join(etaSrc, "tasks", "jj", "store.ts"));
    // Option C: the tables are made with `CREATE TABLE IF NOT EXISTS` on the host's connection.
    expect(store).toMatch(/CREATE TABLE IF NOT EXISTS eta_jj_project/);
    expect(store).toMatch(/CREATE TABLE IF NOT EXISTS eta_jj_task/);
  });
});

describe("a .jj directory is ignored like a .git one", () => {
  it("is skipped in places, the file list and the file watch", async () => {
    const places = await read(
      join(root, "packages", "eta-places", "src", "places.ts"),
    );
    expect(places).toMatch(/SKIPPED_NAMES[\s\S]{0,400}"\.jj"/);
    expect(places).toMatch(/REPO_MARKERS = new Set\(\["\.git", "\.jj"\]\)/);
    const files = await read(join(etaSrc, "projects", "files.ts"));
    expect(files).toMatch(/SKIP_DIRECTORIES[\s\S]{0,400}"\.jj"/);
    expect(files).toMatch(/name === "\.jj"/);
    const watch = await read(
      join(etaSrc, "routines", "file-watch-triggers.ts"),
    );
    expect(watch).toMatch(
      /dirent\.name === "\.git" \|\| dirent\.name === "\.jj"/,
    );
    expect(watch).toMatch(/name === "\.git" \|\| name === "\.jj"/);
  });

  it("has a .gitignore whose node_modules entry works in a jj workspace", async () => {
    const ignore = await read(join(root, ".gitignore"));
    expect(ignore).toMatch(/^node_modules$/m);
    expect(ignore).not.toMatch(/^node_modules\/$/m);
  });
});

/**
 * v2 took the megamerge out of the backend: it is a human's move in the project's checkout, not a
 * tool, and the `track/` + `integration/` fork that carried it is gone. A merge that brings either
 * back changes what a task's workspace means, so it fails here rather than in review.
 */
describe("no backend megamerge", () => {
  it("has no megamerge anywhere in the host's sources", async () => {
    const offenders: string[] = [];
    for (const path of await typescript(etaSrc)) {
      const source = await read(path);
      source.split("\n").forEach((line, index) => {
        if (/megamerge/i.test(line))
          offenders.push(
            `${path.slice(root.length + 1)}:${index + 1}: ${line.trim()}`,
          );
      });
    }
    expect(offenders).toEqual([]);
  });

  it("mounts no jj tool but the ones the board and the captain need", async () => {
    for (const path of [
      join(etaSrc, "tasks", "tools.ts"),
      join(etaSrc, "captain", "tools.ts"),
      join(etaSrc, "product.ts"),
    ]) {
      expect(await read(path), path).not.toMatch(/jj_(megamerge|merge|track)/);
    }
  });

  it("keeps the kernel to the modules v2 left", async () => {
    const modules = (await readdir(join(etaSrc, "tasks", "jj")))
      .filter((file) => file.endsWith(".ts"))
      .sort();
    // A tool module was deleted with the megamerge; a new one is a deliberate act, not an import
    // that appeared.
    expect(modules).toEqual([
      "lifecycle.ts",
      "primitives.ts",
      "prompts.ts",
      "store.ts",
      "wrapper.ts",
    ]);
  });
});

/**
 * The guarded `jj` a task agent's `PATH` starts with. `jj-wrapper.test.ts` proves its behaviour
 * against the real binary; this only holds the shape a refactor is most likely to lose.
 */
describe("the guarded wrapper", () => {
  const wrapperOf = async (): Promise<string> =>
    await read(join(etaSrc, "tasks", "jj", "wrapper.ts"));

  it("sets no ui.interactive, which jj 0.48 does not have", async () => {
    const offenders: string[] = [];
    for (const path of await typescript(etaSrc)) {
      const source = await read(path);
      if (/ui\.interactive/.test(source))
        offenders.push(path.slice(root.length + 1));
    }
    expect(offenders).toEqual([]);
  });

  it("pins every editor a command can open to an escaped TOML string", async () => {
    const wrapper = await wrapperOf();
    // Bare `ui.editor=false` is a type error to jj, and `"false"` is the string it accepts.
    for (const key of ["ui.editor", "ui.diff-editor", "ui.merge-editor"]) {
      expect(wrapper).toContain(`--config='${key}="false"'`);
    }
    expect(wrapper).toMatch(/JJ_EDITOR=false/);
    // Clearing it would take the repository's user.name and user.email away with it.
    expect(wrapper).not.toMatch(/JJ_CONFIG=/);
  });

  it("refuses what reaches across the repository's workspaces", async () => {
    const wrapper = await wrapperOf();
    const arm =
      wrapper.split("\n").find((line) => line.includes("undo|redo|absorb")) ??
      "";
    for (const command of [
      "undo",
      "redo",
      "absorb",
      "bookmark",
      "tug",
      "stack",
      "stage",
      "restack",
    ])
      expect(arm, `the wrapper stops refusing ${command}`).toContain(command);
    // The two doors: eta's own calls, and the delivery step's one push.
    expect(wrapper).toMatch(/ETA_JJ_RAW:-\}" = "1"/);
    expect(wrapper).toMatch(/ETA_JJ_ALLOW_PUSH/);
  });
});

/**
 * v2's two load-bearing decisions inside the kernel: a task's `@` is the merge of every parent it
 * inherits, and eta's own project memory is never taken for the task's work.
 */
describe("fan-in and business heads", () => {
  it("passes every parent as its own -r when the workspace is made", async () => {
    const primitives = await read(join(etaSrc, "tasks", "jj", "primitives.ts"));
    expect(primitives).toMatch(
      /parents\.flatMap\(\(parent\) => \["-r", parent\]\)/,
    );
  });

  it("keeps .eta out of what the task is said to have produced", async () => {
    const primitives = await read(join(etaSrc, "tasks", "jj", "primitives.ts"));
    expect(primitives).toMatch(
      /export const isBusinessPath = \(path: string\): boolean =>/,
    );
    expect(primitives).toMatch(/\.split\("\/"\)\.includes\("\.eta"\)/);
  });
});

describe("the upstream files the seam touches stay small", () => {
  it("delegates the workspace, rather than keeping a second implementation", async () => {
    const workspace = join(etaSrc, "tasks", "workspace.ts");
    expect(existsSync(workspace)).toBe(true);
    const source = await read(workspace);
    expect(source).toMatch(/from "\.\/jj\/lifecycle"/);
    expect(source).not.toMatch(GIT_CALL);
  });
});
