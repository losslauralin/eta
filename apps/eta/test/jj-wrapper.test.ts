/**
 * The guarded `jj` a task agent runs, against the real `jj 0.48.0` on this machine.
 *
 * What is tested is the script `wrapper.ts` generates, installed as the first `jj` on a PATH, run
 * on a real repository: a command it refuses must exit non-zero *before* `jj` sees it, and the
 * one-command escapes (`ETA_JJ_RAW=1`, `ETA_JJ_ALLOW_PUSH=1`) must reach the binary unchanged.
 *
 * The suite is hermetic: its own `HOME`, its own `JJ_CONFIG` holding only the user identity, and
 * a repository per test. Leaving `JJ_CONFIG` in place is deliberate, because a wrapper that
 * cleared it would lose `user.name`/`user.email` and the allowed-commit test would fail.
 *
 * A machine without `jj` skips the whole file, visibly.
 */
import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  installJjWrapper,
  jjWrapperScript,
  prependPathEntry,
} from "../src/tasks/jj/wrapper";

/** The real binary the wrapper embeds: the first `jj` on this process's PATH. */
const realJj = ((): string | null => {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, "jj");
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
})();

/** The suites that run the binary; nothing below is meaningful without one. */
const jjSuite = realJj === null ? describe.skip : describe;

/** The limit an interactive command has to fail within, instead of waiting for an editor. */
const EDITOR_LIMIT_MS = 3000;

interface Ran {
  /** The exit code, or 1 when the process died without one. */
  code: number;
  stdout: string;
  stderr: string;
  /** Milliseconds from spawn to exit. */
  ms: number;
  /** True when the time limit killed it: the command was waiting for something. */
  killed: boolean;
}

/** One file run without a shell, its output collected. */
async function run(
  file: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<Ran> {
  const started = Date.now();
  return await new Promise<Ran>((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: options.timeoutMs,
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : (error.code ?? 1);
        resolve({
          code: typeof code === "number" ? code : 1,
          stdout: String(stdout),
          stderr: String(stderr),
          ms: Date.now() - started,
          killed: error !== null && error.killed === true,
        });
      },
    );
  });
}

let work = "";
/** The directory holding the wrapper as `jj`, first on every command's PATH. */
let wrapperDir = "";
let wrapper = "";
/** The wrapper's `HOME`, empty of configuration, so only `JJ_CONFIG` speaks. */
let home = "";
/** Only `user.name` and `user.email`: the identity a cleared `JJ_CONFIG` would lose. */
let config = "";

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "eta-jj-wrapper-"));
  wrapperDir = join(work, "bin");
  await mkdir(wrapperDir);
  wrapper = join(wrapperDir, "jj");
  await writeFile(wrapper, jjWrapperScript({ realJjPath: realJj ?? "jj" }), {
    mode: 0o755,
  });
  home = join(work, "home");
  await mkdir(home);
  config = join(work, "jj-config.toml");
  await writeFile(
    config,
    '[user]\nname = "eta guard test"\nemail = "guard@example.invalid"\n',
  );
});

afterAll(async () => {
  if (work !== "") await rm(work, { recursive: true, force: true });
});

/** The environment every command runs in: the wrapper first, and no user configuration. */
function environment(
  overrides: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  env.HOME = home;
  env.JJ_CONFIG = config;
  env.PATH = `${wrapperDir}:${process.env.PATH ?? ""}`;
  // The escapes are explicit in the tests that use them, never inherited from the runner.
  env.ETA_JJ_RAW = "";
  env.ETA_JJ_ALLOW_PUSH = "";
  return { ...env, ...overrides };
}

