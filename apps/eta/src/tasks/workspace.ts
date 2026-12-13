/**
 * Where a task's executor works, made on the project's own machine.
 *
 * This is the thin seam: the names `apps/eta` has always called are kept, and every one of them
 * is delegated to the `jj` kernel in `./jj/lifecycle.ts`, which is where the workspace, its
 * change, and the `jj` commands live. A task in `worktree` mode works in a `jj` workspace of the
 * project's repository (`eta-task-<number>`), placed in the machine's own eta data
 * (`<data dir>/worktrees/<project id>/task-<number>` on the primary, `~/.eta/worktrees/...` on a
 * daemon's machine): the project's own checkout is untouched, the path is a function of the task
 * (so a rerun finds its way back to the same files), and it stays while the task is open, since it
 * holds the work that is being reviewed; a finished, archived or deleted task's clean workspace is
 * removed (`removeWorktree`). A task in `local` mode works in the project's directory itself.
 *
 * The workspace is an anonymous `jj` workspace: no local bookmark is created or moved. The
 * semantic `branch` a task names is only the suggested bookmark name for a remote `jj git push`
 * or a pull request. Both modes run through the machine's transport, so the primary does it in
 * its own shell and a daemon does it over the link, with the same text.
 */
import type { TaskWorkspaceMode } from "@eta/client-contracts";
import type { SshTransport } from "@eta/ssh";
import type { ConversationStore } from "../conversations/store";
import type { MachineRecord, MachineStore } from "../machines/store";
import type { ProjectStore } from "../projects/store";
import type { JjTaskDependency } from "./jj/lifecycle";
import type { JjUndelivered } from "./jj/prompts";
import type { JjStore } from "./jj/store";
import type { WorkspaceChoice } from "./tools";
import {
  jjUndelivered,
  prepareJjWorkspace,
  removeJjWorkspace,
} from "./jj/lifecycle";
import { isJjRepository } from "./jj/primitives";

/** The branch of a task's workspace when the kernel records no label of its own. */
const branchOf = (number: number): string => `eta/task-${number}`;

/**
 * The workspace name of a task, when nothing recorded it: the kernel names a workspace
 * `eta-task-<number>`, and the workspace path ends in `task-<number>`.
 */
const workspaceNameOf = (path: string): string => {
  const base =
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? "";
  return base === "" ? path : `eta-${base.replace(/^eta-/, "")}`;
};

/**
 * Take a task's workspace away once the task is finished, archived or deleted. Only a clean one
 * goes: a workspace with uncommitted work is kept where it is. Says what it did.
 */
export async function removeWorktree(
  transport: SshTransport,
  input: {
    projectPath: string;
    path: string;
    /** The machine the workspace is on: it scopes the repository lock. */
    machineId: string;
    /** The task the workspace belongs to; its recorded `jj` state names the workspace. */
    taskId?: string | undefined;
    jjStore?: JjStore | undefined;
  },
): Promise<"removed" | "kept" | "absent"> {
  const recorded =
    input.taskId === undefined
      ? undefined
      : input.jjStore?.getTask(input.taskId);
  return await removeJjWorkspace(transport, {
    machineId: input.machineId,
    projectPath: input.projectPath,
    workspacePath: input.path,
    workspaceName: recorded?.workspaceName ?? workspaceNameOf(input.path),
    ...(recorded === undefined
      ? {}
      : { baseChangeIds: recorded.baseChangeIds }),
  });
}

/**
 * What of a task's workspace the user cannot see yet: see `undelivered`.
 *
 * `jj`'s own terms (`JjUndelivered`) with the label the task's workspace was made on. A `jj`
 * workspace has no checked-out bookmark, so `branch` is the label the kernel recorded, or null.
 */
export interface Undelivered extends JjUndelivered {
  branch: string | null;
}

