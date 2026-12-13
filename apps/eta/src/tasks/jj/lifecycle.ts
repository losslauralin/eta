/**
 * A task's `jj` workspace, from the moment it is made to the moment it is taken away.
 *
 * Two kinds of task live here:
 *
 * - **track**: one task's work, on a `jj` workspace of its own (`eta-task-<number>`), starting
 *   from a base change. The worker seals its work with `jj commit` (first run) or `jj squash`
 *   (rework) and leaves `@` empty.
 * - **integration**: a task that merges the changes of the tasks it waits for — a
 *   `private: megamerge` commit `M` with those changes as parents, and a blank `@` above it. The
 *   worker runs the integration checks there and folds fixes back into the owning track instead
 *   of editing `M`.
 *
 * This module orchestrates; the `jj` calls themselves are in `./primitives.ts` and the words the
 * executor is told are in `./prompts.ts`. Nothing here is wired into the runner yet: the seam is
 * a later, upstream-file change.
 */
import type { SshTransport } from "@eta/ssh";
import type {
  EffectiveBase,
  IntegrationCleanliness,
  JjTaskRevision,
} from "./primitives";
import type { JjUndelivered } from "./prompts";
import type {
  JjProjectConfig,
  JjStore,
  JjTaskKind,
  JjTaskState,
} from "./store";
import { shellQuote } from "@eta/ssh";
import {
  abandonPrivateMegamerge,
  addWorkspace,
  attachToMegamerge,
  captureTaskRevision,
  checkIntegrationCleanliness,
  countUnpushedChanges,
  findJjPrefix,
  findJjRoot,
  forgetWorkspace,
  hasGitRemote,
  isJjRepository,
  listChangedFiles,
  positionIntegrationWorkspace,
  positionTrackWorkspace,
  PRIVATE_MEGAMERGE_PREFIX,
  readWorkingCopy,
  resolveEffectiveBase,
  updateStaleWorkspace,
} from "./primitives";
import { jjUndeliveredNote } from "./prompts";

const SETUP_TIMEOUT_MS = 300_000;
const WORKSPACE_ROOT_DIRNAME = "worktrees";

/** A task workspace as the caller of `prepareJjWorkspace` receives it. */
export interface PreparedJjWorkspace {
  /** The workspace's root on the machine. */
  path: string;
  /** Where the session works: the workspace root, or the project's subdirectory inside it. */
  cwd: string;
  /** What the task's work is called in prompts; null for a task working in place. */
  branch: string | null;
  kind: JjTaskKind;
  /** The change the workspace was based on, after positioning. */
  baseChangeIds: string[];
  /** The megamerge an integration workspace works above. */
  megamergeChangeId: string | null;
  state: JjTaskState;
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
  /** The base the task named: `eta/task-<N>`, `megamerge[:<changeId>]`, a revset, or null. */
  base?: string | null | undefined;
  /** The tasks this one waits for; two or more make it an integration task. */
  dependencyTaskIds?: readonly string[] | undefined;
  /** Absent means the workspace is made but nothing is remembered about it. */
  jjStore?: JjStore | undefined;
  /** The project's config, when the caller already read it (else it is read from the store). */
  projectConfig?: JjProjectConfig | undefined;
  signal?: AbortSignal | undefined;
}

/** A task that waits for the settled task: its workspace goes stale when this one's head moves. */
export interface JjDownstreamWorkspace {
  taskId: string;
  workspacePath: string;
}

export interface JjSettleInput {
  transport: SshTransport;
  jjStore: JjStore;
  taskId: string;
  /** The active tasks that descend from this one, for the downstream refresh. */
  downstream?: readonly JjDownstreamWorkspace[] | undefined;
  /** The project's config, when the caller already read it (else it is read from the store). */
  projectConfig?: JjProjectConfig | undefined;
  signal?: AbortSignal | undefined;
}

export interface JjSettleResult {
  state: JjTaskState;
  revision: JjTaskRevision;
  /** An integration task's megamerge audit; absent for a track. */
  cleanliness?: IntegrationCleanliness | undefined;
  /** The downstream workspaces refreshed because this task's head moved. */
  refreshed: string[];
  /** The track was attached to the project's persistent megamerge by this settle. */
  attached: boolean;
  /** The soft note for `finish_task`, when there is work the user cannot see. */
  note?: string | undefined;
}

