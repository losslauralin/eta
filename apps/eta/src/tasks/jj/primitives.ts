/**
 * Every `jj` call the product makes, as raw primitives over a machine's transport.
 *
 * The port of `paseo-task-plan/server/jj.ts`, adapted to eta's `SshTransport`: one shell script
 * per command, every argument quoted, so the primary host and a daemon machine run exactly the
 * same text. Guardrails, and they are load-bearing:
 *
 * - `jj` only. This module never shells out to a standalone `git`, even in a colocated
 *   repository, so a `.git` index or a detached HEAD is never the thing this code can break.
 * - No history-wide rewrites: no repository-wide history undo and no operation restore, and no
 *   user aliases. Every rewrite goes through `jj rebase` / `jj new` / `jj squash` with change ids
 *   computed here.
 * - Every mutation of one repository is serialized through `withRepoLock`, keyed by the
 *   canonical `.jj/repo` path, so two tasks (or two workspaces of one task) never race the
 *   repository into divergent commits.
 */
import type { SshTransport } from "@eta/ssh";
import { AsyncLocalStorage } from "node:async_hooks";
import { posix } from "node:path";
import { shellQuote } from "@eta/ssh";

/** Flags every invocation carries: no pager, no colour, no question a model cannot answer. */
const BASE_ARGS = ["--no-pager", "--color=never"];

/** Environment injected into every command: nothing may stop and wait for a human. */
const JJ_ENV =
  "GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never JJ_OP_HOSTNAME=eta-host";

const DEFAULT_TIMEOUT_MS = 25_000;

/** Separates the fields of one revision; a control character no description may contain. */
const FIELD_SEPARATOR = "\u001F";

const SEP = `"${FIELD_SEPARATOR}"`;
const REVISION_TEMPLATE = [
  "change_id",
  SEP,
  "commit_id",
  SEP,
  "empty",
  SEP,
  "conflict",
  SEP,
  "description.first_line()",
  SEP,
  'parents.map(|p| p.change_id()).join(" ")',
  '"\\n"',
].join(" ++ ");

/**
 * Newest non-empty change reachable from `@` that is not a `private:*` bookkeeping commit.
 *
 * A repository with no remote and no `main` bookmark has `trunk() == root()`, so a task based on
 * `trunk()` would start from an empty history. `ancestors(@) & ~empty()` alone would instead put
 * the task on top of a private bookkeeping commit, which is no place for a task to start from.
 */
const LOCAL_BASE_REVSET =
  "latest(ancestors(@) & ~empty() & ~description(glob:'private:*'), 1)";

/** One revision as jj reports it. */
export interface JjRevision {
  changeId: string;
  commitId: string;
  empty: boolean;
  conflict: boolean;
  description: string;
  parentChangeIds: string[];
}

/** `jj status`, in the few facts a workspace asks about. */
export interface JjStatus {
  /** `jj status` output, trimmed. */
  summary: string;
  /** The working copy holds unresolved conflicts. */
  hasConflict: boolean;
  /** The working copy holds no changes. */
  clean: boolean;
}

/** What a task's workspace produced, as of the moment it is settled. */
export interface JjTaskRevision {
  status: JjStatus;
  workingCopy: JjRevision | null;
  parent: JjRevision | null;
  /** Newest change reachable from `@` that holds work: the task's produced revision. */
  head: JjRevision | null;
  /** The changes the produced revision descends from. */
  headParentChangeIds: string[];
  /**
   * The worker left edits in `@` instead of sealing them with `jj commit`/`jj squash`. eta's own
   * files (`.eta/`) do not count: a `@` holding only those is a clean one.
   */
  uncommittedWorkingCopy: boolean;
  /** The paths `@` still has unresolved conflicts at (empty when there are none). */
  conflictFiles: string[];
  /**
   * The `.eta/` paths mixed into the task's sealed business changes (`baseChangeIds..head`, or
   * `head` when there is no recorded base). A change that holds only `.eta/` is eta's own memory,
   * not work, and is not reported here.
   */
  mixedEtaPaths: string[];
  /** The sealed business change ids those `.eta/` paths are mixed into. */
  mixedEtaChangeIds: string[];
}

/** Where a task workspace should start: a revset, or concrete change ids. */
export type EffectiveBase =
  | { kind: "revset"; revset: string }
  | { kind: "parents"; changeIds: string[] };

/** What went wrong in one `jj` invocation, with the command that produced it. */
class JjError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;
  readonly code: number;

  constructor(
    message: string,
    args: readonly string[],
    stderr: string,
    code: number,
  ) {
    super(message);
    this.name = "JjError";
    this.args = args;
    this.stderr = stderr;
    this.code = code;
  }
}

export interface RunJjOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Set to false to skip the automatic `workspace update-stale` retry. */
  retryStale?: boolean | undefined;
  /**
   * Read the commit graph without snapshotting a working copy. Every pure query in the project's
   * own checkout carries it: a snapshot there would write the user's unsaved edits into a commit
   * and move `default@` under them, which is not a query's business.
   */
  ignoreWorkingCopy?: boolean | undefined;
}

