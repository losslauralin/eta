import type { BoardTaskStatus } from "@eta/client-contracts";
/**
 * A task's `jj` workspace, from the moment it is made to the moment it is taken away.
 *
 * One kind of task lives here: a task's work, on a `jj` workspace of its own
 * (`eta-task-<number>`), starting from a base change. The worker seals its work with `jj commit`
 * (first run) or `jj squash` (rework) and leaves `@` empty.
 *
 * This module orchestrates; the `jj` calls themselves are in `./primitives.ts` and the words the
 * executor is told are in `./prompts.ts`. Nothing here is wired into the runner yet: the seam is
 * a later, upstream-file change.
 */
import type { SshTransport } from "@eta/ssh";
import type { JjRevision, JjTaskRevision } from "./primitives";
import type { JjUndelivered } from "./prompts";
import type { JjProjectConfig, JjStore, JjTaskState } from "./store";
import { shellQuote } from "@eta/ssh";
import {
  abandonChanges,
  abandonUnreferencedCommit,
  addWorkspace,
  captureTaskRevision,
  countUnpushedChanges,
  findJjPrefix,
  findJjRoot,
  forgetWorkspace,
  hasGitRemote,
  headsOf,
  isJjRepository,
  listChangedFiles,
  lookupChanges,
  positionTrackWorkspace,
  readConflictFiles,
  readRevisions,
  readWorkingCopy,
  resolveEffectiveBase,
  singleRevision,
  updateStaleWorkspace,
} from "./primitives";
import {
  jjConflictRefusal,
  jjEtaMixedRefusal,
  jjHeadDriftRefusal,
  jjRefreshedDownstreamNote,
  jjStaleDownstreamNote,
  jjUndeliveredNote,
  jjUncommittedRefusal,
} from "./prompts";

const SETUP_TIMEOUT_MS = 300_000;
const WORKSPACE_ROOT_DIRNAME = "worktrees";

/** The hard reasons a settled workspace is refused at `finish_task`. */
export type JjRefusalKind =
  | "conflict"
  | "uncommitted"
  | "eta-mixed"
  | "head-drift";

/**
 * A workspace that cannot be delivered as it stands, raised before settlement writes anything.
 *
 * The message is the executor's instructions: what is wrong and what to run to fix it. The task's
 * record, status and downstream tasks are left exactly as they were.
 */
export class JjSettlementRefused extends Error {
  readonly kind: JjRefusalKind;

  constructor(kind: JjRefusalKind, message: string) {
    super(message);
    this.name = "JjSettlementRefused";
    this.kind = kind;
  }
}

/**
 * Whether a settle moved the task's head to a new change id after an earlier one was recorded.
 *
 * A first delivery records no head yet (`recorded === null`): the first code a research task
 * produces on rework, or the first head a merge that resolved its conflict and then layered work
 * produces, is that first head rather than drift. Once a head is on record a rework must fold into
 * it (`jj squash` keeps the change id); a different change id means a second change was committed
 * on top of the delivered one.
 */
export function headChangeIdDrift(
  recorded: string | null,
  current: string | null | undefined,
): { previous: string; next: string } | undefined {
  if (recorded === null) return undefined;
  if (current === null || current === undefined) return undefined;
  if (recorded === current) return undefined;
  return { previous: recorded, next: current };
}

/** A task workspace as the caller of `prepareJjWorkspace` receives it. */
export interface PreparedJjWorkspace {
  /** The workspace's root on the machine. */
  path: string;
  /** Where the session works: the workspace root, or the project's subdirectory inside it. */
  cwd: string;
  /** What the task's work is called in prompts; null for a task working in place. */
  branch: string | null;
  /** The changes the workspace was based on, after positioning. */
  baseChangeIds: string[];
  /** The commit ids those changes had when the workspace was made. */
  baseCommitIds: string[];
  /** The paths `@` has unresolved conflicts at, to tell the first run before it writes anything. */
  conflictFiles: string[];
  state: JjTaskState;
}

/** A task this one waits for, as the parents of its workspace are worked out. */
export interface JjTaskDependency {
  taskId: string;
  number: number;
  /** Its status: a `done` one may carry its code in the baseline instead of in its own change. */
  status: BoardTaskStatus;
}

