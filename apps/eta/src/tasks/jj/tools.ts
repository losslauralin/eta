/**
 * `jj_megamerge`: the one tool an agent needs to manage a project's persistent megamerge.
 *
 * A persistent megamerge is `private: megamerge` change `M` that every finished track attaches
 * to, so the project's review surface is one merge instead of one branch per task. The tool is
 * deliberately small — status, configure, attach, detach, restack — and every action goes
 * through the same primitives the task lifecycle uses, with the same repository lock.
 *
 * Wiring this into the task tool set is a separate, upstream-file change; this module only
 * exports the tool.
 */
import type { HarnessTool, ToolResult } from "@eta/harness";
import type { SshTransport } from "@eta/ssh";
import type { JjProjectConfig, JjStore, JjTaskState } from "./store";
import { defineTool, text, toolError } from "@eta/harness";
import { Type } from "typebox";
import {
  attachToMegamerge,
  checkIntegrationCleanliness,
  detachFromMegamerge,
  isAbandonableMegamerge,
  megamergeParents,
  PRIVATE_MEGAMERGE_PREFIX,
  readRevisions,
  resolveEffectiveBase,
  restackProject,
  runJj,
} from "./primitives";

/** Where a project is and how to reach its machine. */
export interface JjMegamergeProject {
  id: string;
  path: string;
  machineId: string;
}

export interface JjMegamergeDeps {
  jjStore: JjStore;
  /** The project named in the call; `undefined` when there is no such project. */
  project: (projectId: string) => JjMegamergeProject | undefined;
  /** The transport of a machine, as the host reaches it. */
  transport: (machineId: string) => SshTransport;
}

const parameters = Type.Object({
  action: Type.Union(
    [
      Type.Literal("status"),
      Type.Literal("configure"),
      Type.Literal("attach"),
      Type.Literal("detach"),
      Type.Literal("restack"),
    ],
    {
      description:
        "`status` reads the project's megamerge and its tracked tasks; `configure` sets the " +
        "project's config (and with `create`, makes a new persistent megamerge); `attach` and " +
        "`detach` add or drop changes as parents of the megamerge; `restack` fetches and moves " +
        "every mutable stack onto the project's trunk.",
    },
  ),
  projectId: Type.String({
    description: "The project whose megamerge this is.",
  }),
  create: Type.Optional(
    Type.Boolean({
      description:
        "With `configure`: create a new `private: megamerge` commit as the project's persistent " +
        "one, from the configured base. Refused when the project already has one.",
    }),
  ),
  megamergeChangeId: Type.Optional(
    Type.String({
      description:
        "With `configure`: use this existing change as the project's megamerge.",
    }),
  ),
  autoAttachToMegamerge: Type.Optional(
    Type.Boolean({
      description:
        "With `configure`: attach each track that settles cleanly on `in_review` to the megamerge.",
    }),
  ),
  defaultBaseRevset: Type.Optional(
    Type.String({
      description: "With `configure`: the revset a new task starts from.",
    }),
  ),
  setupCommand: Type.Optional(
    Type.String({
      description:
        "With `configure`: a shell command run once in each fresh task workspace (an empty " +
        "string clears it). Its `$ETA_PROJECT_ROOT` and `$ETA_WORKSPACE_DIR` are set.",
    }),
  ),
  requireRemotePush: Type.Optional(
    Type.Boolean({
      description:
        "With `configure`: require a task's changes to reach a remote before it counts as delivered.",
    }),
  ),
  changes: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "With `attach`/`detach`: change ids, or `#<number>` for a task of this project, to add " +
        "to or drop from the megamerge's parents.",
    }),
  ),
});

interface JjMegamergeArgs {
  action: "status" | "configure" | "attach" | "detach" | "restack";
  projectId: string;
  create?: boolean | undefined;
  megamergeChangeId?: string | undefined;
  autoAttachToMegamerge?: boolean | undefined;
  defaultBaseRevset?: string | undefined;
  setupCommand?: string | undefined;
  requireRemotePush?: boolean | undefined;
  changes?: string[] | undefined;
}

/** The label a persistent project megamerge carries; the project's name is not this tool's. */
const PROJECT_MEGAMERGE_LABEL = `${PRIVATE_MEGAMERGE_PREFIX}: project`;

