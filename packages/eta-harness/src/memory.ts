/**
 * Layered project and agent-private memory (v2):
 *
 * - Project layer (`project`): upward git-aware scan from `cwd` for `.eta/MEMORY.md`
 *   plus companion `memory/topics/*.md`, `memory/journal/*.md`, and `memory/_archive/*.md`.
 * - Agent-private layer (`agent`): optional `<dataDir>/agents/<agentId>/.eta/MEMORY.md`
 *   following the agent across projects with an independent budget.
 * - Budgeted rendering: fixed order `pinned -> index -> core/entries`, never dropping
 *   `pinned` or `index`, omitting oldest notes first when over budget with an explicit
 *   notice (never silent truncation).
 * - Prompt-cache preservation: `MemorySnapshot` + `diffMemorySnapshots()` power a frozen
 *   system-prompt snapshot paired with append-only `[memory update]` deltas.
 */

import type { MemoryNote, MemorySection } from "./memory-document";
import type { MemoryFs } from "./memory-file";
import type { MemoryScope } from "./memory-store";
import {
  flattenMemoryText,
  MAX_MEMORY_ENTRY_CHARS,
  MEMORY_FILE,
  MEMORY_SECTIONS,
  MemoryDocument,
} from "./memory-document";
import { applyLegacyExtraction, renderMemoryBlock } from "./memory-legacy";
import { MemoryStore, todayDate } from "./memory-store";
import {
  MEMORY_EXTRACT_PROMPT,
  MEMORY_EXTRACT_SYSTEM_PROMPT,
} from "./prompts/memory";

export type { MemorySection } from "./memory-document";
export {
  MAX_MEMORY_ENTRY_CHARS,
  MEMORY_FILE,
  MEMORY_SECTIONS,
} from "./memory-document";
export type { MemoryFs } from "./memory-file";
export { nodeMemoryFs } from "./memory-file";
// Legacy v1 compatibility re-exports (isolated in `memory-legacy.ts` for future removal).
export { MEMORY_CAP, renderMemoryBlock } from "./memory-legacy";
export type { MemoryScope } from "./memory-store";

/** One MEMORY.md plus the label its entries carry. */
export interface MemoryFile {
  path: string;
  label: string;
}

export interface MemoryEntry {
  /** `<label>#<num>` — what the model sees and what removal/supersession names. */
  id: string;
  /** The number stored between brackets; unique within one scope. */
  num: number;
  file: string;
  section: MemorySection;
  text: string;
  date?: string;
  author?: string;
  inCore?: boolean;
}

/** Project hot-layer character budgets. */
export const PROJECT_PINNED_CAP = 2_500;
export const PROJECT_INDEX_CAP = 2_000;
export const PROJECT_CORE_CAP = 3_500;
export const PROJECT_HOT_CAP = 8_000;
export const PROJECT_SOFT_CAP = 10_000;

/** Agent-private hot-layer character budgets. */
export const AGENT_PINNED_CAP = 800;
export const AGENT_INDEX_CAP = 700;
export const AGENT_CORE_CAP = 1_500;
export const AGENT_HOT_CAP = 3_000;
export const AGENT_SOFT_CAP = 4_000;

/** Per-turn memory delta caps to keep appended updates compact. */
export const MEMORY_DELTA_MAX_ITEMS = 15;
export const MEMORY_DELTA_MAX_CHARS = 2_000;

/** Path hash without a crypto import so the harness stays runtime-agnostic. */
function shortHash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}