export interface RemoveJjWorkspaceInput {
  machineId: string;
  /** The project's directory on the machine: the repository lives at or above it. */
  projectPath: string;
  workspacePath: string;
  workspaceName: string;
  kind: JjTaskKind;
  megamergeChangeId?: string | null | undefined;
  /** The megamerge was created by this task, so it may be abandoned with it. */
  megamergeOwnedByTask?: boolean | undefined;
  /** The project's own persistent megamerge, which is never abandoned with a task. */
  projectMegamergeChangeId?: string | null | undefined;
  signal?: AbortSignal | undefined;
}

const workspacePathOf = (
  root: string,
  projectId: string,
  number: number,
): string =>
  `${root.replace(/\/+$/, "")}/${WORKSPACE_ROOT_DIRNAME}/${projectId}/task-${number}`;

const integrationPattern = /^(?:megamerge|integration)(?::(.+))?$/i;
const trackBasePattern = /^eta\/task-(\d+)$/;

/** `private: megamerge: #<N> <title>`, the description an integration task's merge carries. */
export const megamergeLabel = (task: {
  number: number;
  title: string;
}): string => `#${task.number} ${task.title}`;

const labelOf = (
  kind: JjTaskKind,
  task: { number: number; title: string },
  megamergeChangeId: string | null,
): string =>
  kind === "integration"
    ? `${PRIVATE_MEGAMERGE_PREFIX}: ${megamergeLabel(task)}${megamergeChangeId === null ? "" : ` (${megamergeChangeId})`}`
    : `eta/task-${task.number}`;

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
 * Makes a task's `jj` workspace, or finds the one an earlier run made.
 *
 * The kind and the base are decided here, from the store's record of the tasks this one waits
 * for: an integration task merges their produced changes, a track starts from the change it was
 * based on, and a repository with no `main` in it starts from its newest real change rather than
 * from an empty history.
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
  const dependencies = input.dependencyTaskIds ?? [];
  const integrationBase = integrationPattern.exec(base);
  const kind: JjTaskKind =
    dependencies.length >= 2 || integrationBase !== null
      ? "integration"
      : "track";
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

  let megamergeChangeId: string | null = null;
  let megamergeOwnedByTask = recorded?.megamergeOwnedByTask ?? false;
  let effectiveBase: EffectiveBase | null = null;
  let parents: string[] = [];

  if (kind === "integration") {
    if (store === undefined) {
      throw new Error(
        "an integration task needs the jj store to resolve its prerequisites",
      );
    }
    parents = dependencies.map((taskId) => {
      const dependency = store.getTask(taskId);
      if (
        dependency?.headChangeId === null ||
        dependency?.headChangeId === undefined
      ) {
        throw new Error(
          `task #${dependency?.taskNumber ?? "?"} has no produced change yet, so it cannot be integrated`,
        );
      }
      return dependency.headChangeId;
    });
    if (parents.length === 0) {
      throw new Error(
        "an integration task needs at least one prerequisite task with a produced change",
      );
    }
    const named = integrationBase?.[1]?.trim();
    // A rerun keeps working above the megamerge it already recorded, even when the project
    // gained a persistent one in between.
    megamergeChangeId = recorded?.megamergeChangeId ?? null;
    if (megamergeChangeId === null && named !== undefined && named !== "") {
      megamergeChangeId = named;
    } else if (
      megamergeChangeId === null &&
      // Only a task that names the project's megamerge (`megamerge` / `integration`, no change
      // id) joins it; any other integration task gets a megamerge of its own, reviewed as its
      // own node and abandoned with it.
      (base === "megamerge" || base === "integration") &&
      projectConfig?.megamergeChangeId != null
    ) {
      megamergeChangeId = projectConfig.megamergeChangeId;
    }
  } else {
    const taskBase = trackBasePattern.exec(base);
    if (taskBase !== null) {
      if (store === undefined) {
        throw new Error(
          "a task based on another task needs the jj store to resolve its change",
        );
      }
      const dependency = store.getTaskByNumber(
        input.projectId,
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
      effectiveBase = { kind: "parents", changeIds: [dependency.headChangeId] };
    } else if (base === "" || base === "auto") {
      effectiveBase = await resolveEffectiveBase(
        transport,
        input.projectPath,
        projectConfig?.defaultBaseRevset ?? "trunk()",
        { signal: input.signal },
      );
    } else {
      effectiveBase = { kind: "revset", revset: base };
    }
  }

  const exists = await directoryExists(transport, workspacePath);
  if (!exists) {
    await addWorkspace(
      transport,
      lockKey,
      repoRoot,
      workspacePath,
      workspaceName,
      {
        signal: input.signal,
      },
    );
  } else {
    // A rerun after a sibling task rewrote a change this workspace sits on: the working copy is
    // stale, and every command below would fail on it.
    await updateStaleWorkspace(transport, lockKey, workspacePath, {
      signal: input.signal,
    });
  }

  const label =
    kind === "integration"
      ? megamergeLabel(input.task)
      : `eta/task-${input.task.number}`;

  if (!exists && kind === "track" && effectiveBase !== null) {
    await positionTrackWorkspace(
      transport,
      lockKey,
      workspacePath,
      effectiveBase,
      {
        signal: input.signal,
      },
    );
  }
  if (kind === "integration") {
    const positioned = await positionIntegrationWorkspace(
      transport,
      lockKey,
      workspacePath,
      parents,
      label,
      megamergeChangeId,
      { signal: input.signal },
    );
    megamergeChangeId = positioned.megamergeChangeId;
    megamergeOwnedByTask = megamergeOwnedByTask || positioned.created;
  }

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
  // An integration workspace's own parent is the megamerge; what the task integrates is the
  // prerequisites' changes, and that is what prompts and state need to name.
  const baseChangeIds =
    kind === "integration" ? parents : (workingCopy?.parentChangeIds ?? []);

  const stateInput = {
    taskId: input.task.id,
    projectId: input.projectId,
    machineId: input.machineId,
    taskNumber: input.task.number,
    kind,
    workspaceName,
    workspacePath,
    baseChangeIds,
    headChangeId: recorded?.headChangeId ?? null,
    headCommitId: recorded?.headCommitId ?? null,
    megamergeChangeId,
    megamergeOwnedByTask,
  };
  const state =
    store === undefined
      ? ({
          ...stateInput,
          uncommittedWorkingCopy: false,
          hasConflict: false,
          dirtyMegamerge: false,
          strayChangeIds: [],
          updatedAt: Date.now(),
        } satisfies JjTaskState)
      : store.upsertTask(stateInput);

  return {
    path: workspacePath,
    cwd,
    branch: labelOf(kind, input.task, megamergeChangeId),
    kind,
    baseChangeIds,
    megamergeChangeId,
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
    kind: "track",
    hasConflict:
      revision.status.hasConflict || revision.workingCopy?.conflict === true,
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
): Promise<JjUndelivered | null> {
  if (!(await isJjRepository(transport, workspacePath))) return null;
  const revision = await captureTaskRevision(transport, workspacePath);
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
 * Settles a task that reached `in_review`: records what it produced, refreshes the tasks that
 * wait on it, attaches it to the project's megamerge when configured, and audits an integration
 * workspace. The note it returns is for `finish_task`, not a failure.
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
    },
  );

  if (state.kind === "integration") {
    if (state.megamergeChangeId === null) {
      throw new Error(
        `integration task ${state.taskId} has no recorded megamerge`,
      );
    }
    const cleanliness = await checkIntegrationCleanliness(
      input.transport,
      state.workspacePath,
      state.megamergeChangeId,
      { signal: input.signal },
    );
    const next = input.jjStore.upsertTask({
      ...state,
      headChangeId: revision.head?.changeId ?? null,
      headCommitId: revision.head?.commitId ?? null,
      uncommittedWorkingCopy: revision.uncommittedWorkingCopy,
      hasConflict: cleanliness.hasConflict,
      dirtyMegamerge: cleanliness.dirty,
      strayChangeIds: cleanliness.strayChangeIds,
    });
    return {
      state: next,
      revision,
      cleanliness,
      refreshed: [],
      attached: false,
      note: jjUndeliveredNote(
        {
          kind: "integration",
          hasConflict: cleanliness.hasConflict,
          uncommitted: revision.uncommittedWorkingCopy,
          changes: cleanliness.strayChangeIds.length,
          changed: cleanliness.strayChangeIds,
          hasRemote: false,
          unpushed: 0,
          megamergeClean: cleanliness.megamergeClean,
          dirtyMegamerge: cleanliness.dirty,
          headChangeId: revision.head?.changeId ?? null,
          headCommitId: revision.head?.commitId ?? null,
        },
        state.workspacePath,
      ),
    };
  }

  const refreshed: string[] = [];
  const headMoved =
    revision.head !== null && revision.head.commitId !== state.headCommitId;
  if (headMoved) {
    for (const downstream of input.downstream ?? []) {
      await updateStaleWorkspace(
        input.transport,
        state.machineId,
        downstream.workspacePath,
        {
          signal: input.signal,
        },
      );
      refreshed.push(downstream.taskId);
    }
  }

  let megamergeChangeId = state.megamergeChangeId;
  let attached = false;
  // A track that settles cleanly joins the project's persistent megamerge, once: the megamerge
  // then carries every finished track, and a rework only needs to move the track's own change,
  // which the megamerge follows because it was attached by change id.
  if (
    revision.head !== null &&
    !revision.status.hasConflict &&
    config.autoAttachToMegamerge &&
    config.megamergeChangeId !== null &&
    megamergeChangeId !== config.megamergeChangeId
  ) {
    await attachToMegamerge(
      input.transport,
      state.machineId,
      state.workspacePath,
      config.megamergeChangeId,
      [revision.head.changeId],
      { signal: input.signal },
    );
    megamergeChangeId = config.megamergeChangeId;
    attached = true;
  }

  const found = await undeliveredOf(
    input.transport,
    state.workspacePath,
    revision,
    config,
    input.signal,
  );
  const next = input.jjStore.upsertTask({
    ...state,
    headChangeId: revision.head?.changeId ?? null,
    headCommitId: revision.head?.commitId ?? null,
    megamergeChangeId,
    uncommittedWorkingCopy: revision.uncommittedWorkingCopy,
    hasConflict: found.hasConflict,
  });
  return {
    state: next,
    revision,
    refreshed,
    attached,
    note: jjUndeliveredNote(found, state.workspacePath),
  };
}

