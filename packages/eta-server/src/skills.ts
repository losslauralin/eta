/**
 * Skill discovery: which skill directories apply to a session, and the catalog block they render.
 *
 * A skill is a directory with a `SKILL.md` in it (the loader in the harness owns what that file
 * means). What lives here is *where to look*, which is the part that needs the app's knowledge of
 * a machine:
 *
 * ```
 * <cwd>/.agents/skills            and every directory up the tree
 * <checkout root>/.agents/skills  git or jj, and every submodule root, recursively
 * ~/.agents/skills                the user's own, everywhere
 * ```
 *
 * The order is deliberate — closest first — because the loader returns skills in the order it
 * found them and a nearer directory is a more specific answer to "how do I do this here".
 *
 * Two rules about the walk:
 *
 * - **Dedupe by directory.** Walking up from `/a/b/c` adds `/a/b/c/.agents/skills`,
 *   `/a/b/.agents/skills`, `/a/.agents/skills`, `/.agents/skills`; the checkout root and the
 *   home directory are usually already in that list, and a directory visited twice would load its
 *   skills twice.
 * - **Submodules are roots too.** A repo that vendors another repo has two places a skill can
 *   live, and a session working inside one of them should see both.
 *
 * Nothing here is cached: discovery is cheap (a few `existsSync` calls and a `.gitmodules` read),
 * and a cache would be a cache that has to be invalidated when a skill appears.
 */

import type { Skill } from "@eta/harness";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Every `.agents/skills` candidate for a cwd, deduped, project/repo dirs before user's global dir. */
export function discoverSkillDirs(cwd: string, home: string): string[] {
  const dirs = new Set<string>();
  const canonicalSeen = new Set<string>();
  const addDir = (dir: string): void => {
    const key = canonicalPath(dir);
    if (canonicalSeen.has(key)) return;
    canonicalSeen.add(key);
    dirs.add(dir);
  };
  const realHome = canonicalPath(homedir());
  const configuredHome = canonicalPath(home);
  const userSkillDir = join(home, ".agents", "skills");
  const canonicalUserSkillDir = canonicalPath(userSkillDir);
  let dir = resolve(cwd);
  const fsRoot = parse(dir).root;
  for (;;) {
    const canonDir = canonicalPath(dir);
    // Keep user global skills strictly after project/repo directories (`project > user`), and
    // never let a temporary cwd under the real user's home walk back into that user's globals.
    if (
      canonDir !== configuredHome &&
      (canonDir !== realHome || configuredHome === realHome)
    )
      addDir(join(dir, ".agents", "skills"));
    if (dir === fsRoot) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const repo of gitRepoChain(cwd)) {
    const repoSkills = join(repo, ".agents", "skills");
    if (canonicalPath(repoSkills) !== canonicalUserSkillDir) addDir(repoSkills);
  }
  addDir(userSkillDir);
  return [...dirs];
}

/** The repository containing `cwd` (git's or jj's), plus every (recursively nested) submodule root. */
export function gitRepoChain(cwd: string): string[] {
  let dir = resolve(cwd);
  const fsRoot = parse(dir).root;
  let repo: string | undefined;
  for (;;) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".jj"))) {
      repo = dir;
      break;
    }
    if (dir === fsRoot) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (repo === undefined) return [];
  const out = [repo];
  const queue = [repo];
  while (queue.length > 0) {
    const base = queue.shift() as string;
    let text = "";
    try {
      text = readFileSync(join(base, ".gitmodules"), "utf8");
    } catch {
      /* no .gitmodules */
    }
    // eslint-disable-next-line regexp/no-super-linear-backtracking -- a local .gitmodules; a rewrite could change what matches
    for (const match of text.matchAll(/^\s*path\s*=\s*(.+)$/gm)) {
      const sub = resolve(base, (match[1] ?? "").trim());
      if (out.includes(sub)) continue;
      out.push(sub);
      queue.push(sub);
    }
  }
  return out;
}