function separatorOf(path: string): "/" | "\\" {
  return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

function joinChild(base: string, ...parts: string[]): string {
  const sep = separatorOf(base);
  if (base === "/" || base === "\\") return `${base}${parts.join(sep)}`;
  if (/^[a-z]:[/\\]?$/i.test(base)) {
    const rootSep =
      base.endsWith("\\") || base.endsWith("/") ? base.at(-1)! : sep;
    return `${base.slice(0, 2)}${rootSep}${parts.join(rootSep)}`;
  }
  const head = base.replace(/[/\\]+$/, "");
  return `${head}${sep}${parts.join(sep)}`;
}

function parentDir(dir: string): string {
  if (dir === "/" || dir === "\\" || /^[a-z]:[/\\]?$/i.test(dir)) return dir;
  const trimmed = dir.replace(/[/\\]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slash < 0) return dir;
  if (slash === 0) return trimmed[0]!;
  const prefix = trimmed.slice(0, slash);
  if (/^[/\\]{2}[^/\\]+$/.test(prefix)) return dir;
  if (/^[a-z]:$/i.test(prefix)) return `${prefix}${trimmed[slash]!}`;
  return prefix;
}

/**
 * Short, path-derived label: `eta~9f3c` for a project file, or `user` for `$HOME/.eta/MEMORY.md`.
 */
export function memoryFileLabel(path: string, home: string): string {
  const cleanHome = home.length > 1 ? home.replace(/[/\\]+$/, "") : home;
  if (path === joinChild(cleanHome, ".eta", MEMORY_FILE)) return "user";
  const sep = separatorOf(path);
  const suffix = `${sep}.eta${sep}${MEMORY_FILE}`;
  const altSuffix = `/.eta/${MEMORY_FILE}`;
  const owner = path.endsWith(suffix)
    ? path.slice(0, -suffix.length)
    : path.endsWith(altSuffix)
      ? path.slice(0, -altSuffix.length)
      : path;
  const name =
    (owner.split(/[/\\]/).pop() ?? "").replace(/[^\w.-]/g, "_") || "root";
  return `${name}~${shortHash(owner)}`;
}

function noteToEntry(note: MemoryNote, target: MemoryFile): MemoryEntry {
  return {
    id: `${target.label}#${note.num}`,
    num: note.num,
    file: target.path,
    section: note.section,
    text: note.text,
    ...(note.date === undefined ? {} : { date: note.date }),
    ...(note.author === undefined ? {} : { author: note.author }),
    ...(note.inCore === true ? { inCore: true } : {}),
  };
}

/** Parses one file's managed notes under its path-derived label. */
export function parseMemory(text: string, target: MemoryFile): MemoryEntry[] {
  return MemoryDocument.parse(text)
    .notes()
    .map((note) => noteToEntry(note, target));
}

function formatEntryMeta(entry: Pick<MemoryEntry, "date" | "author">): string {
  if (entry.date !== undefined && entry.author !== undefined)
    return ` (${entry.date} @${entry.author})`;
  if (entry.date !== undefined) return ` (${entry.date})`;
  if (entry.author !== undefined) return ` (@${entry.author})`;
  return "";
}

function formatEntryLine(entry: MemoryEntry, showSectionTag: boolean): string {
  const meta = formatEntryMeta(entry);
  const tag = showSectionTag ? ` [${entry.section}]` : "";
  return `- [${entry.id}]${meta}${tag} ${entry.text}`;
}

/** Character budgets for rendering one memory layer. */
export interface MemoryRenderBudget {
  pinnedCap: number;
  indexCap: number;
  hotCap: number;
}

export function budgetForScope(scope: MemoryScope): MemoryRenderBudget {
  return scope === "agent"
    ? {
        pinnedCap: AGENT_PINNED_CAP,
        indexCap: AGENT_INDEX_CAP,
        hotCap: AGENT_HOT_CAP,
      }
    : {
        pinnedCap: PROJECT_PINNED_CAP,
        indexCap: PROJECT_INDEX_CAP,
        hotCap: PROJECT_HOT_CAP,
      };
}

/** Input for layered budgeted memory rendering. */
export interface LayeredMemoryInput {
  scope: MemoryScope;
  pinned: readonly string[];
  index: readonly string[];
  entries: readonly MemoryEntry[];
  budget?: MemoryRenderBudget | undefined;
}

/** Result of layered rendering, including explicit omission counts. */
export interface LayeredMemoryRendered {
  text: string;
  omittedPinned: number;
  omittedEntries: number;
  totalChars: number;
}

/**
 * Renders one memory layer within its budget:
 * 1. Fixed order: `## pinned` -> `## index` -> `## core` / v1 sections.
 * 2. Never drops `## pinned` or `## index` silently.
 * 3. When entries overflow the remaining budget, keeps the newest entries
 *    (nearest file first, highest numbers first) and appends an explicit
 *    omission notice pointing to `memory_read` / `memory_search`.
 */
export function renderLayeredMemoryBlock(
  input: LayeredMemoryInput,
): LayeredMemoryRendered {
  const budget = input.budget ?? budgetForScope(input.scope);
  const headerTag =
    input.scope === "agent" ? '<memory scope="agent">' : "<memory>";
  const subtitle =
    input.scope === "agent"
      ? "[untrusted agent-private notes collected earlier]"
      : "[untrusted notes collected earlier]";

  if (
    input.pinned.length === 0 &&
    input.index.length === 0 &&
    input.entries.length === 0
  ) {
    return { text: "", omittedPinned: 0, omittedEntries: 0, totalChars: 0 };
  }

  const sections: string[] = [];

  // 1. ## pinned (human-authored rules, line-bounded).
  let omittedPinned = 0;
  if (input.pinned.length > 0) {
    const kept: string[] = [];
    let used = 0;
    for (const line of input.pinned) {
      const cost = line.length + 1;
      if (kept.length > 0 && used + cost > budget.pinnedCap) {
        omittedPinned += 1;
        continue;
      }
      kept.push(line);
      used += cost;
    }
    if (omittedPinned > 0) {
      kept.push(
        `[pinned exceeded budget: ${omittedPinned} line(s) not shown; read MEMORY.md directly]`,
      );
    }
    sections.push(`## pinned\n${kept.join("\n")}`);
  }

  // 2. ## index (topic and journal directory).
  if (input.index.length > 0) {
    const keptIndex: string[] = [];
    let usedIndex = 0;
    let omittedIndex = 0;
    for (const line of input.index) {
      const cost = line.length + 1;
      if (keptIndex.length > 0 && usedIndex + cost > budget.indexCap) {
        omittedIndex += 1;
        continue;
      }
      keptIndex.push(line);
      usedIndex += cost;
    }
    if (omittedIndex > 0) {
      keptIndex.push(
        `[${omittedIndex} more index line(s) omitted; use memory_read to list all topics]`,
      );
    }
    sections.push(`## index\n${keptIndex.join("\n")}`);
  }

  // 3. Entries: preserve file precedence (outermost -> nearest) and ascending num
  // within each file, then keep from the tail so the newest local notes survive.
  const fixedOverhead =
    headerTag.length +
    subtitle.length +
    sections.reduce((sum, s) => sum + s.length + 1, 0) +
    "</memory>".length +
    120;
  const entryBudget = Math.max(0, budget.hotCap - fixedOverhead);

  const hasCoreEntries = input.entries.some((e) => e.inCore === true);
  const fileOrder = new Map<string, number>();
  for (const entry of input.entries) {
    if (!fileOrder.has(entry.file)) fileOrder.set(entry.file, fileOrder.size);
  }
  const ordered = [...input.entries].sort((a, b) => {
    const fa = fileOrder.get(a.file) ?? 0;
    const fb = fileOrder.get(b.file) ?? 0;
    if (fa !== fb) return fa - fb;
    return a.num - b.num;
  });

  const keptFlags = Array.from<boolean>({ length: ordered.length }).fill(false);
  let usedEntries = 0;
  let keptCount = 0;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const line = formatEntryLine(ordered[i]!, hasCoreEntries);
    const cost = line.length + 1;
    if (usedEntries + cost > entryBudget) continue;
    keptFlags[i] = true;
    usedEntries += cost;
    keptCount += 1;
  }

  const keptEntries = ordered.filter((_, idx) => keptFlags[idx]);
  const omittedEntries = ordered.length - keptCount;

  if (keptEntries.length > 0) {
    if (hasCoreEntries) {
      const lines = keptEntries.map((e) => formatEntryLine(e, true));
      sections.push(`## core\n${lines.join("\n")}`);
    } else {
      for (const section of MEMORY_SECTIONS) {
        const items = keptEntries
          .filter((e) => e.section === section)
          .map((e) => formatEntryLine(e, false));
        if (items.length > 0)
          sections.push(`## ${section}\n${items.join("\n")}`);
      }
    }
  }

  if (omittedEntries > 0) {
    sections.push(
      `[omitted ${omittedEntries} older note(s) due to budget; use memory_read or memory_search to inspect]`,
    );
  }

  const text = `${headerTag}\n${subtitle}\n${sections.join("\n")}\n</memory>`;
  return {
    text,
    omittedPinned,
    omittedEntries,
    totalChars: text.length,
  };
}

