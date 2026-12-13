/**
 * Places on a real POSIX filesystem (a temporary home), and on a Windows one kept in memory, so
 * both sets of rules are exercised wherever the tests run.
 */
import type { PlaceRunner, RunResult } from "../src";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Places, SEARCH_LIMITS } from "../src";
import { fakeFs } from "./fake-fs";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const missing: RunResult = { code: 127, stdout: "", stderr: "", missing: true };
const hostOs = process.platform;
const isWin = hostOs === "win32";
const hostDisplay = (sub = ""): string =>
  sub === "" ? "~" : isWin ? `~\\${sub.replaceAll("/", "\\")}` : `~/${sub}`;

/** git and gh as asked: `gh` signed in or not, or not there. */
function programs(
  options: {
    git?: boolean;
    gh?: "ready" | "signed_out" | "missing";
    repos?: unknown[];
  } = {},
) {
  const calls: string[][] = [];
  const run: PlaceRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "git")
      return options.git === false ? missing : ok("git version 2.45.0");
    if (command === "gh") {
      const gh = options.gh ?? "missing";
      if (gh === "missing") return missing;
      if (args[0] === "--version") return ok("gh version 2.60.0");
      if (args[0] === "auth")
        return gh === "ready"
          ? ok()
          : {
              code: 1,
              stdout: "",
              stderr: "You are not logged into any GitHub hosts.",
            };
      return ok(JSON.stringify(options.repos ?? []));
    }
    return missing;
  };
  return { run, calls };
}

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function home(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "eta-places-")));
  made.push(dir);
  return dir;
}

const dirs = async (root: string, paths: string[]) => {
  for (const path of paths) await mkdir(join(root, path), { recursive: true });
};