/** One `jj`, through the wrapper, in `cwd`. */
async function jj(
  args: string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<Ran> {
  return await run(wrapper, args, {
    cwd: options.cwd,
    env: environment(options.env),
    timeoutMs: options.timeoutMs ?? 30_000,
  });
}

/** A fresh repository whose only commit is `seed`, made through the wrapper with `ETA_JJ_RAW=1`. */
async function repo(): Promise<string> {
  const dir = await mkdtemp(join(work, "repo-"));
  const init = await jj(["git", "init", "--colocate", "."], {
    cwd: dir,
    env: { ETA_JJ_RAW: "1" },
  });
  if (init.code !== 0) throw new Error(`jj git init failed: ${init.stderr}`);
  await writeFile(join(dir, "seed.txt"), "seed\n");
  const seed = await jj(["commit", "-m", "seed"], { cwd: dir });
  if (seed.code !== 0) throw new Error(`seed commit failed: ${seed.stderr}`);
  return dir;
}

/** The full change id of a revision, read through the wrapper. */
async function changeId(cwd: string, revision: string): Promise<string> {
  const ran = await jj(
    ["log", "--no-graph", "-r", revision, "-T", "change_id"],
    { cwd },
  );
  if (ran.code !== 0) throw new Error(`jj log failed: ${ran.stderr}`);
  return ran.stdout.trim();
}

describe("the generated script", () => {
  it("is POSIX sh that parses", async () => {
    const checked = await new Promise<string>((resolve) => {
      execFile("sh", ["-n", wrapper], (error, _stdout, stderr) =>
        resolve(error === null ? "" : String(stderr)),
      );
    });
    expect(checked).toBe("");
  });
});

jjSuite("a value on a global option hides no subcommand", () => {
  it("refuses jj -R <repo> op restore @-, and leaves the change ids alone", async () => {
    const dir = await repo();
    const before = await changeId(dir, "@");
    // The wrapper runs in an unrelated directory: only the -R value reaches the repository.
    const ran = await jj(["-R", dir, "op", "restore", "@-"], { cwd: work });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("eta-jj-guard:");
    expect(await changeId(dir, "@")).toBe(before);
  });

  it("refuses jj --config ui.color=always undo, the space form", async () => {
    const dir = await repo();
    const ran = await jj(["--config", "ui.color=always", "undo"], { cwd: dir });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("eta-jj-guard:");
  });

  it("refuses jj --config=ui.color=always undo, the attached form", async () => {
    const dir = await repo();
    const ran = await jj(["--config=ui.color=always", "undo"], { cwd: dir });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("eta-jj-guard:");
  });

  it("still passes a value on to a command it allows", async () => {
    const dir = await repo();
    const spaced = await jj(["-R", dir, "status"], { cwd: work });
    expect(spaced.code).toBe(0);
    const attached = await jj([`--repository=${dir}`, "status"], { cwd: work });
    expect(attached.code).toBe(0);
  });
});

jjSuite("a command refused by name or abbreviation", () => {
  const refused: [string, string[]][] = [
    ["operation restore", ["operation", "restore", "@-"]],
    ["op restore", ["op", "restore", "@-"]],
    ["redo", ["redo"]],
    ["undo", ["undo"]],
    ["absorb", ["absorb"]],
    ["b set", ["b", "set", "main"]],
    ["bookmark set", ["bookmark", "set", "main"]],
    ["workspace forget", ["workspace", "forget", "gone"]],
    ["git push", ["git", "push"]],
    ["git fetch", ["git", "fetch"]],
    ["tug", ["tug"]],
    ["stack", ["stack"]],
    ["stage", ["stage"]],
    ["restack", ["restack"]],
  ];

  for (const [name, args] of refused) {
    it(`refuses jj ${name}`, async () => {
      const dir = await repo();
      const ran = await jj(args, { cwd: dir });
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain("eta-jj-guard:");
    });
  }

  it("refuses before jj runs, rather than reporting jj's own failure", async () => {
    const dir = await repo();
    const ran = await jj(["git", "fetch"], { cwd: dir });
    // `jj git fetch` in a repository with no remote exits 1 with this; the guard must get there first.
    expect(ran.stderr).not.toContain("No git remotes");
    expect(ran.stderr).toContain("eta-jj-guard:");
  });

  it("allows the read-only members of those namespaces", async () => {
    const dir = await repo();
    for (const args of [
      ["workspace", "list"],
      ["op", "log"],
      ["op", "show"],
    ]) {
      const ran = await jj(args, { cwd: dir });
      expect(ran.code, `jj ${args.join(" ")}: ${ran.stderr}`).toBe(0);
    }
  });
});

jjSuite("no command waits for an editor", () => {
  for (const args of [["describe"], ["ci"]]) {
    it(`fails jj ${args[0]} with no message within ${EDITOR_LIMIT_MS} ms`, async () => {
      const dir = await repo();
      const ran = await jj(args, { cwd: dir, timeoutMs: EDITOR_LIMIT_MS });
      expect(ran.killed).toBe(false);
      expect(ran.ms).toBeLessThan(EDITOR_LIMIT_MS);
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toMatch(/editor/i);
    });
  }
});

jjSuite("the work an agent does goes through", () => {
  it("runs status, log and diff", async () => {
    const dir = await repo();
    for (const args of [["status"], ["log"], ["diff"]]) {
      const ran = await jj(args, { cwd: dir });
      expect(ran.code, `jj ${args.join(" ")}: ${ran.stderr}`).toBe(0);
    }
  });

  it("commits with a message, keeping the configured identity", async () => {
    const dir = await repo();
    await writeFile(join(dir, "note.txt"), "note\n");
    const ran = await jj(["commit", "-m", "a guarded commit"], { cwd: dir });
    expect(ran.code, ran.stderr).toBe(0);
    const described = await jj(
      ["log", "--no-graph", "-r", "@-", "-T", "description.first_line()"],
      { cwd: dir },
    );
    expect(described.stdout.trim()).toBe("a guarded commit");
  });

  it("squashes every path but .eta back into the change", async () => {
    const dir = await repo();
    await mkdir(join(dir, ".eta"));
    await writeFile(join(dir, ".eta/MEMORY.md"), "memory\n");
    await writeFile(join(dir, "note.txt"), "note\n");
    const squashed = await jj(["squash", "--", "~.eta"], { cwd: dir });
    expect(squashed.code, squashed.stderr).toBe(0);
    const left = await jj(["diff", "--name-only", "-r", "@"], { cwd: dir });
    expect(left.stdout).toContain(".eta/MEMORY.md");
    expect(left.stdout).not.toContain("note.txt");
  });
});

jjSuite("the wrapper finds the binary it guards", () => {
  /** The runner's PATH with every directory that holds a jj taken out. */
  function pathWithoutRealJj(...first: string[]): string {
    const rest = (process.env.PATH ?? "")
      .split(":")
      .filter((dir) => dir !== "" && !existsSync(join(dir, "jj")));
    return [...first, ...rest].join(":");
  }

  /** The script as the packaging installs it: no path handed to it, so it walks PATH. */
  async function installed(prefix: string): Promise<string> {
    const dir = join(work, prefix);
    await mkdir(dir, { recursive: true });
    const path = join(dir, "jj");
    await writeFile(path, jjWrapperScript(), { mode: 0o755 });
    return dir;
  }

  it("runs the first jj on PATH that is not itself", async () => {
    const prefix = await installed("prefix-bin");
    const tools = join(work, "prefix-tools");
    await mkdir(tools, { recursive: true });
    await symlink(realJj ?? "jj", join(tools, "jj"));
    const ran = await run(join(prefix, "jj"), ["--version"], {
      cwd: work,
      env: environment({ PATH: pathWithoutRealJj(prefix, tools) }),
      timeoutMs: 30_000,
    });
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stdout).toMatch(/^jj \d+\.\d+\.\d+/);
  });

  it("refuses to run itself when it is the only jj on PATH", async () => {
    const only = await installed("only-bin");
    const ran = await run(join(only, "jj"), ["status"], {
      cwd: work,
      env: environment({ PATH: pathWithoutRealJj(only) }),
      timeoutMs: 30_000,
    });
    expect(ran.code).toBe(127);
    expect(ran.stderr).toContain("no other jj on PATH");
  });
});

