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
const BASE_ARGS = [
  "--no-pager",
  "--color=never",
  "--config=ui.interactive=false",
];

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

/** The description prefix that marks a megamerge as private bookkeeping, not a task's work. */
export const PRIVATE_MEGAMERGE_PREFIX = "private: megamerge";

/**
 * Newest non-empty change reachable from `@` that is not a private integration megamerge.
 *
 * A repository with no remote and no `main` bookmark has `trunk() == root()`, so a task based on
 * `trunk()` would start from an empty history. `ancestors(@) & ~empty()` alone would instead put
 * the task on top of an unedited megamerge, which is private bookkeeping and a merge no track
 * has any business descending from.
 */
export const LOCAL_BASE_REVSET =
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
}

/** Whether an integration workspace still is a clean merge, and what leaked above it. */
export interface IntegrationCleanliness {
  /** The megamerge itself is an unedited, conflict-free merge. */
  megamergeClean: boolean;
  hasConflict: boolean;
  dirty: boolean;
  parentChangeIds: string[];
  /** Non-empty descendants of `M`: an unfolded `@` or a stray commit `M -> C -> @(empty)`. */
  strayChangeIds: string[];
}

/** Where `positionIntegrationWorkspace` left the integration workspace. */
export interface IntegrationPositionResult {
  megamergeChangeId: string;
  parentChangeIds: string[];
  /** The megamerge was created by this call. */
  created: boolean;
}

/** Where a task workspace should start: a revset, or concrete change ids. */
export type EffectiveBase =
  | { kind: "revset"; revset: string }
  | { kind: "parents"; changeIds: string[] };

