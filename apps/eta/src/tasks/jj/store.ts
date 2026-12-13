/**
 * The `jj` state of projects and tasks, inside the product's own database.
 *
 * Option C: two tables created with `CREATE TABLE IF NOT EXISTS` on the `eta.sqlite` connection
 * the host already opened. No file in `src/migrations/`, so no number to collide with upstream
 * and nothing in `eta_migrations` that an upstream build would find ahead of it; the tables ride
 * along in every `VACUUM INTO` backup of the database instead of drifting apart from `task` in a
 * second file.
 *
 * No foreign keys either, on purpose. A task or a project row may be rebuilt by an upstream
 * migration (`-- eta: foreign keys off`, `DROP TABLE`, `PRAGMA foreign_key_check`), and a fork
 * table pointing at it would make that migration fail on somebody's real data. Rows whose task or
 * project is gone are swept by `sweepOrphans()` instead — on startup and after a workspace is
 * removed.
 *
 * A repository may also carry static defaults in `.eta/jj.json`, read only when the database has
 * no config for that project. They are defaults for a checkout, not user state: nothing writes
 * them, and the database always wins.
 */
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A task workspace is either a track (one task's work) or an integration (a merge of tracks). */
export type JjTaskKind = "track" | "integration";

/** What a project's `jj` setup is, as the user configured it. */
export interface JjProjectConfig {
  projectId: string;
  /** The revset a task starts from when the task names no base; `trunk()` by default. */
  defaultBaseRevset: string;
  /** The persistent megamerge of this project, when the project has one. */
  megamergeChangeId: string | null;
  /** Attach a track's produced change to `megamergeChangeId` when it settles cleanly. */
  autoAttachToMegamerge: boolean;
  /** A command run once in a fresh task workspace (a dependency link, a codegen step). */
  setupCommand: string | null;
  /** Delivering a task requires its changes to be on a remote, not only on this machine. */
  requireRemotePush: boolean;
  updatedAt: number;
}

/** The fields a project's config may be set to; everything else keeps its value. */
export interface JjProjectConfigPatch {
  projectId: string;
  defaultBaseRevset?: string | undefined;
  megamergeChangeId?: string | null | undefined;
  autoAttachToMegamerge?: boolean | undefined;
  setupCommand?: string | null | undefined;
  requireRemotePush?: boolean | undefined;
}

/** One task's `jj` workspace, as it is last known. */
export interface JjTaskState {
  taskId: string;
  projectId: string;
  machineId: string;
  taskNumber: number;
  kind: JjTaskKind;
  workspaceName: string;
  workspacePath: string;
  /** The changes the workspace's `@` was positioned on when it was made. */
  baseChangeIds: string[];
  headChangeId: string | null;
  headCommitId: string | null;
  megamergeChangeId: string | null;
  /** The megamerge was created by this task and is abandoned with it when clean. */
  megamergeOwnedByTask: boolean;
  /** The last settle found non-empty edits left in `@`. */
  uncommittedWorkingCopy: boolean;
  hasConflict: boolean;
  /** An integration workspace's megamerge, or something above it, was not clean. */
  dirtyMegamerge: boolean;
  strayChangeIds: string[];
  updatedAt: number;
}

/** The task record a new state is written from. */
export interface JjTaskStateInput
  extends Omit<
    JjTaskState,
    | "uncommittedWorkingCopy"
    | "hasConflict"
    | "dirtyMegamerge"
    | "strayChangeIds"
    | "updatedAt"
  > {
  uncommittedWorkingCopy?: boolean | undefined;
  hasConflict?: boolean | undefined;
  dirtyMegamerge?: boolean | undefined;
  strayChangeIds?: readonly string[] | undefined;
}

/** What `.eta/jj.json` may say: static defaults for a checkout, never user state. */
export interface JjRepoDefaults {
  defaultBaseRevset?: string;
  setupCommand?: string;
  autoAttachToMegamerge?: boolean;
  requireRemotePush?: boolean;
}

/** The config of a project nothing has configured yet. */
export const DEFAULT_JJ_PROJECT_CONFIG = {
  defaultBaseRevset: "trunk()",
  megamergeChangeId: null,
  autoAttachToMegamerge: false,
  setupCommand: null,
  requireRemotePush: false,
} as const satisfies Omit<JjProjectConfig, "projectId" | "updatedAt">;

const PROJECT_COLUMNS = `project_id, default_base_revset, megamerge_change_id, auto_attach_to_megamerge,
  setup_command, require_remote_push, updated_at`;

const TASK_COLUMNS = `task_id, project_id, machine_id, task_number, kind, workspace_name, workspace_path,
  base_change_ids_json, head_change_id, head_commit_id, megamerge_change_id,
  megamerge_owned_by_task, uncommitted_working_copy, has_conflict, dirty_megamerge,
  stray_change_ids_json, updated_at`;

interface ProjectRow {
  project_id: string;
  default_base_revset: string;
  megamerge_change_id: string | null;
  auto_attach_to_megamerge: number;
  setup_command: string | null;
  require_remote_push: number;
  updated_at: number;
}

interface TaskRow {
  task_id: string;
  project_id: string;
  machine_id: string;
  task_number: number;
  kind: string;
  workspace_name: string;
  workspace_path: string;
  base_change_ids_json: string;
  head_change_id: string | null;
  head_commit_id: string | null;
  megamerge_change_id: string | null;
  megamerge_owned_by_task: number;
  uncommitted_working_copy: number;
  has_conflict: number;
  dirty_megamerge: number;
  stray_change_ids_json: string;
  updated_at: number;
}

const projectOf = (row: ProjectRow): JjProjectConfig => ({
  projectId: row.project_id,
  defaultBaseRevset: row.default_base_revset,
  megamergeChangeId: row.megamerge_change_id,
  autoAttachToMegamerge: row.auto_attach_to_megamerge === 1,
  setupCommand: row.setup_command,
  requireRemotePush: row.require_remote_push === 1,
  updatedAt: row.updated_at,
});

const changeIdsOf = (json: string): string[] => {
  const parsed: unknown = JSON.parse(json);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry) => typeof entry === "string")
  ) {
    throw new Error(
      `a jj row holds something that is not a change id list: ${json}`,
    );
  }
  return parsed;
};