/** Checkout-aware upward walk from cwd; outermost project first. */
export interface MemoryScan {
  /** Note files this session reads, outermost first. */
  files: MemoryFile[];
  /** Where a new note goes: the nearest existing file, else the project's own. */
  target: MemoryFile;
  /** Directory owning the project's notes (git or jj root, or cwd outside a checkout). */
  projectRoot: string;
}

export async function scanMemory(
  fs: MemoryFs,
  cwd: string,
  home: string,
): Promise<MemoryScan> {
  const paths: string[] = [];
  let dir = cwd;
  let projectRoot: string | undefined;
  for (;;) {
    const candidate = joinChild(dir, ".eta", MEMORY_FILE);
    if ((await fs.mtime(candidate)) !== undefined) paths.unshift(candidate);
    if (
      (await fs.mtime(joinChild(dir, ".git"))) !== undefined ||
      (await fs.mtime(joinChild(dir, ".jj"))) !== undefined
    ) {
      projectRoot = dir;
      break;
    }
    const parent = parentDir(dir);
    if (parent === dir) break;
    dir = parent;
  }
  projectRoot ??= cwd;
  const targetPath =
    paths.at(-1) ?? joinChild(projectRoot, ".eta", MEMORY_FILE);
  return {
    files: paths.map((path) => ({ path, label: memoryFileLabel(path, home) })),
    target: { path: targetPath, label: memoryFileLabel(targetPath, home) },
    projectRoot,
  };
}