jjSuite("the two escapes", () => {
  it("runs the binary unchanged with ETA_JJ_RAW=1", async () => {
    const dir = await repo();
    // `jj bookmark list` is refused above; with the escape it is the binary's own answer.
    const listed = await jj(["bookmark", "list"], {
      cwd: dir,
      env: { ETA_JJ_RAW: "1" },
    });
    expect(listed.code, listed.stderr).toBe(0);
    // So is `jj git init`, which the guard refuses without it.
    const created = await mkdtemp(join(work, "raw-"));
    const init = await jj(["git", "init", "--colocate", "."], {
      cwd: created,
      env: { ETA_JJ_RAW: "1" },
    });
    expect(init.code, init.stderr).toBe(0);
  });

  it("lets jj git push reach the binary with ETA_JJ_ALLOW_PUSH=1", async () => {
    const dir = await repo();
    const ran = await jj(["git", "push"], {
      cwd: dir,
      env: { ETA_JJ_ALLOW_PUSH: "1" },
    });
    // The repository has no remote, so the binary fails; the point is that the guard did not.
    expect(ran.stderr).not.toContain("eta-jj-guard:");
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toMatch(/remote/i);
  });
});

describe("the install eta-host does itself", () => {
  it("writes the wrapper as an executable and leaves it alone the second time", async () => {
    const dataDir = await mkdtemp(join(work, "data-"));
    const dir = installJjWrapper(dataDir);
    expect(dir).toBe(join(dataDir, "agent-bin"));
    const script = join(dir, "jj");
    expect(statSync(script).mode & 0o777).toBe(0o755);
    expect(await readFile(script, "utf8")).toBe(jjWrapperScript());
    // A start over the same data directory reads the file and writes nothing.
    const before = statSync(script);
    expect(installJjWrapper(dataDir)).toBe(dir);
    const after = statSync(script);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("replaces a wrapper an older version of eta wrote", async () => {
    const dataDir = await mkdtemp(join(work, "data-stale-"));
    const dir = installJjWrapper(dataDir);
    await writeFile(join(dir, "jj"), "#!/bin/sh\necho stale\n", {
      mode: 0o755,
    });
    expect(installJjWrapper(dataDir)).toBe(dir);
    expect(await readFile(join(dir, "jj"), "utf8")).toBe(jjWrapperScript());
    expect(statSync(join(dir, "jj")).mode & 0o777).toBe(0o755);
  });

  it("puts the directory first on a PATH once, and gives the PATH back", () => {
    const env = { PATH: "/usr/bin:/bin" };
    const restore = prependPathEntry("/tmp/eta-agent-bin", env);
    expect(env.PATH).toBe("/tmp/eta-agent-bin:/usr/bin:/bin");
    // A second start adds nothing, so its cleanup takes nothing away.
    const again = prependPathEntry("/tmp/eta-agent-bin", env);
    expect(env.PATH).toBe("/tmp/eta-agent-bin:/usr/bin:/bin");
    again();
    expect(env.PATH).toBe("/tmp/eta-agent-bin:/usr/bin:/bin");
    restore();
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  it("leaves this process's own PATH as it found it", () => {
    const before = process.env.PATH;
    const dir = join(work, "agent-bin");
    const restore = prependPathEntry(dir);
    expect(process.env.PATH?.split(":")[0]).toBe(dir);
    restore();
    expect(process.env.PATH).toBe(before);
  });
});

jjSuite("two installs on one PATH", () => {
  it("skips the other host's wrapper instead of handing the call back to it", async () => {
    // Two hosts in one process, each with its own data directory, is what a test run does: their
    // two wrapper directories sit on one PATH, and a wrapper that took the other for the real `jj`
    // would exec it, and it would exec this one, for as long as the process lives.
    const first = installJjWrapper(await mkdtemp(join(work, "data-a-")));
    const second = installJjWrapper(await mkdtemp(join(work, "data-b-")));
    const ran = await run("sh", ["-c", "jj --version"], {
      cwd: work,
      env: environment({
        PATH: `${second}:${first}:${process.env.PATH ?? ""}`,
      }),
      timeoutMs: 10_000,
    });
    expect(ran.killed).toBe(false);
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stdout).toMatch(/^jj \d+\.\d+\.\d+/);
  });
});

jjSuite(
  "the wrapper eta-host installed, found the way a shell finds it",
  () => {
    it("refuses jj op restore, and ETA_JJ_RAW=1 reaches the real binary", async () => {
      const dataDir = await mkdtemp(join(work, "data-run-"));
      const binDir = installJjWrapper(dataDir);
      const dir = await repo();
      const before = await changeId(dir, "@");
      // The command is the bare `jj` a spawned shell resolves, not a path to the wrapper: the PATH
      // entry the host adds is the whole of the install.
      const path = `${binDir}:${process.env.PATH ?? ""}`;
      const refused = await run("sh", ["-c", "jj op restore '@-'"], {
        cwd: dir,
        env: environment({ PATH: path }),
        timeoutMs: 30_000,
      });
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("eta-jj-guard:");
      expect(await changeId(dir, "@")).toBe(before);
      const raw = await run("sh", ["-c", "ETA_JJ_RAW=1 jj --version"], {
        cwd: dir,
        env: environment({ PATH: path }),
        timeoutMs: 30_000,
      });
      expect(raw.code, raw.stderr).toBe(0);
      expect(raw.stdout).toMatch(/^jj \d+\.\d+\.\d+/);
    });
  },
);