const taskOf = (row: TaskRow): JjTaskState => ({
  taskId: row.task_id,
  projectId: row.project_id,
  machineId: row.machine_id,
  taskNumber: row.task_number,
  kind: row.kind === "integration" ? "integration" : "track",
  workspaceName: row.workspace_name,
  workspacePath: row.workspace_path,
  baseChangeIds: changeIdsOf(row.base_change_ids_json),
  headChangeId: row.head_change_id,
  headCommitId: row.head_commit_id,
  megamergeChangeId: row.megamerge_change_id,
  megamergeOwnedByTask: row.megamerge_owned_by_task === 1,
  uncommittedWorkingCopy: row.uncommitted_working_copy === 1,
  hasConflict: row.has_conflict === 1,
  dirtyMegamerge: row.dirty_megamerge === 1,
  strayChangeIds: changeIdsOf(row.stray_change_ids_json),
  updatedAt: row.updated_at,
});

/** The file a checkout may add to name its own static `jj` defaults. */
const REPO_DEFAULTS_FILE = join(".eta", "jj.json");

function stringField(value: unknown, field: string, source: string): string {
  if (typeof value !== "string")
    throw new Error(`${source}: \`${field}\` must be a string`);
  return value;
}

function booleanField(value: unknown, field: string, source: string): boolean {
  if (typeof value !== "boolean")
    throw new Error(`${source}: \`${field}\` must be a boolean`);
  return value;
}

/**
 * The defaults a checkout names in `.eta/jj.json`, for a project the database has not configured.
 *
 * A missing file is simply no defaults; a file that is there and wrong is an error, because a
 * silently ignored config is a user wondering why their setup command never ran.
 */
