/**
 * What an executor is told about its `jj` workspace and about delivering its result.
 *
 * The protocol is `jj`'s own: work in `@`, then seal it (`jj commit` on a first delivery, `jj
 * squash` on a rework) so the result is a change with a stable change id and `@` is blank again.
 *
 * The guardrails at the end of every workspace block are the ones that keep one workspace from
 * destroying another: history-wide rewrites and stacking aliases are not allowed here, and no
 * bare `git` command is run in a repository `jj` owns.
 */
import type { JjProjectConfig } from "./store";

/** What prompts may say about the workspace an executor works in. */
export interface JjPromptState {
  workspaceName: string;
  workspacePath: string;
  baseChangeIds: readonly string[];
  headChangeId: string | null;
}

/** What a settled workspace still holds that the user cannot see, for `finish_task`'s note. */
export interface JjUndelivered {
  hasConflict: boolean;
  /** The paths `@` still has unresolved conflicts at. */
  conflictFiles: readonly string[];
  /** Non-empty edits left in `@` instead of sealed into `@-`. */
  uncommitted: boolean;
  /** How many paths `@` lists, and the first few of them. */
  changes: number;
  changed: readonly string[];
  /** Whether the repository has a remote at all. */
  hasRemote: boolean;
  /** Changes up to the head no remote bookmark contains. */
  unpushed: number;
  headChangeId: string | null;
  headCommitId: string | null;
}

const list = (values: readonly string[]): string =>
  values.length === 0 ? "none recorded" : values.join(", ");

/**
 * The rules every workspace block ends with. `isolated` is true only for a task's own `eta-task-<N>`
 * `worktree` workspace; a `local` task works in the project directory itself and is not given the
 * isolation-only rules.
 */
const guardrails = (isolated: boolean): string[] => [
  "Rules of this workspace, which the platform does not relax:",
  "- Use `jj` for everything. Never run a bare `git` command, even when the repository is colocated: `jj` owns the working copies and a stray index write corrupts them.",
  "- Never rewrite history repo-wide (an operation-level undo or restore). Every workspace of this repository shares one operation log, and other tasks are working in it.",
  "- Never run stacking or aliasing commands (the user's `jj` config aliases). Use the `jj` subcommands the delivery instructions name.",
  "- Keep the change this task produced at a stable change id: `jj commit` first, `jj squash` on rework, and never amend `@-` into `@`.",
  ...(isolated
    ? [
        "- This is an isolated task workspace (`eta-task-<N>`): never move or rewrite `main`, `trunk()` or any shared bookmark that is not this task's own, and never run landing here. Landing happens in the project's main checkout, not in this workspace.",
        "- Never run `jj absorb`, and never run `jj rebase` over ancestors or another task's commit: only this task's own change is yours to rewrite.",
        "- Never manage other workspaces (`jj workspace add`, `jj workspace forget`, `jj workspace rename`) and never operate on the main checkout's `default@` from here.",
        '- Run every `jj` command non-interactively: pass `--no-pager --color=never`, never use `-i`, and never run an editor-blocking command without `-m` (for example `jj commit -m "<summary>"`); no editor wrapper is installed for you.',
      ]
    : []),
];

/**
 * Where a run works, in the words it is told. `branch` is the label the caller recorded (the
 * task's change).
 */
export function jjWorkingIn(
  cwd: string,
  branch: string | null,
  elsewhere: boolean,
  state?: JjPromptState | undefined,
): string {
  if (elsewhere) return `You start in ${cwd}.`;
  if (branch === null) {
    return `You work in the project's directory, ${cwd}, itself: your changes are made in place.`;
  }
  if (state === undefined) {
    return `You work in ${cwd}, an isolated jj workspace of the project (suggested remote bookmark name: \`${branch}\`; no local bookmark is created).`;
  }
  return [
    `You work in ${cwd}, an isolated jj workspace (\`${state.workspaceName}\`) of the project. This is an anonymous jj workspace: no local bookmark or branch is created (suggested remote bookmark name: \`${branch}\`).`,
    `The task's change is \`${state.headChangeId ?? "not sealed yet"}\`, based on ${list(state.baseChangeIds)}. Your working copy \`@\` is the change you are writing.`,
  ].join("\n");
}

/**
 * How the executor puts its result where the user can see it, by whether the change is sealed yet.
 */