export interface PrepareJjWorkspaceInput {
  /** Whose machine the workspace is on: scopes the repository lock. */
  machineId: string;
  projectId: string;
  /** The project's directory on that machine; may be a subdirectory of the repository. */
  projectPath: string;
  /** The machine's eta data directory, an absolute path: workspaces live under it. */
  root: string;
  task: { id: string; number: number; title: string };
  /**
   * The suggested remote bookmark name for a push or PR; local work is an anonymous jj workspace
   * (no local bookmark is created). Absent falls back to `eta/task-<N>`.
   */
  branch?: string | undefined;
  /** The base the task named: `#N`, `eta/task-<N>`, a revset, or null. */
  base?: string | null | undefined;
  /** The tasks it depends on in its own project; their changes are its workspace's parents. */
  dependencies?: readonly JjTaskDependency[] | undefined;
  /** A rerun starts over: the workspace is cut from the latest parents and its old work dropped. */
  isRerun?: boolean | undefined;
  /** Absent means the workspace is made but nothing is remembered about it. */
  jjStore?: JjStore | undefined;
  /** The project's config, when the caller already read it (else it is read from the store). */
  projectConfig?: JjProjectConfig | undefined;
  signal?: AbortSignal | undefined;
}

/** A task that waits for the settled task: its workspace goes stale when this one's head moves. */
export interface JjDownstreamWorkspace {
  taskId: string;
  /** Its number, for the words the note uses. */
  taskNumber?: number | undefined;
  workspacePath: string;
  /**
   * Its status. An `in_progress` downstream is being worked on right now: its working copy is not
   * repaired from here, because whoever is in it is the only one who can decide what its base is now.
   */
  status?: BoardTaskStatus | undefined;
}

/** What a settle left on a downstream task: news for its timeline, not a wake. */
export interface JjDownstreamNews {
  taskId: string;
  /** Its number, for words a user reads. */
  taskNumber?: number | undefined;
  status: BoardTaskStatus;
  /** The words to leave on the downstream task, without waking its executor mid-run. */
  note: string;
}

export interface JjSettleInput {
  transport: SshTransport;
  jjStore: JjStore;
  taskId: string;
  /** The tasks that descend from this one, for the downstream refresh. */
  downstream?: readonly JjDownstreamWorkspace[] | undefined;
  /** Told about each downstream this settle did not touch (a `wake: false` note). */
  notifyDownstream?:
    | ((news: JjDownstreamNews) => void | Promise<void>)
    | undefined;
  /** The project's config, when the caller already read it (else it is read from the store). */
  projectConfig?: JjProjectConfig | undefined;
  signal?: AbortSignal | undefined;
}

export interface JjSettleResult {
  state: JjTaskState;
  revision: JjTaskRevision;
  /** The downstream workspaces refreshed because this task's head moved. */
  refreshed: string[];
  /** The downstream tasks left alone because their executor is running in them. */
  stale: JjDownstreamNews[];
  /** The soft note for `finish_task`, when there is work the user cannot see. */
  note?: string | undefined;
}

export interface RemoveJjWorkspaceInput {
  machineId: string;
  /** The project's directory on the machine: the repository lives at or above it. */
  projectPath: string;
  workspacePath: string;
  workspaceName: string;
  /** The changes the workspace was made on, when its task's record still has them. */
  baseChangeIds?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
}

const workspacePathOf = (
  root: string,
  projectId: string,
  number: number,
): string =>
  `${root.replace(/\/+$/, "")}/${WORKSPACE_ROOT_DIRNAME}/${projectId}/task-${number}`;