const describeConfig = (config: JjProjectConfig): string[] => [
  `base revset: ${config.defaultBaseRevset}`,
  `persistent megamerge: ${config.megamergeChangeId ?? "none"}`,
  `auto-attach: ${config.autoAttachToMegamerge ? "yes" : "no"}`,
  `setup command: ${config.setupCommand ?? "none"}`,
  `require remote push: ${config.requireRemotePush ? "yes" : "no"}`,
];

const describeTask = (task: JjTaskState): string =>
  `#${task.taskNumber} ${task.kind} head=${task.headChangeId ?? "none"}${task.megamergeChangeId === null ? "" : ` megamerge=${task.megamergeChangeId}`} workspace=${task.workspacePath}${task.dirtyMegamerge ? " (dirty)" : ""}${task.uncommittedWorkingCopy ? " (uncommitted)" : ""}`;

/** Resolves `#<number>` task references and change ids into change ids. */
function changeIdsOf(
  store: JjStore,
  projectId: string,
  refs: readonly string[],
): string[] {
  return refs.map((ref) => {
    const number = /^#?(\d+)$/.exec(ref.trim());
    if (number === null) return ref.trim();
    const task = store.getTaskByNumber(projectId, Number(number[1]));
    if (task?.headChangeId === null || task?.headChangeId === undefined) {
      throw new Error(`task #${number[1]} has no produced change to attach`);
    }
    return task.headChangeId;
  });
}

/**
 * The `jj_megamerge` tool, bound to the product's stores and machines.
 *
 * It returns a harness tool (an agent's tool, not a kernel one) so the caller registers it the
 * way `taskSessionTools` registers its own.
 */