export function jjDelivering(
  branch: string | null,
  elsewhere: boolean,
  again: boolean,
  state?: JjPromptState | undefined,
  projectConfig?: JjProjectConfig | null | undefined,
): string {
  const lines: string[] = ["## Delivering the result", ""];
  if (elsewhere) {
    lines.push(
      "Put the result where the user can see it without opening this session or its files: publish an artifact, or say exactly where the work is. A change left only in this workspace is not delivered.",
    );
    return lines.join("\n");
  }

  const isolated = branch !== null;
  if (projectConfig?.requireRemotePush !== true) {
    lines.push(
      isolated
        ? "Finish locally: do not push to a remote and do not open a pull request. This is an anonymous jj workspace: no local bookmark or branch is created or moved; never merge and never move `main`, `trunk()` or any shared bookmark — landing stays in the project's main checkout. The user reviews the change in this workspace, and the summary says which change id holds it."
        : "Finish locally: do not push to a remote and do not open a pull request. This is an anonymous jj workspace: no local bookmark or branch is created or moved; do not merge and do not move `main`, `trunk()` or any shared bookmark. The user reviews the change in this workspace, and the summary says which change id holds it.",
    );
  } else {
    lines.push(
      isolated
        ? `This project requires the change to reach a remote. This is an anonymous jj workspace (no local bookmark was created). Create a bookmark for this task's \`@-\` and push it: \`jj bookmark create ${branch} -r @-\` then \`jj git push --bookmark ${branch}\`; put the bookmark's name in the summary. Never move, rewrite or push over \`main\`, \`trunk()\` or any other shared bookmark, never merge, and do not run landing in this isolated task workspace.`
        : "This project requires the change to reach a remote. Push it (a bookmark of its own) and put the bookmark's name in the summary; never move `main`, `trunk()` or any shared bookmark, and do not merge.",
    );
  }

  if (again) {
    lines.push(
      "- Edit in the blank `@` of the workspace, verify, then fold the edits into the change with `jj squash -- ~.eta`. That keeps the change id of `@-` and moves its commit id: the downstream tasks follow the change id, so they are not churned by the attempt. The `-- ~.eta` fileset leaves eta's own memory out, so it never lands in the change the user reviews.",
      "- Your result is the change `@-` after the squash; say its change id and what you verified in the summary, then call finish_task.",
    );
  } else {
    lines.push(
      '- Write the change in `@` and verify it there (run the cheap checks the task names), then seal it with `jj commit -m "<concise summary>"`. That leaves the deliverable in `@-` with a stable change id and `@` blank, which is what downstream tasks are built on. Keep eta\'s own `.eta/` memory out of the change: pass `-- ~.eta` to `jj commit`, and check `jj show -r @- --stat` lists no `.eta/` path so it never lands in what the user reviews.',
      "- Your result is the change `@-` after that commit; say its change id and what you verified in the summary, then call finish_task.",
    );
  }
  lines.push("", ...guardrails(isolated));
  return lines.join("\n");
}

/**
 * What a first run is told when the workspace it starts from could not be made without conflicts.
 *
 * Several parents that touched the same paths make `@` a conflicted merge. The task is not to
 * paper over it with the work: the resolution is a change of its own, and the work goes on top of
 * it, so settlement can find both and a downstream task inherits a tree that builds.
 */
export function jjConflicts(files: readonly string[]): string {
  return [
    "## The workspace starts with conflicts",
    "",
    `This task's workspace was made from several parents, and their changes collided in \`@\`. The unresolved paths are:`,
    "",
    ...files.map((file) => `- \`${file}\``),
    "",
    "Resolve them before you write the task's work:",
    "1. Edit each path in `@` until the file is what both sides should mean together; `jj resolve --list` must print nothing when you are done.",
    "2. Check the result holds nothing you did not mean: `jj diff --stat` is the resolution only.",
    "3. Run `jj new` to layer a blank change on the resolved result, and do the task's work in that new `@`.",
    "Do not put the task's work into the conflicted change: the resolution stays a change of its own, under the work, and both are part of what this task produced.",
  ].join("\n");
}

/**
 * What a settled task's note says about a downstream workspace that went stale and was left alone,
 * because its executor is running in it.
 */
