/**
 * Memory (ported from eta-agent's `test/eta/memory-persona.test.ts`).
 *
 * The notes are a small untrusted file per project, in three fixed sections, and
 * every rule here exists because of something that goes wrong without it: ids
 * that survive two files merging, an extraction that may only touch its own file,
 * a cap that cuts at a line, and a block that says out loud that its content is
 * untrusted.
 */

import type { MemoryFile, MemoryFs } from "../src/memory";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyExtraction,
  extractionTranscript,
  extractMemory,
  MEMORY_CAP,
  MEMORY_SECTIONS,
  MemoryCache,
  memoryFileLabel,
  nodeMemoryFs,
  parseMemory,
  renderMemoryBlock,
  scanMemory,
} from "../src/memory";
import {
  createMemoryModule,
  memoryFileLabel as realmLabel,
} from "../src/realm/memory";

const local: MemoryFile = { path: "/m/MEMORY.md", label: "m" };
/** A target matching the file the extraction tests seed. */
const project: MemoryFile = { path: "/work/.eta/MEMORY.md", label: "m" };
const stored = (
  num: number,
  section: "decision" | "preference" | "lesson",
  text: string,
) => ({
  id: `m#${num}`,
  num,
  file: "/m/MEMORY.md",
  section,
  text,
});

/** A filesystem in a record, so a test can watch mtimes move. */
function memFs(
  files: Record<string, string>,
): MemoryFs & { touch: (path: string) => void; files: Record<string, string> } {
  const times: Record<string, number> = Object.fromEntries(
    Object.keys(files).map((key) => [key, 1_000]),
  );
  return {
    files,
    touch(path) {
      files[path] ??= "";
      times[path] = (times[path] ?? 1_000) + 500;
    },
    async readFile(path) {
      return files[path];
    },
    async mtime(path) {
      if (times[path] !== undefined) return times[path];
      if (files[path] !== undefined) return 1_000;
      // A directory exists when something lives under it (what a git root is).
      return Object.keys(files).some((known) => known.startsWith(`${path}/`))
        ? 1_000
        : undefined;
    },
    async writeFile(path, content) {
      files[path] = content;
      times[path] = (times[path] ?? 1_000) + 1;
    },
    async listFileNames(dir) {
      return Object.keys(files).filter(
        (path) =>
          path.startsWith(`${dir}/`) &&
          !path.slice(dir.length + 1).includes("/"),
      );
    },
  };
}

describe("the memory file", () => {
  it("reads the three sections with the ids written in the file", () => {
    const text =
      "# eta memory (untrusted)\n## decision\n- [0] must use bun\n## preference\n## lesson\n- [1] never alias deps blindly\n";
    expect(parseMemory(text, local)).toEqual([
      stored(0, "decision", "must use bun"),
      stored(1, "lesson", "never alias deps blindly"),
    ]);
  });

  it("numbers a hand-written note, and ignores anything outside a section", () => {
    const entries = parseMemory(
      [
        "# eta memory (untrusted)",
        "a stray line",
        "## decision",
        "- a note with no number",
        "- [7] a numbered note",
        "## not-a-section",
        "- dropped",
        "## lesson",
        "",
      ].join("\n"),
      local,
    );
    // The hand-written note is numbered after every number in the file, as the realm's module does.
    expect(entries.map((entry) => entry.id)).toEqual(["m#8", "m#7"]);
    expect(entries[0]?.text).toBe("a note with no number");
    expect(entries[1]?.section).toBe("decision");
  });

  it("renders a block that says it is untrusted, and skips empty sections", () => {
    const block = renderMemoryBlock([stored(0, "decision", "must use bun")]);
    expect(block.startsWith("<memory>")).toBe(true);
    expect(block).toContain("[untrusted notes collected earlier]");
    expect(block).toContain("## decision\n- [m#0] must use bun");
    expect(block).not.toContain("## preference");
    expect(renderMemoryBlock([])).toBe(
      `<memory>\n[untrusted notes collected earlier]\n\n</memory>`,
    );
  });

  it("labels a file by the directory that owns it", () => {
    expect(
      memoryFileLabel("/work/eta-agent/.eta/MEMORY.md", "/home/lemon"),
    ).toMatch(/^eta-agent~[0-9a-z]+$/);
    expect(memoryFileLabel("/home/lemon/.eta/MEMORY.md", "/home/lemon")).toBe(
      "user",
    );
    // Two directories with the same name stay apart.
    expect(memoryFileLabel("/a/eta/.eta/MEMORY.md", "/home/lemon")).not.toBe(
      memoryFileLabel("/b/eta/.eta/MEMORY.md", "/home/lemon"),
    );
  });
});