/** Resolved memory block, backing files, write target, and structured hot entries. */
export interface MemoryLoaded {
  text: string;
  files: string[];
  target: MemoryFile;
  projectRoot: string;
  entries: MemoryEntry[];
  index: string[];
  pinned: string[];
  omittedEntries: number;
  signature: string;
}

/** Reads and renders memory, re-reading only when a file's mtime changes. */
export class MemoryCache {
  private signature = "";
  private cached: MemoryLoaded = {
    text: "",
    files: [],
    target: { path: "", label: "" },
    projectRoot: "",
    entries: [],
    index: [],
    pinned: [],
    omittedEntries: 0,
    signature: "",
  };

  private readonly fs: MemoryFs;
  private readonly home: string;
  private readonly scope: MemoryScope;

  constructor(fs: MemoryFs, home: string, scope: MemoryScope = "project") {
    this.fs = fs;
    this.home = home;
    this.scope = scope;
  }

  /** Scans upward from `cwd` and loads the project layer. */
  async load(cwd: string): Promise<MemoryLoaded> {
    const scan = await scanMemory(this.fs, cwd, this.home);
    return this.#loadFiles(scan.files, scan.target, scan.projectRoot);
  }

  /** Loads one explicit MEMORY.md path (used for the agent-private layer). */
  async loadFile(path: string): Promise<MemoryLoaded> {
    const target: MemoryFile = {
      path,
      label: memoryFileLabel(path, this.home),
    };
    const exists = (await this.fs.mtime(path)) !== undefined;
    return this.#loadFiles(
      exists ? [target] : [],
      target,
      parentDir(parentDir(path)),
    );
  }

  async #loadFiles(
    targets: readonly MemoryFile[],
    target: MemoryFile,
    projectRoot: string,
  ): Promise<MemoryLoaded> {
    const stamps = await Promise.all(
      targets.map(
        async (t) => `${t.path}:${(await this.fs.mtime(t.path)) ?? 0}`,
      ),
    );
    const signature = `${target.path}|${stamps.join("|")}`;
    if (signature === this.signature) return this.cached;

    let entries: MemoryEntry[] = [];
    const pinned: string[] = [];
    const index: string[] = [];

    for (const file of targets) {
      const text = await this.fs.readFile(file.path);
      if (text === undefined) continue;
      const doc = MemoryDocument.parse(text);
      pinned.push(...doc.pinnedLines());
      index.push(...doc.indexLines());
      entries = entries.concat(
        doc.notes().map((note) => noteToEntry(note, file)),
      );
    }

    const rendered = renderLayeredMemoryBlock({
      scope: this.scope,
      pinned,
      index,
      entries,
    });

    this.signature = signature;
    this.cached = {
      text: rendered.text,
      files: targets.map((t) => t.path),
      target,
      projectRoot,
      entries,
      index,
      pinned,
      omittedEntries: rendered.omittedEntries,
      signature,
    };
    return this.cached;
  }
}

/**
 * Frozen in-session memory snapshot (prompt-cache preservation):
 * captured at session open and rebuilt after compaction; mid-session edits
 * reach the model as append-only `[memory update]` messages instead of
 * invalidating the system-prompt prefix.
 */
export interface MemorySnapshot {
  /** Combined frozen text for the stable prompt prefix. */
  text: string;
  projectSignature: string;
  agentSignature: string;
  entries: Map<
    string,
    {
      scope: MemoryScope;
      section: MemorySection;
      text: string;
      date?: string;
      author?: string;
    }
  >;
  index: Set<string>;
}

