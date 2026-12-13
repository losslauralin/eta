/**
 * What an executor is told about its `jj` workspace and about delivering its result.
 *
 * The protocol is `jj`'s own: work in `@`, then seal it (`jj commit` on a first delivery, `jj
 * squash` on a rework) so the result is a change with a stable change id and `@` is blank again.
 * An integration task works above a `private: megamerge` commit and folds every fix back into the
 * track that owns the code, never into the megamerge.
 *
 * The guardrails at the end of every workspace block are the ones that keep one workspace from
 * destroying another: history-wide rewrites and stacking aliases are not allowed here, and no
 * bare `git` command is run in a repository `jj` owns.
 */
import type { JjProjectConfig, JjTaskKind } from "./store";

/** What prompts may say about the workspace an executor works in. */
export interface JjPromptState {
  kind: JjTaskKind;
  workspaceName: string;
  workspacePath: string;
  baseChangeIds: readonly string[];
  headChangeId: string | null;
  megamergeChangeId: string | null;
  megamergeOwnedByTask: boolean;
}

/** What a settled workspace still holds that the user cannot see, for `finish_task`'s note. */
export interface JjUndelivered {
  kind: JjTaskKind;
  hasConflict: boolean;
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
  /** An integration task's megamerge is an unedited, conflict-free merge. */
  megamergeClean?: boolean | undefined;
  /** Something above the megamerge is not clean (a stray commit or an unfolded `@`). */
  dirtyMegamerge?: boolean | undefined;
}

const list = (values: readonly string[]): string =>
  values.length === 0 ? "none recorded" : values.join(", ");

/** A state shaped for the guardrails when the caller has none: they still apply. */
const emptyState = (branch: string | null): JjPromptState => ({
  kind: "track",
  workspaceName: branch ?? "the task's workspace",
  workspacePath: "",
  baseChangeIds: [],
  headChangeId: null,
  megamergeChangeId: null,
  megamergeOwnedByTask: false,
});

/** The rules every workspace block ends with. */
const guardrails = (state: JjPromptState): string[] => [
  "Rules of this workspace, which the platform does not relax:",
  "- Use `jj` for everything. Never run a bare `git` command, even when the repository is colocated: `jj` owns the working copies and a stray index write corrupts them.",
  "- Never rewrite history repo-wide (an operation-level undo or restore). Every workspace of this repository shares one operation log, and other tasks are working in it.",
  "- Never run stacking or aliasing commands (the user's `jj` config aliases) against a merge or a `private:*` commit. Use the `jj` subcommands the delivery instructions name.",
  state.kind === "integration"
    ? "- Never edit, describe, amend or squash into the megamerge itself: it stays an empty merge of the tracks it joins."
    : "- Keep the change this task produced at a stable change id: `jj commit` first, `jj squash` on rework, and never amend `@-` into `@`.",
];