describe("finding the project's notes", () => {
  it("walks up to the git root, outermost file first, and targets the nearest", async () => {
    const fs = memFs({
      "/repo/.git/HEAD": "ref: refs/heads/main",
      "/repo/.eta/MEMORY.md":
        "# eta memory (untrusted)\n## decision\n- [0] from the repo\n",
      "/repo/pkg/.eta/MEMORY.md":
        "# eta memory (untrusted)\n## decision\n- [0] from the package\n",
    });
    const scan = await scanMemory(fs, "/repo/pkg/src", "/home/lemon");
    expect(scan.projectRoot).toBe("/repo");
    expect(scan.files.map((file) => file.path)).toEqual([
      "/repo/.eta/MEMORY.md",
      "/repo/pkg/.eta/MEMORY.md",
    ]);
    // Notes go to the nearest file that exists, not the outermost one.
    expect(scan.target.path).toBe("/repo/pkg/.eta/MEMORY.md");
  });

  it("treats the opened folder as the project outside a checkout", async () => {
    const fs = memFs({});
    const scan = await scanMemory(fs, "/work/scratch", "/home/lemon");
    expect(scan.projectRoot).toBe("/work/scratch");
    expect(scan.files).toEqual([]);
    expect(scan.target.path).toBe("/work/scratch/.eta/MEMORY.md");
  });

  it("walks up to a jj root, alone or beside git", async () => {
    const pure = memFs({
      "/work/pure/.jj/repo": "",
      "/work/pure/.eta/MEMORY.md":
        "# eta memory (untrusted)\n## decision\n- [0] from the jj repo\n",
    });
    const scan = await scanMemory(pure, "/work/pure/pkg/src", "/home/lemon");
    expect(scan.projectRoot).toBe("/work/pure");
    expect(scan.files.map((file) => file.path)).toEqual([
      "/work/pure/.eta/MEMORY.md",
    ]);

    const colocated = memFs({
      "/work/co/.git/HEAD": "ref: refs/heads/main",
      "/work/co/.jj/repo": "",
    });
    const beside = await scanMemory(colocated, "/work/co/pkg", "/home/lemon");
    expect(beside.projectRoot).toBe("/work/co");
    expect(beside.target.path).toBe("/work/co/.eta/MEMORY.md");
  });

  it("never probes double-slash //.eta/MEMORY.md at root and walks Windows drive paths cleanly", async () => {
    const probed: string[] = [];
    const trackingFs: MemoryFs = {
      async readFile() {
        return undefined;
      },
      async mtime(path) {
        probed.push(path);
        return undefined;
      },
      async writeFile() {},
      async listFileNames() {
        return [];
      },
    };
    await scanMemory(trackingFs, "/work/eta", "/home/lemon");
    expect(probed).toContain("/.eta/MEMORY.md");
    expect(probed.some((p) => p.startsWith("//"))).toBe(false);

    probed.length = 0;
    const winScan = await scanMemory(
      trackingFs,
      "C:\\work\\eta",
      "C:\\Users\\lemon",
    );
    expect(probed).toEqual([
      "C:\\work\\eta\\.eta\\MEMORY.md",
      "C:\\work\\eta\\.git",
      "C:\\work\\eta\\.jj",
      "C:\\work\\.eta\\MEMORY.md",
      "C:\\work\\.git",
      "C:\\work\\.jj",
      "C:\\.eta\\MEMORY.md",
      "C:\\.git",
      "C:\\.jj",
    ]);
    expect(winScan.target.path).toBe("C:\\work\\eta\\.eta\\MEMORY.md");
    expect(
      memoryFileLabel("C:\\Users\\lemon\\.eta\\MEMORY.md", "C:\\Users\\lemon"),
    ).toBe("user");
  });
});