export function jjStaleDownstreamNote(input: {
  taskNumber?: number | undefined;
  workspacePath: string;
  upstreamChangeId: string | null;
}): string {
  const of =
    input.taskNumber === undefined ? "This task" : `#${input.taskNumber}`;
  return [
    `${of} sits on a change of the one that just moved${input.upstreamChangeId === null ? "" : ` (\`${input.upstreamChangeId}\`)`}, and its workspace \`${input.workspacePath}\` was not refreshed: its executor is working in it.`,
    "If you are that executor: do not take a rewrite from outside as yours to accept blindly. Run `jj evolog` and `jj log -r 'divergent()'` in the workspace, compare `jj st` with what you meant to have, and decide — `jj workspace update-stale` accepts the new commit of what you sit on, and a divergent change must be settled into one commit before you continue. If anything looks lost, say so in the task instead of rewriting.",
  ].join("\n");
}

/**
 * What a downstream task in review is told when its base moved: its workspace was refreshed, so
 * what it reported was produced against the old base and may no longer hold.
 */
export function jjRefreshedDownstreamNote(input: {
  taskNumber?: number | undefined;
  upstreamChangeId: string | null;
}): string {
  const of =
    input.taskNumber === undefined ? "This task" : `#${input.taskNumber}`;
  return [
    `${of} is in review, and a change it was built on moved${input.upstreamChangeId === null ? "" : ` (\`${input.upstreamChangeId}\`)`}. Its workspace was refreshed onto the new commit, so its files now hold the new base, but what it reported was verified against the old one.`,
    "Before its result is accepted, look at `jj diff -r @-` in its workspace again, and comment on the task if the change matters to what it did.",
  ].join("\n");
}

/**
 * What a task with running dependents is told before it reworks its own change: the dependents'
 * workspaces sit on what it is about to move, and nothing here can repair them safely.
 */
export function jjUpstreamNotice(
  dependents: readonly { number: number; status: string }[],
): string | undefined {
  if (dependents.length === 0) return undefined;
  const list = dependents
    .map((dependent) => `#${dependent.number} [${dependent.status}]`)
    .join(", ");
  return [
    "## Tasks built on this one",
    "",
    `${list} sit on this task's change. Rework it in place as you normally would (\`jj squash -- ~.eta\`), but do not reach into their workspaces: none of them is yours to repair.`,
    "A dependent that is running keeps its own working copy: eta tells it that its base moved instead of rewriting it under its feet. A dependent in review is not running, so eta refreshes its workspace onto the new commit (`jj workspace update-stale`) and leaves it a note to re-check what it reported against the new base.",
    "If you need to know whether a rewrite went wrong, `jj evolog -r <change>` is the local record; do not run `jj workspace update-stale` outside this workspace, and never rewrite history repo-wide.",
  ].join("\n");
}
export function jjUndeliveredNote(
  found: JjUndelivered,
  path: string,
): string | undefined {
  const lines: string[] = [];
  if (found.hasConflict)
    lines.push(
      found.conflictFiles.length === 0
        ? `- The workspace has unresolved conflicts: resolve them in \`@\` and fold the result into the change before you finish.`
        : `- The workspace has unresolved conflicts at ${found.conflictFiles.join(", ")}: resolve them in \`@\` (\`jj resolve --list\` must print nothing after that) and fold the result into the change before you finish.`,
    );
  if (found.uncommitted) {
    const keepEtaOut =
      " Keep eta's own `.eta/` memory out of the change: pass `-- ~.eta` when sealing, and check `jj show -r @- --stat` lists no `.eta/` path.";
    lines.push(
      found.changes === 0
        ? `- \`@\` in ${path} still holds changes that were never sealed: run \`jj commit -m "<summary>"\` (first delivery) or \`jj squash\` (rework) so the result is in \`@-\` with a stable change id.${keepEtaOut}`
        : `- \`@\` in ${path} holds ${found.changes === 1 ? "1 unsealed change" : `${found.changes} unsealed changes`} (${found.changed.join(", ")}${found.changes > found.changed.length ? ", …" : ""}): seal it with \`jj commit -m "<summary>"\` (first delivery) or \`jj squash\` (rework) so the result is in \`@-\` with a stable change id.${keepEtaOut}`,
    );
  }
  if (found.unpushed > 0) {
    lines.push(
      found.hasRemote
        ? `- ${found.unpushed === 1 ? "1 change" : `${found.unpushed} changes`} up to ${found.headChangeId ?? "the head"} is on no remote: push it, and say where it is in the summary.`
        : `- The repository has no remote, so ${found.unpushed === 1 ? "the change" : `the ${found.unpushed} changes`} up to ${found.headChangeId ?? "the head"} ${found.unpushed === 1 ? "is" : "are"} only on this machine: say exactly where it is in the summary.`,
    );
  }
  if (lines.length === 0) return undefined;
  return [
    "Not delivered yet: the user cannot see this without opening your workspace.",
    ...lines,
    "Do it before you end this turn, then post the change id (or where the work is) with comment_task.",
  ].join("\n");
}

/**
 * What `finish_task` refuses with when a task's workspace still has unresolved conflicts: the
 * paths to resolve, how to seal the result, and that nothing has moved yet.
 */
export function jjConflictRefusal(
  files: readonly string[],
  path: string,
): string {
  const where =
    files.length === 0
      ? `the workspace \`${path}\` has unresolved conflicts`
      : `the workspace \`${path}\` has unresolved conflicts at ${files.map((file) => `\`${file}\``).join(", ")}`;
  return [
    `Refusing to finish: ${where}. Nothing was recorded and the task was not moved to review.`,
    'Resolve every conflicted path in `@` until `jj resolve --list` prints nothing, then seal the resolution: on a first delivery run `jj commit -m "<summary>" -- ~.eta`; on a rework run `jj squash -- ~.eta`. Call finish_task again when the workspace has no conflicts.',
  ].join("\n");
}

/**
 * What `finish_task` refuses with when `@` still holds unsealed business edits: the paths and the
 * two sealing commands, with `-- ~.eta` so eta's own memory never rides along.
 */
export function jjUncommittedRefusal(
  files: readonly string[],
  path: string,
): string {
  const holding =
    files.length === 0
      ? `\`@\` in \`${path}\` still holds unsealed changes`
      : `\`@\` in \`${path}\` still holds unsealed changes (${files.map((file) => `\`${file}\``).join(", ")})`;
  return [
    `Refusing to finish: ${holding}. Nothing was recorded and the task was not moved to review.`,
    'Seal them before delivering: on a first delivery run `jj commit -m "<summary>" -- ~.eta`; on a rework run `jj squash -- ~.eta`. The `-- ~.eta` fileset keeps eta\'s own `.eta/` memory out of the change. Call finish_task again once `@` is clean.',
  ].join("\n");
}

/**
 * What `finish_task` refuses with when a sealed business change carries `.eta/` paths: the paths,
 * and the commands that remove them from the change without losing the work.
 */
export function jjEtaMixedRefusal(input: {
  changeIds: readonly string[];
  paths: readonly string[];
  path: string;
}): string {
  const changes = input.changeIds;
  const listed =
    changes.map((changeId) => `\`${changeId}\``).join(", ") ||
    "the task's sealed change";
  const first = changes[0];
  const restore =
    first === undefined
      ? "jj restore --changes-in <change> -- .eta"
      : `jj restore --changes-in ${first} -- .eta`;
  const each =
    changes.length > 1
      ? ` on each of ${listed}`
      : first === undefined
        ? ""
        : ` on ${listed}`;
  return [
    `Refusing to finish: the sealed task change ${listed} in \`${input.path}\` mixes eta's own memory into the work: ${input.paths.map((path) => `\`${path}\``).join(", ")}. Nothing was recorded and the task was not moved to review.`,
    `Remove \`.eta/\` from the change before finishing: run \`${restore}\`${each} to drop those paths from it (or \`jj squash --from <change> --into <its parent> -- .eta\` to move them into the parent), check \`jj show -r <change> --stat\` lists no \`.eta/\` path, then call finish_task again. Pass \`-- ~.eta\` to \`jj commit\` and \`jj squash\` so eta's memory never lands in the task's change.`,
  ].join("\n");
}

/**
 * What `finish_task` refuses with when a rework moved the task's head to a new change id instead of
 * folding into the delivered one: both ids and how to fold the rework back.
 */
export function jjHeadDriftRefusal(input: {
  previous: string;
  next: string;
  path: string;
}): string {
  return [
    `Refusing to finish: this task previously delivered change \`${input.previous}\`, but its workspace \`${input.path}\` now has \`${input.next}\` as its head: the rework committed a new change instead of folding into the delivered one. Nothing was recorded and the task was not moved to review.`,
    `Fold the rework back into \`${input.previous}\` and drop the extra change: with the rework in \`@\` run \`jj squash --into ${input.previous} -- ~.eta\`; if it is already sealed as \`${input.next}\`, run \`jj squash --from ${input.next} --into ${input.previous} -m "<summary>" -- ~.eta\`. Confirm the head's change id is \`${input.previous}\` again, then call finish_task again.`,
  ].join("\n");
}