describe("list", () => {
  it("lists directories only, marks hidden and git ones, and gives crumbs and display paths", async () => {
    const at = await home();
    await dirs(at, [
      "Developer/eta/.git",
      "Developer/notes",
      "Developer/.cache",
      "Developer/node_modules",
    ]);
    await writeFile(join(at, "Developer/readme.txt"), "x");
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const listing = await places.list("~/Developer");
    expect(listing.path).toBe(join(at, "Developer"));
    expect(listing.display).toBe(hostDisplay("Developer"));
    expect(listing.crumbs).toEqual([
      { name: "~", path: at },
      { name: "Developer", path: join(at, "Developer") },
    ]);
    expect(listing.parent).toEqual({ path: at, display: "~" });
    if (isWin) expect(listing.drives.length).toBeGreaterThan(0);
    else expect(listing.drives).toEqual([]);
    expect(
      listing.entries.map((e) => [e.name, e.hidden, e.git, e.display]),
    ).toEqual([
      [".cache", true, false, hostDisplay("Developer/.cache")],
      ["eta", false, true, hostDisplay("Developer/eta")],
      ["node_modules", false, false, hostDisplay("Developer/node_modules")],
      ["notes", false, false, hostDisplay("Developer/notes")],
    ]);
    expect(JSON.stringify(listing)).not.toContain("readme");
  });

  it("marks a jj checkout, alone or beside git, as a repository", async () => {
    const at = await home();
    await dirs(at, [
      "work/pure/.jj/repo",
      "work/colocated/.git",
      "work/colocated/.jj",
      "work/plain",
    ]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const listing = await places.list("~/work");
    expect(listing.entries.map((e) => [e.name, e.git])).toEqual([
      ["colocated", true],
      ["plain", false],
      ["pure", true],
    ]);
  });

  it("starts at the home, and says why it cannot list", async () => {
    const at = await home();
    await writeFile(join(at, "file"), "x");
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    expect((await places.list()).path).toBe(at);
    await expect(places.list("~/nope")).rejects.toMatchObject({
      failure: { code: "not_found" },
    });
    await expect(places.list("~/file")).rejects.toMatchObject({
      failure: { code: "not_directory" },
    });
    await expect(places.list("relative")).rejects.toMatchObject({
      failure: { code: "not_absolute" },
    });
    await expect(
      places.list(isWin ? "/home/ada" : "C:\\Users"),
    ).rejects.toMatchObject({
      failure: { code: "invalid" },
    });
  });

  it("on Windows: backslashes, every drive, junctions and system folders hidden", async () => {
    const fs = fakeFs(
      "win32",
      [
        "C:\\Users\\Ada\\code\\eta\\.git",
        "C:\\Users\\Ada\\AppData\\Local",
        "C:\\Users\\Ada\\Documents",
        "D:\\work",
      ],
      {
        links: { "C:\\Users\\Ada\\My Documents": "C:\\Users\\Ada\\Documents" },
      },
    );
    const places = new Places({
      home: "C:\\Users\\Ada",
      os: "win32",
      fs,
      run: programs().run,
    });
    const listing = await places.list("~");
    expect(listing.path).toBe("C:\\Users\\Ada");
    expect(listing.display).toBe("~");
    expect(listing.drives).toEqual(["C:\\", "D:\\"]);
    expect(listing.entries.map((e) => [e.name, e.hidden])).toEqual([
      ["AppData", true],
      ["code", false],
      ["Documents", false],
      ["My Documents", true],
    ]);
    const code = await places.list("c:/users/ada/code");
    expect(code.entries).toMatchObject([
      {
        name: "eta",
        git: true,
        display: "~\\code\\eta",
        path: "c:\\users\\ada\\code\\eta",
      },
    ]);
    const drive = await places.list("D:");
    expect(drive).toMatchObject({
      path: "D:\\",
      parent: null,
      crumbs: [{ name: "D:", path: "D:\\" }],
    });
    await expect(places.list("/home/ada")).rejects.toMatchObject({
      failure: { code: "invalid" },
    });
  });
});

describe("search", () => {
  it("finds directories by name under the home, the name's match first", async () => {
    const at = await home();
    await dirs(at, [
      "Developer/eta/apps/web",
      "Developer/eta-web-old",
      "src/etaweb/.git",
      "Developer/website",
    ]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const found = await places.search("eta");
    expect(found.matches.map((m) => m.display).slice(0, 3)).toEqual([
      hostDisplay("Developer/eta"),
      hostDisplay("Developer/eta-web-old"),
      hostDisplay("src/etaweb"),
    ]);
    expect(
      found.matches.find((m) => m.display === hostDisplay("src/etaweb"))?.git,
    ).toBe(true);
    // Across the path when the name alone does not match.
    expect(
      (await places.search("eta web")).matches.map((m) => m.display),
    ).toContain(hostDisplay("Developer/eta/apps/web"));
  });

  it("matches what was typed as it is: no scatter across a path, no symbol dropped", async () => {
    const at = await home();
    await dirs(at, [
      "tools/nodejs",
      "nuclei-templates/exposed-panels/jboss",
      "src/c++-notes",
      "src/cplus",
      "Developer/extra",
    ]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const names = async (query: string) =>
      (await places.search(query)).matches.map((m) => m.name);
    expect(await names("node.js")).toEqual(["nodejs"]);
    expect(await names("c++")).toEqual(["c++-notes"]);
    expect(await names("e*a")).toEqual([]);
    expect(await names("^extra$")).toEqual([]);
  });

  it("skips node_modules, .git, hidden directories and links, and keeps to its depth", async () => {
    const at = await home();
    await dirs(at, [
      "a/node_modules/target-x",
      "a/.git/target-y",
      ".hidden/target-z",
      "a/b/c/d/e/f/g/target-deep",
      "a/target-ok",
    ]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const names = (await places.search("target")).matches.map((m) => m.name);
    expect(names).toEqual(["target-ok"]);
    expect(SEARCH_LIMITS.maxDepth).toBeLessThan(8);
  });

  it("lists jj checkouts as repositories, beside git or not, and never walks into .jj", async () => {
    const at = await home();
    await dirs(at, [
      "work/pure/.jj/working_copy",
      "work/colocated/.git",
      "work/colocated/.jj",
      "work/both/.jj/target-inside",
    ]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const found = await places.search("");
    expect(found.matches.map((m) => m.display)).toEqual([
      hostDisplay("work/both"),
      hostDisplay("work/colocated"),
      hostDisplay("work/pure"),
    ]);
    // A colocated checkout is one repository, not two.
    expect(found.matches.every((m) => m.git)).toBe(true);
    // The `.jj` internals are tooling, not projects to finds.
    expect((await places.search("target")).matches).toEqual([]);
  });

  it("puts repositories ahead of folders that match as well", async () => {
    const at = await home();
    await dirs(at, ["notes/eta", "code/work/eta/.git"]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    expect((await places.search("eta")).matches.map((m) => m.display)).toEqual([
      hostDisplay("code/work/eta"),
      hostDisplay("notes/eta"),
    ]);
  });

  it("lists the home's repositories, nearest first, when nothing is typed", async () => {
    const at = await home();
    await dirs(at, [
      "work/deep/api/.git",
      "site/.git",
      "notes",
      ".hidden/x/.git",
    ]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const found = await places.search("");
    expect(found.matches.map((m) => m.display)).toEqual([
      hostDisplay("site"),
      hostDisplay("work/deep/api"),
    ]);
    expect(found.matches.every((m) => m.git)).toBe(true);
  });

  it.skipIf(isWin)("leaves macOS packages out on a Mac", async () => {
    const at = await home();
    await dirs(at, ["Applications/Eta Permissions.app/Contents", "eta"]);
    const places = new Places({ home: at, os: "darwin", run: programs().run });
    expect((await places.search("eta")).matches.map((m) => m.name)).toEqual([
      "eta",
    ]);
  });

  it("returns at most what it is asked for, and says it stopped", async () => {
    const at = await home();
    await dirs(
      at,
      Array.from(
        { length: 12 },
        (_, i) => `proj-${String(i).padStart(2, "0")}`,
      ),
    );
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const found = await places.search("proj", 5);
    expect(found.matches).toHaveLength(5);
    expect(found.truncated).toBe(true);
    expect((await places.search("proj", 500)).matches).toHaveLength(12);
  });

  it("reuses a directory's listing for a moment", async () => {
    const at = await home();
    await dirs(at, ["one"]);
    let now = 1_000;
    const places = new Places({
      home: at,
      os: hostOs,
      run: programs().run,
      now: () => now,
    });
    expect((await places.search("two")).matches).toEqual([]);
    await dirs(at, ["two"]);
    expect((await places.search("two")).matches).toEqual([]);
    now += SEARCH_LIMITS.cacheMs + 1;
    expect((await places.search("two")).matches.map((m) => m.name)).toEqual([
      "two",
    ]);
  });

  it("a typed path lists inside it, hidden ones too", async () => {
    const at = await home();
    await dirs(at, ["Developer/new-thing", "Developer/newer", ".config/app"]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    expect(
      (await places.search("~/Developer/new")).matches.map((m) => m.display),
    ).toEqual([
      hostDisplay("Developer/new-thing"),
      hostDisplay("Developer/newer"),
    ]);
    expect(
      (await places.search("~/.config")).matches.map((m) => m.display),
    ).toEqual([hostDisplay(".config")]);
    expect(
      (await places.search("~/.co")).matches.map((m) => m.display),
    ).toEqual([hostDisplay(".config")]);
    expect(
      (await places.search(`${at}/Developer/`)).matches.map((m) => m.display),
    ).toEqual([
      hostDisplay("Developer"),
      hostDisplay("Developer/new-thing"),
      hostDisplay("Developer/newer"),
    ]);
  });

  it("on Windows, a drive path is typed and the home is walked with backslashes", async () => {
    const fs = fakeFs("win32", [
      "C:\\Users\\Ada\\code\\eta",
      "C:\\Users\\Ada\\AppData\\eta-cache",
      "D:\\eta-data",
    ]);
    const places = new Places({
      home: "C:\\Users\\Ada",
      os: "win32",
      fs,
      run: programs().run,
    });
    expect((await places.search("eta")).matches.map((m) => m.display)).toEqual([
      "~\\code\\eta",
    ]);
    expect((await places.search("D:\\et")).matches.map((m) => m.path)).toEqual([
      "D:\\eta-data",
    ]);
    expect((await places.search("d:/")).matches.map((m) => m.path)).toEqual([
      "d:\\",
      "d:\\eta-data",
    ]);
    // A POSIX path on Windows is a name to look for, not a place.
    expect((await places.search("/eta")).matches.map((m) => m.display)).toEqual(
      ["~\\code\\eta"],
    );
  });

  it("completes relative parent/child queries and trailing separators from known directories", async () => {
    const at = await home();
    const ext = await home();
    await dirs(ext, [
      "work/open-source/weapp-vite/.git",
      "work/open-source/eta-sibling",
      "work/open-source/.hidden-repo",
      "other-root/open-source/zeta",
      "unrelated/weapp-other",
    ]);
    await writeFile(join(ext, "work/open-source/weapp-notes.txt"), "x");

    const places = new Places({ home: at, os: hostOs, run: programs().run });
    // Backwards compatibility when `known` is omitted: nothing outside home is found.
    expect((await places.search("open-source/weapp-v")).matches).toEqual([]);
    expect((await places.search("open-source/")).matches).toEqual([]);

    const known = [
      join(ext, "work/open-source"),
      join(ext, "unrelated"),
      join(ext, "missing/open-source"),
    ];
    const completed = await places.search(
      "open-source/weapp-v",
      undefined,
      known,
    );
    expect(completed.matches).toEqual([
      {
        path: join(ext, "work/open-source/weapp-vite"),
        display: join(ext, "work/open-source/weapp-vite"),
        name: "weapp-vite",
        git: true,
        projectId: null,
      },
    ]);
    expect(completed.truncated).toBe(false);

    // Multi-segment parent query only matches parents whose trailing segments match all parts.
    const multiKnown = [
      join(ext, "other-root/open-source"),
      join(ext, "work/open-source"),
    ];
    expect(
      (
        await places.search("work/open-source/weapp-v", undefined, multiKnown)
      ).matches.map((m) => m.path),
    ).toEqual([join(ext, "work/open-source/weapp-vite")]);

    // Trailing separator lists visible child directories sorted alphabetically, skipping files/hidden.
    const listed = await places.search("open-source/", undefined, known);
    expect(listed.matches.map((m) => m.name)).toEqual([
      "eta-sibling",
      "weapp-vite",
    ]);

    // Hidden child completion still works when term explicitly starts with `.`.
    expect(
      (await places.search("open-source/.hid", undefined, known)).matches.map(
        (m) => m.name,
      ),
    ).toEqual([".hidden-repo"]);

    // serve() forwards optional `known` field on the search op.
    const served = await places.serve({
      op: "search",
      query: "open-source/weapp-v",
      known,
    });
    expect(served).toMatchObject({
      ok: true,
      value: { matches: [{ name: "weapp-vite", git: true }] },
    });
  });

  it("merges and dedupes known-parent matches with home search up to limit", async () => {
    const at = await home();
    const ext = await home();
    await dirs(at, ["open-source/home-only", "open-source/weapp-shared"]);
    await dirs(ext, ["open-source/weapp-ext", "open-source/weapp-ext-two"]);
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    const known = [join(at, "open-source"), join(ext, "open-source")];

    const merged = await places.search("open-source/weapp", undefined, known);
    expect(merged.matches.map((m) => m.path)).toEqual([
      join(at, "open-source/weapp-shared"),
      join(ext, "open-source/weapp-ext"),
      join(ext, "open-source/weapp-ext-two"),
    ]);
    expect(merged.truncated).toBe(false);

    const capped = await places.search("open-source/weapp", 2, known);
    expect(capped.matches).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  it("on Windows, matches known parents with either slash, skips Windows hidden dirs, and dedupes case-insensitively", async () => {
    const fs = fakeFs("win32", [
      "C:\\Users\\Ada\\open-source\\weapp-home",
      "D:\\dev\\open-source\\weapp-vite\\.git",
      "D:\\dev\\open-source\\AppData",
      "D:\\dev\\open-source\\notes",
    ]);
    const places = new Places({
      home: "C:\\Users\\Ada",
      os: "win32",
      fs,
      run: programs().run,
    });
    const known = [
      "c:\\users\\ada\\open-source",
      "D:\\dev\\open-source",
      "\\\\server\\share\\open-source",
    ];

    expect(
      (
        await places.search("open-source\\weapp-v", undefined, known)
      ).matches.map((m) => [m.path, m.git]),
    ).toEqual([["D:\\dev\\open-source\\weapp-vite", true]]);

    expect(
      (await places.search("open-source/weapp", undefined, known)).matches.map(
        (m) => [m.path, m.display],
      ),
    ).toEqual([
      ["c:\\users\\ada\\open-source\\weapp-home", "~\\open-source\\weapp-home"],
      ["D:\\dev\\open-source\\weapp-vite", "D:\\dev\\open-source\\weapp-vite"],
    ]);

    expect(
      (await places.search("open-source\\", undefined, known)).matches.map(
        (m) => m.path,
      ),
    ).toEqual([
      "c:\\users\\ada\\open-source\\weapp-home",
      "D:\\dev\\open-source\\notes",
      "D:\\dev\\open-source\\weapp-vite",
      "C:\\Users\\Ada\\open-source",
    ]);

    expect(
      (await places.search("open-source/", undefined, known)).matches.map(
        (m) => m.path,
      ),
    ).toEqual([
      "c:\\users\\ada\\open-source\\weapp-home",
      "D:\\dev\\open-source\\notes",
      "D:\\dev\\open-source\\weapp-vite",
      "C:\\Users\\Ada\\open-source",
    ]);
  });

  it("bounds known parent directory reads and marks results truncated when more match", async () => {
    const parentCount = SEARCH_LIMITS.maxKnownParents + 3;
    const paths = Array.from(
      { length: parentCount },
      (_, i) => `/ext/p${String(i).padStart(2, "0")}/open-source/app-${i}`,
    );
    const fs = fakeFs("posix", ["/home/ada", ...paths]);
    const listCalls: string[] = [];
    const trackedFs = {
      ...fs,
      async list(path: string) {
        listCalls.push(path);
        return await fs.list(path);
      },
    };
    const places = new Places({
      home: "/home/ada",
      os: "posix",
      fs: trackedFs,
      run: programs().run,
    });
    const known = Array.from(
      { length: parentCount },
      (_, i) => `/ext/p${String(i).padStart(2, "0")}/open-source`,
    );
    const result = await places.search("open-source/app", undefined, known);
    expect(listCalls).toHaveLength(SEARCH_LIMITS.maxKnownParents);
    expect(result.matches).toHaveLength(SEARCH_LIMITS.maxKnownParents);
    expect(result.truncated).toBe(true);
  });
});

describe("mkdir", () => {
  it("makes one directory in a parent that is there", async () => {
    const at = await home();
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    expect(await places.mkdir("~", "fresh")).toEqual({
      path: join(at, "fresh"),
      display: hostDisplay("fresh"),
    });
    expect((await places.list("~/fresh")).entries).toEqual([]);
    await expect(places.mkdir("~", "fresh")).rejects.toMatchObject({
      failure: { code: "exists" },
    });
    await expect(places.mkdir("~/missing", "x")).rejects.toMatchObject({
      failure: { code: "not_found" },
    });
    await expect(places.mkdir("~", "a/b")).rejects.toMatchObject({
      failure: { code: "invalid" },
    });
    await expect(places.mkdir("~", "..")).rejects.toMatchObject({
      failure: { code: "invalid" },
    });
  });

  it("on Windows: a drive parent, and the names Windows refuses", async () => {
    const fs = fakeFs("win32", ["C:\\Users\\Ada", "D:\\work"]);
    const places = new Places({
      home: "C:\\Users\\Ada",
      os: "win32",
      fs,
      run: programs().run,
    });
    expect(await places.mkdir("D:/work", "eta")).toEqual({
      path: "D:\\work\\eta",
      display: "D:\\work\\eta",
    });
    expect(await places.mkdir("~", "proj")).toEqual({
      path: "C:\\Users\\Ada\\proj",
      display: "~\\proj",
    });
    await expect(places.mkdir("~", "con")).rejects.toMatchObject({
      failure: { code: "invalid" },
    });
    await expect(places.mkdir("~", "a\\b")).rejects.toMatchObject({
      failure: { code: "invalid" },
    });
  });
});

describe("resolve", () => {
  it("says what is there, by the machine's rules", async () => {
    const at = await home();
    await writeFile(join(at, "f"), "x");
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    expect(await places.resolve("~/")).toEqual({
      path: at,
      display: "~",
      exists: true,
      directory: true,
    });
    expect(await places.resolve("~/f")).toMatchObject({
      exists: true,
      directory: false,
    });
    expect(await places.resolve("~/none")).toMatchObject({ exists: false });
    const fs = fakeFs("win32", ["C:\\Users\\Ada\\code"]);
    const win = new Places({
      home: "C:\\Users\\Ada",
      os: "win32",
      fs,
      run: programs().run,
    });
    expect(await win.resolve("C:/Users/Ada/code/")).toEqual({
      path: "C:\\Users\\Ada\\code",
      display: "~\\code",
      exists: true,
      directory: true,
    });
    await expect(win.resolve("/home/ada")).rejects.toMatchObject({
      failure: { code: "invalid" },
    });
  });
});

describe("capabilities and repositories", () => {
  it("says whether git is there and whether gh is signed in, and remembers for a while", async () => {
    const at = await home();
    const ready = programs({ gh: "ready" });
    let now = 0;
    const places = new Places({
      home: at,
      os: hostOs,
      run: ready.run,
      now: () => now,
    });
    expect(await places.capabilities()).toEqual({
      flavor: isWin ? "win32" : "posix",
      home: at,
      git: true,
      gh: "ready",
      mkdir: true,
    });
    await places.capabilities();
    expect(ready.calls.filter(([c]) => c === "git")).toHaveLength(1);
    now = 60_000;
    await places.capabilities();
    expect(ready.calls.filter(([c]) => c === "git")).toHaveLength(2);
    expect(
      await new Places({
        home: at,
        os: hostOs,
        run: programs({ git: false, gh: "signed_out" }).run,
      }).capabilities(),
    ).toMatchObject({ git: false, gh: "signed_out" });
    expect(
      await new Places({
        home: at,
        os: hostOs,
        run: programs().run,
      }).capabilities(),
    ).toMatchObject({ gh: "missing" });
  });

  it("searches repositories with gh when signed in, and only offers pasting when not", async () => {
    const at = await home();
    const ready = programs({
      gh: "ready",
      repos: [
        {
          fullName: "0xfe-project/eta",
          description: "",
          updatedAt: "2026-11-18T00:00:00Z",
          url: "https://github.com/0xfe-project/eta",
        },
      ],
    });
    const places = new Places({ home: at, os: hostOs, run: ready.run });
    expect(await places.repos("eta")).toEqual({
      available: true,
      repos: [
        {
          id: "gh:0xfe-project/eta",
          nameWithOwner: "0xfe-project/eta",
          cloneUrl: "0xfe-project/eta",
          description: null,
          updatedAt: "2026-11-18T00:00:00Z",
        },
      ],
    });
    expect(ready.calls.at(-1)?.slice(0, 4)).toEqual([
      "gh",
      "search",
      "repos",
      "eta",
    ]);
    await places.repos("");
    expect(ready.calls.at(-1)?.slice(0, 3)).toEqual(["gh", "repo", "list"]);
    const out = new Places({
      home: at,
      os: hostOs,
      run: programs({ gh: "signed_out" }).run,
    });
    expect(await out.repos("eta")).toEqual({
      available: false,
      reason: "gh_signed_out",
    });
  });
});

describe("serve", () => {
  it("answers an op with its value, or its failure's code, never a throw", async () => {
    const at = await home();
    const places = new Places({ home: at, os: hostOs, run: programs().run });
    expect(await places.serve({ op: "resolve", path: "~" })).toMatchObject({
      ok: true,
      value: { path: at },
    });
    expect(await places.serve({ op: "list", path: "nowhere" })).toEqual({
      ok: false,
      failure: { code: "not_absolute" },
    });
    expect(await places.serve({ op: "teleport" } as never)).toMatchObject({
      ok: false,
      failure: { code: "unsupported" },
    });
  });
});