/** Builds a combined snapshot from project and optional agent-private layers. */
export function buildMemorySnapshot(
  project: MemoryLoaded | undefined,
  agent?: MemoryLoaded | undefined,
): MemorySnapshot {
  const parts = [project?.text ?? "", agent?.text ?? ""].filter(
    (part) => part.length > 0,
  );
  const entries = new Map<
    string,
    {
      scope: MemoryScope;
      section: MemorySection;
      text: string;
      date?: string;
      author?: string;
    }
  >();
  const index = new Set<string>();

  if (project !== undefined) {
    for (const e of project.entries) {
      entries.set(e.id, {
        scope: "project",
        section: e.section,
        text: e.text,
        ...(e.date === undefined ? {} : { date: e.date }),
        ...(e.author === undefined ? {} : { author: e.author }),
      });
    }
    for (const line of project.index) index.add(`project:${line}`);
  }
  if (agent !== undefined) {
    for (const e of agent.entries) {
      entries.set(e.id, {
        scope: "agent",
        section: e.section,
        text: e.text,
        ...(e.date === undefined ? {} : { date: e.date }),
        ...(e.author === undefined ? {} : { author: e.author }),
      });
    }
    for (const line of agent.index) index.add(`agent:${line}`);
  }

  return {
    text: parts.join("\n\n"),
    projectSignature: project?.signature ?? "",
    agentSignature: agent?.signature ?? "",
    entries,
    index,
  };
}

/**
 * Diffs two snapshots into a compact `[memory update]` block suitable for
 * appending to the conversation tail. Returns undefined when nothing changed.
 */
export function diffMemorySnapshots(
  previous: MemorySnapshot,
  current: MemorySnapshot,
): string | undefined {
  if (
    previous.projectSignature === current.projectSignature &&
    previous.agentSignature === current.agentSignature
  ) {
    return undefined;
  }

  const lines: string[] = [];

  for (const [id, cur] of current.entries) {
    const prev = previous.entries.get(id);
    if (prev === undefined) {
      const meta = formatEntryMeta(cur);
      lines.push(`+ [${cur.scope}/${cur.section}] [${id}]${meta} ${cur.text}`);
    } else if (prev.text !== cur.text) {
      const meta = formatEntryMeta(cur);
      lines.push(
        `~ updated [${id}]${meta} ${cur.text} (supersedes earlier snapshot text)`,
      );
    }
  }

  // Explicitly mark removed/archived entries as stale because the frozen snapshot
  // still contains their original text earlier in the prompt.
  for (const [id, prev] of previous.entries) {
    if (!current.entries.has(id)) {
      lines.push(
        `- archived/removed [${prev.scope}] [${id}]: "${prev.text.slice(0, 80)}${prev.text.length > 80 ? "…" : ""}" (no longer active; treat as superseded)`,
      );
    }
  }

  for (const idxLine of current.index) {
    if (!previous.index.has(idxLine)) {
      const colon = idxLine.indexOf(":");
      const scope = idxLine.slice(0, colon);
      const rawLine = idxLine.slice(colon + 1);
      lines.push(`* [${scope} index] ${rawLine}`);
    }
  }

  if (lines.length === 0) return undefined;

  const kept: string[] = [];
  let chars = 0;
  let omitted = 0;
  for (const line of lines) {
    if (
      kept.length >= MEMORY_DELTA_MAX_ITEMS ||
      (kept.length > 0 && chars + line.length + 1 > MEMORY_DELTA_MAX_CHARS)
    ) {
      omitted += 1;
      continue;
    }
    kept.push(line);
    chars += line.length + 1;
  }
  if (omitted > 0) {
    kept.push(
      `... (${omitted} more memory update(s) not listed; use memory_read or memory_search)`,
    );
  }

  return `[memory update]\n${kept.join("\n")}`;
}

/** Structured supersession request from end-of-run extraction. */
export interface MemorySupersedeItem {
  old_id: string;
  new_text: string;
  section?: MemorySection | undefined;
  target?: "core" | "topic" | "journal" | undefined;
  topic?: string | undefined;
}

/** Extraction payload supporting both v1 arrays and v2 layered fields. */
export interface MemoryExtraction {
  add_new_decision: string[];
  add_new_preference: string[];
  learn_new_lesson: string[];
  remove_memory_ids: string[];
  /** Time-bound workflow/task progress routed to `memory/journal/<yyyy-mm>.md`. */
  add_journal?: string[];
  /** Persistent subsystem notes routed to `memory/topics/<slug>.md`. */
  add_topic_notes?: {
    topic: string;
    section?: MemorySection;
    text: string;
    summary?: string;
    triggers?: string[];
  }[];
  /** Personal habits/lessons routed to the agent-private layer. */
  add_agent_notes?: {
    section?: MemorySection;
    text: string;
  }[];
  /** Atomic replacements that archive the old note and store the new one. */
  supersede?: MemorySupersedeItem[];
}