/** What went wrong in one `jj` invocation, with the command that produced it. */
export class JjError extends Error {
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
  const result = await transport.run(jjScript(cwd, args), {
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
export async function sharedRepositoryPath(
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
export async function withRepoLock<T>(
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
    .filter((file) => !file.split("/").includes(".eta"));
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
 * see from outside this machine. Private megamerges are bookkeeping, not deliverable work.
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

/** Creates a `jj` workspace and returns the directory it was made at. */
export async function addWorkspace(
  transport: SshTransport,
  lockKey: string,
  repoRoot: string,
  directory: string,
  name: string,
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
      ["workspace", "add", directory, "--name", name],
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

/** True when the change is the untouched, empty megamerge this code may abandon on its own. */
export function isAbandonableMegamerge(revision: JjRevision): boolean {
  return (
    revision.description.startsWith(PRIVATE_MEGAMERGE_PREFIX) &&
    revision.empty &&
    !revision.conflict
  );
}

/**
 * Drops a megamerge this code created, refusing anything else.
 *
 * Only an empty, conflict-free `private: megamerge` qualifies: abandoning a hand-edited
 * megamerge or an ordinary task commit would silently destroy work.
 */
export async function abandonPrivateMegamerge(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  changeId: string,
  options: RunJjOptions = {},
): Promise<boolean> {
  return withRepoLock(lockKey, transport, cwd, async () => {
    const [revision] = await readRevisions(
      transport,
      cwd,
      changeId,
      options,
    ).catch((error: unknown) => {
      if (error instanceof JjError) return [] as JjRevision[];
      throw error;
    });
    if (revision === undefined || !isAbandonableMegamerge(revision))
      return false;
    await runJj(transport, cwd, ["abandon", changeId], options);
    return true;
  });
}

/** Points a track workspace's blank `@` at the given base. */
export async function positionTrackWorkspace(
  transport: SshTransport,
  lockKey: string,
  workspaceDir: string,
  base: EffectiveBase,
  options: RunJjOptions = {},
): Promise<void> {
  await withRepoLock(lockKey, transport, workspaceDir, async () => {
    const parents = base.kind === "revset" ? [base.revset] : base.changeIds;
    await runJj(transport, workspaceDir, ["new", ...parents], options);
  });
}

const parentChangeIds = async (
  transport: SshTransport,
  cwd: string,
  changeId: string,
  options: RunJjOptions,
): Promise<string[]> =>
  (await readRevisions(transport, cwd, `parents(${changeId})`, options)).map(
    (entry) => entry.changeId,
  );

/**
 * Positions an integration workspace on its megamerge and leaves a blank `@` above it.
 *
 * With an existing megamerge the change is rebased with `--source` (`-s`), never `-r`: every
 * descendant of `M` — the blank `@` and anything a worker put above it — is carried along, so a
 * second task attaching a parent cannot leave a workspace pointing at an orphaned old `M`.
 */
export async function positionIntegrationWorkspace(
  transport: SshTransport,
  lockKey: string,
  workspaceDir: string,
  parents: readonly string[],
  label: string,
  existingMegamergeId: string | null,
  options: RunJjOptions = {},
): Promise<IntegrationPositionResult> {
  return withRepoLock(lockKey, transport, workspaceDir, async () => {
    if (existingMegamergeId !== null) {
      const current = await parentChangeIds(
        transport,
        workspaceDir,
        existingMegamergeId,
        options,
      );
      const added = parents.filter((parent) => !current.includes(parent));
      if (added.length > 0) {
        const destination = [...current, ...added].join(" | ");
        await runJj(
          transport,
          workspaceDir,
          [
            "rebase",
            "-s",
            existingMegamergeId,
            "-o",
            destination,
            "--simplify-parents",
          ],
          options,
        );
      }
      const [workingCopy] = await readRevisions(
        transport,
        workspaceDir,
        "@",
        options,
      );
      if (
        workingCopy === undefined ||
        !workingCopy.parentChangeIds.includes(existingMegamergeId)
      ) {
        await runJj(
          transport,
          workspaceDir,
          ["new", existingMegamergeId],
          options,
        );
      }
      const megamerge = (
        await readRevisions(
          transport,
          workspaceDir,
          existingMegamergeId,
          options,
        )
      )[0];
      return {
        megamergeChangeId: existingMegamergeId,
        parentChangeIds: megamerge?.parentChangeIds ?? current,
        created: false,
      };
    }

    if (parents.length === 0) {
      throw new Error(
        "An integration task needs at least one resolved prerequisite change.",
      );
    }
    await runJj(
      transport,
      workspaceDir,
      [
        "new",
        ...parents,
        "-m",
        `${PRIVATE_MEGAMERGE_PREFIX}: ${label}`.trimEnd(),
      ],
      options,
    );
    const [megamerge] = await readRevisions(
      transport,
      workspaceDir,
      "@",
      options,
    );
    if (megamerge === undefined)
      throw new Error("jj did not report the created megamerge change.");
    await runJj(transport, workspaceDir, ["new"], options);
    return {
      megamergeChangeId: megamerge.changeId,
      parentChangeIds: megamerge.parentChangeIds,
      created: true,
    };
  });
}

/**
 * Rebases an existing megamerge onto a new parent set, computed from change ids.
 *
 * `-s` again: the megamerge's descendants keep following it. Returns the parents it now has.
 */
export async function setMegamergeParents(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  megamergeChangeId: string,
  parents: readonly string[],
  options: RunJjOptions = {},
): Promise<string[]> {
  return withRepoLock(lockKey, transport, cwd, async () => {
    const unique = [
      ...new Set(parents.filter((parent) => parent !== megamergeChangeId)),
    ];
    const current = await parentChangeIds(
      transport,
      cwd,
      megamergeChangeId,
      options,
    );
    const same =
      unique.length === current.length &&
      unique.every((parent) => current.includes(parent));
    if (same) return current;
    if (unique.length === 0) {
      throw new Error("A megamerge change needs at least one parent.");
    }
    await runJj(
      transport,
      cwd,
      [
        "rebase",
        "-s",
        megamergeChangeId,
        "-o",
        unique.join(" | "),
        "--simplify-parents",
      ],
      options,
    );
    return unique;
  });
}

/** Adds parents to a megamerge without touching the tracks themselves. */
export async function attachToMegamerge(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  megamergeChangeId: string,
  taskChangeIds: readonly string[],
  options: RunJjOptions = {},
): Promise<string[]> {
  // Reading the current parents and writing the new set happen under one lock: two tasks that
  // settle at the same moment would otherwise each write a set computed before the other's
  // attach, and one of them would silently lose its parent.
  return withRepoLock(lockKey, transport, cwd, async () => {
    const current = await parentChangeIds(
      transport,
      cwd,
      megamergeChangeId,
      options,
    );
    return setMegamergeParents(
      transport,
      lockKey,
      cwd,
      megamergeChangeId,
      [...current, ...taskChangeIds],
      options,
    );
  });
}

/**
 * Drops the given tracks from a megamerge while the tracks themselves stay.
 *
 * Refuses the last parent: a megamerge with none is a change with no content, which cannot be
 * represented as a merge.
 */
export async function detachFromMegamerge(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  megamergeChangeId: string,
  taskChangeIds: readonly string[],
  options: RunJjOptions = {},
): Promise<string[]> {
  return withRepoLock(lockKey, transport, cwd, async () => {
    const current = await parentChangeIds(
      transport,
      cwd,
      megamergeChangeId,
      options,
    );
    const remaining = current.filter(
      (parent) => !taskChangeIds.includes(parent),
    );
    if (remaining.length === 0) {
      throw new Error("Detaching would leave the megamerge without a parent.");
    }
    return setMegamergeParents(
      transport,
      lockKey,
      cwd,
      megamergeChangeId,
      remaining,
      options,
    );
  });
}

/**
 * Fetches (when there is a remote) and rebases every mutable root onto `trunk()`.
 *
 * The one place a project-wide rewrite happens, and it is deliberately blunt: `-s roots(...)`
 * with `--simplify-parents` moves each stack as a unit instead of replaying commits one by one,
 * which is what keeps megamerge parents recognized after the move.
 */
export async function restackProject(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  options: RunJjOptions = {},
): Promise<{ fetched: boolean; rebased: boolean }> {
  return withRepoLock(lockKey, transport, cwd, async () => {
    const fetched = await hasGitRemote(transport, cwd, options);
    if (fetched) await runJj(transport, cwd, ["git", "fetch"], options);
    const roots = await readRevisions(
      transport,
      cwd,
      "roots(trunk()..) & mutable()",
      options,
    );
    if (roots.length === 0) return { fetched, rebased: false };
    await runJj(
      transport,
      cwd,
      [
        "rebase",
        "-s",
        "roots(trunk()..) & mutable()",
        "-o",
        "trunk()",
        "--simplify-parents",
      ],
      options,
    );
    return { fetched, rebased: true };
  });
}

/** Snapshots the workspace and reports the change a task produced. */
export async function captureTaskRevision(
  transport: SshTransport,
  workspaceDir: string,
  options: RunJjOptions = {},
): Promise<JjTaskRevision> {
  const status = await inspectStatus(transport, workspaceDir, options);
  const [current] = await readRevisions(transport, workspaceDir, "@", options);
  const [parent] = await readRevisions(transport, workspaceDir, "@-", options);
  // A worker that follows the native flow (`jj commit` or `jj squash`) leaves `@` empty, so the
  // paths `@` changes are what say whether the edits were sealed. eta's own project memory is the
  // exception: the harness writes `.eta/` where the session works, jj snapshots it into `@`, and
  // `listChangedFiles` leaves it out because it is not the work — a `@` holding nothing else is a
  // clean one, and treating it as the task's head would attach memory files to the megamerge.
  const changed =
    current === undefined || current.empty
      ? []
      : await listChangedFiles(transport, workspaceDir, options);
  const uncommittedWorkingCopy = changed.length > 0;
  let head: JjRevision | null = null;
  if (uncommittedWorkingCopy) head = current ?? null;
  else if (parent !== undefined && !parent.empty) head = parent;
  else {
    // `@` itself may be non-empty with nothing but `.eta/` in it, so the fallback starts below it.
    const [latest] = await readRevisions(
      transport,
      workspaceDir,
      "latest(ancestors(@-) & ~empty(), 1)",
      options,
    );
    head = latest ?? null;
  }
  return {
    status,
    workingCopy: current ?? null,
    parent: parent ?? null,
    head,
    headParentChangeIds: head?.parentChangeIds ?? [],
    uncommittedWorkingCopy,
  };
}

/**
 * For an integration workspace: is the megamerge still a clean merge, and what leaked above it?
 *
 * A clean merge keeps its own diff empty — every byte comes from its parents. Every non-empty
 * descendant of `M` is stray: a megamerge may only borrow content from its parents. The
 * descendant revset is what catches `M -> C -> @(empty)`, where a worker committed above the
 * megamerge and both `M` and `@` still look empty.
 */
export async function checkIntegrationCleanliness(
  transport: SshTransport,
  workspaceDir: string,
  megamergeChangeId: string,
  options: RunJjOptions = {},
): Promise<IntegrationCleanliness> {
  const [megamerge] = await readRevisions(
    transport,
    workspaceDir,
    megamergeChangeId,
    options,
  );
  const [workingCopy] = await readRevisions(
    transport,
    workspaceDir,
    "@",
    options,
  );
  const strayRevisions = await readRevisions(
    transport,
    workspaceDir,
    `${megamergeChangeId}+:: ~ empty()`,
    options,
  );
  const strayChangeIds = strayRevisions.map((revision) => revision.changeId);
  const megamergeClean =
    megamerge !== undefined && megamerge.empty && !megamerge.conflict;
  return {
    megamergeClean,
    hasConflict:
      megamerge?.conflict === true ||
      workingCopy?.conflict === true ||
      strayRevisions.some((revision) => revision.conflict),
    // A missing megamerge (deleted or never created) is dirty too: there is nothing to review.
    dirty: !megamergeClean || strayChangeIds.length > 0,
    parentChangeIds: megamerge?.parentChangeIds ?? [],
    strayChangeIds,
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

/** Changes the description of one change, by change id. */
export async function describeChange(
  transport: SshTransport,
  lockKey: string,
  cwd: string,
  changeId: string,
  message: string,
  options: RunJjOptions = {},
): Promise<void> {
  await withRepoLock(lockKey, transport, cwd, async () => {
    await runJj(transport, cwd, ["describe", changeId, "-m", message], options);
  });
}

/** Whether any change in the repository is divergent (one change id, several commits). */
export async function hasDivergentChanges(
  transport: SshTransport,
  cwd: string,
  options: RunJjOptions = {},
): Promise<boolean> {
  const stdout = await runJj(
    transport,
    cwd,
    ["log", "--no-graph", "-r", "divergent()", "-T", 'change_id ++ "\\n"'],
    options,
  );
  return stdout.trim() !== "";
}

/** The parents of a megamerge, as change ids. */
export async function megamergeParents(
  transport: SshTransport,
  cwd: string,
  megamergeChangeId: string,
  options: RunJjOptions = {},
): Promise<string[]> {
  return parentChangeIds(transport, cwd, megamergeChangeId, options);
}