/**
 * Whether a task's workspace holds work the user cannot see from outside it: unsealed changes in
 * `@`, or changes no remote contains (when the project requires a push). Anything that goes wrong
 * (the machine is away, the path is gone, it is not a `jj` workspace) is null: this only informs,
 * so it never fails anything.
 */
export async function undelivered(
  transport: SshTransport,
  path: string,
): Promise<Undelivered | null> {
  try {
    const found = await jjUndelivered(transport, path);
    return found === null ? null : { ...found, branch: null };
  } catch {
    return null;
  }
}

export interface Worktree {
  /** The workspace's root: the path the task shows and the next run finds. */
  path: string;
  /** Where the session works: the workspace's root, or the same subdirectory the project is in. */
  cwd: string;
  branch: string;
  /** The paths `@` starts conflicted at, when the parents could not be merged cleanly. */
  conflictFiles: string[];
}

/**
 * Make the workspace of a task, or find the one an earlier run made. `root` is an absolute path to
 * the eta data directory of the machine the workspace is on: workspaces live under it.
 */
export async function prepareWorktree(
  transport: SshTransport,
  input: {
    projectPath: string;
    projectId: string;
    number: number;
    /** Suggested bookmark name for a remote push or PR; null/absent falls back to `eta/task-<N>`. */
    branch?: string | undefined;
    /** The machine the workspace is on: it scopes the repository lock. */
    machineId: string;
    root: string;
    taskId: string;
    title: string;
    /**
     * The base the task named: `#N`, `eta/task-<N>`, a revset, or null for the project's own
     * default base.
     */
    base?: string | null | undefined;
    /** The tasks it depends on in its project: their changes are the workspace's parents. */
    dependencies?: readonly JjTaskDependency[] | undefined;
    /** A rerun starts over: its workspace is cut from the latest parents and old work dropped. */
    isRerun?: boolean | undefined;
    jjStore?: JjStore | undefined;
  },
): Promise<Worktree> {
  const prepared = await prepareJjWorkspace(transport, {
    machineId: input.machineId,
    projectId: input.projectId,
    projectPath: input.projectPath,
    root: input.root,
    task: { id: input.taskId, number: input.number, title: input.title },
    branch: input.branch,
    base: input.base ?? null,
    dependencies: input.dependencies,
    isRerun: input.isRerun,
    jjStore: input.jjStore,
  });
  return {
    path: prepared.path,
    cwd: prepared.cwd,
    branch: prepared.branch ?? branchOf(input.number),
    conflictFiles: prepared.conflictFiles,
  };
}

/**
 * The workspace of a task proposed in a conversation: what the agent asked for, or, when it did
 * not say, a workspace for a project that is a `jj` repository and the directory itself for one
 * that is not. A workspace in a project with no repository is refused, so the agent hears it when
 * it proposes the task and not when the run fails. A machine that cannot be asked (it is away)
 * does not keep a task from being proposed: the choice stands, and the run says what is wrong.
 */
export function workspaceChooser(deps: {
  conversations: ConversationStore;
  projects: ProjectStore;
  machines: MachineStore;
  transport: (machine: MachineRecord) => SshTransport;
}): WorkspaceChoice {
  return async (
    conversationId: string,
    requested: TaskWorkspaceMode | undefined,
  ) => {
    const conversation = deps.conversations.get(conversationId);
    const project =
      conversation === undefined
        ? undefined
        : deps.projects.get(conversation.projectId);
    const machine =
      project === undefined ? undefined : deps.machines.get(project.machineId);
    if (project === undefined || machine === undefined)
      throw new Error("this conversation's project is gone");
    let repository: boolean | undefined;
    try {
      repository = await isJjRepository(deps.transport(machine), project.path);
    } catch {
      repository = undefined;
    }
    if (requested === "worktree" && repository === false)
      throw new Error(
        `${project.path} is not a jj repository, so the task can only run in local mode (the project directory)`,
      );
    return requested ?? (repository === false ? "local" : "worktree");
  };
}