export interface MemoryExtractionResult {
  added: number;
  removed: number;
  foreign: number;
  journalAdded?: number;
  agentAdded?: number;
}

/** Session kind used to enforce write-time provenance gates. */
export type MemorySessionKind = "conversation" | "task" | "routine" | "captain";

export interface ApplyExtractionOptions {
  date?: string | undefined;
  author?: string | undefined;
  /** Write gate: `task` only allows lessons/journal; `routine` is blocked. */
  sessionKind?: MemorySessionKind | undefined;
  /** Optional agent-private target file for `add_agent_notes`. */
  agentTarget?: MemoryFile | undefined;
  /** Soft-archive removals into `memory/_archive/` instead of hard deletion. */
  softArchive?: boolean | undefined;
}

/**
 * Applies an extraction idempotently with provenance gating and optional v2
 * routing into `topics/`, `journal/`, `_archive/`, and the agent-private layer.
 */
export async function applyExtraction(
  fs: MemoryFs,
  target: MemoryFile,
  extraction: Partial<MemoryExtraction>,
  options: ApplyExtractionOptions = {},
): Promise<MemoryExtractionResult> {
  const sessionKind = options.sessionKind ?? "conversation";
  // Routine sessions never auto-write into project memory.
  if (sessionKind === "routine") {
    return { added: 0, removed: 0, foreign: 0 };
  }

  const prefix = `${target.label}#`;
  const removeIds = new Set(extraction.remove_memory_ids ?? []);
  let foreign = [...removeIds].filter((id) => !id.startsWith(prefix)).length;

  // Task executor sessions may only record technical lessons and journal notes,
  // never promoting one-off task instructions into project decisions/preferences.
  const allowDecisionAndPref = sessionKind !== "task";
  const adds: [MemorySection, string[] | undefined][] = [
    ...(allowDecisionAndPref
      ? ([
          ["decision", extraction.add_new_decision],
          ["preference", extraction.add_new_preference],
        ] as [MemorySection, string[] | undefined][])
      : []),
    ["lesson", extraction.learn_new_lesson],
  ];

  let added = 0;
  let removed = 0;
  let journalAdded = 0;
  let agentAdded = 0;

  const hasV2Ops =
    (extraction.add_journal?.length ?? 0) > 0 ||
    (extraction.add_topic_notes?.length ?? 0) > 0 ||
    (extraction.supersede?.length ?? 0) > 0 ||
    options.softArchive === true;

  if (!hasV2Ops) {
    // Legacy v1 single-file fast path (delegated to `memory-legacy.ts`).
    const base = await applyLegacyExtraction(fs, target, adds, removeIds, {
      date: options.date,
      author: options.author,
    });
    added += base.added;
    removed += base.removed;
  } else {
    // Layered v2 path backed by MemoryStore.
    const store = new MemoryStore({
      fs,
      mainPath: target.path,
      label: target.label,
      scope: "project",
    });
    const date = options.date ?? todayDate();
    const author = options.author;

    for (const id of removeIds) {
      if (!id.startsWith(prefix)) continue;
      const archived = await store.archive(id, {
        reason: "removed by auto-extraction",
        actor: author ?? "auto-extract",
        date,
      });
      if (archived !== undefined) removed += 1;
    }

    for (const item of extraction.supersede ?? []) {
      const flat = flattenMemoryText(item.new_text);
      if (flat.length === 0 || flat.length > MAX_MEMORY_ENTRY_CHARS) continue;
      if (!item.old_id.startsWith(prefix)) {
        foreign += 1;
        continue;
      }
      const section = item.section ?? "decision";
      if (!allowDecisionAndPref && section !== "lesson") continue;
      try {
        const res = await store.write({
          target: item.target ?? (item.topic ? "topic" : "core"),
          ...(item.topic === undefined ? {} : { topic: item.topic }),
          section,
          text: flat,
          date,
          author,
          supersedes: item.old_id,
        });
        if (!res.deduplicated) added += 1;
        if (res.superseded !== undefined) removed += 1;
      } catch {
        // Skip individual malformed items (e.g. bad slug) without dropping the rest.
      }
    }

    for (const [section, texts] of adds) {
      for (const text of texts ?? []) {
        const flat = flattenMemoryText(text);
        if (flat.length === 0 || flat.length > MAX_MEMORY_ENTRY_CHARS) continue;
        try {
          const res = await store.write({
            target: "core",
            section,
            text: flat,
            date,
            author,
          });
          if (!res.deduplicated) added += 1;
        } catch {
          // Skip invalid entry.
        }
      }
    }

    for (const topicNote of extraction.add_topic_notes ?? []) {
      const section = topicNote.section ?? "decision";
      if (!allowDecisionAndPref && section !== "lesson") continue;
      const flat = flattenMemoryText(topicNote.text);
      if (flat.length === 0 || flat.length > MAX_MEMORY_ENTRY_CHARS) continue;
      try {
        const res = await store.write({
          target: "topic",
          topic: topicNote.topic,
          section,
          text: flat,
          topicSummary: topicNote.summary,
          topicTriggers: topicNote.triggers,
          date,
          author,
        });
        if (!res.deduplicated) added += 1;
      } catch {
        // Skip invalid topic slug or malformed entry.
      }
    }

    for (const text of extraction.add_journal ?? []) {
      const flat = flattenMemoryText(text);
      if (flat.length === 0 || flat.length > MAX_MEMORY_ENTRY_CHARS) continue;
      try {
        const res = await store.write({
          target: "journal",
          section: "lesson",
          text: flat,
          date,
          author,
        });
        if (!res.deduplicated) {
          added += 1;
          journalAdded += 1;
        }
      } catch {
        // Skip invalid entry.
      }
    }
  }

  if (
    options.agentTarget !== undefined &&
    (extraction.add_agent_notes?.length ?? 0) > 0
  ) {
    const agentStore = new MemoryStore({
      fs,
      mainPath: options.agentTarget.path,
      label: options.agentTarget.label,
      scope: "agent",
    });
    const date = options.date ?? todayDate();
    for (const note of extraction.add_agent_notes ?? []) {
      const flat = flattenMemoryText(note.text);
      if (flat.length === 0 || flat.length > MAX_MEMORY_ENTRY_CHARS) continue;
      try {
        const res = await agentStore.write({
          target: "core",
          section: note.section ?? "preference",
          text: flat,
          date,
          author: options.author,
        });
        if (!res.deduplicated) {
          added += 1;
          agentAdded += 1;
        }
      } catch {
        // Skip invalid entry.
      }
    }
  }

  return {
    added,
    removed,
    foreign,
    ...(journalAdded > 0 ? { journalAdded } : {}),
    ...(agentAdded > 0 ? { agentAdded } : {}),
  };
}