const trackBasePattern = /^(?:#|eta\/task-)(\d+)$/;

const directoryExists = async (
  transport: SshTransport,
  path: string,
): Promise<boolean> => {
  const result = await transport.run(
    `[ -d ${shellQuote(path)} ] && echo yes || echo no`,
    {
      timeoutMs: 15_000,
    },
  );
  return result.stdout.trim() === "yes";
};

async function runSetupCommand(
  transport: SshTransport,
  projectRoot: string,
  workspacePath: string,
  command: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const script = [
    `cd ${shellQuote(workspacePath)} || exit 126`,
    `ETA_PROJECT_ROOT=${shellQuote(projectRoot)}`,
    `ETA_WORKSPACE_DIR=${shellQuote(workspacePath)}`,
    "export ETA_PROJECT_ROOT ETA_WORKSPACE_DIR",
    command,
  ].join("\n");
  const result = await transport.run(script, {
    timeoutMs: SETUP_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  if (result.code !== 0) {
    throw new Error(
      `the project's jj setup command failed in ${workspacePath} (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
}

/**
 * The changes a task's workspace is placed on, and the commit ids they have right now.
 *
 * Several parents for a mixed dependency: the code-producing dependencies that still exist, plus
 * the project's baseline when one of them is `done` (its code may be there and not in its change
 * any more). `heads(...)` dedupes a diamond or a chain into the one or two changes `@` needs.
 */
export interface JjTaskParents {
  /** What `@` is placed on: change ids, already through `heads(...)`. */
  parents: string[];
  /** The same, as the boundary of the task's own work. */
  baseChangeIds: string[];
  /** Their commit ids now, the fingerprint a later upstream rewrite moves. */
  baseCommitIds: string[];
}

const packed = (revisions: readonly JjRevision[]): JjTaskParents => ({
  parents: revisions.map((revision) => revision.changeId),
  baseChangeIds: revisions.map((revision) => revision.changeId),
  baseCommitIds: revisions.map((revision) => revision.commitId),
});

const DEFAULT_BASE = "trunk()";

/**
 * Drops the work a rerun just moved off when no other task sits on it.
 *
 * `jj new <parents>` leaves the old head as a sibling: nothing descends from it, but it still holds
 * commits the user can no longer see from the workspace. The check is the store's: any other task
 * record whose base or head is in that range keeps it, because abandoning it would leave that task
 * stale with nothing to sit on.
 */
async function abandonOrphanedWork(
  transport: SshTransport,
  lockKey: string,
  workspacePath: string,
  previous: JjTaskState | undefined,
  store: JjStore | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const head = previous?.headChangeId ?? null;
  const bases = previous?.baseChangeIds ?? [];
  if (head === null || bases.length === 0) return;
  const present = bases.map((base) => `present(${base})`).join(" | ");
  const orphan = `(${present})..present(${head})`;
  const changes = await readRevisions(transport, workspacePath, orphan, {
    ...(signal === undefined ? {} : { signal }),
  });
  if (changes.length === 0) return;
  const dropping = new Set(changes.map((change) => change.changeId));
  const inUse =
    store !== undefined && previous !== undefined
      ? store
          .tasksOnProject(previous.projectId)
          .some(
            (other) =>
              other.taskId !== previous.taskId &&
              (other.baseChangeIds.some((id) => dropping.has(id)) ||
                (other.headChangeId !== null &&
                  dropping.has(other.headChangeId))),
          )
      : false;
  if (inUse) return;
  await abandonChanges(transport, lockKey, workspacePath, orphan, {
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * The parents a task's workspace starts from, by the rules of its dependencies.
 *
 * - A task that names a `base` is the escape hatch: it waits for its dependencies, but its code
 *   starts from exactly that one revision.
 * - Otherwise every dependency that produced code takes part, `in_review` or `done`. A dependency
 *   with no produced change (research, a suggestion, a `local` task) takes no part and does not
 *   pull the baseline in either.
 * - When a code dependency is `done`, the project's baseline joins the parents: its code may have
 *   been squashed into the baseline and its own change may be gone.
 * - No code dependency at all: the baseline alone.
 *
 * A missing live dependency or a divergent change is an error, never a silent skip: a task that
 * quietly starts without the code it was told it depends on is worse than one that refuses.
 */
export async function resolveTaskParents(
  transport: SshTransport,
  input: {
    projectPath: string;
    projectId?: string | undefined;
    projectConfig?: JjProjectConfig | undefined;
    base?: string | null | undefined;
    dependencies?: readonly JjTaskDependency[] | undefined;
    jjStore?: JjStore | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<JjTaskParents> {
  const options = {
    ignoreWorkingCopy: true,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  };
  const store = input.jjStore;
  const requested = input.base?.trim() ?? "";

  if (requested !== "" && requested !== "auto") {
    const taskBase = trackBasePattern.exec(requested);
    let revset = requested;
    if (taskBase !== null) {
      if (store === undefined)
        throw new Error(
          "a task based on another task needs the jj store to resolve its change",
        );
      const dependency = store.getTaskByNumber(
        input.projectId ?? "",
        Number(taskBase[1]),
      );
      if (
        dependency?.headChangeId === null ||
        dependency?.headChangeId === undefined
      ) {
        throw new Error(
          `task #${taskBase[1]} has no produced change to base this task on`,
        );
      }
      revset = dependency.headChangeId;
    }
    try {
      return packed([
        await singleRevision(transport, input.projectPath, revset, options),
      ]);
    } catch (error) {
      throw new Error(
        `the task's base \`${requested}\` cannot be used: ${(error as Error).message}`,
      );
    }
  }

  const defaultBase = input.projectConfig?.defaultBaseRevset ?? DEFAULT_BASE;
  const baselineOf = async (): Promise<JjRevision[]> => {
    const effective = await resolveEffectiveBase(
      transport,
      input.projectPath,
      defaultBase,
      options,
    );
    if (effective.kind === "revset") {
      try {
        return [
          await singleRevision(
            transport,
            input.projectPath,
            effective.revset,
            options,
          ),
        ];
      } catch (error) {
        throw new Error(
          `the project's default base \`${effective.revset}\` cannot be used: ${(error as Error).message}`,
        );
      }
    }
    const lookup = await lookupChanges(
      transport,
      input.projectPath,
      effective.changeIds,
      options,
    );
    return effective.changeIds.flatMap((changeId) => {
      const revision = lookup.found.get(changeId);
      return revision === undefined ? [] : [revision];
    });
  };

  const code = (input.dependencies ?? []).flatMap((dependency) => {
    const headChangeId =
      store?.getTask(dependency.taskId)?.headChangeId ?? null;
    return headChangeId === null ? [] : [{ dependency, headChangeId }];
  });
  const hasDoneCode = code.some(
    ({ dependency }) => dependency.status === "done",
  );
  if (code.length === 0) return packed(await baselineOf());

  const lookup = await lookupChanges(
    transport,
    input.projectPath,
    code.map(({ headChangeId }) => headChangeId),
    options,
  );
  if (lookup.divergent.length > 0)
    throw new Error(
      `the dependency ${lookup.divergent.length === 1 ? "change" : "changes"} ${lookup.divergent.join(", ")} ${lookup.divergent.length === 1 ? "is" : "are"} divergent: several commits share its change id. Check \`jj evolog\` and \`jj log -r 'divergent()'\` and settle which commit is the real one before a task is built on it`,
    );
  // The heads are computed over commit ids, not change ids: a change id cannot be resolved while
  // it is divergent, and a commit id always names exactly one commit.
  const rawParents: JjRevision[] = [];
  const missing: string[] = [];
  for (const { dependency, headChangeId } of code) {
    const revision = lookup.found.get(headChangeId);
    if (revision !== undefined) rawParents.push(revision);
    else if (dependency.status !== "done")
      missing.push(
        `#${dependency.number} [${dependency.status}] (${headChangeId})`,
      );
    // A `done` dependency whose change is gone: the baseline below carries its code.
  }
  if (missing.length > 0)
    throw new Error(
      `this task depends on ${missing.join(", ")}, and no commit carries ${missing.length === 1 ? "its change" : "their changes"} any more. The upstream was squashed or abandoned after it reported. Read \`jj evolog\` on it, and base this task on the baseline or on the change it produced now`,
    );

  if (hasDoneCode) rawParents.push(...(await baselineOf()));
  if (rawParents.length === 0) return packed(await baselineOf());
  return packed(
    await headsOf(
      transport,
      input.projectPath,
      rawParents.map((revision) => revision.commitId),
      options,
    ),
  );
}

/**
 * Makes a task's `jj` workspace, or finds the one an earlier run made.
 *
 * The parents are decided here (`resolveTaskParents`): a task based on another task's change starts
 * from that change, a task that named no base starts from the project's default (or, in a
 * repository with no `main`, from its newest real change), and a task that depends on several
 * tasks starts from the merge of what they produced.
 */
export async function prepareJjWorkspace(
  transport: SshTransport,
  input: PrepareJjWorkspaceInput,
): Promise<PreparedJjWorkspace> {
  if (
    !(await isJjRepository(transport, input.projectPath, {
      signal: input.signal,
    }))
  ) {
    throw new Error(
      `${input.projectPath} is not a jj repository, so its tasks can only run in local mode`,
    );
  }
  const repoRoot = await findJjRoot(transport, input.projectPath, {
    signal: input.signal,
  });
  if (repoRoot === null) {
    throw new Error(`${input.projectPath} has no jj repository root`);
  }

  const store = input.jjStore;
  const projectConfig =
    input.projectConfig ??
    store?.getProjectConfig(input.projectId, input.projectPath) ??
    undefined;
  const base = input.base?.trim() ?? "";
  const recorded = store?.getTask(input.task.id);

  const lockKey = input.machineId;
  const workspaceName = `eta-task-${input.task.number}`;
  const workspacePath = workspacePathOf(
    input.root,
    input.projectId,
    input.task.number,
  );
  const prefix = await findJjPrefix(transport, input.projectPath, {
    signal: input.signal,
  });
  const cwd = prefix === "" ? workspacePath : `${workspacePath}/${prefix}`;

  const exists = await directoryExists(transport, workspacePath);
  const rerun = input.isRerun === true && exists;
  const planned =
    !exists || rerun
      ? await resolveTaskParents(transport, {
          projectPath: input.projectPath,
          projectId: input.projectId,
          projectConfig,
          base,
          dependencies: input.dependencies,
          jjStore: store,
          signal: input.signal,
        })
      : null;

  if (!exists) {
    await addWorkspace(
      transport,
      lockKey,
      repoRoot,
      workspacePath,
      workspaceName,
      planned?.parents ?? [],
      {
        signal: input.signal,
      },
    );
  } else if (rerun) {
    // A rerun starts over from the parents the dependencies have now, and drops the work the last
    // attempt left behind when no other workspace still sits on it.
    await positionTrackWorkspace(
      transport,
      lockKey,
      workspacePath,
      planned?.parents ?? [],
      {
        signal: input.signal,
      },
    );
    await abandonOrphanedWork(
      transport,
      lockKey,
      workspacePath,
      recorded,
      store,
      input.signal,
    );
  } else {
    // A sibling task rewrote a change this workspace sits on: the working copy is stale, and every
    // command below would fail on it. This is the task's own workspace, so repairing it here is
    // the task refreshing itself, not one task reaching into another.
    await updateStaleWorkspace(transport, lockKey, workspacePath, {
      signal: input.signal,
    });
  }

  // The semantic branch is only the suggested bookmark name for a remote push: the workspace
  // itself is anonymous and no local bookmark is created.
  const label = input.branch?.trim() || `eta/task-${input.task.number}`;

  // The setup command runs after positioning, never before: a fresh jj workspace starts on an
  // empty tree, so a dependency symlink created there is not covered by the project's
  // `.gitignore` yet and jj would snapshot it into the task's change.
  const setupCommand = projectConfig?.setupCommand ?? null;
  if (!exists && setupCommand !== null && setupCommand.trim() !== "") {
    await runSetupCommand(
      transport,
      repoRoot,
      workspacePath,
      setupCommand,
      input.signal,
    );
  }

  const workingCopy = await readWorkingCopy(transport, workspacePath, {
    signal: input.signal,
  });
  // The boundary of the task's work is where the workspace was made, not where `@` sits now: after
  // `jj commit`, `@`'s parent is the task's own change, and reading it there would move the
  // boundary with every commit.
  const baseChangeIds =
    planned?.baseChangeIds ??
    recorded?.baseChangeIds ??
    workingCopy?.parentChangeIds ??
    [];
  const baseCommitIds = planned?.baseCommitIds ?? recorded?.baseCommitIds ?? [];

  const stateInput = {
    taskId: input.task.id,
    projectId: input.projectId,
    machineId: input.machineId,
    taskNumber: input.task.number,
    workspaceName,
    workspacePath,
    baseChangeIds,
    baseCommitIds,
    headChangeId: recorded?.headChangeId ?? null,
    headCommitId: recorded?.headCommitId ?? null,
    // A merge of several parents can be conflicted before the executor writes anything.
    hasConflict: workingCopy?.conflict === true,
  };
  const state =
    store === undefined
      ? ({
          ...stateInput,
          uncommittedWorkingCopy: false,
          updatedAt: Date.now(),
        } satisfies JjTaskState)
      : store.upsertTask(stateInput);

  return {
    path: workspacePath,
    cwd,
    branch: label,
    baseChangeIds,
    baseCommitIds,
    conflictFiles:
      workingCopy?.conflict === true
        ? await readConflictFiles(transport, workspacePath, {
            signal: input.signal,
          })
        : [],
    state,
  };
}

const undeliveredOf = async (
  transport: SshTransport,
  workspacePath: string,
  revision: JjTaskRevision,
  config: JjProjectConfig | undefined,
  signal: AbortSignal | undefined,
): Promise<JjUndelivered> => {
  const changed = revision.uncommittedWorkingCopy
    ? await listChangedFiles(transport, workspacePath, { signal })
    : [];
  const remoteFacts =
    config?.requireRemotePush === true && revision.head !== null
      ? remoteFactsOf(transport, workspacePath, revision.head.changeId, signal)
      : Promise.resolve({ hasRemote: false, unpushed: 0 });
  const { hasRemote, unpushed } = await remoteFacts;
  return {
    hasConflict:
      revision.status.hasConflict || revision.workingCopy?.conflict === true,
    conflictFiles: revision.conflictFiles,
    // eta's own files are not the work: `listChangedFiles` leaves `.eta/` out, and a change that
    // holds nothing else is not something the executor has to seal (`removeJjWorkspace` agrees).
    uncommitted: revision.uncommittedWorkingCopy && changed.length > 0,
    changes: changed.length,
    changed,
    hasRemote,
    unpushed,
    headChangeId: revision.head?.changeId ?? null,
    headCommitId: revision.head?.commitId ?? null,
  };
};

/**
 * What a workspace still holds that the user cannot see, for a caller that has no task state at
 * hand (`finish_task` goes through `settleJjTaskOnReview`, which knows more). Null when the path is
 * not a `jj` workspace at all.
 */
export async function jjUndelivered(
  transport: SshTransport,
  workspacePath: string,
  config?: JjProjectConfig | undefined,
  baseChangeIds?: readonly string[] | undefined,
): Promise<JjUndelivered | null> {
  if (!(await isJjRepository(transport, workspacePath))) return null;
  const revision = await captureTaskRevision(transport, workspacePath, {
    ...(baseChangeIds === undefined ? {} : { baseChangeIds }),
  });
  return await undeliveredOf(
    transport,
    workspacePath,
    revision,
    config,
    undefined,
  );
}

/** What `finish_task` adds when the workspace still holds work the user cannot see. */
async function remoteFactsOf(
  transport: SshTransport,
  cwd: string,
  tipChangeId: string,
  signal: AbortSignal | undefined,
): Promise<{ hasRemote: boolean; unpushed: number }> {
  const hasRemote = await hasGitRemote(transport, cwd, { signal });
  const unpushed = await countUnpushedChanges(transport, cwd, tipChangeId, {
    signal,
  });
  return { hasRemote, unpushed };
}

/**
 * Settles a task that reached `in_review`: records what it produced and looks after the tasks that
 * wait on it. The note it returns is for `finish_task`, not a failure.
 *
 * A workspace that cannot be delivered as it stands throws before anything is written: a
 * `JjWorkspaceError` from the capture itself, or `JjSettlementRefused` for unresolved conflicts,
 * business edits left unsealed in `@`, `.eta/` mixed into a sealed business change, or a rework
 * whose head moved to a new change id. The task's record, its status and its downstream tasks are
 * left untouched in every one of those cases.
 *
 * A downstream whose executor is running (`in_progress`) is never repaired from here: its working
 * copy is the one thing that executor owns, and silently adopting a rewritten base under it is how
 * work disappears. It is told instead (`notifyDownstream`, without waking it). Every other
 * downstream is not running, so refreshing it under itself is safe.
 */
export async function settleJjTaskOnReview(
  input: JjSettleInput,
): Promise<JjSettleResult> {
  const state = input.jjStore.getTask(input.taskId);
  if (state === undefined) {
    throw new Error(`no jj workspace is recorded for task ${input.taskId}`);
  }
  const config =
    input.projectConfig ?? input.jjStore.getProjectConfig(state.projectId);
  const revision = await captureTaskRevision(
    input.transport,
    state.workspacePath,
    {
      signal: input.signal,
      baseChangeIds: state.baseChangeIds,
    },
  );

  // Every refusal happens here, before the downstream refresh and the store write: a report that
  // is turned away must leave the task, its record and what waits on it exactly as they were.
  if (revision.status.hasConflict || revision.workingCopy?.conflict === true) {
    throw new JjSettlementRefused(
      "conflict",
      jjConflictRefusal(revision.conflictFiles, state.workspacePath),
    );
  }
  if (revision.uncommittedWorkingCopy) {
    const changed = await listChangedFiles(
      input.transport,
      state.workspacePath,
      {
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    );
    throw new JjSettlementRefused(
      "uncommitted",
      jjUncommittedRefusal(changed, state.workspacePath),
    );
  }
  if (revision.mixedEtaPaths.length > 0) {
    throw new JjSettlementRefused(
      "eta-mixed",
      jjEtaMixedRefusal({
        changeIds: revision.mixedEtaChangeIds,
        paths: revision.mixedEtaPaths,
        path: state.workspacePath,
      }),
    );
  }
  const drift = headChangeIdDrift(
    state.headChangeId,
    revision.head?.changeId ?? null,
  );
  if (drift !== undefined) {
    throw new JjSettlementRefused(
      "head-drift",
      jjHeadDriftRefusal({ ...drift, path: state.workspacePath }),
    );
  }

  const refreshed: string[] = [];
  const stale: JjDownstreamNews[] = [];
  const headMoved =
    revision.head !== null && revision.head.commitId !== state.headCommitId;
  if (headMoved) {
    for (const downstream of input.downstream ?? []) {
      if (downstream.status === "in_progress") {
        const news: JjDownstreamNews = {
          taskId: downstream.taskId,
          ...(downstream.taskNumber === undefined
            ? {}
            : { taskNumber: downstream.taskNumber }),
          status: downstream.status,
          note: jjStaleDownstreamNote({
            ...(downstream.taskNumber === undefined
              ? {}
              : { taskNumber: downstream.taskNumber }),
            workspacePath: downstream.workspacePath,
            upstreamChangeId: revision.head?.changeId ?? null,
          }),
        };
        stale.push(news);
        await input.notifyDownstream?.(news);
        continue;
      }
      await updateStaleWorkspace(
        input.transport,
        state.machineId,
        downstream.workspacePath,
        {
          signal: input.signal,
        },
      );
      refreshed.push(downstream.taskId);
      if (downstream.status === "in_review") {
        // In review, not running: safe to refresh, and worth saying, because what it reported was
        // verified against the base that just moved.
        await input.notifyDownstream?.({
          taskId: downstream.taskId,
          ...(downstream.taskNumber === undefined
            ? {}
            : { taskNumber: downstream.taskNumber }),
          status: downstream.status,
          note: jjRefreshedDownstreamNote({
            ...(downstream.taskNumber === undefined
              ? {}
              : { taskNumber: downstream.taskNumber }),
            upstreamChangeId: revision.head?.changeId ?? null,
          }),
        });
      }
    }
  }

  const found = await undeliveredOf(
    input.transport,
    state.workspacePath,
    revision,
    config,
    input.signal,
  );
  // Active conflicts and unsealed work were refused above; the note this settle leaves for
  // `finish_task` is for what is still soft, such as changes no remote has.
  const next = input.jjStore.upsertTask({
    ...state,
    headChangeId: revision.head?.changeId ?? null,
    headCommitId: revision.head?.commitId ?? null,
    uncommittedWorkingCopy: revision.uncommittedWorkingCopy,
    hasConflict: found.hasConflict,
  });
  return {
    state: next,
    revision,
    refreshed,
    stale,
    note: jjUndeliveredNote(found, state.workspacePath),
  };
}

/**
 * Takes a task's workspace away. Only a clean one goes: uncommitted work is kept for the user to
 * look at. A `@` that holds nothing but eta's own memory is clean too, and the snapshot of it is
 * dropped along with the workspace.
 */
export async function removeJjWorkspace(
  transport: SshTransport,
  input: RemoveJjWorkspaceInput,
): Promise<"removed" | "kept" | "absent"> {
  if (!(await directoryExists(transport, input.workspacePath))) return "absent";
  const lockKey = input.machineId;

  const revision = await captureTaskRevision(transport, input.workspacePath, {
    signal: input.signal,
    ...(input.baseChangeIds === undefined
      ? {}
      : { baseChangeIds: input.baseChangeIds }),
  });
  if (revision.status.hasConflict) return "kept";
  if (revision.uncommittedWorkingCopy) {
    const changed = await listChangedFiles(transport, input.workspacePath, {
      signal: input.signal,
    });
    if (changed.length > 0) return "kept";
  }

  // `@` as eta left it: not the task's work (the harness writes its memory where the session works,
  // and `jj` snapshots `.eta/` into a commit of its own), not a conflict, not the revision the
  // workspace produced. Its commit id is taken here, while the workspace still answers for it.
  const etaOnlyCommitId =
    revision.workingCopy !== null &&
    !revision.workingCopy.empty &&
    !revision.uncommittedWorkingCopy &&
    revision.workingCopy.commitId !== revision.head?.commitId
      ? revision.workingCopy.commitId
      : null;

  const repoRoot = await findJjRoot(transport, input.workspacePath, {
    signal: input.signal,
  });
  if (repoRoot === null) {
    // The directory is there but no longer part of a repository (the project moved away):
    // forgetting it is impossible, and leaving the files behind is the honest answer.
    throw new Error(
      `${input.workspacePath} is no longer inside a jj repository`,
    );
  }
  await forgetWorkspace(
    transport,
    lockKey,
    input.projectPath,
    input.workspaceName,
    {
      signal: input.signal,
    },
  );
  const removed = await transport.run(
    `rm -rf ${shellQuote(input.workspacePath)}`,
    {
      timeoutMs: 60_000,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
  );
  if (removed.code !== 0) {
    throw new Error(
      removed.stderr.trim() || `could not remove ${input.workspacePath}`,
    );
  }
  // After the removal, and only after: taking the workspace away is what the call is for, and the
  // snapshot `jj workspace forget` leaves behind (it discards only a completely empty `@`) is
  // tidied up here, under the repository lock, whenever nothing else claims it. The command runs
  // where the repository is reachable after the workspace is gone, the project's own directory,
  // and reads the graph without snapshotting its working copy.
  if (etaOnlyCommitId !== null) {
    await abandonUnreferencedCommit(
      transport,
      lockKey,
      input.projectPath,
      etaOnlyCommitId,
      input.signal === undefined ? {} : { signal: input.signal },
    );
  }
  return "removed";
}

/**
 * The commit id of what a task's workspace holds, for `wait_external` progress checks.
 *
 * `commit_id`, not `change_id`: `jj squash` keeps the change id and moves the commit id, and a
 * change id would make every rework look like no progress at all.
 */
export async function jjHead(
  transport: SshTransport,
  cwd: string,
): Promise<string | null> {
  const revision = await captureTaskRevision(transport, cwd);
  return revision.head?.commitId ?? revision.workingCopy?.commitId ?? null;
}
