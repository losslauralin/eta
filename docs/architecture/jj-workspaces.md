# jj workspaces

In this fork a task's workspace is a **`jj` workspace**, not a `git` worktree: one change per task,
no bookmark, and the project's own checkout untouched. This document is the fork's account of that
kernel — who may move which `@`, how a task's parents are decided, what `done` and `requireDone`
mean for code, where the produced change is found, what happens when an upstream is reworked, and
what a task agent's `jj` may not do. It is the truth source for the fork; upstream's
[Tasks](tasks.md) still describes the git worktree world and the fork does not change it.

The code is `apps/eta/src/tasks/jj/`: `primitives.ts` (every `jj` invocation), `lifecycle.ts`
(workspaces, parents, settlement), `store.ts` (the two tables), `prompts.ts` (what an executor is
told), `wrapper.ts` (the guarded `jj` an agent's `PATH` starts with). The seam upstream code calls
is `apps/eta/src/tasks/workspace.ts`: the names it has always used (`prepareWorktree`,
`removeWorktree`, `undelivered`, `workspaceChooser`) are kept, and each delegates to the kernel. No
wire action, payload or card carries jj vocabulary beyond the `branch` label the task already had.

## What a task's workspace is

- **Change-per-task.** The workspace is named `eta-task-<number>` and lives at
  `<data dir>/worktrees/<project id>/task-<number>` (`~/.eta/worktrees/…` on a daemon's machine):
  outside the project directory, a function of the task, so a rerun finds its way back to the same
  files. `branch` is recorded as `eta/task-<number>` and is a **label, not a bookmark**: nothing
  checks it out, nothing moves it, and delivery does not depend on it.
- **`@` is the task's work.** A run starts in the workspace (or in the project's subdirectory
  inside it, for a project that is a directory of a larger repository — `findJjPrefix`), writes
  into `@`, and seals it: `jj commit -m "…"` on a first delivery, `jj squash -- ~.eta` on a rework.
  After sealing, the task's change is `@-` and `@` is blank again.
- **`local` mode** is unchanged: the executor works in the project's directory itself, and none of
  this applies. `worktree` mode is offered when the project is a `jj` repository and refused at
  proposal time when it is not, so the agent hears it then instead of in a failed run.
- **Made once, found again.** A first run makes the workspace; a comment-driven run keeps it as it
  is (repairing it if a sibling rewrote what it sits on); a rerun re-cuts it (see
  [Rerun](#rerun)). A task that is archived, deleted or finished has the workspace removed only
  when it is clean — unresolved conflicts or unsealed edits keep it for the user to look at.

## Who may move `@`

| Entity                     | Its `@`                                | Rules                                                                                                                                                                                                                                                                                                                                          |
| -------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The user and a group agent | the project's own checkout (`default`) | They are the only ones who may move it. eta's backend never does: every topology, base and `heads(...)` read it makes against the checkout passes `--ignore-working-copy`.                                                                                                                                                                     |
| A task's executor agent    | its own `eta-task-<number>` workspace  | One `@` per task, advancing in one direction: it produces its own change and may not absorb, amend or rewrite an upstream change. Sealing and conflict detection run **in the workspace** (no `--ignore-working-copy`), so they see what is on disk. Its subprocesses run under the guarded wrapper (see [Guarded wrapper](#guarded-wrapper)). |
| eta's own `jj` calls       | the same workspace, through `runJj`    | `ETA_JJ_RAW=1`, `--no-pager --color=never`, a fixed timeout, and the repository lock.                                                                                                                                                                                                                                                          |
| A human terminal           | anything                               | The native `jj`, unwrapped: `megamerge`, `absorb`, `op restore`, `git push` are all theirs to use (see [In a terminal](#in-a-terminal-as-a-human)).                                                                                                                                                                                            |

`default` is protected in code: `forgetWorkspace` refuses the name `default` before `jj` is asked,
so no code path can take the project's own checkout out of its repository.

## Parents: mixed dependencies and multi-parent fan-in

`resolveTaskParents` (`lifecycle.ts`) decides what a task's `@` is placed on. In order:

1. **A task that named a `base`** is the escape hatch: `@` starts from exactly that revision
   (`eta/task-<N>` — another task's produced change, or any revset), whatever its dependencies
   produced. It still waits for its dependencies; it just does not inherit their code.
2. **Otherwise every dependency that produced code takes part**, `in_review` or `done` alike. A
   dependency with no produced change (`headChangeId` null: research, a suggestion, a `local`
   task) takes no part — and does not pull the baseline in either, so no empty merge is made on its
   account.
3. **When a code dependency is `done`**, the project's baseline joins the parents: its code may be
   squashed into the baseline by then, and its own change may be gone.
4. With no code dependency at all, the parents are the baseline alone.

Dependencies are looked up once, in one `jj log` over
`present(change_id(<id>)) | …`, which is also how divergence is found (a change id several commits
share cannot be logged as a revision at all). Then:

- a **divergent** dependency is an error, not a guess;
- a **live** dependency whose change no commit carries any more is an error;
- a **`done`** dependency whose change is gone is tolerated — the baseline carries its code;
- the survivors plus the baseline go through `heads(<ids> | …)` (over **commit ids**, because a
  change id cannot be named while it is divergent), so a chain or a diamond collapses to the one or
  two revisions `@` actually needs.

The result is `parents` (change ids, already through `heads(...)`) and, in the same breath, the
boundary of the task's own work: `baseChangeIds` with `baseCommitIds` as their fingerprint.

`jj workspace add <dir> --name eta-task-<N> -r <p1> -r <p2> …` then makes `@` a merge of those
parents, inside `withRepoLock`. A merge whose parents touched the same paths arrives conflicted,
which is handled explicitly (see [Producing the result](#producing-the-result)).

| Dependencies                                                                 | parents                              | What guarantees it                                   |
| ---------------------------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------- |
| `[A (in_review, cA), B (research, done, null), C (suggestion, done, null)]`  | `[cA]`                               | research and suggestions never pull the mainline in  |
| `[A (done, cA merged into M1), B (in_review, cB on M0), C (research, null)]` | `heads(cA \| cB \| M1)` → `[M1, cB]` | merged and unmerged code are both inherited          |
| `[A (done, cA reviewed but not merged), B (research, null)]`                 | `heads(cA \| M0)` → `[cA]`           | acceptance (`done`) is decoupled from being merged   |
| `[B (research, done), C (suggestion, done)]`                                 | `[baseline]`                         | no empty merge is made for dependencies with no code |
| `[A, B, C]` with `base: "custom-task-jj"`                                    | `[custom-task-jj]`                   | the escape hatch: a named base wins over inheritance |

### Which base, when nothing is named

The project's default base is resolved in this order — the first that is set wins:

1. the **task's own** `base` (above);
2. `.eta/jj.json` in the checkout (`readRepoDefaults`): `defaultBaseRevset`, `setupCommand`,
   `requireRemotePush` — committed defaults, read-only, part of the checkout;
3. the `eta_jj_project` row (set through the store, one per project);
4. `trunk()`.

`trunk()` is then made concrete by `resolveEffectiveBase`: in a repository with no remote (or no
`main` there) `trunk()` is `root()`, and starting a task on an empty history is not an answer — the
newest non-empty change reachable from `@` that is not a `private:*` bookkeeping commit is used
instead (`LOCAL_BASE_REVSET`). With no non-empty change at all, `root()` is the only honest answer
left.

## `done`, `requireDone` and code

Two different questions, deliberately not the same field:

- **When does the waiting task start?** That is the dependency edge's `require_done`: the default
  starts the dependent once the dependency is `in_review` or `done`; `requireDone` waits for `done`
  only. It says nothing about code.
- **What code does it start from?** That is `headChangeId`: a dependency participates in the
  parents when it produced a change, finished or not. `done` adds one more thing — the baseline,
  for the case where the dependency's code is in the baseline and its change is gone.

So "review is an acceptance point, not a merge point" holds in code: a dependency that is `done`
without being merged still hands its change to the dependent, and a dependency that is `in_review`
hands over its change exactly as it stands. A dependency that never produced code hands over
nothing and costs the dependent nothing.

## Producing the result

What a task produced is **not `@-`**. A worker that resolved a merge conflict and then layered its
work on top produced two changes, `@` may still hold unsealed edits, and `@` may hold only eta's own
memory. `captureTaskRevision` asks the revset instead:

```
(<base_1> | <base_2> | …)::@ ~ (<base_1> | …) ~ empty()
```

- Empty changes are dropped, and so is anything that changed only `.eta/` (`isBusinessPath`): the
  harness writes project memory into whatever directory a session works in, and jj snapshots it, so
  `.eta/` rides along in every workspace and is never what the task produced.
- The heads of what is left are taken: one change under a normal chain, or the resolution plus the
  work when the workspace started conflicted — both are the task's result.
- **More than one head is an error** (`ambiguous-head`), not a coin toss: a downstream task would
  only get one of them. The executor is told to fold them into one change.
- With no state recorded (a bare workspace), the newest non-empty change under `@` is used,
  walking up to 64 steps of ancestors until one changed something other than `.eta/`.
- No business change at all means `head_change_id = null` — that is how a research or review task
  is represented.

`@` itself is reported separately: `uncommittedWorkingCopy` says the executor left edits in `@`
instead of sealing them, and `finish_task`'s note tells it to `jj commit` (first delivery) or
`jj squash` (rework). A `@` holding only `.eta/` is a clean one.

### A workspace that starts conflicted

Several parents that touched the same paths make `@` a conflicted merge before the executor writes
anything. The first prompt lists the unresolved paths (`jj resolve --list`) and asks for the
resolution to be a change of its own: edit the paths in `@`, check `jj diff --stat` shows the
resolution only, then `jj new` and do the task's work in the blank change above it. Settlement then
finds both changes as the task's result, and a downstream task inherits a tree that builds.

## Settlement, and what a downstream is told

`finish_task` moves a task to `in_review`, which runs `settleJjTaskOnReview`:

1. capture the revision (above) in the task's own workspace;
2. if the head **moved** (a new commit id), look at every downstream workspace:
   - **`in_progress`**: never refreshed. Its executor owns that working copy, and adopting a
     rewritten base under it is how work disappears. It is told instead (`jjUpstreamNotice`-style
     note, without waking it) to check `jj evolog` and `jj log -r 'divergent()'` and decide; the
     result's `stale` list reports it;
   - **`in_review`**: refreshed (`jj workspace update-stale`) and also told, because what it
     reported was verified against the base that just moved;
   - anything else (queued, backlog): refreshed silently;
3. record `headChangeId` / `headCommitId` / `uncommitted_working_copy` / `has_conflict` in
   `eta_jj_task`, in one write;
4. add the "not delivered yet" note (unresolved conflicts, unsealed `@`, changes on no remote when
   the project requires a push) to the summary.

A task with running dependents is told so **before** it reworks its change (`jjUpstreamNotice` in
its prompt): rework it as usual with `jj squash -- ~.eta`, but do not reach into their workspaces.
The gate is a warning, not a silent repair: nothing in this kernel moves another task's `@`.

## Rerun

`tasks.rerun` means "start over from scratch". In the kernel that is:

1. recompute the parents by the current rules (`resolveTaskParents` again);
2. `jj new <latest parents…>` in the task's workspace (`positionTrackWorkspace`), under the lock;
3. abandon what the previous attempt left: the changes in `(old bases)..old head`, **only when no
   other task record sits on any of them** (`abandonOrphanedWork`); a downstream that still names
   one of those changes keeps it.

A run woken by a comment is not a rerun: it keeps the workspace and squashes into the change it
already has, which is why the change id survives a rework and downstream tasks are not churned by
it (they follow change ids; only commit ids move).

## Upstream rework, divergence and races

- **One operation log per repository.** Every workspace shares it, so `op restore`, `undo`, `redo`
  and `absorb` are repository-wide and are not commands an agent may run; the wrapper refuses them.
- **Divergence is a hard stop.** `lookupChanges`, `captureTaskRevision` and `businessHeads` all
  detect a change id with several commits and fail with an actionable message (`jj evolog`,
  `jj log -r 'divergent()'`, `jj describe`/`jj rebase` to settle it). Nothing picks a commit on the
  executor's behalf.
- **A gone base is a hard stop too.** A workspace whose recorded base no longer exists (the
  upstream was squashed or abandoned) fails with `missing-base` and the same instructions, rather
  than silently re-basing.
- **Stale, and who repairs it.** `jj workspace update-stale` is only ever run on the workspace
  owned by the caller: a run starting in its own workspace (the automatic retry in `runJj` and the
  repair in `prepareJjWorkspace`), or a non-running downstream at settlement. Reading a workspace
  (`captureTaskRevision`) reports `stale` instead of repairing it.
- **One repository, one mutation at a time.** `withRepoLock` serializes mutating commands per
  machine and per **canonical** `.jj/repo` (in a secondary workspace `.jj/repo` is a pointer file,
  and hashing the pointer would give every workspace its own lock — exactly the race the lock
  exists to prevent). It is re-entrant, so a locked primitive may be called from inside another.
  `JJ_OP_HOSTNAME=eta-host` marks the operations eta made, for `jj op log`.

## Guarded wrapper

`jjWrapperScript` (`wrapper.ts`) generates a POSIX `sh` script, and `eta-host` installs it itself:
on every start it writes the script to `<dataDir>/agent-bin/jj` (`installJjWrapper`, atomically,
mode `0755`, skipped when the text is already there) and puts that directory first on its own
`PATH` (`prependPathEntry`), which the sessions it spawns inherit — the entry is taken off again
when the product closes. No packaging installs it, so a host started from a checkout is guarded
too; Windows has no `sh` to run it and keeps the `PATH` it had. The script finds the real `jj` as
the first `jj` on `PATH` that is not one of these wrappers: its own directory, and every other
copy (two hosts on one `PATH` would otherwise hand a call back and forth for good). Humans never run it, and eta's own calls do not
either: `runJj` sets `ETA_JJ_RAW=1`, which `exec`s the binary unchanged.

Why it exists: an agent that runs `jj undo` or `jj op restore` rewrites the operation log of every
workspace in the repository at once, an `absorb` rewrites an upstream change a sibling task sits
on, and a `jj describe` with no message opens an editor no headless agent can answer.

The guard walks the global options (`-R`/`--repository`, `--config`, `--config-file`, `--at-op`,
`--at-operation`, `--color` take a value; `--flag=value` and `-R/path` are attached; an unknown
option is refused) so the subcommand cannot hide behind one, then reads the subcommand and its
first argument:

| Command                                                                       | Refused                                                                           | Allowed                        |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------ |
| `op`, `operation`                                                             | everything else (`restore`, `revert`, `abandon`, …)                               | `log`, `show`                  |
| `workspace`                                                                   | `add`, `forget`, `rename`                                                         | `list`, `update-stale`, `root` |
| `git`                                                                         | `push` unless `ETA_JJ_ALLOW_PUSH=1`; `fetch`, `import`, `export`, `init`, `clone` | the rest                       |
| `undo`, `redo`, `absorb`, `bookmark`, `b`                                     | always                                                                            | —                              |
| the user's stacking aliases (`u`, `tug`, `stack`, `stage`, `restack`, `sync`) | always                                                                            | —                              |

Every allowed command runs with the editors pinned shut:

```sh
JJ_EDITOR=false
exec "$REAL_JJ" --no-pager --color=never \
  --config='ui.editor="false"' \
  --config='ui.diff-editor="false"' \
  --config='ui.merge-editor="false"' "$@"
```

`"false"` is a TOML **string**: jj 0.48 rejects the bare boolean as "editor exited with an error",
and there is no `ui.interactive` setting to set (see `jj-wrapper.test.ts`, which runs the real
`jj 0.48` against the generated script). `JJ_CONFIG` is deliberately left alone so the repository's
`user.name` and `user.email` survive.

`ETA_JJ_ALLOW_PUSH=1` is the delivery step's door, set for one command, not a state an agent may
declare on its own initiative.

## State

Two tables, made by the fork with `CREATE TABLE IF NOT EXISTS` on the host's connection
(`JjStore`, option C) — `apps/eta/src/migrations/` is **not** extended, so `docs/release.md`'s
frozen-migrations rule holds for a fork that extends the app without forking its migrations:

- `eta_jj_project` (`project_id`, `default_base_revset`, `setup_command`, `require_remote_push`,
  `updated_at`): the per-project config; `.eta/jj.json` in the checkout stands before it.
- `eta_jj_task` (`task_id`, `project_id`, `machine_id`, `task_number`, `workspace_name`,
  `workspace_path`, `base_change_ids_json`, `base_commit_ids_json`, `head_change_id`,
  `head_commit_id`, `uncommitted_working_copy`, `has_conflict`, `updated_at`): what the kernel knows
  about one task's workspace. `base_commit_ids` is the fingerprint that tells a later reader the
  base it was cut from has moved; `head_commit_id` is why a rework (`jj squash`, same change id,
  new commit id) still counts as progress for `wait_external`.

Rows for a task or project that no longer exists are swept at startup (`sweepOrphans` in
`product.ts`). The task's own card carries what it always carried: the workspace path and
the `branch` label; the `jj` state stays server-side.

## In a terminal, as a human

The backend has no megamerge tool any more, on purpose: integrating several task changes for a
manual test is the user's move, in the project's own checkout, with the native `jj`:

```sh
# in the project's checkout: a merge of the task changes, without moving any of them
jj new <change A> <change B> <change C>
# resolve what collided, run what you wanted to try, then throw the merge away
jj abandon @
```

`jj absorb` (fold a fix into the right change), `jj op log` / `jj op restore` (undo an operation),
`jj evolog` (what a change used to be), `jj bookmark` and `jj git push` are all available to a human
and all refused to an agent for the same reason: every one of them reaches across workspaces.

## Upstream `docs/architecture/tasks.md`, side by side

Everything there about drafts, cards, the run queue, `finish_task`, comments, background work, usage
and steps still holds: the workspace is the only part the fork replaces. The differences that
matter when reading that document next to this one:

| Upstream `tasks.md`                                                                                     | This fork                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktree` mode makes a **git worktree**, branch `eta/task-<number>`, reusing the branch when it exists | makes a **`jj` workspace** `eta-task-<number>`; `eta/task-<number>` is a recorded label, and there is no bookmark                                                                                   |
| the task's starting point is "the project's current commit"                                             | the parents are decided per dependency: `heads(...)` over every code dependency's change, plus the baseline when one is `done` (see [Parents](#parents-mixed-dependencies-and-multi-parent-fan-in)) |
| the branch is the deliverable; acceptance decides merge / PR / discard                                  | the **change id** is the deliverable; a downstream task follows it, so a rework moves only commit ids                                                                                               |
| "not a repository → `local` only" (a git repository)                                                    | the same check against a `jj` repository (`isJjRepository`)                                                                                                                                         |
| nothing to say about conflicts at creation                                                              | a multi-parent merge can start conflicted; the first prompt says so and asks for the resolution as its own change                                                                                   |
| the worktree is removed / kept by the same rule                                                         | the same rule, and only a clean workspace (no conflict, no unsealed business edits) is removed                                                                                                      |
| delivering means pushing a branch and opening a PR                                                      | delivering means a sealed change in the workspace; a push only when the project requires one, and never a PR from the kernel                                                                        |

## What the static guard holds

`apps/eta/test/jj-guard.test.ts` reads the sources, so a merge that brings a forbidden call back
fails before any test runs a repository. It enforces: no bare `git` command under `tasks/` or in
`projects/files.ts`, `product.ts` or `captain/tools.ts`, and none in the kernel; no `tug`, `undo`,
`op restore` and no stacking alias in the kernel; no `eta_jj_` table in `apps/eta/src/migrations/`
(and the tables made with `CREATE TABLE IF NOT EXISTS` in `store.ts`); `.jj` skipped everywhere
`.git` is (places, the file list, the file watch) and a `.gitignore` whose `node_modules` entry
works in a jj workspace; no `ui.interactive`; no `megamerge` anywhere in the host's sources and the
kernel limited to the five modules v2 left; `wrapper.ts` still generated with its interception
table and its two doors; and `workspace.ts` still a seam that delegates.

Its limits, so nobody trusts it further than it goes: it is a source-text guard. It does not prove
the revsets are right — `jj-integration.test.ts` does that against a real `jj`, and
`jj-wrapper.test.ts` runs the generated wrapper against the real binary.