export interface RenderSkillsOptions {
  cwd: string;
  home: string;
  /** Skill directories beyond the ones found from `cwd`: a plugin's, after the nearer ones. */
  extraDirs?: readonly string[] | undefined;
  /** Built-in Eta Platform skill directories: lowest precedence, silently overridden by project/user/installed-plugin skills, and immune to `disable-model-invocation: true`. */
  builtinDirs?: readonly string[] | undefined;
  /** Diagnostics from the loader: a skill that would not parse, a directory that would not list. */
  warn?: ((message: string) => void) | undefined;
}

export type SessionSkillSource = "project" | "plugin" | "user";

export interface DiscoveredSessionSkill {
  name: string;
  description: string;
  source: SessionSkillSource;
  filePath: string;
  disableModelInvocation?: boolean | undefined;
  /** True when this skill belongs to built-in `Eta Platform` (including when overridden by project/user/installed plugin). */
  builtin?: boolean | undefined;
  /** True when the winning `SKILL.md` frontmatter declared `disable-model-invocation: true` before built-in immunity cleared it. */
  rawDisableModelInvocation?: boolean | undefined;
}

export interface RenderSkillDirsOptions {
  builtinDirs?: readonly string[] | undefined;
  warn?: ((message: string) => void) | undefined;
}

interface MergedSessionSkill {
  skill: Skill;
  isBuiltin: boolean;
  rawDisableModelInvocation: boolean;
}

function isWithinDir(filePath: string, dir: string): boolean {
  const resolvedFile = canonicalPath(filePath);
  const resolvedDir = canonicalPath(dir);
  return (
    resolvedFile === resolvedDir ||
    resolvedFile.startsWith(`${resolvedDir}${sep}`)
  );
}

function mergeBuiltinSkills(
  primary: readonly Skill[],
  builtin: readonly Skill[],
): MergedSessionSkill[] {
  const builtinNames = new Set(builtin.map((skill) => skill.name));
  const claimedBuiltin = new Set<string>();
  const merged: MergedSessionSkill[] = [];
  for (const skill of [...primary, ...builtin]) {
    const rawDisableModelInvocation = skill.disableModelInvocation === true;
    if (!builtinNames.has(skill.name)) {
      merged.push({ skill, isBuiltin: false, rawDisableModelInvocation });
      continue;
    }
    // Higher-precedence project/user/installed-plugin skills silently override built-in skills,
    // and built-in skills cannot be disabled or hidden via `disable-model-invocation: true`.
    if (claimedBuiltin.has(skill.name)) continue;
    claimedBuiltin.add(skill.name);
    merged.push({
      skill: { ...skill, disableModelInvocation: false },
      isBuiltin: true,
      rawDisableModelInvocation,
    });
  }
  return merged;
}

function toDiscoveredSkill(
  entry: MergedSessionSkill,
  source: SessionSkillSource,
): DiscoveredSessionSkill {
  const { skill, isBuiltin, rawDisableModelInvocation } = entry;
  return {
    name: skill.name,
    description: skill.description,
    source,
    filePath: skill.filePath,
    ...(skill.disableModelInvocation ? { disableModelInvocation: true } : {}),
    ...(isBuiltin ? { builtin: true } : {}),
    ...(rawDisableModelInvocation ? { rawDisableModelInvocation: true } : {}),
  };
}

async function loadPrimaryAndBuiltin(
  primaryDirs: readonly string[],
  builtinDirs: readonly string[],
  warn?: (message: string) => void,
): Promise<{
  merged: MergedSessionSkill[];
  primaryDirs: readonly string[];
  builtinDirs: readonly string[];
}> {
  // The loader is imported here rather than at the top so this file can be used (and its directory
  // walk tested) without pulling in the harness's YAML and ignore-file machinery.
  const { loadSkills } = await import("@eta/harness");
  const builtinSet = new Set(builtinDirs.map(canonicalPath));
  const filteredPrimary = primaryDirs.filter(
    (dir) => !builtinSet.has(canonicalPath(dir)),
  );
  const [primaryLoaded, builtinLoaded] = await Promise.all([
    filteredPrimary.length > 0
      ? loadSkills(filteredPrimary)
      : Promise.resolve({ skills: [], diagnostics: [] }),
    builtinDirs.length > 0
      ? loadSkills([...builtinDirs])
      : Promise.resolve({ skills: [], diagnostics: [] }),
  ]);
  for (const diagnostic of [
    ...primaryLoaded.diagnostics,
    ...builtinLoaded.diagnostics,
  ])
    warn?.(`[eta-skills] ${diagnostic.path}: ${diagnostic.message}`);
  return {
    merged: mergeBuiltinSkills(primaryLoaded.skills, builtinLoaded.skills),
    primaryDirs: filteredPrimary,
    builtinDirs,
  };
}