/**
 * Where a run works, in the words it is told. `branch` is the label the caller recorded (the
 * task's change, or the megamerge an integration task works above).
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
    return `You work in ${cwd}, an isolated jj workspace of the project on ${branch}.`;
  }
  if (state.kind === "integration") {
    return [
      `You work in ${cwd}, an isolated jj workspace (\`${state.workspaceName}\`) positioned above the megamerge \`${state.megamergeChangeId ?? "unknown"}\` — ${branch}.`,
      `That megamerge merges the tasks this one waits for; its parents are the changes ${list(state.baseChangeIds)}. Your own working copy \`@\` is blank, on top of it.`,
    ].join("\n");
  }
  return [
    `You work in ${cwd}, an isolated jj workspace (\`${state.workspaceName}\`) of the project.`,
    `The task's change is \`${state.headChangeId ?? "not sealed yet"}\`, based on ${list(state.baseChangeIds)}. Your working copy \`@\` is the change you are writing.`,
  ].join("\n");
}

/**
 * How the executor puts its result where the user can see it, by the kind of workspace and by
 * whether the change is sealed yet.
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

  if (state?.kind === "integration") {
    lines.push(
      "This is the workflow's integration task: it does not produce a change of its own.",
      `- Run the integration checks in the blank \`@\` above the megamerge \`${state.megamergeChangeId ?? ""}\`.`,
      "- A fix for a track belongs to that track: fold it back with `jj absorb`, or with `jj squash --into <upstream_change_id> -u` when `jj absorb` cannot place it. Then leave the megamerge empty and its descendants empty.",
      "- Never run `jj commit` above the megamerge, never edit, describe, amend or squash into the megamerge itself, and never abandon it.",
      "- The megamerge is reviewed as a whole; do not push or open a pull request from here. Report what you integrated and what you ran in the summary.",
    );
    lines.push("", ...guardrails(state));
    return lines.join("\n");
  }

  const megamerge = projectConfig?.megamergeChangeId ?? null;
  if (megamerge !== null && projectConfig?.autoAttachToMegamerge === true) {
    lines.push(
      `This project integrates through the persistent megamerge \`${megamerge}\`, which is attached to your change automatically when you finish. Do not push to a remote and do not open a pull request; the megamerge is where the user sees this work.`,
    );
  } else if (projectConfig?.requireRemotePush !== true) {
    lines.push(
      "Finish locally: do not push to a remote and do not open a pull request. The user reviews the change in this workspace, and the summary says which change id holds it.",
    );
  } else {
    lines.push(
      "This project requires the change to reach a remote. Push it (a bookmark of its own) and put the bookmark's name in the summary; do not merge unless the task says to.",
    );
  }

  if (again) {
    lines.push(
      "- Edit in the blank `@` of the workspace, verify, then fold the edits into the change with `jj squash`. `jj squash` keeps the change id of `@-`, moves its commit id, and leaves `@` blank again: the downstream tasks and the megamerge follow the change id, so they are not churned by the attempt.",
      "- Your result is the change `@-` after the squash; say its change id and what you verified in the summary, then call finish_task.",
    );
  } else {
    lines.push(
      '- Write the change in `@` and verify it there (run the cheap checks the task names), then seal it with `jj commit -m "<concise summary>"`. That leaves the deliverable in `@-` with a stable change id and `@` blank, which is what downstream tasks and the megamerge are built on.',
      "- Your result is the change `@-` after that commit; say its change id and what you verified in the summary, then call finish_task.",
    );
  }
  lines.push("", ...guardrails(state ?? emptyState(branch)));
  return lines.join("\n");
}

/**
 * What `finish_task` adds when the workspace still holds work the user cannot see. The task is
 * already in review by then; this says what to fix before the turn ends.
 */
export function jjUndeliveredNote(
  found: JjUndelivered,
  path: string,
): string | undefined {
  const lines: string[] = [];
  if (found.hasConflict)
    lines.push(
      `- The workspace has unresolved conflicts: resolve them in \`@\` and fold the result into the change before you finish.`,
    );
  if (found.kind === "integration") {
    if (found.dirtyMegamerge === true)
      lines.push(
        `- Something above the megamerge is not clean${found.changed.length === 0 ? "" : ` (${found.changed.join(", ")})`}: fold each fix into the track that owns the code with \`jj absorb\` or \`jj squash --into <upstream_change_id> -u\`, and leave the megamerge and its descendants empty.`,
      );
    if (found.megamergeClean === false)
      lines.push(
        `- The megamerge itself is not an empty, conflict-free merge: it may only borrow content from its parents, so move your edits to the owning track and restore it.`,
      );
  } else if (found.uncommitted) {
    lines.push(
      found.changes === 0
        ? `- \`@\` in ${path} still holds changes that were never sealed: run \`jj commit -m "<summary>"\` (first delivery) or \`jj squash\` (rework) so the result is in \`@-\` with a stable change id.`
        : `- \`@\` in ${path} holds ${found.changes === 1 ? "1 unsealed change" : `${found.changes} unsealed changes`} (${found.changed.join(", ")}${found.changes > found.changed.length ? ", …" : ""}): seal it with \`jj commit -m "<summary>"\` (first delivery) or \`jj squash\` (rework) so the result is in \`@-\` with a stable change id.`,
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