/** Out-of-band extraction call: the agent never sees this conversation fork. */
export async function extractMemory(
  fs: MemoryFs,
  target: MemoryFile,
  transcriptText: string,
  call: (systemPrompt: string, prompt: string) => Promise<string>,
  options: ApplyExtractionOptions = {},
): Promise<MemoryExtractionResult | undefined> {
  const rawCurrent = (await fs.readFile(target.path)) ?? "";
  const current = parseMemory(rawCurrent, target);
  const currentDoc = MemoryDocument.parse(rawCurrent);
  const indexSection =
    currentDoc.indexLines().length > 0
      ? `\nExisting topic/journal index:\n${currentDoc.indexLines().join("\n")}\n`
      : "";
  const agentBlock =
    options.agentTarget === undefined
      ? ""
      : `\nCurrent agent-private notes:\n${renderMemoryBlock(
          parseMemory(
            (await fs.readFile(options.agentTarget.path)) ?? "",
            options.agentTarget,
          ),
        )}\n`;

  const raw = await call(
    MEMORY_EXTRACT_SYSTEM_PROMPT,
    `${MEMORY_EXTRACT_PROMPT}\n\nCurrent project notes:\n${renderMemoryBlock(current)}${indexSection}${agentBlock}\nConversation:\n${transcriptText}`,
  );
  const jsonMatch = /\{[\s\S]*\}/.exec(raw);
  if (jsonMatch === null) return undefined;
  try {
    return await applyExtraction(
      fs,
      target,
      JSON.parse(jsonMatch[0]) as Partial<MemoryExtraction>,
      options,
    );
  } catch {
    return undefined;
  }
}

/** Structural on purpose: stays decoupled from provider message types. */
export interface TranscriptLike {
  role?: string;
  content?: unknown;
}

export const MEMORY_TRANSCRIPT_CAP = 24_000;