async function loadRawSessionSkills(options: RenderSkillsOptions) {
  const builtinDirs = options.builtinDirs ?? [];
  const builtinSet = new Set(builtinDirs.map(canonicalPath));
  const extraDirs = (options.extraDirs ?? []).filter(
    (dir) => !builtinSet.has(canonicalPath(dir)),
  );
  const { merged } = await loadPrimaryAndBuiltin(
    [...discoverSkillDirs(options.cwd, options.home), ...extraDirs],
    builtinDirs,
    options.warn,
  );
  return { merged, extraDirs, builtinDirs };
}

/**
 * Discovers the active skills for a session's directory, home, installed plugin directories, and
 * built-in Eta Platform directories, reusing the exact directory walk and loader used for the
 * system prompt.
 */
export async function discoverSessionSkills(
  options: RenderSkillsOptions,
): Promise<DiscoveredSessionSkill[]> {
  const { merged, extraDirs, builtinDirs } =
    await loadRawSessionSkills(options);
  const userDir = join(options.home, ".agents", "skills");
  return merged.map((entry) => {
    const filePath = entry.skill.filePath;
    const source: SessionSkillSource = isWithinDir(filePath, userDir)
      ? "user"
      : extraDirs.some((dir) => isWithinDir(filePath, dir)) ||
          builtinDirs.some((dir) => isWithinDir(filePath, dir))
        ? "plugin"
        : "project";
    return toDiscoveredSkill(entry, source);
  });
}

/**
 * Discovers skills purely from explicit installed-plugin and built-in directories without walking
 * a project cwd (for callers/tests whose `SessionMeta` omits `cwd`).
 */
export async function discoverSkillDirsOnly(options: {
  extraDirs?: readonly string[] | undefined;
  builtinDirs?: readonly string[] | undefined;
  warn?: ((message: string) => void) | undefined;
}): Promise<DiscoveredSessionSkill[]> {
  const { merged } = await loadPrimaryAndBuiltin(
    options.extraDirs ?? [],
    options.builtinDirs ?? [],
    options.warn,
  );
  return merged.map((entry) => toDiscoveredSkill(entry, "plugin"));
}

/**
 * The catalog block a model sees, or `""` when nothing loads.
 *
 * The block lists names, descriptions and *locations*: the model reads the file when a task
 * matches. That is progressive disclosure, and it is why the block stays small enough to sit in
 * the stable part of the prompt.
 */
export async function renderSkillsBlock(
  options: RenderSkillsOptions,
): Promise<string> {
  const [{ formatSkillsForSystemPrompt }, { merged }] = await Promise.all([
    import("@eta/harness"),
    loadRawSessionSkills(options),
  ]);
  return formatSkillsForSystemPrompt(merged.map((entry) => entry.skill));
}

/**
 * The same block for these directories alone: what a session on an external runtime is told about
 * a plugin's skills. The runtime finds its own; the file it reads is the one the block points at.
 */
export async function renderSkillDirs(
  dirs: readonly string[],
  warnOrOptions?: ((message: string) => void) | RenderSkillDirsOptions,
): Promise<string> {
  const warn =
    typeof warnOrOptions === "function" ? warnOrOptions : warnOrOptions?.warn;
  const builtinDirs =
    typeof warnOrOptions === "function" || warnOrOptions === undefined
      ? []
      : (warnOrOptions.builtinDirs ?? []);
  const [{ formatSkillsForSystemPrompt }, { merged }] = await Promise.all([
    import("@eta/harness"),
    loadPrimaryAndBuiltin(dirs, builtinDirs, warn),
  ]);
  return formatSkillsForSystemPrompt(merged.map((entry) => entry.skill));
}