export function jjMegamergeTool(
  deps: JjMegamergeDeps,
): HarnessTool<undefined, typeof parameters> {
  const run = async (args: JjMegamergeArgs): Promise<ToolResult> => {
    const project = deps.project(args.projectId);
    if (project === undefined)
      return toolError(`no project with id ${args.projectId}`);
    const transport = deps.transport(project.machineId);
    const config = deps.jjStore.getProjectConfig(project.id, project.path);

    switch (args.action) {
      case "status": {
        const lines = [`Project ${project.path}`, ...describeConfig(config)];
        let megamerge;
        if (config.megamergeChangeId !== null) {
          const [revision] = await readRevisions(
            transport,
            project.path,
            config.megamergeChangeId,
          ).catch(() => []);
          if (revision === undefined) {
            lines.push(
              `megamerge ${config.megamergeChangeId}: not in the repository any more`,
            );
            megamerge = { changeId: config.megamergeChangeId, found: false };
          } else {
            const parents = await megamergeParents(
              transport,
              project.path,
              config.megamergeChangeId,
            );
            const cleanliness = await checkIntegrationCleanliness(
              transport,
              project.path,
              config.megamergeChangeId,
            );
            lines.push(
              `megamerge ${revision.changeId}: ${revision.empty ? "empty" : "edited"}${revision.conflict ? ", conflicting" : ""}`,
              `parents: ${parents.length === 0 ? "none" : parents.join(", ")}`,
              `strays above it: ${cleanliness.strayChangeIds.length === 0 ? "none" : cleanliness.strayChangeIds.join(", ")}`,
              `abandonable when clean: ${isAbandonableMegamerge(revision) ? "yes" : "no"}`,
            );
            megamerge = {
              changeId: revision.changeId,
              found: true,
              parents,
              ...cleanliness,
            };
          }
        }
        const tasks = deps.jjStore.listProjectTasks(project.id);
        lines.push(
          tasks.length === 0
            ? "tracked tasks: none"
            : `tracked tasks:\n${tasks.map(describeTask).join("\n")}`,
        );
        return text(lines.join("\n"), {
          projectId: project.id,
          config,
          megamerge,
          tasks,
        });
      }

      case "configure": {
        let megamergeChangeId = config.megamergeChangeId;
        if (args.create === true) {
          if (megamergeChangeId !== null) {
            return toolError(
              `project ${project.id} already has the persistent megamerge ${megamergeChangeId}`,
            );
          }
          const base = await resolveEffectiveBase(
            transport,
            project.path,
            args.defaultBaseRevset?.trim() || config.defaultBaseRevset,
          );
          const parents =
            base.kind === "revset" ? [base.revset] : base.changeIds;
          // `--no-edit`: the project's own checkout keeps its working copy where it was; the
          // megamerge is a commit, not a place the user happens to be standing.
          await runJj(transport, project.path, [
            "new",
            ...parents,
            "-m",
            PROJECT_MEGAMERGE_LABEL,
            "--no-edit",
          ]);
          const [created] = await readRevisions(
            transport,
            project.path,
            // A description ends with a newline, so the pattern needs a trailing wildcard.
            `description(glob:"${PROJECT_MEGAMERGE_LABEL}*")`,
          );
          if (created === undefined) {
            throw new Error(
              `jj created no megamerge with the description ${PROJECT_MEGAMERGE_LABEL}`,
            );
          }
          megamergeChangeId = created.changeId;
        } else if (args.megamergeChangeId !== undefined) {
          const named = args.megamergeChangeId.trim();
          if (named === "")
            return toolError("megamergeChangeId cannot be empty");
          const [known] = await readRevisions(transport, project.path, named);
          if (known === undefined) {
            return toolError(`no change ${named} in ${project.path}`);
          }
          megamergeChangeId = known.changeId;
        }
        const saved = deps.jjStore.upsertProjectConfig({
          projectId: project.id,
          ...(args.defaultBaseRevset === undefined
            ? {}
            : { defaultBaseRevset: args.defaultBaseRevset.trim() }),
          ...(args.autoAttachToMegamerge === undefined
            ? {}
            : { autoAttachToMegamerge: args.autoAttachToMegamerge }),
          ...(args.setupCommand === undefined
            ? {}
            : {
                setupCommand:
                  args.setupCommand.trim() === "" ? null : args.setupCommand,
              }),
          ...(args.requireRemotePush === undefined
            ? {}
            : { requireRemotePush: args.requireRemotePush }),
          ...(megamergeChangeId === config.megamergeChangeId
            ? {}
            : { megamergeChangeId }),
        });
        return text(
          [
            `Updated the jj config of ${project.path}.`,
            ...describeConfig(saved),
          ].join("\n"),
          {
            projectId: project.id,
            config: saved,
          },
        );
      }

      case "attach":
      case "detach": {
        const megamergeChangeId = config.megamergeChangeId;
        if (megamergeChangeId === null) {
          return toolError(
            `project ${project.id} has no persistent megamerge; configure one first`,
          );
        }
        const refs = args.changes ?? [];
        if (refs.length === 0) {
          return toolError(
            `\`${args.action}\` needs at least one change in \`changes\``,
          );
        }
        const ids = changeIdsOf(deps.jjStore, project.id, refs);
        const parents =
          args.action === "attach"
            ? await attachToMegamerge(
                transport,
                project.machineId,
                project.path,
                megamergeChangeId,
                ids,
              )
            : await detachFromMegamerge(
                transport,
                project.machineId,
                project.path,
                megamergeChangeId,
                ids,
              );
        return text(
          `Megamerge ${megamergeChangeId} now has ${parents.length} parent${parents.length === 1 ? "" : "s"}: ${parents.join(", ")}.`,
          { projectId: project.id, megamergeChangeId, parents },
        );
      }

      case "restack": {
        const result = await restackProject(
          transport,
          project.machineId,
          project.path,
        );
        return text(
          [
            result.fetched
              ? "Fetched the remote."
              : "No remote is configured, so nothing was fetched.",
            result.rebased
              ? "Rebased every mutable root onto the project's trunk."
              : "Nothing mutable needed rebasing.",
          ].join(" "),
          { projectId: project.id, ...result },
        );
      }
    }
  };

  return defineTool<undefined, typeof parameters>({
    name: "jj_megamerge",
    label: "jj_megamerge",
    description:
      "Manage a project's jj megamerge: `status` reads the persistent megamerge, its parents, " +
      "anything stray above it and the tasks tracked in it; `configure` sets the project's jj " +
      "config (base revset, setup command, remote requirement, auto-attach), and with `create` " +
      "makes a new `private: megamerge` commit; `attach`/`detach` add or drop changes as its " +
      "parents; `restack` fetches and moves the mutable stacks onto trunk. Every action runs " +
      "under the repository's lock, so it never races a task working in the same repository.",
    parameters,
    async execute(args) {
      try {
        return await run(args);
      } catch (error) {
        return toolError(
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  });
}