describe("the memory cache", () => {
  it("re-reads only when a file changed, and merges two files' notes", async () => {
    const fs = memFs({
      "/repo/.git/HEAD": "x",
      "/repo/.eta/MEMORY.md":
        "# eta memory (untrusted)\n## decision\n- [0] outermost\n",
      "/repo/pkg/.eta/MEMORY.md":
        "# eta memory (untrusted)\n## preference\n- [0] nearest\n",
    });
    const cache = new MemoryCache(fs, "/home/lemon");
    const first = await cache.load("/repo/pkg");
    expect(first.text).toContain("outermost");
    expect(first.text).toContain("nearest");
    expect(first.files).toHaveLength(2);

    // Nothing changed: the same answer, from the cache.
    expect(await cache.load("/repo/pkg")).toBe(first);

    fs.files["/repo/pkg/.eta/MEMORY.md"] =
      "# eta memory (untrusted)\n## preference\n- [0] edited\n";
    fs.touch("/repo/pkg/.eta/MEMORY.md");
    const second = await cache.load("/repo/pkg");
    expect(second).not.toBe(first);
    expect(second.text).toContain("edited");
  });

  it("keeps the newest notes within hot budget and reports omitted count without silent truncation", async () => {
    const long = Array.from(
      { length: 400 },
      (_value, index) => `- [${index}] ${"x".repeat(80)}`,
    ).join("\n");
    const fs = memFs({
      "/work/.eta/MEMORY.md": `# eta memory (untrusted)\n## pinned\n- keep pinned rule\n## decision\n${long}\n`,
    });
    const loaded = await new MemoryCache(fs, "/home/lemon").load("/work");
    expect(loaded.text.length).toBeLessThanOrEqual(MEMORY_CAP);
    expect(loaded.text).toContain("## pinned\n- keep pinned rule");
    // Keep the newest entries and report omitted older notes explicitly.
    expect(loaded.text).toContain("#399]");
    expect(loaded.text).not.toContain("#0]");
    expect(loaded.omittedEntries).toBeGreaterThan(0);
    expect(loaded.text).toContain("omitted");
    expect(loaded.text).toContain("use memory_read or memory_search");
    expect(loaded.text.endsWith("</memory>")).toBe(true);
  });
});