export function readRepoDefaults(projectPath: string): JjRepoDefaults {
  let text: string;
  try {
    text = readFileSync(join(projectPath, REPO_DEFAULTS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const source = join(projectPath, REPO_DEFAULTS_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${source} is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${source} must hold a JSON object`);
  }
  const fields = parsed as Record<string, unknown>;
  const defaults: JjRepoDefaults = {};
  if (fields.defaultBaseRevset !== undefined) {
    defaults.defaultBaseRevset = stringField(
      fields.defaultBaseRevset,
      "defaultBaseRevset",
      source,
    );
  }
  if (fields.setupCommand !== undefined) {
    defaults.setupCommand = stringField(
      fields.setupCommand,
      "setupCommand",
      source,
    );
  }
  if (fields.autoAttachToMegamerge !== undefined) {
    defaults.autoAttachToMegamerge = booleanField(
      fields.autoAttachToMegamerge,
      "autoAttachToMegamerge",
      source,
    );
  }
  if (fields.requireRemotePush !== undefined) {
    defaults.requireRemotePush = booleanField(
      fields.requireRemotePush,
      "requireRemotePush",
      source,
    );
  }
  return defaults;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS eta_jj_project (
    project_id TEXT PRIMARY KEY,
    default_base_revset TEXT NOT NULL DEFAULT 'trunk()',
    megamerge_change_id TEXT,
    auto_attach_to_megamerge INTEGER NOT NULL DEFAULT 0,
    setup_command TEXT,
    require_remote_push INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS eta_jj_task (
    task_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    task_number INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'track',
    workspace_name TEXT NOT NULL,
    workspace_path TEXT NOT NULL,
    base_change_ids_json TEXT NOT NULL DEFAULT '[]',
    head_change_id TEXT,
    head_commit_id TEXT,
    megamerge_change_id TEXT,
    megamerge_owned_by_task INTEGER NOT NULL DEFAULT 0,
    uncommitted_working_copy INTEGER NOT NULL DEFAULT 0,
    has_conflict INTEGER NOT NULL DEFAULT 0,
    dirty_megamerge INTEGER NOT NULL DEFAULT 0,
    stray_change_ids_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_eta_jj_task_project_number
    ON eta_jj_task (project_id, task_number)`,
] as const;

export class JjStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
    for (const statement of SCHEMA) db.exec(statement);
  }

  /** True when the upstream table exists; a database before migrations has neither. */
  #hasTable(name: string): boolean {
    return (
      this.#db
        .query<{ name: string }, [string]>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(name) !== null
    );
  }

  /**
   * Removes the rows whose task or project no longer exists.
   *
   * Called once at startup and after a workspace is removed. It is the whole reason these tables
   * need no foreign keys: an upstream migration that rebuilds `task` cannot be blocked by a fork
   * table, and the leftovers go on the next sweep instead of staying forever.
   */
  sweepOrphans(): { tasks: number; projects: number } {
    if (!this.#hasTable("task") || !this.#hasTable("project")) {
      return { tasks: 0, projects: 0 };
    }
    const tasks = this.#db
      .query<never, []>(
        "DELETE FROM eta_jj_task WHERE task_id NOT IN (SELECT id FROM task)",
      )
      .run().changes;
    const projects = this.#db
      .query<never, []>(
        "DELETE FROM eta_jj_project WHERE project_id NOT IN (SELECT id FROM project)",
      )
      .run().changes;
    return { tasks, projects };
  }

  /**
   * A project's config: the database row, else the checkout's `.eta/jj.json`, else the defaults.
   *
   * `projectPath` is where to look for the file; it is only read when the database has no row.
   */
  getProjectConfig(projectId: string, projectPath?: string): JjProjectConfig {
    const row = this.#db
      .query<ProjectRow, [string]>(
        `SELECT ${PROJECT_COLUMNS} FROM eta_jj_project WHERE project_id = ?`,
      )
      .get(projectId);
    if (row !== null) return projectOf(row);
    const defaults =
      projectPath === undefined ? {} : readRepoDefaults(projectPath);
    return {
      projectId,
      ...DEFAULT_JJ_PROJECT_CONFIG,
      ...defaults,
      updatedAt: 0,
    };
  }

  /** Writes the fields given; every other field keeps its current value. */
  upsertProjectConfig(patch: JjProjectConfigPatch): JjProjectConfig {
    const current = this.getProjectConfig(patch.projectId);
    const next: JjProjectConfig = {
      projectId: patch.projectId,
      defaultBaseRevset: patch.defaultBaseRevset ?? current.defaultBaseRevset,
      megamergeChangeId:
        patch.megamergeChangeId === undefined
          ? current.megamergeChangeId
          : patch.megamergeChangeId,
      autoAttachToMegamerge:
        patch.autoAttachToMegamerge ?? current.autoAttachToMegamerge,
      setupCommand:
        patch.setupCommand === undefined
          ? current.setupCommand
          : patch.setupCommand,
      requireRemotePush: patch.requireRemotePush ?? current.requireRemotePush,
      updatedAt: Date.now(),
    };
    this.#db
      .query<
        never,
        [string, string, string | null, number, string | null, number, number]
      >(
        `INSERT INTO eta_jj_project (${PROJECT_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET
           default_base_revset = excluded.default_base_revset,
           megamerge_change_id = excluded.megamerge_change_id,
           auto_attach_to_megamerge = excluded.auto_attach_to_megamerge,
           setup_command = excluded.setup_command,
           require_remote_push = excluded.require_remote_push,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.projectId,
        next.defaultBaseRevset,
        next.megamergeChangeId,
        next.autoAttachToMegamerge ? 1 : 0,
        next.setupCommand,
        next.requireRemotePush ? 1 : 0,
        next.updatedAt,
      );
    return next;
  }

  getTask(taskId: string): JjTaskState | undefined {
    const row = this.#db
      .query<TaskRow, [string]>(
        `SELECT ${TASK_COLUMNS} FROM eta_jj_task WHERE task_id = ?`,
      )
      .get(taskId);
    return row === null ? undefined : taskOf(row);
  }

  getTaskByNumber(
    projectId: string,
    taskNumber: number,
  ): JjTaskState | undefined {
    const row = this.#db
      .query<TaskRow, [string, number]>(
        `SELECT ${TASK_COLUMNS} FROM eta_jj_task WHERE project_id = ? AND task_number = ?`,
      )
      .get(projectId, taskNumber);
    return row === null ? undefined : taskOf(row);
  }

  listProjectTasks(projectId: string): JjTaskState[] {
    return this.#db
      .query<TaskRow, [string]>(
        `SELECT ${TASK_COLUMNS} FROM eta_jj_task WHERE project_id = ? ORDER BY task_number`,
      )
      .all(projectId)
      .map(taskOf);
  }

  /** Writes a task's workspace state, keeping the last settle's findings unless they are given. */
  upsertTask(input: JjTaskStateInput): JjTaskState {
    const current = this.getTask(input.taskId);
    const next: JjTaskState = {
      ...input,
      uncommittedWorkingCopy:
        input.uncommittedWorkingCopy ??
        current?.uncommittedWorkingCopy ??
        false,
      hasConflict: input.hasConflict ?? current?.hasConflict ?? false,
      dirtyMegamerge: input.dirtyMegamerge ?? current?.dirtyMegamerge ?? false,
      strayChangeIds:
        input.strayChangeIds === undefined
          ? (current?.strayChangeIds ?? [])
          : [...input.strayChangeIds],
      updatedAt: Date.now(),
    };
    this.#db
      .query<
        never,
        [
          string,
          string,
          string,
          number,
          string,
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
          number,
          number,
          number,
          number,
          string,
          number,
        ]
      >(
        `INSERT INTO eta_jj_task (${TASK_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id) DO UPDATE SET
           project_id = excluded.project_id,
           machine_id = excluded.machine_id,
           task_number = excluded.task_number,
           kind = excluded.kind,
           workspace_name = excluded.workspace_name,
           workspace_path = excluded.workspace_path,
           base_change_ids_json = excluded.base_change_ids_json,
           head_change_id = excluded.head_change_id,
           head_commit_id = excluded.head_commit_id,
           megamerge_change_id = excluded.megamerge_change_id,
           megamerge_owned_by_task = excluded.megamerge_owned_by_task,
           uncommitted_working_copy = excluded.uncommitted_working_copy,
           has_conflict = excluded.has_conflict,
           dirty_megamerge = excluded.dirty_megamerge,
           stray_change_ids_json = excluded.stray_change_ids_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.taskId,
        next.projectId,
        next.machineId,
        next.taskNumber,
        next.kind,
        next.workspaceName,
        next.workspacePath,
        JSON.stringify(next.baseChangeIds),
        next.headChangeId,
        next.headCommitId,
        next.megamergeChangeId,
        next.megamergeOwnedByTask ? 1 : 0,
        next.uncommittedWorkingCopy ? 1 : 0,
        next.hasConflict ? 1 : 0,
        next.dirtyMegamerge ? 1 : 0,
        JSON.stringify(next.strayChangeIds),
        next.updatedAt,
      );
    return next;
  }

  deleteTask(taskId: string): void {
    this.#db
      .query<never, [string]>("DELETE FROM eta_jj_task WHERE task_id = ?")
      .run(taskId);
  }
}