/**
 * A workspace that cannot be settled as it stands: its working copy is stale, a change it rests on
 * is divergent or gone, or its own changes do not come to one head. The message is what to tell the
 * executor; `problem` is for the caller to tell these from a plain `jj` failure.
 */
export type JjWorkspaceProblem =
  | "stale"
  | "divergent"
  | "missing-base"
  | "ambiguous-head";

export class JjWorkspaceError extends Error {
  readonly problem: JjWorkspaceProblem;

  constructor(problem: JjWorkspaceProblem, message: string) {
    super(message);
    this.name = "JjWorkspaceError";
    this.problem = problem;
  }
}

const looksLikeConflicts = (text: string): boolean =>
  /unresolved conflicts|There are unresolved conflicts/i.test(text);

const staleWorkingCopy = (text: string): boolean =>
  /working copy is stale/i.test(text);

function parseRevisionLine(line: string): JjRevision | null {
  const parts = line.split(FIELD_SEPARATOR);
  if (parts.length < 6) return null;
  const [
    changeId = "",
    commitId = "",
    empty = "",
    conflict = "",
    description = "",
    parents = "",
  ] = parts;
  if (changeId === "" || commitId === "") return null;
  return {
    changeId,
    commitId,
    empty: empty === "true",
    conflict: conflict === "true",
    description,
    parentChangeIds: parents === "" ? [] : parents.split(" ").filter(Boolean),
  };
}

/** The one shell script every invocation is: where to run, then the command with quoted arguments. */
function jjScript(cwd: string, args: readonly string[]): string {
  // `cd` is what picks the workspace: jj discovers the repository (and, in a repository with
  // several workspaces, this workspace) by walking up from the current directory. Passing
  // `--repository` instead would refuse a project that is a subdirectory of its repository.
  return [
    `cd ${shellQuote(cwd)} || exit 126`,
    [JJ_ENV, "jj", ...BASE_ARGS.map(shellQuote), ...args.map(shellQuote)].join(
      " ",
    ),
  ].join("\n");
}