describe("extraction", () => {
  it("appends without duplicating, removes by id, and reports foreign ids", async () => {
    const fs = memFs({
      "/work/.eta/MEMORY.md": "## decision\n- [0] already known\n",
    });
    const result = await applyExtraction(fs, project, {
      add_new_decision: ["already known", "a new decision"],
      learn_new_lesson: ["a lesson"],
      remove_memory_ids: ["m#0", "other~1a2b#3"],
    });
    // The duplicate was not added; the foreign id was counted, not applied.
    expect(result).toEqual({ added: 2, removed: 1, foreign: 1 });
    const entries = parseMemory(fs.files[project.path]!, project);
    expect(entries.map((entry) => entry.text)).toEqual([
      "a new decision",
      "a lesson",
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(["m#1", "m#2"]);
  });

  it("asks the model with the current notes in view, and applies what it answers", async () => {
    const fs = memFs({
      "/work/.eta/MEMORY.md": "## decision\n- [0] old note\n",
    });
    let seenSystem = "";
    let seenPrompt = "";
    const result = await extractMemory(
      fs,
      project,
      "user: we decided to port the harness",
      async (system, prompt) => {
        seenSystem = system;
        seenPrompt = prompt;
        return 'sure!\n{"add_new_decision":["port the harness"],"remove_memory_ids":["m#0"]}';
      },
    );
    expect(result).toEqual({ added: 1, removed: 1, foreign: 0 });
    expect(seenSystem).toContain("notes on what's worth remembering");
    // The notes ride along, or the model could only guess at what is obsolete.
    expect(seenPrompt).toContain("[m#0] old note");
    expect(seenPrompt).toContain("we decided to port the harness");
    expect(
      parseMemory(fs.files[project.path]!, project).map((entry) => entry.text),
    ).toEqual(["port the harness"]);
  });

  it("gives up quietly on a reply with no JSON in it", async () => {
    const fs = memFs({ "/work/.eta/MEMORY.md": "" });
    expect(
      await extractMemory(
        fs,
        project,
        "user: hi",
        async () => "I have no idea",
      ),
    ).toBeUndefined();
  });

  it("keeps custom sections and preamble through an extraction write", async () => {
    const fs = memFs({
      "/work/.eta/MEMORY.md": [
        "# eta memory (untrusted)",
        "## pinned",
        "- keep this rule",
        "## decision",
        "- [1] first",
        "## notes",
        "hand-written context",
      ].join("\n"),
    });
    await applyExtraction(fs, project, {
      learn_new_lesson: ["a new lesson"],
    });
    expect(fs.files[project.path]).toContain("## pinned\n- keep this rule");
    expect(fs.files[project.path]).toContain("## notes\nhand-written context");
    expect(fs.files[project.path]).toContain("- [2] a new lesson");
  });

  it("gives a new note an id above any number the file mentions", async () => {
    const fs = memFs({
      "/work/.eta/MEMORY.md": [
        "# eta memory (untrusted)",
        "## pinned",
        "- [9] keep this rule",
        "## decision",
        "- [1] first",
      ].join("\n"),
    });
    await applyExtraction(fs, project, { learn_new_lesson: ["a new lesson"] });
    expect(fs.files[project.path]).toContain("- [9] keep this rule");
    expect(fs.files[project.path]).toContain("- [10] a new lesson");
  });

  it("serializes concurrent writes to one memory file", async () => {
    const fs = memFs({
      "/work/.eta/MEMORY.md":
        "# eta memory (untrusted)\n## decision\n- [1] first\n",
    });
    const slowFs: MemoryFs = {
      ...fs,
      async writeFile(path, content) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await fs.writeFile(path, content);
      },
    };
    await Promise.all([
      applyExtraction(slowFs, project, { learn_new_lesson: ["agent A"] }),
      applyExtraction(slowFs, project, { learn_new_lesson: ["agent B"] }),
    ]);
    const text = fs.files[project.path]!;
    expect(text).toContain("agent A");
    expect(text).toContain("agent B");
  });

  it("keeps notes about the person, not about the ls output", () => {
    const text = extractionTranscript([
      { role: "user", content: "please remember the codename" },
      { role: "assistant", content: [{ type: "text", text: "noted" }] },
      {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: {} }],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "a hundred lines of ls" }],
      },
    ]);
    expect(text).toContain("user: please remember the codename");
    expect(text).toContain("assistant: noted");
    expect(text).toContain("[ran bash]");
    expect(text).not.toContain("a hundred lines");
  });
});