/**
 * Takes a task's workspace away. Only a clean one goes: uncommitted work, or an integration
 * workspace with anything above its megamerge, is kept for the user to look at. The megamerge a
 * task created itself is abandoned when it is clean; a project's persistent one never is.
 */
export async function removeJjWorkspace(
  transport: SshTransport,
  input: RemoveJjWorkspaceInput,
): Promise<"removed" | "kept" | "absent"> {
  if (!(await directoryExists(transport, input.workspacePath))) return "absent";
  const lockKey = input.machineId;

  if (input.kind === "integration") {
    if (input.megamergeChangeId == null) return "kept";
    const cleanliness = await checkIntegrationCleanliness(
      transport,
      input.workspacePath,
      input.megamergeChangeId,
      { signal: input.signal },
    );
    if (
      cleanliness.dirty ||
      cleanliness.hasConflict ||
      !cleanliness.megamergeClean
    )
      return "kept";
  } else {
    const revision = await captureTaskRevision(transport, input.workspacePath, {
      signal: input.signal,
    });
    if (revision.status.hasConflict) return "kept";
    if (revision.uncommittedWorkingCopy) {
      const changed = await listChangedFiles(transport, input.workspacePath, {
        signal: input.signal,
      });
      if (changed.length > 0) return "kept";
    }
  }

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

  const owned = input.megamergeOwnedByTask === true;
  const persistent = input.projectMegamergeChangeId ?? null;
  if (
    input.kind === "integration" &&
    owned &&
    input.megamergeChangeId != null &&
    input.megamergeChangeId !== persistent
  ) {
    await abandonPrivateMegamerge(
      transport,
      lockKey,
      input.projectPath,
      input.megamergeChangeId,
      {
        signal: input.signal,
      },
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
