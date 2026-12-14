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
import type { EffectiveBase, JjTaskRevision } from "./primitives";
import type { JjUndelivered } from "./prompts";
import type { JjProjectConfig, JjStore, JjTaskState } from "./store";
import { shellQuote } from "@eta/ssh";
import {
  addWorkspace,
  captureTaskRevision,
  countUnpushedChanges,
  findJjPrefix,
  findJjRoot,
  forgetWorkspace,
  hasGitRemote,
  isJjRepository,
  listChangedFiles,
  positionTrackWorkspace,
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
  /** The change the workspace was based on, after positioning. */
  baseChangeIds: string[];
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
  /** The base the task named: `eta/task-<N>`, a revset, or null. */
  base?: string | null | undefined;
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
  /** The downstream workspaces refreshed because this task's head moved. */
  refreshed: string[];
  /** The soft note for `finish_task`, when there is work the user cannot see. */
  note?: string | undefined;
}

export interface RemoveJjWorkspaceInput {
  machineId: string;
  /** The project's directory on the machine: the repository lives at or above it. */
  projectPath: string;
  workspacePath: string;
  workspaceName: string;
  signal?: AbortSignal | undefined;
}

const workspacePathOf = (
  root: string,
  projectId: string,
  number: number,
): string =>
  `${root.replace(/\/+$/, "")}/${WORKSPACE_ROOT_DIRNAME}/${projectId}/task-${number}`;

const trackBasePattern = /^eta\/task-(\d+)$/;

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
 * The base is decided here: a task based on another task's change starts from that change, a
 * task that named no base starts from the project's default, and a repository with no `main` in
 * it starts from its newest real change rather than from an empty history.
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

  let effectiveBase: EffectiveBase;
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

  const label = `eta/task-${input.task.number}`;

  if (!exists) {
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
  const baseChangeIds = workingCopy?.parentChangeIds ?? [];

  const stateInput = {
    taskId: input.task.id,
    projectId: input.projectId,
    machineId: input.machineId,
    taskNumber: input.task.number,
    workspaceName,
    workspacePath,
    baseChangeIds,
    headChangeId: recorded?.headChangeId ?? null,
    headCommitId: recorded?.headCommitId ?? null,
  };
  const state =
    store === undefined
      ? ({
          ...stateInput,
          uncommittedWorkingCopy: false,
          hasConflict: false,
          updatedAt: Date.now(),
        } satisfies JjTaskState)
      : store.upsertTask(stateInput);

  return {
    path: workspacePath,
    cwd,
    branch: label,
    baseChangeIds,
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
 * Settles a task that reached `in_review`: records what it produced and refreshes the tasks that
 * wait on it. The note it returns is for `finish_task`, not a failure.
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
    uncommittedWorkingCopy: revision.uncommittedWorkingCopy,
    hasConflict: found.hasConflict,
  });
  return {
    state: next,
    revision,
    refreshed,
    note: jjUndeliveredNote(found, state.workspacePath),
  };
}

/**
 * Takes a task's workspace away. Only a clean one goes: uncommitted work is kept for the user to
 * look at.
 */
export async function removeJjWorkspace(
  transport: SshTransport,
  input: RemoveJjWorkspaceInput,
): Promise<"removed" | "kept" | "absent"> {
  if (!(await directoryExists(transport, input.workspacePath))) return "absent";
  const lockKey = input.machineId;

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