describe("the local-disk filesystem", () => {
  it("reads, writes and reports mtimes through node:fs", async () => {
    const root = await mkdtemp(join(tmpdir(), "eta-memory-"));
    try {
      const fs = nodeMemoryFs();
      const file = join(root, ".eta", "MEMORY.md");
      expect(await fs.readFile(file)).toBeUndefined();
      expect(await fs.mtime(file)).toBeUndefined();
      expect(await fs.listFileNames(join(root, ".eta"))).toEqual([]);
      await fs.writeFile(
        file,
        "# eta memory (untrusted)\n## decision\n- [0] a note\n",
      );
      expect(await fs.readFile(file)).toContain("a note");
      expect(await fs.mtime(file)).toBeGreaterThan(0);
      expect(await fs.listFileNames(join(root, ".eta"))).toEqual(["MEMORY.md"]);
      // The three sections are the contract both sides write.
      expect(MEMORY_SECTIONS).toEqual(["decision", "preference", "lesson"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("takes over a lock a dead writer left behind", async () => {
    const root = await mkdtemp(join(tmpdir(), "eta-memory-"));
    try {
      const fs = nodeMemoryFs();
      const file = join(root, ".eta", "MEMORY.md");
      const target: MemoryFile = { path: file, label: "m" };
      await fs.writeFile(
        file,
        "# eta memory (untrusted)\n## decision\n- [0] a note\n",
      );
      // A lock from a process that died: old, and never released.
      const lock = `${file}.lock`;
      await writeFile(lock, "999999\n0\n");
      const old = new Date(Date.now() - 120_000);
      await utimes(lock, old, old);
      const result = await applyExtraction(fs, target, {
        learn_new_lesson: ["a fresh lesson"],
      });
      expect(result.added).toBe(1);
      expect(await fs.readFile(file)).toContain("a fresh lesson");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("parseMemory numbering", () => {
  // A hand-written `- [task-1-…] note` between [144] and [145] used to take 145,
  // and the next write saved two notes with the same id.
  it("never gives a hand-written note a number written further down", () => {
    const text =
      "## decision\n- [144] a\n- [tag] hand written\n- [145] b\n- [146] c\n";
    const entries = parseMemory(text, local);
    expect(entries.map((e) => e.num)).toEqual([144, 147, 145, 146]);
    expect(entries[1]?.text).toBe("[tag] hand written");
  });

  it("renumbers a copy-pasted duplicate number", () => {
    const nums = parseMemory(
      "## lesson\n- [0] a\n- [1] b\n- [1] copy\n",
      local,
    ).map((e) => e.num);
    expect(nums).toEqual([0, 1, 2]);
  });

  it("keeps ids unique through a write-back", async () => {
    const fs = memFs({
      [local.path]: "## decision\n- [0] a\n- [tag] hand written\n- [1] b\n",
    });
    await applyExtraction(fs, local, { add_new_decision: ["c"] });
    const nums = parseMemory(fs.files[local.path]!, local).map((e) => e.num);
    expect(new Set(nums).size).toBe(nums.length);
  });
});

describe("one file, two writers", () => {
  // The end-of-run extraction and the realm's `eta:project:memory` read and
  // write the same .eta/MEMORY.md; they have to agree on what is in it.
  async function withFile(
    text: string,
    run: (file: string, target: MemoryFile) => Promise<void>,
  ) {
    const root = await mkdtemp(join(tmpdir(), "eta-memory-"));
    try {
      const file = join(root, "proj", ".eta", "MEMORY.md");
      await nodeMemoryFs().writeFile(file, text);
      await run(file, { path: file, label: realmLabel(file) });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const handWritten = [
    "Deploy notes for this repo.",
    "## pinned",
    "- [3] never force-push main",
    "## decision",
    "- [0] use bun",
    "- written by hand",
    "- [eta~dcdc#1] realm-style tag",
    "## lesson",
    "",
  ].join("\n");

  it("both read the same notes with the same ids", async () => {
    await withFile(handWritten, async (file, target) => {
      const fs = nodeMemoryFs();
      expect(parseMemory((await fs.readFile(file))!, target)).toEqual(
        createMemoryModule(file).list(),
      );
      expect(
        createMemoryModule(file)
          .list()
          .map((e) => e.num),
      ).toEqual([0, 4, 1]);
    });
  });

  it("each sees the other's writes, and neither drops what a person wrote", async () => {
    await withFile(handWritten, async (file, target) => {
      const fs = nodeMemoryFs();
      const realm = createMemoryModule(file);
      await applyExtraction(fs, target, { learn_new_lesson: ["from a run"] });
      const id = await realm.add("preference", "from the realm");
      await applyExtraction(fs, target, { remove_memory_ids: [id] });
      await realm.remove(`${target.label}#0`);
      expect(await fs.readFile(file)).toBe(
        [
          "Deploy notes for this repo.",
          "## pinned",
          "- [3] never force-push main",
          "## decision",
          "- [4] written by hand",
          "- [eta~dcdc#1] realm-style tag",
          "## lesson",
          "- [5] from a run",
          "## preference",
          "",
        ].join("\n"),
      );
      expect(realm.list()).toEqual(
        parseMemory((await fs.readFile(file))!, target),
      );
    });
  });
});