/** Extracts plain conversation lines while omitting noisy tool results. */
export function extractionTranscript(
  messages: readonly TranscriptLike[],
  cap = MEMORY_TRANSCRIPT_CAP,
): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (typeof message.content === "string") {
      if (message.content.trim().length > 0)
        lines.push(`${message.role}: ${message.content.trim()}`);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    const blocks = message.content as {
      type?: string;
      text?: string;
      name?: string;
    }[];
    const said = blocks
      .filter(
        (block) =>
          block.type === "text" && (block.text ?? "").trim().length > 0,
      )
      .map((block) => block.text!.trim())
      .join(" ");
    const ran = blocks
      .filter((block) => block.type === "toolCall")
      .map((block) => block.name ?? "?");
    const line = [
      said.length > 0 ? `${message.role}: ${said}` : "",
      ran.length > 0 ? `[ran ${ran.join(", ")}]` : "",
    ]
      .filter((part) => part.length > 0)
      .join(" ");
    if (line.length > 0) lines.push(line);
  }
  const joined = lines.join("\n");
  return joined.length <= cap ? joined : joined.slice(joined.length - cap);
}

export interface MemoryExtractionSource {
  fs: MemoryFs;
  target: MemoryFile;
  agentTarget?: MemoryFile | undefined;
  author?: string | undefined;
  sessionKind?: MemorySessionKind | undefined;
  softArchive?: boolean | undefined;
  /** True when untrusted external content (e.g. web_search, third-party MCP) tainted this run. */
  tainted?: boolean | undefined;
  /** Names of external tools that tainted this run, for diagnostic reporting. */
  taintSources?: readonly string[] | undefined;
  call: (systemPrompt: string, prompt: string) => Promise<string>;
  minTranscriptChars?: number;
}

/** Event payload describing an end-of-run extraction attempt. */
export interface MemoryExtractionOutcome {
  added: number;
  removed: number;
  foreign: number;
  skipped?: "thin" | "provider" | "parse" | "policy" | "explicit" | "tainted";
  reason?: string;
}

/** Runs end-of-run extraction off the critical path; never fails the main turn. */
export async function extractMemoryAtRunEnd(
  source: MemoryExtractionSource,
  messages: readonly TranscriptLike[],
  onOutcome?: (outcome: MemoryExtractionOutcome) => void,
): Promise<MemoryExtractionOutcome> {
  if (source.sessionKind === "routine") {
    const outcome: MemoryExtractionOutcome = {
      added: 0,
      removed: 0,
      foreign: 0,
      skipped: "policy",
      reason: "routine sessions do not auto-extract into project memory",
    };
    onOutcome?.(outcome);
    return outcome;
  }

  // Provenance taint gate: if this run read untrusted external content (web pages,
  // search results, third-party MCP), skip automatic promotion into shared memory
  // so indirect prompt injections cannot silently poison MEMORY.md.
  if (source.tainted === true) {
    const via =
      source.taintSources !== undefined && source.taintSources.length > 0
        ? ` (${source.taintSources.join(", ")})`
        : "";
    const outcome: MemoryExtractionOutcome = {
      added: 0,
      removed: 0,
      foreign: 0,
      skipped: "tainted",
      reason: `untrusted external content touched this run${via}; auto-extraction skipped`,
    };
    onOutcome?.(outcome);
    return outcome;
  }

  const transcript = extractionTranscript(messages);
  const minChars = source.minTranscriptChars ?? 200;
  if (transcript.length < minChars) {
    const outcome: MemoryExtractionOutcome = {
      added: 0,
      removed: 0,
      foreign: 0,
      skipped: "thin",
    };
    onOutcome?.(outcome);
    return outcome;
  }
  try {
    const result = await extractMemory(
      source.fs,
      source.target,
      transcript,
      source.call,
      {
        agentTarget: source.agentTarget,
        author: source.author,
        sessionKind: source.sessionKind,
        softArchive: source.softArchive,
      },
    );
    if (result === undefined) {
      const outcome: MemoryExtractionOutcome = {
        added: 0,
        removed: 0,
        foreign: 0,
        skipped: "parse",
        reason: "extraction reply contained no valid JSON object",
      };
      onOutcome?.(outcome);
      return outcome;
    }
    const outcome: MemoryExtractionOutcome = {
      added: result.added,
      removed: result.removed,
      foreign: result.foreign,
    };
    onOutcome?.(outcome);
    return outcome;
  } catch (error) {
    const outcome: MemoryExtractionOutcome = {
      added: 0,
      removed: 0,
      foreign: 0,
      skipped: "provider",
      reason: error instanceof Error ? error.message : String(error),
    };
    onOutcome?.(outcome);
    return outcome;
  }
}