/** One invocation, no retry, no swallowing: a non-zero exit is a `JjError`. */
async function invokeJj(
  transport: SshTransport,
  cwd: string,
  args: readonly string[],
  options: RunJjOptions,
): Promise<string> {
  // The flag is global, so it goes before the subcommand; the error keeps naming the command the
  // caller wrote, which is the one a human can repeat.
  const effective =
    options.ignoreWorkingCopy === true
      ? ["--ignore-working-copy", ...args]
      : args;
  const result = await transport.run(jjScript(cwd, effective), {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.timedOut === true) {
    throw new JjError(
      `jj ${args.join(" ")} timed out`,
      args,
      result.stderr.trim(),
      result.code,
    );
  }
  if (result.code !== 0) {
    const stderr = result.stderr.trim();
    throw new JjError(
      stderr ||
        result.stdout.trim() ||
        `jj ${args.join(" ")} failed (exit ${result.code})`,
      args,
      stderr,
      result.code,
    );
  }
  return result.stdout.trim();
}

/**
 * Runs `jj` in `cwd`.
 *
 * A stale working copy (another workspace rewrote a commit this one sits on) is repaired once with
 * `jj workspace update-stale` and the command retried: a task that is healthy must not fail
 * because a sibling task was faster.
 */
export async function runJj(
  transport: SshTransport,
  cwd: string,
  args: readonly string[],
  options: RunJjOptions = {},
): Promise<string> {
  try {
    return await invokeJj(transport, cwd, args, options);
  } catch (error) {
    const updating =
      error instanceof JjError &&
      error.args[0] === "workspace" &&
      error.args[1] === "update-stale";
    if (!(error instanceof JjError) || updating || options.retryStale === false)
      throw error;
    if (!staleWorkingCopy(`${error.message}\n${error.stderr}`)) throw error;
    await invokeJj(transport, cwd, ["workspace", "update-stale"], {
      ...options,
      retryStale: false,
    });
    return await invokeJj(transport, cwd, args, {
      ...options,
      retryStale: false,
    });
  }
}

const repoLocks = new Map<string, Promise<void>>();
/** Lock keys the current async call chain holds, so a nested call never waits on itself. */
const heldRepoLocks = new AsyncLocalStorage<ReadonlySet<string>>();

const resolvedPath = async (
  transport: SshTransport,
  path: string,
): Promise<string> => {
  const result = await transport.run(
    `cd ${shellQuote(path)} 2>/dev/null && pwd -P || printf '%s' ${shellQuote(path)}`,
    { timeoutMs: 15_000 },
  );
  return result.stdout.trim() || path;
};

/**
 * The canonical `.jj/repo` every workspace of one repository shares.
 *
 * In a secondary workspace `.jj/repo` is a one-line pointer file into the main workspace's
 * `.jj/repo`. Hashing the pointer file would give every workspace its own lock, which is exactly
 * the race the lock exists to prevent, so the pointer is resolved to the repository it names.
 */
async function sharedRepositoryPath(
  transport: SshTransport,
  repoRoot: string,
): Promise<string> {
  const script = [
    `p=$(cd ${shellQuote(repoRoot)} 2>/dev/null && pwd -P) || exit 1`,
    `while [ ! -d "$p/.jj" ]; do d=$(dirname "$p"); [ "$d" = "$p" ] && break; p="$d"; done`,
    `[ -d "$p/.jj" ] || exit 1`,
    `repo="$p/.jj/repo"`,
    `if [ -d "$repo" ]; then cd "$repo" && pwd -P`,
    `elif [ -f "$repo" ]; then`,
    `  target=$(cat "$repo")`,
    `  case "$target" in /*) ;; *) target="$p/.jj/$target" ;; esac`,
    `  cd "$target" 2>/dev/null && pwd -P || printf '%s' "$target"`,
    `else printf '%s' "$repo"`,
    `fi`,
  ].join("\n");
  const result = await transport.run(script, { timeoutMs: 15_000 });
  const found = result.stdout.trim();
  return found === "" ? repoRoot : found;
}

/**
 * Serializes the mutations of one repository.
 *
 * `lockKey` scopes the lock to a machine (the transport alone cannot tell two machines apart).
 * Re-entrant: when the current chain already holds the lock the callback runs directly, so a
 * locked primitive may be called from inside another.
 */
async function withRepoLock<T>(
  lockKey: string,
  transport: SshTransport,
  repoRoot: string,
  run: () => Promise<T>,
): Promise<T> {
  const key = `${lockKey}:${await sharedRepositoryPath(transport, repoRoot)}`;
  const held = heldRepoLocks.getStore();
  if (held?.has(key) === true) return run();
  const previous = repoLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const tail = previous.then(() => gate);
  repoLocks.set(key, tail);
  await previous;
  try {
    const next = new Set<string>(held ?? []);
    next.add(key);
    return await heldRepoLocks.run(next, run);
  } finally {
    release();
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  }
}

/** The repository root of `directory`, or null when it is not inside a `jj` repository. */
export async function findJjRoot(
  transport: SshTransport,
  directory: string,
  options: RunJjOptions = {},
): Promise<string | null> {
  try {
    const root = await runJj(
      transport,
      directory,
      ["root", "--ignore-working-copy"],
      options,
    );
    return root === "" ? null : root;
  } catch (error) {
    // `jj root` outside a repository exits non-zero; a machine that cannot run `jj` at all does
    // not get to call itself "not a repository".
    if (error instanceof JjError && error.code !== 127 && error.code !== 124)
      return null;
    throw error;
  }
}

export async function isJjRepository(
  transport: SshTransport,
  directory: string,
  options: RunJjOptions = {},
): Promise<boolean> {
  return (await findJjRoot(transport, directory, options)) !== null;
}

/**
 * Where `directory` sits inside its repository, as a POSIX relative path: the equivalent of
 * git's `--show-prefix`, for a project that is a subdirectory of a monorepo.
 */
export async function findJjPrefix(
  transport: SshTransport,
  directory: string,
  options: RunJjOptions = {},
): Promise<string> {
  const root = await findJjRoot(transport, directory, options);
  if (root === null) return "";
  const [rootPath, dirPath] = await Promise.all([
    resolvedPath(transport, root),
    resolvedPath(transport, directory),
  ]);
  const relative = posix.relative(rootPath, dirPath);
  return relative === "." ? "" : relative;
}

function parseRevisions(stdout: string): JjRevision[] {
  return stdout
    .split("\n")
    .map((line) => parseRevisionLine(line))
    .filter((revision): revision is JjRevision => revision !== null);
}

export async function readRevisions(
  transport: SshTransport,
  cwd: string,
  revset: string,
  options: RunJjOptions = {},
): Promise<JjRevision[]> {
  const stdout = await runJj(
    transport,
    cwd,
    ["log", "--no-graph", "-r", revset, "-T", REVISION_TEMPLATE],
    options,
  );
  return parseRevisions(stdout);
}

export async function readWorkingCopy(
  transport: SshTransport,
  cwd: string,
  options: RunJjOptions = {},
): Promise<JjRevision | null> {
  const [revision] = await readRevisions(transport, cwd, "@", options);
  return revision ?? null;
}

/** Separates the path list of one revision from the next one's, below it. */
const PATHS_SEPARATOR = "\u001E";

const CHANGED_PATHS_TEMPLATE = [
  "change_id",
  SEP,
  `diff.files().map(|f| f.path()).join("${PATHS_SEPARATOR}")`,
  '"\\n"',
].join(" ++ ");

/**
 * The paths each revision of `revset` changes, by change id, in one `jj log`.
 *
 * A revision's diff is what says whether it holds work: an empty one has none, and one that only
 * touches `.eta/` holds eta's own memory rather than the task's.
 */
export async function readChangedPaths(
  transport: SshTransport,
  cwd: string,
  revset: string,
  options: RunJjOptions = {},
): Promise<Map<string, string[]>> {
  const stdout = await runJj(
    transport,
    cwd,
    ["log", "--no-graph", "-r", revset, "-T", CHANGED_PATHS_TEMPLATE],
    options,
  );
  const paths = new Map<string, string[]>();
  for (const line of stdout.split("\n")) {
    const [changeId = "", list = ""] = line.split(FIELD_SEPARATOR);
    if (changeId === "") continue;
    paths.set(changeId, list === "" ? [] : list.split(PATHS_SEPARATOR));
  }
  return paths;
}

/** What a set of change ids came to: the one commit each names, and the ones that cannot be used. */
export interface JjChangeLookup {
  /** The commit each usable change id names. */
  found: Map<string, JjRevision>;
  /** Change ids more than one commit shares: `jj evolog` and a rebase decide which one wins. */
  divergent: string[];
  /** Change ids no commit carries any more (squashed, abandoned, or lost to a concurrent op). */
  missing: string[];
}

/**
 * Looks up change ids without failing on one that is gone, so a caller can decide: a `done`
 * dependency the baseline now carries may be gone, a live one may not.
 *
 * `change_id(...)` matches every commit of a change id, so a divergent one comes back as several;
 * `present(...)` makes a missing or malformed id an empty set instead of an error, because a
 * lookup is not a mutation and an abandoned dependency must not fail the read.
 */
export async function lookupChanges(
  transport: SshTransport,
  cwd: string,
  changeIds: readonly string[],
  options: RunJjOptions = {},
): Promise<JjChangeLookup> {
  const wanted = [...new Set(changeIds.map((id) => id.trim()))].filter(
    (id) => id !== "",
  );
  const found = new Map<string, JjRevision>();
  const divergent: string[] = [];
  const missing: string[] = [];
  if (wanted.length === 0) return { found, divergent, missing };
  // `change_id(...)` rather than the bare id: a divergent change id cannot be logged as a
  // revision at all ("Change ID is divergent"), and reading it is how divergence is found.
  const revisions = await readRevisions(
    transport,
    cwd,
    wanted.map((id) => `present(change_id(${JSON.stringify(id)}))`).join(" | "),
    options,
  );
  for (const id of wanted) {
    const matches = revisions.filter(
      (revision) =>
        revision.changeId === id || revision.changeId.startsWith(id),
    );
    if (matches.length === 0) missing.push(id);
    else if (matches.length > 1) divergent.push(id);
    else found.set(id, matches[0]!);
  }
  return { found, divergent, missing };
}

/** The one revision a revset names, or an error saying how many it named instead. */
export async function singleRevision(
  transport: SshTransport,
  cwd: string,
  revset: string,
  options: RunJjOptions = {},
): Promise<JjRevision> {
  const revisions = await readRevisions(transport, cwd, revset, options);
  if (revisions.length === 1) return revisions[0]!;
  throw new Error(
    revisions.length === 0
      ? `\`${revset}\` names no revision`
      : `\`${revset}\` names ${revisions.length} revisions, and one base is needed (name one commit, or use \`heads(...)\`)`,
  );
}

/** The heads of a set of revisions: what a task's `@` is placed on, without duplicate ancestry. */
export async function headsOf(
  transport: SshTransport,
  cwd: string,
  revisions: readonly string[],
  options: RunJjOptions = {},
): Promise<JjRevision[]> {
  if (revisions.length === 0)
    throw new Error("no revision to start a workspace from");
  const revset = `heads(${revisions.join(" | ")})`;
  const heads = await readRevisions(transport, cwd, revset, options);
  if (heads.length === 0)
    throw new Error(
      `\`${revset}\` is empty: nothing to start a workspace from`,
    );
  return heads;
}

/** The divergent commits among `revset`, by change id: one change id, several commits. */
async function readDivergentChanges(
  transport: SshTransport,
  cwd: string,
  revset = "::@",
  options: RunJjOptions = {},
): Promise<JjRevision[]> {
  return await readRevisions(
    transport,
    cwd,
    `divergent() & (${revset})`,
    options,
  );
}

/**
 * The paths `@` still has unresolved conflicts at. Runs in the task's own workspace, after a
 * snapshot, so it reads what is on disk.
 */
export async function readConflictFiles(
  transport: SshTransport,
  cwd: string,
  options: RunJjOptions = {},
): Promise<string[]> {
  const stdout = await runJj(
    transport,
    cwd,
    ["resolve", "--list"],
    options,
  ).catch((error: unknown) => {
    // No conflicts is `jj resolve`'s own failure ("No conflicts found at this revision").
    if (error instanceof JjError && /no conflicts/i.test(error.message))
      return "";
    throw error;
  });
  return stdout
    .split("\n")
    .map((line) => line.split(/\s{2,}/)[0]?.trim() ?? "")
    .filter((path) => path !== "");
}

export async function inspectStatus(
  transport: SshTransport,
  cwd: string,
  options: RunJjOptions = {},
): Promise<JjStatus> {
  const summary = await runJj(transport, cwd, ["status"], options);
  return {
    summary,
    hasConflict: looksLikeConflicts(summary),
    clean: /The working copy has no changes/i.test(summary),
  };
}

/**
 * The paths `@` changes, for the "not delivered yet" note. eta's own project memory
 * (`.eta/`, which the harness writes where the session works) is not the work.
 */
/**
 * Whether a path is the task's work. eta's own project memory (`.eta/`, which the harness writes
 * where the session works) is not: it rides along in the task's workspace and must never be what
 * the task is said to have produced.
 */
const isBusinessPath = (path: string): boolean =>
  !path.split("/").includes(".eta");

/** The `.eta/` paths each mixed business change carries, by change id. */
async function mixedEtaByChange(
  transport: SshTransport,
  cwd: string,
  changeIds: readonly string[],
  options: RunJjOptions,
): Promise<Map<string, string[]>> {
  const mixed = new Map<string, string[]>();
  if (changeIds.length === 0) return mixed;
  const paths = await readChangedPaths(
    transport,
    cwd,
    changeIds.join(" | "),
    options,
  );
  for (const changeId of changeIds) {
    const list = paths.get(changeId) ?? [];
    if (!list.some(isBusinessPath)) continue;
    const eta = list.filter((path) => !isBusinessPath(path)).sort();
    if (eta.length > 0) mixed.set(changeId, eta);
  }
  return mixed;
}

/**
 * The `.eta/` paths carried by sealed business changes among `changeIds`.
 *
 * A business change is one that changes at least one path that is not eta's own: one that holds
 * only `.eta/` is eta's memory, not the task's work, and is left out. A business change that also
 * touches `.eta/` is the mix this reports, with the concrete `.eta/` paths it carries.
 */
export async function findMixedEtaPaths(
  transport: SshTransport,
  cwd: string,
  changeIds: readonly string[],
  options: RunJjOptions = {},
): Promise<string[]> {
  const mixed = await mixedEtaByChange(transport, cwd, changeIds, options);
  return [...new Set([...mixed.values()].flat())].sort();
}

/**
 * The `.eta/` paths the task's sealed changes carry, bounded by `baseChangeIds` when they are
 * recorded and by `head` alone otherwise, with the change ids they are mixed into.
 */
async function mixedEtaPathsOf(
  transport: SshTransport,
  cwd: string,
  head: JjRevision,
  baseChangeIds: readonly string[],
  options: RunJjOptions,
): Promise<{ paths: string[]; changeIds: string[] }> {
  let changeIds: string[];
  if (baseChangeIds.length === 0) changeIds = [head.changeId];
  else {
    const candidates = await readRevisions(
      transport,
      cwd,
      `(${baseChangeIds.join(" | ")})..${head.changeId}`,
      options,
    );
    const ids = new Set(candidates.map((candidate) => candidate.changeId));
    // `head` is the produced change itself: include it even if a revset edge left it out.
    ids.add(head.changeId);
    changeIds = [...ids];
  }
  const mixed = await mixedEtaByChange(transport, cwd, changeIds, options);
  return {
    paths: [...new Set([...mixed.values()].flat())].sort(),
    changeIds: [...mixed.keys()].sort(),
  };
}

export async function listChangedFiles(
  transport: SshTransport,
  cwd: string,
  options: RunJjOptions = {},
): Promise<string[]> {
  const stdout = await runJj(
    transport,
    cwd,
    ["diff", "-r", "@", "--name-only"],
    options,
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .filter(isBusinessPath);
}

export async function hasGitRemote(
  transport: SshTransport,
  cwd: string,
  options: RunJjOptions = {},
): Promise<boolean> {
  const stdout = await runJj(
    transport,
    cwd,
    ["git", "remote", "list"],
    options,
  );
  return stdout !== "";
}

/**
 * How many mutable changes up to `tipChangeId` no remote bookmark contains: what the user cannot
 * see from outside this machine. A `private:*` bookkeeping commit is not deliverable work.
 */
export async function countUnpushedChanges(
  transport: SshTransport,
  cwd: string,
  tipChangeId: string,
  options: RunJjOptions = {},
): Promise<number> {
  const revset = `mutable() & ::${tipChangeId} & ~::remote_bookmarks() & ~description(glob:"private:*")`;
  const stdout = await runJj(
    transport,
    cwd,
    ["log", "--no-graph", "-r", revset, "-T", 'change_id ++ "\\n"'],
    options,
  );
  return stdout.split("\n").filter((line) => line.trim() !== "").length;
}

/**
 * Creates a `jj` workspace and returns the directory it was made at.
 *
 * `parents` are the revisions the new working copy is placed on: one, or several for a task that
 * depends on several changes at once (`-r <p1> -r <p2> ...` makes `@` their merge).
 */
export async function addWorkspace(
  transport: SshTransport,
  lockKey: string,
  repoRoot: string,
  directory: string,
  name: string,
  parents: readonly string[],
  options: RunJjOptions = {},
): Promise<string> {
  return withRepoLock(lockKey, transport, repoRoot, async () => {
    const created = await transport.run(
      `mkdir -p "$(dirname ${shellQuote(directory)})"`,
      {
        timeoutMs: 15_000,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    if (created.code !== 0) {
      throw new Error(created.stderr.trim() || `could not create ${directory}`);
    }
    await runJj(
      transport,
      repoRoot,
      [
        "workspace",
        "add",
        directory,
        "--name",
        name,
        ...parents.flatMap((parent) => ["-r", parent]),
      ],
      options,
    );
    return resolvedPath(transport, directory);
  });
}

/** Forgets a workspace by name; a workspace that is already forgotten is not an error. */
export async function forgetWorkspace(
  transport: SshTransport,
  lockKey: string,
  repoRoot: string,
  name: string,
  options: RunJjOptions = {},
): Promise<void> {
  // The main workspace is where the user works: forgetting it would take the project's own
  // checkout out of its repository, so the name is refused here rather than left to `jj`.
  if (name === "default")
    throw new Error(
      `refusing to forget the default workspace of ${repoRoot}: it is the project's own checkout`,
    );
  await withRepoLock(lockKey, transport, repoRoot, async () => {
    try {
      await runJj(transport, repoRoot, ["workspace", "forget", name], options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        /no workspace named|Workspace .* not found|doesn't exist/i.test(message)
      )
        return;
      throw error;
    }
  });
}

const AUTO_BASE_REVSETS = new Set(["trunk()", "auto", ""]);

const isRootRevision = (revision: JjRevision): boolean =>
  /^0+$/.test(revision.commitId) && /^z+$/.test(revision.changeId);

/**
 * The configured base revset, resolved to something a task workspace can start from.
 *
 * `trunk()` is the normal answer, but it is `root()` in a repository with no remote (or no
 * `main`/`master` there). Starting from `root()` would give every task a history with no code,
 * so the newest real change under `@` is used instead. With no non-empty change at all, `root()`
 * is the only honest answer left.
 */
export async function resolveEffectiveBase(
  transport: SshTransport,
  projectRoot: string,
  revset: string,
  options: RunJjOptions = {},
): Promise<EffectiveBase> {
  const requested = revset.trim();
  if (!AUTO_BASE_REVSETS.has(requested))
    return { kind: "revset", revset: requested };

  const [trunk] = await readRevisions(
    transport,
    projectRoot,
    "trunk()",
    options,
  ).catch((error: unknown) => {
    if (error instanceof JjError) return [] as JjRevision[];
    throw error;
  });
  if (trunk !== undefined && !isRootRevision(trunk))
    return { kind: "revset", revset: "trunk()" };

  const [head] = await readRevisions(
    transport,
    projectRoot,
    LOCAL_BASE_REVSET,
    options,
  );
  if (head !== undefined)
    return { kind: "parents", changeIds: [head.changeId] };

  return { kind: "revset", revset: "root()" };
}

/**
 * Moves a workspace's blank `@` onto the given parents: what a rerun does when its dependencies
 * have produced new changes since the workspace was made.
 */
export async function positionTrackWorkspace(
  transport: SshTransport,
  lockKey: string,
  workspaceDir: string,
  parents: readonly string[],
  options: RunJjOptions = {},
): Promise<void> {
  await withRepoLock(lockKey, transport, workspaceDir, async () => {
    await runJj(transport, workspaceDir, ["new", ...parents], options);
  });
}

/**
 * Drops the commits a revset names. Used only for a rerun's own orphaned work, and only after the
 * caller has seen that no live workspace is built on it: abandoning a change another task sits on
 * would leave that task stale for no reason.
 */
export async function abandonChanges(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  revset: string,
  options: RunJjOptions = {},
): Promise<void> {
  await withRepoLock(lockKey, transport, cwd, async () => {
    await runJj(transport, cwd, ["abandon", revset], options);
  });
}

/**
 * Drops a commit that held nothing but eta's own files and that nothing points to any more.
 *
 * eta writes its project memory where the session works, so `jj` snapshots `.eta/` into a working
 * copy commit of its own. `jj workspace forget` discards only a completely empty `@`, so that
 * snapshot would stay behind as a commit nothing has any use for. It goes only when the graph says
 * it is nobody's: still there and mutable, with no child, no bookmark and no other workspace's `@`
 * on it. Everything else is kept, because it is either work or something a task still sits on.
 *
 * `--ignore-working-copy` throughout: the commits it asks about are read without writing a
 * snapshot of whichever workspace the command runs in, and `abandon` only rewrites the commit it
 * names.
 */
export async function abandonUnreferencedCommit(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  commitId: string,
  options: RunJjOptions = {},
): Promise<boolean> {
  return await withRepoLock(lockKey, transport, cwd, async () => {
    const readOptions: RunJjOptions = { ...options, ignoreWorkingCopy: true };
    const matching = async (revset: string): Promise<string[]> =>
      (
        await runJj(
          transport,
          cwd,
          ["log", "--no-graph", "-r", revset, "-T", "commit_id"],
          readOptions,
        )
      )
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    // Naming the commit id makes jj answer for a hidden one too, so this says what the commit is
    // now, and an already abandoned commit simply falls out of the abandon below.
    if ((await matching(`${commitId} & mutable()`)).length === 0) return false;
    if ((await matching(`children(${commitId})`)).length > 0) return false;
    if (
      (await matching(`${commitId} & (bookmarks() | working_copies())`))
        .length > 0
    )
      return false;
    await runJj(transport, cwd, ["abandon", commitId], readOptions);
    return true;
  });
}

/** How far up `@`'s history the no-bases head search walks before giving up. */
const MAX_ANCESTOR_STEPS = 64;

/** The candidates that change at least one path that is not eta's own. */
async function businessAmong(
  transport: SshTransport,
  cwd: string,
  candidates: readonly JjRevision[],
  options: RunJjOptions,
): Promise<JjRevision[]> {
  if (candidates.length === 0) return [];
  const paths = await readChangedPaths(
    transport,
    cwd,
    candidates.map((candidate) => candidate.changeId).join(" | "),
    options,
  );
  return candidates.filter((candidate) =>
    (paths.get(candidate.changeId) ?? []).some(isBusinessPath),
  );
}

/** The newest change under `@` that holds real work, when no base was recorded to bound the walk. */
async function topBusinessChange(
  transport: SshTransport,
  cwd: string,
  options: RunJjOptions,
): Promise<JjRevision[]> {
  let frontier = await readRevisions(
    transport,
    cwd,
    "heads(::@ ~ empty())",
    options,
  );
  for (let step = 0; step < MAX_ANCESTOR_STEPS; step++) {
    if (frontier.length === 0) return [];
    const business = await businessAmong(transport, cwd, frontier, options);
    if (business.length > 0) return business;
    const parents = [
      ...new Set(frontier.flatMap((revision) => revision.parentChangeIds)),
    ];
    frontier =
      parents.length === 0
        ? []
        : await readRevisions(
            transport,
            cwd,
            parents.map((parent) => `present(${parent})`).join(" | "),
            options,
          );
  }
  return [];
}

/**
 * What a task's workspace produced: the heads of the non-empty changes after `bases`, leaving out
 * the ones that hold nothing but eta's own memory.
 *
 * Not `@-`: a worker that resolved a conflict and then layered the task's work on it produced two
 * changes, and `@` may be non-empty (unsealed) or hold only `.eta/`. The revset says it instead:
 * everything `@` descends from that the bases do not, minus the empty ones.
 */
async function businessHeads(
  transport: SshTransport,
  cwd: string,
  bases: readonly string[],
  options: RunJjOptions,
): Promise<JjRevision[]> {
  if (bases.length === 0)
    return await topBusinessChange(transport, cwd, options);
  const lookup = await lookupChanges(transport, cwd, bases, options);
  if (lookup.divergent.length > 0)
    throw new JjWorkspaceError(
      "divergent",
      `The workspace is based on ${lookup.divergent.join(", ")}, which is divergent: several commits share its change id. Run \`jj evolog\` and \`jj log -r 'divergent()'\`, decide which commit is the real one, and \`jj describe\`/\`jj rebase\` it into one before delivering. Do not run \`jj workspace update-stale\` on another task's workspace.`,
    );
  if (lookup.missing.length > 0)
    throw new JjWorkspaceError(
      "missing-base",
      `The workspace is based on ${lookup.missing.join(", ")}, which no commit carries any more: the upstream change was squashed or abandoned while this workspace was open. Check \`jj evolog\` for the base and \`jj op log\` for the rewrite, and rebase this workspace's work onto what the upstream produced now (\`jj rebase -s <this change> -d <new upstream>\`). Do not run \`jj workspace update-stale\` on another task's workspace.`,
    );
  const range = `(${bases.join(" | ")})::@ ~ (${bases.join(" | ")}) ~ empty()`;
  const candidates = await readRevisions(transport, cwd, range, options);
  const business = await businessAmong(transport, cwd, candidates, options);
  if (business.length === 0) return [];
  return await readRevisions(
    transport,
    cwd,
    `heads(${business.map((change) => change.changeId).join(" | ")})`,
    options,
  );
}

/**
 * Snapshots the workspace and reports the change a task produced.
 *
 * `baseChangeIds` is the boundary of the task's own work: everything from those changes up to `@`
 * is the task's, and what came before them is the project's. Settlement passes it from the recorded
 * state; a caller that has no state (a bare workspace) gets the newest real change under `@`.
 *
 * A stale working copy, a divergent change in the task's history and a base that is gone are
 * reported as `JjWorkspaceError`, never repaired here: repairing is what would silently move work
 * another task may be looking at.
 */
export async function captureTaskRevision(
  transport: SshTransport,
  workspaceDir: string,
  options: RunJjOptions & {
    baseChangeIds?: readonly string[] | undefined;
  } = {},
): Promise<JjTaskRevision> {
  // Every read here reports a stale working copy rather than repairing it: repairing is what a
  // call that means to change the workspace (a run starting) does, not one that looks at it.
  const readOptions: typeof options = { ...options, retryStale: false };
  const status = await inspectStatus(
    transport,
    workspaceDir,
    readOptions,
  ).catch((error: unknown) => {
    const message = error instanceof Error ? `${error.message}` : String(error);
    if (error instanceof JjError && staleWorkingCopy(message))
      throw new JjWorkspaceError(
        "stale",
        `The workspace ${workspaceDir} is stale: a change it sits on was rewritten after it was checked out. Look at \`jj evolog\` and \`jj st\` in it and decide what its base is now; \`jj workspace update-stale\` accepts the new commit, but check the result for divergence before you continue. Do not repair another task's workspace from here.`,
      );
    throw error;
  });

  const [current] = await readRevisions(
    transport,
    workspaceDir,
    "@",
    readOptions,
  );
  const [parent] = await readRevisions(
    transport,
    workspaceDir,
    "@-",
    readOptions,
  );
  const divergent = await readDivergentChanges(
    transport,
    workspaceDir,
    "::@",
    readOptions,
  );
  if (divergent.length > 0)
    throw new JjWorkspaceError(
      "divergent",
      `The workspace holds divergent history (${[...new Set(divergent.map((change) => change.changeId))].join(", ")} have several commits each). Run \`jj evolog\` and \`jj log -r 'divergent()'\`, pick the commit that is the real one, and \`jj describe\`/\`jj rebase\` it into one before delivering.`,
    );

  // A worker that follows the native flow (`jj commit` or `jj squash`) leaves `@` empty, so the
  // paths `@` changes are what say whether the edits were sealed. eta's own project memory is the
  // exception: the harness writes `.eta/` where the session works, jj snapshots it into `@`, and
  // a `@` holding nothing else is a clean one.
  const changed =
    current === undefined || current.empty
      ? []
      : await listChangedFiles(transport, workspaceDir, readOptions);
  const uncommittedWorkingCopy = changed.length > 0;
  const heads = await businessHeads(
    transport,
    workspaceDir,
    options.baseChangeIds ?? [],
    readOptions,
  );
  if (heads.length > 1)
    throw new JjWorkspaceError(
      "ambiguous-head",
      `The workspace's work comes to ${heads.length} heads (${heads.map((head) => head.changeId).join(", ")}) rather than one chain: a task downstream of it would only get one of them. Fold them into one change with \`jj squash -- ~.eta\` (or \`jj rebase\`) so \`@\` sits on a single result, then deliver.`,
    );
  const head = heads[0] ?? null;
  const hasConflict = status.hasConflict || current?.conflict === true;
  const mixedEta =
    head === null
      ? { paths: [], changeIds: [] }
      : await mixedEtaPathsOf(
          transport,
          workspaceDir,
          head,
          options.baseChangeIds ?? [],
          readOptions,
        );
  return {
    status,
    workingCopy: current ?? null,
    parent: parent ?? null,
    head,
    headParentChangeIds: head?.parentChangeIds ?? [],
    uncommittedWorkingCopy,
    conflictFiles: hasConflict
      ? await readConflictFiles(transport, workspaceDir, readOptions)
      : [],
    mixedEtaPaths: mixedEta.paths,
    mixedEtaChangeIds: mixedEta.changeIds,
  };
}

/** Refreshes a workspace whose upstream commits were rewritten. Says whether it did anything. */
export async function updateStaleWorkspace(
  transport: SshTransport,
  lockKey: string,
  workspaceDir: string,
  options: RunJjOptions = {},
): Promise<boolean> {
  return withRepoLock(lockKey, transport, workspaceDir, async () => {
    // The stale repair itself must not be retried: its own failure is the answer.
    const result = await transport.run(
      jjScript(workspaceDir, ["workspace", "update-stale"]),
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    if (result.code !== 0) {
      throw new JjError(
        result.stderr.trim() ||
          `jj workspace update-stale failed (exit ${result.code})`,
        ["workspace", "update-stale"],
        result.stderr.trim(),
        result.code,
      );
    }
    // "The working copy is not stale" is printed on stderr, with a zero exit.
    return !/is not stale|Nothing to do/i.test(
      `${result.stdout}\n${result.stderr}`,
    );
  });
}
