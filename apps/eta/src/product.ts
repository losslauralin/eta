import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
/**
 * The product: the stores, the engine, and the plugins that put them on the wire.
 *
 * It is made before the server (the engine's hooks are options of `assembleServer`) and mounted
 * on it afterwards: the plugins need the server's wire and its session host, which only exist
 * then. Between the two, the replies a dead process left in flight are failed, so nothing a client
 * is ever shown says `working` without something working.
 */
import type {
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  InteractionView,
  MessageView,
  PrivateNetworkConfig,
  RoutinesStatus,
} from "@eta/client-contracts";
import type { McpHostOptions } from "@eta/daemon";
import type { Places } from "@eta/places";
import type { AcpRuntimes } from "@eta/runtime-acp";
import type {
  AssembledServer,
  RemoteSessions,
  RuntimeExtras,
  SessionMeta,
  WebSearchSecretConfig,
  WebSocketEndpoint,
  WireService,
} from "@eta/server";
import type { Database } from "bun:sqlite";
import type { Access } from "./access";
import type { SiteLimits } from "./artifacts/files";
import type { ChannelFile } from "./channels/adapter";
import type { PromptIn } from "./channels/decisions";
import type { DiscordOptions } from "./channels/discord";
import type { ChannelFetch } from "./channels/service";
import type { StoredTarget } from "./channels/store";
import type { RunUsageSink } from "./conversations/places";
import type { DiagnosticsStore } from "./diagnostics/store";
import type { DaemonBuilds } from "./machines/builds";
import type { SshRunner } from "./machines/install";
import type { TailscaleProbe } from "./machines/remote-access";
import type { MachineRecord } from "./machines/store";
import type { Tailscale } from "./machines/tailscale";
import type { FileWatchFn, FileWatchFs } from "./routines/file-watch-triggers";
import type { RssFetch } from "./routines/rss-triggers";
import type { WebMonitorFetch } from "./routines/web-monitor-triggers";
import type { SearchTiming } from "./search/service";
import type { SessionHooks } from "./session-hooks";
import type { TaskRecord } from "./tasks/store";
import type { UpgradePluginOptions } from "./upgrade/plugin";
import type { WebOptions } from "./web/service";
import { Buffer } from "node:buffer";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { arch, homedir, hostname, platform, release } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { WELL_KNOWN_HOST_PATH } from "@eta/client-contracts";
import { kernelOn, thinkingLevelsFor } from "@eta/core";
import { parseModelId, peerAddressOf, redactionMiddleware } from "@eta/server";
import { acpPlugin } from "./acp/plugin";
import { AcpService } from "./acp/service";
import { deleteAgent } from "./agents/delete";
import { ensureHome } from "./agents/home";
import { agentsPlugin } from "./agents/plugin";
import { agentHome, AgentStore } from "./agents/store";
import { approvalMiddleware } from "./approval-middleware";
import { loadKey } from "./artifacts/capability";
import { DEFAULT_LIMITS } from "./artifacts/files";
import { KINDS } from "./artifacts/kinds";
import { artifactsPlugin } from "./artifacts/plugin";
import { createArtifactRoutes } from "./artifacts/routes";
import { ArtifactService } from "./artifacts/service";
import { ArtifactStore } from "./artifacts/store";
import { artifactSessionTools } from "./artifacts/tools";
import { DailyBackups } from "./backups";
import { CaptainAudit } from "./captain/audit";
import { CaptainMemory } from "./captain/memory";
import { repairCaptainToolPin } from "./captain/pin";
import { captainPlugin } from "./captain/plugin";
import { CAPTAIN_KIND } from "./captain/policy";
import { redactToolResult } from "./captain/redact";
import { CaptainService } from "./captain/service";
import { CaptainStore } from "./captain/store";
import { CaptainSupervisor } from "./captain/supervisor";
import { captainSessionTools } from "./captain/tools";
import { createDecisions } from "./channels/decisions";
import { createDiscordAdapter } from "./channels/discord";
import { channelsPlugin } from "./channels/plugin";
import { ChannelService } from "./channels/service";
import { ChannelStore } from "./channels/store";
import { createTelegramAdapter } from "./channels/telegram";
import { createWeixinAdapter } from "./channels/weixin";
import {
  AttachmentStore,
  createAttachmentRoutes,
} from "./conversations/attachments";
import {
  combineRunHooks,
  Engine,
  RESTART_STOP_NOTE,
  RESTART_TEXT,
} from "./conversations/engine";
import { groupPolicy } from "./conversations/group-policy";
import { createGroup, groupNamed } from "./conversations/groups";
import { conversationsPlugin } from "./conversations/plugin";
import { ConversationPolicies } from "./conversations/policy";
import { ConversationStore } from "./conversations/store";
import { ConversationTargets } from "./conversations/targets";
import { Timeline } from "./conversations/timeline";
import { MemberPending } from "./conversations/views";
import { EncryptedCredentialTable } from "./credentials/table";
import { dataPlugin } from "./data-plugin";
import { databasePath } from "./db";
import { linkEntry } from "./diagnostics/events";
import { Exporter } from "./diagnostics/exporter";
import { diagnosticsPlugin } from "./diagnostics/plugin";
import { hostSecrets } from "./diagnostics/secrets";
import { runTracer } from "./diagnostics/tracer";
import { Inbox } from "./inbox/inbox";
import { inboxPlugin } from "./inbox/plugin";
import { InteractionStore } from "./inbox/store";
import { MachineHub } from "./machines/hub";
import { sshRunner } from "./machines/install";
import { SessionMirrors } from "./machines/mirror";
import { machinesPlugin } from "./machines/plugin";
import { RemoteAccess } from "./machines/remote-access";
import { RemotePlace } from "./machines/remote-place";
import { RemoteSessionsRouter } from "./machines/remote-sessions";
import { previewRemoveMachine, removeMachine } from "./machines/remove";
import { serveLink } from "./machines/service";
import { transportOn } from "./machines/shell";
import { MachineStore } from "./machines/store";
import { mcpPlugin } from "./mcp/plugin";
import { McpService } from "./mcp/service";
import { memoryPlugin } from "./memory/plugin";
import { memorySettings } from "./memory/settings";
import { captainNotificationsOf } from "./notifications/notifications";
import { notificationsPlugin } from "./notifications/plugin";
import { MachinePlaces, wireFailure } from "./places/on-machine";
import { placesPlugin } from "./places/plugin";
import { PlaceStore } from "./places/store";
import { Composio } from "./plugins/composio";
import { ComposioTriggerProvider } from "./plugins/composio-triggers";
import { githubProxy } from "./plugins/git";
import { IconCache } from "./plugins/icon-cache";
import { Market, PROXY_KEY } from "./plugins/market";
import { CatalogCache } from "./plugins/market-cache";
import { pluginsPlugin } from "./plugins/plugin";
import { Plugins } from "./plugins/service";
import { pluginSessionTools } from "./plugins/tools";
import { projectsPlugin } from "./projects/plugin";
import { ProjectStore } from "./projects/store";
import { windowsPty } from "./projects/windows-pty";
import {
  EtaEventBus,
  EtaEventsTriggerProvider,
  TASK_RUN_FINISHED_TRIGGER,
  TASK_STATUS_CHANGED_TRIGGER,
} from "./routines/eta-events-triggers";
import { FileWatchTriggerProvider } from "./routines/file-watch-triggers";
import { routinesPlugin } from "./routines/plugin";
import { RssTriggerProvider } from "./routines/rss-triggers";
import { INTERRUPTED, RoutineRunner } from "./routines/runner";
import { Scheduler } from "./routines/scheduler";
import { RoutineService } from "./routines/service";
import { RoutineStore } from "./routines/store";
import { TriggerHub } from "./routines/triggers";
import { WebMonitorTriggerProvider } from "./routines/web-monitor-triggers";
import { WebhookTriggerProvider } from "./routines/webhook-triggers";
import { SearchService } from "./search/service";
import { loadSecretKey } from "./secret";
import { combineSessionHooks } from "./session-hooks";
import { conversationOf, heldIn, ownerOf, sessionKeyOf } from "./session-owner";
import { SettingStore } from "./settings/store";
import { skillFilesPlugin } from "./skills/plugin";
import { SkillFileService } from "./skills/service";
import { boardSettings, TaskArchiver } from "./tasks/archiver";
import { TaskAsks } from "./tasks/asks";
import { TaskBoard } from "./tasks/board";
import { TaskCards } from "./tasks/cards";
import { TaskDraftExpirer } from "./tasks/draft-timeout";
import { JjStore } from "./tasks/jj/store";
import { tasksPlugin } from "./tasks/plugin";
import { TaskRunner } from "./tasks/runner";
import { TaskRunStore } from "./tasks/runs";
import { TaskSteps } from "./tasks/steps";
import { executorOf, TaskStore } from "./tasks/store";
import { taskSessionTools } from "./tasks/tools";
import { TaskUsageStore } from "./tasks/usage";
import { hostGithubToken } from "./tasks/watch-adapters";
import {
  checkEventWatch,
  eventWatchOf,
  groupRepliesReader,
} from "./tasks/watch-event";
import { WatchScheduler } from "./tasks/watch-scheduler";
import { TaskWatchStore } from "./tasks/watch-store";
import { adapterProbe } from "./tasks/watch-tree";
import { workspaceChooser } from "./tasks/workspace";
import { busyAgents, savedToken } from "./upgrade/database";
import { upgradePlugin, upgradeRoutes, upstreamOf } from "./upgrade/plugin";
import { usagePlugin } from "./usage/plugin";
import { catalogPrice, entryOf, transcriptEntries } from "./usage/recorder";
import { UsageStore } from "./usage/store";
import { Subscriptions } from "./usage/subscriptions";
import { VERSION, VERSION_LINE } from "./version";
import { Web } from "./web/service";
import { syncWebSearchSession, webSessionTools } from "./web/tools";
import { widgetSessionTools } from "./widget/tools";

/** What a test sets to move time by hand; a real host leaves all of it alone. */
export interface RoutinesOptions {
  /** The clock, in epoch milliseconds. Everything the routines record or compute reads it. */
  now?: () => number;
  /** How long a run may take. */
  timeoutMs?: number;
  /** How long a revision of a brief from feedback may take. */
  reviseTimeoutMs?: number;
  /** False leaves the timer off, and the scheduler looks at the clock only when told to. */
  timer?: boolean;
  /** Coalescing delay in milliseconds before draining new trigger events. */
  coalesceMs?: number;
  /** Retention window for buffered trigger events while Captain or the routine slot is busy. */
  eventTtlMs?: number;
  /** Per-routine backlog limit for pending trigger events. */
  maxPendingPerRoutine?: number;
  /** Maximum events merged into a single routine run prompt. */
  maxBatch?: number;
}

/** Test-only overrides for `Composio` REST/WebSocket trigger integration. */
export interface ComposioTuning {
  baseUrl?: string | undefined;
  pusherUrl?: string | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  now?: (() => number) | undefined;
  catalogTtlMs?: number | undefined;
  activityTimeoutMs?: number | undefined;
  pongTimeoutMs?: number | undefined;
  chunkTimeoutMs?: number | undefined;
  reconnectBaseMs?: number | undefined;
  reconnectMaxMs?: number | undefined;
  webSocket?: typeof WebSocket | undefined;
}

/** Test-only overrides for `RssTriggerProvider` polling and HTTP transport. */
export interface RssTuning {
  fetch?: RssFetch | undefined;
  allowPrivateNetwork?: boolean | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  now?: (() => number) | undefined;
  timer?: boolean | undefined;
  backoffBaseMs?: number | undefined;
  backoffMaxMs?: number | undefined;
}

/** Test-only overrides for the chat channels' HTTP transport and readers. */
export interface ChannelsTuning {
  fetch?: ChannelFetch | undefined;
  /** Another server in place of Telegram's. */
  apiBase?: string | undefined;
  /** Deadlines of the WeChat reader: its long poll, and the first check of a token. */
  weixin?: { longPollMs?: number | undefined; probeMs?: number | undefined };
  /** The Discord reader: how its Gateway connection is opened, and its waits. */
  discord?: DiscordOptions | undefined;
  /** The deadline of one request of a WeChat QR login. */
  weixinLoginPollMs?: number | undefined;
  allowPrivateNetwork?: boolean | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
  timer?: boolean | undefined;
  backoffBaseMs?: number | undefined;
  backoffMaxMs?: number | undefined;
  longPollSeconds?: number | undefined;
}

/** Test-only overrides for `WebhookTriggerProvider` inbound limits and clock. */
export interface WebhookTuning {
  now?: (() => number) | undefined;
  maxBodyBytes?: number | undefined;
  rateLimitMax?: number | undefined;
  rateLimitWindowMs?: number | undefined;
}

/** Test-only overrides for `WebMonitorTriggerProvider` polling and HTTP transport. */
export interface WebMonitorTuning {
  fetch?: WebMonitorFetch | undefined;
  allowPrivateNetwork?: boolean | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  now?: (() => number) | undefined;
  timer?: boolean | undefined;
  backoffBaseMs?: number | undefined;
  backoffMaxMs?: number | undefined;
}

/** Test-only overrides for `FileWatchTriggerProvider` filesystem watching and fallback polling. */
export interface FileWatchTuning {
  now?: (() => number) | undefined;
  timer?: boolean | undefined;
  home?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  maxFiles?: number | undefined;
  watch?: FileWatchFn | false | undefined;
  fs?: FileWatchFs | undefined;
  backoffBaseMs?: number | undefined;
  backoffMaxMs?: number | undefined;
}

/** What a test sets to move a reply's stop along; a real host leaves it alone. */
export interface RepliesOptions {
  /** How long a run told to stop has before its reply is stopped without it (5 seconds). */
  stopGraceMs?: number;
}

/** What a test sets to keep tasks from running; a real host leaves all of it alone. */
export interface TasksOptions {
  /** How long the agent that made a task has to answer its executor's question before the user is asked. */
  askTimeoutMs?: number;
  /** False keeps the runner from taking runs: a task is made and confirmed, and nothing starts. */
  runs?: boolean;
}

export interface Product {
  readonly engine: Engine;
  /** The task board: what a test makes tasks with, since only agents' tools do in use. */
  readonly board: TaskBoard;
  /** What puts quiet finished tasks away; `sweep()` for a test whose timer is off. */
  readonly archiver: TaskArchiver;
  readonly draftExpirer: TaskDraftExpirer;
  /** Tasks' external waits (`wait_external`): their rows, and what checks them. */
  readonly watches: { store: TaskWatchStore; scheduler: WatchScheduler };
  /** Sends the log and the runs' timings to the user's collector. */
  readonly exporter: Exporter;
  /** The links to other machines. */
  readonly hub: MachineHub;
  /** Remote access & Tailscale HTTPS controller for this primary host. */
  readonly remoteAccess: RemoteAccess;
  /** El Capitan's product service and its supervisor. */
  readonly captain: CaptainService;
  readonly captainSupervisor: CaptainSupervisor;
  /** The chat channels; `tick()` runs one round of their readers. */
  readonly channels: ChannelService;
  /** The routines' clock; `tick()` makes it look. */
  readonly scheduler: Scheduler;
  /** The routines: their rows and rules (`service.store`), trigger hub, and the runs Captain does. */
  readonly routines: {
    readonly store: RoutineStore;
    readonly runner: RoutineRunner;
    readonly service: RoutineService;
    readonly triggers: TriggerHub;
  };
  /** Every feature's per-session hooks, combined into the one set the session manager takes. */
  readonly sessionHooks: Required<SessionHooks>;
  /** Whether long-term/project memory is enabled for a session. */
  readonly memoryEnabledFor: (meta: SessionMeta) => boolean;
  /** Layered memory metadata per session (agent-private path, author name, session kind, auto-consolidate). */
  readonly memoryContextFor: (meta: SessionMeta) => {
    agentMemoryPath?: string | undefined;
    author?: string | undefined;
    sessionKind: "conversation" | "task" | "routine" | "captain";
    autoConsolidate: () => boolean;
    trashDays: () => number;
  };
  /** The versioned base system prompt Captain can manage. */
  readonly baseSystemPromptFor: () => string;
  /** Count a model request that ended; the server tells it for every session it holds. */
  readonly generated: (meta: SessionMeta, message: AssistantMessage) => void;
  /** Mount the plugins on an assembled server; resolves when every one of them is in place. */
  mount: (server: AssembledServer) => Promise<void>;
  /** Skill directories an agent's sessions have beyond the ones found in their directories. */
  readonly skillDirsFor: (meta: SessionMeta) => readonly string[];
  /** What a session on an external runtime gets from the agent's plugins. */
  readonly runtimeExtrasFor: (meta: SessionMeta) => Promise<RuntimeExtras>;
  /** MCP on this machine (servers, credentials, sign-ins). */
  readonly mcp: McpService;
  /** The product's own HTTP routes (artifact pages, enrolling a machine); nothing for any other path. */
  fetch: (request: Request) => Promise<Response | undefined>;
  /** Where `sessions.*` actions for sessions on other machines go. */
  readonly remote: RemoteSessions;
  /** The product's own WebSocket routes: the link daemons dial. */
  readonly endpoints: readonly WebSocketEndpoint[];
  /**
   * What IM channels and routine triggers may reach in private networks, from the config's
   * `web.privateNetwork` (undefined: nothing).
   */
  setPrivateNetwork: (privateNetwork: PrivateNetworkConfig | undefined) => void;
  /**
   * Update `web_search` configuration from `web.search` in `config.json`.
   */
  setWebSearch: (webSearch: WebSearchSecretConfig | undefined) => void;
  /** Cut the links to other machines (the host is stopping). */
  close: () => Promise<void>;
}

/** What a test sets to run MCP against fakes; a real host leaves it alone. */
export interface McpTuning {
  fetch?: McpHostOptions["fetch"];
  manager?: McpHostOptions["manager"];
}

/** The plugins are applied a moment after they are mounted; this is how long to wait for that. */
const MOUNT_TIMEOUT_MS = 10_000;

/** The header every old guarded `jj` wrapper carried, so only eta's own file is cleaned up. */
const LEGACY_JJ_WRAPPER_MARK = "eta's guarded jj, generated by";

/**
 * Removes the guarded `jj` an older host wrote to `<dataDir>/agent-bin/jj`. No wrapper is
 * installed any more, and an old copy left there must not keep guarding a shell whose PATH still
 * names it. Only a file carrying the wrapper's own mark is removed, and the directory only when
 * that leaves it empty; nothing else under the data directory is touched.
 */
function removeLegacyJjWrapper(dataDir: string): void {
  const dir = join(dataDir, "agent-bin");
  const target = join(dir, "jj");
  if (!existsSync(target) || !statSync(target).isFile()) return;
  const head = Buffer.alloc(256);
  const fd = openSync(target, "r");
  let read = 0;
  try {
    read = readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  if (!head.subarray(0, read).toString("utf8").includes(LEGACY_JJ_WRAPPER_MARK))
    return;
  rmSync(target, { force: true });
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

export function createProduct(options: {
  db: Database;
  dataDir: string;
  /** The host's log and its runs' timings; whoever opened it closes it. */
  diagnostics: DiagnosticsStore;
  warn: (message: string) => void;
  /** The interface the host listens on, for the address a new machine is told to dial. */
  hostname?: string | undefined;
  /** The agent's home, where the user's own persona cards are. Defaults to the real one. */
  home?: string | undefined;
  /** The primary's directories (`@eta/places`); a test hands in one with a home of its own. */
  places?: Places | undefined;
  routines?: RoutinesOptions;
  tasks?: TasksOptions;
  replies?: RepliesOptions;
  /** Whether this product starts Captain; tests that are not about Captain leave it off. */
  captain?: boolean | undefined;
  /** Overrides of what a published site may hold. */
  artifactLimits?: Partial<SiteLimits> | undefined;
  /** The address the user's browser reaches the host at, for MCP sign-in callbacks. */
  publicUrl?: string | undefined;
  /** The host's active managed tunnel HTTPS URL, when running and known. */
  tunnelUrl?: (() => string | undefined) | undefined;
  /** The host's access gate, when managed by `startHost`. */
  access?: Access | undefined;
  /** The token the gate asks for, when there is a gate (fallback when `access` is omitted). */
  accessToken?: string | undefined;
  /** Initial Tailscale Serve preference/overrides from CLI flags or tests. */
  tailscaleServe?:
    | {
        enabled?: boolean | undefined;
        port?: number | undefined;
        probe?: TailscaleProbe | undefined;
      }
    | undefined;
  /** Tests only: override cloud VM detection for direct endpoint discovery. */
  onCloudVm?: boolean | undefined;
  /**
   * `web_search`, run in this process. Absent means no tool; `{}` enables `web_search` when
   * configured in `config.json` (or `--searxng-url`).
   */
  web?: Omit<WebOptions, "warn"> | undefined;
  /** The external runtimes the primary machine has, with their models, for the agent editor. */
  runtimes?: ((fresh: boolean) => Promise<AgentRuntimeInfo[]>) | undefined;
  /** A runtime's sign-in and plan usage on the primary; undefined for one it does not have. */
  runtimeAccount?:
    | ((runtime: string) => Promise<AgentRuntimeAccount | undefined>)
    | undefined;
  /**
   * Only a runtime's plan usage on the primary, with its read-only usage query: null for one that
   * has no such query, undefined for one the primary does not have.
   */
  runtimeUsage?:
    | ((
        runtime: string,
      ) => Promise<AgentRuntimeAccount["usage"] | null | undefined>)
    | undefined;
  /** The ACP agents this host runs (`~/.eta/acp.json`), for the `acp` target; absent has none. */
  acp?: AcpRuntimes | undefined;
  /**
   * Tailscale on this host: discovery of the tailnet's nodes, the address new machines dial, and
   * letting the user's own nodes in without a fingerprint. Absent means the tailnet is not used.
   */
  tailscale?: Tailscale | undefined;
  /** The daemon builds this primary carries: daemons are kept at them and installed from them. */
  daemonBuilds?: DaemonBuilds | undefined;
  /** How a daemon is put on another computer; the user's `ssh` by default (a test fakes it). */
  ssh?: SshRunner | undefined;
  /** What the update button works with, for a test; the host's own by default. */
  upgrade?: Partial<UpgradePluginOptions> | undefined;
  /**
   * MCP for this machine's sessions and the settings page is always on; this is a test's tuning
   * (the library's fetch, pointed at a fake authorization server, and its manager).
   */
  mcp?: McpTuning | undefined;
  /** Test tuning for Composio REST/WebSocket endpoints. */
  composio?: ComposioTuning | undefined;
  /** Test tuning for built-in RSS / Atom / JSON Feed polling triggers. */
  rss?: RssTuning | undefined;
  /** Test tuning for the chat channels. */
  channels?: ChannelsTuning | undefined;
  /** Test tuning for built-in inbound webhook triggers. */
  webhook?: WebhookTuning | undefined;
  /** Test tuning for built-in webpage / JSON API change-monitoring triggers. */
  webMonitor?: WebMonitorTuning | undefined;
  /** Test tuning for built-in local file & directory change-monitoring triggers. */
  fileWatch?: FileWatchTuning | undefined;
  search?: Partial<SearchTiming> | undefined;
}): Product {
  const { db, dataDir, diagnostics, warn } = options;
  removeLegacyJjWrapper(dataDir);
  const captainOn = options.captain !== false;
  const agents = new AgentStore(db);
  const machines = new MachineStore(db);
  const projects = new ProjectStore(db);
  const conversations = new ConversationStore(db);
  // The kinds of conversation: the group is the conversations module's own; Captain registers its
  // own when its plugin starts (`captain/policy.ts`).
  const policies = new ConversationPolicies([
    groupPolicy({ agents, conversations }),
  ]);
  const timeline = new Timeline(db);
  const search = new SearchService({
    indexPath: join(dataDir, "search.sqlite"),
    mainPath: databasePath(dataDir),
    main: db,
    warn,
    ...(options.search === undefined ? {} : { timing: options.search }),
  });
  let wire: WireService | undefined;

  // This computer is a machine like any other, and the first thing a project can name.
  machines.ensurePrimary({ name: hostname(), home: homedir(), os: platform() });
  // Nothing is connected yet: a daemon that was online when the last process stopped is not.
  machines.markDaemonsOffline();
  // Nothing is running yet, so whatever the last process left in flight cannot be, and no
  // question it asked can still be answered.
  timeline.failInterrupted(RESTART_TEXT, RESTART_STOP_NOTE);
  // And a message whose lane was in that run is not waiting for anything any more.
  timeline.releaseHeld();
  const interactions = new InteractionStore(db);
  interactions.expirePending();
  // Settled questions are kept for 30 days, like usage; the ones just expired above are new.
  interactions.prune();
  // Usage is kept for 30 days; what is older goes now, and again once a day while the host runs.
  const usage = new UsageStore(db);
  usage.prune();

  let captainChangeObserver: (() => void) | undefined;
  /** Captain's conversation with the user, once Captain exists: its rows feed `notifications`. */
  let captainConversation: () => string | null | undefined = () => undefined;

  /** Say that product state moved, to whoever is looking at it. */
  const changed = (touched?: readonly string[] | "all"): void => {
    captainChangeObserver?.();
    if (touched !== undefined) search.wake();
    if (wire === undefined) return;
    // `mcp` lists each agent's servers, so it moves with the agents.
    for (const target of [
      "agents",
      "machines",
      "projects",
      "conversations",
      "plugins",
      "mcp",
      "places",
    ])
      wire.pushNow(target);
    // Captain's identity, pauses, operations, settings and assignment summaries are product
    // state too. A mutation from the sidebar must not wait for the next board event to redraw.
    wire.pushNow("captain");
    // Whether routines run follows Captain's switch and model (`routines.status`).
    wire.pushNow("routines");
    const ids =
      touched === "all"
        ? conversations.list().map((c) => c.id)
        : (touched ?? []);
    for (const id of ids) wire.pushNow(`conversations.${id}`);
    const direct = captainConversation();
    if (touched === "all" || (direct != null && ids.includes(direct)))
      wire.pushNow("notifications");
  };

  // The routines: their rows, the runs that carry them out and the clock that starts the runs.
  const now = options.routines?.now ?? Date.now;
  const routines = new RoutineStore(db, now);
  // A run the last process left going is not going now; reclaim non-expired trigger events back to pending.
  routines.recover(INTERRUPTED, options.routines?.eventTtlMs);
  const routinesChanged = (routineId: string): void => {
    wire?.pushNow("routines");
    wire?.pushNow(`routines.${routineId}`);
  };
  // Routines are Captain's: a run is a new Captain session, and with Captain off nothing runs.
  // Captain and the engine are made further down; they are read from here when a run needs them.
  const made: {
    captain?: CaptainService;
    engine?: Engine;
    channels?: ChannelService;
  } = {};
  const routineStatus = (): RoutinesStatus => {
    const identity = captainOn ? made.captain?.identity() : undefined;
    if (identity === undefined)
      return { captainOn: false, reason: "no_captain" };
    if (made.captain?.settings().supervisorEnabled !== true)
      return { captainOn: false, reason: "supervisor_off" };
    if (identity.model === null)
      return { captainOn: false, reason: "no_model" };
    return { captainOn: true, reason: null };
  };
  const runner = new RoutineRunner({
    store: routines,
    dataDir,
    now,
    timeoutMs: options.routines?.timeoutMs,
    reviseTimeoutMs: options.routines?.reviseTimeoutMs,
    ...(options.routines?.eventTtlMs === undefined
      ? {}
      : { eventTtlMs: options.routines.eventTtlMs }),
    changed: routinesChanged,
    warn,
    captain: {
      status: routineStatus,
      model: () => made.captain?.identity()?.model ?? undefined,
      is: (agentId) =>
        agentId !== undefined && made.captain?.identity()?.agentId === agentId,
      open: async (input) => {
        const identity = made.captain?.identity();
        const agent =
          identity === undefined ? undefined : agents.get(identity.agentId);
        if (agent === undefined) throw new Error("Captain is not set up");
        return await made.engine!.openRunSession({
          key: input.key,
          existing: null,
          title: input.title,
          agent,
          machine: machines.primary()!,
          cwd: input.cwd,
          created: input.created,
        });
      },
      // The report is on the routines page; Captain's chat gets a line that says so and links to
      // it. Its title, never its body's neighbour the handoff.
      reported: async (routine, run) => {
        const { conversationId } = await made.captain!.conversation();
        timeline.system(
          conversationId,
          `Routine "${routine.name}" reported: ${run.title ?? "(untitled)"}`,
          {
            event: "routine_report",
            routineId: routine.id,
            routineName: routine.name,
            runId: run.id,
            title: run.title,
          },
        );
        changed([conversationId]);
      },
    },
  });
  // The task board's rows. What counts a session, asks about it or remembers it knows it by the
  // conversation it is held in, or the one its task came from (`session-owner.ts`).
  const taskRows = new TaskStore(db);
  const runRows = new TaskRunStore(db);
  // The `jj` state of task and project workspaces (`tasks/jj/store.ts`): its two tables are made
  // with `CREATE TABLE IF NOT EXISTS` on this connection, so nothing in `migrations/` changes, and
  // the rows whose task or project is gone are swept now.
  const jjStore = new JjStore(db);
  jjStore.sweepOrphans();
  const taskOfRun = (runId: string) => runRows.get(runId)?.taskId;
  // What each task's runs used, in tokens: counted from the model layer (eta's own loop) or from a
  // run's transcript (an external runtime), and filled in once for the runs from before.
  const taskUsage = new TaskUsageStore(db, {
    dataDir,
    executorOf: (taskId) => {
      const task = taskRows.get(taskId);
      return task === undefined ? null : executorOf(task);
    },
    warn,
  });
  // The plan each task's executor keeps in its session, read from the session's journal.
  const taskSteps = new TaskSteps({
    dataDir,
    taskOfSession: (sessionId) => runRows.bySession(sessionId)?.taskId,
  });
  const originOf = (meta: SessionMeta): SessionMeta => ({
    ...meta,
    conversationId: conversationOf(
      ownerOf(meta.conversationId, taskOfRun),
      (taskId) => taskRows.get(taskId)?.originConversationId,
    ),
  });
  let closed = false;
  // A model request ended, for a session of this host or of a daemon: count it.
  const generated = (meta: SessionMeta, message: AssistantMessage): void => {
    if (closed) return;
    try {
      const run = runRows.bySession(meta.id);
      usage.record({
        ...entryOf(originOf(meta), message, runner.routineOf(meta) ?? null),
        taskId: run?.taskId ?? null,
        runId: run?.id ?? null,
      });
      // Run traffic, not a click: the paced push, so a busy agent costs a bounded number of frames.
      wire?.push("usage");
    } catch (error) {
      warn(`[eta] could not record a generation: ${String(error)}`);
    }
    try {
      taskUsage.fromModel(runRows.bySession(meta.id), message);
    } catch (error) {
      warn(`[eta] could not count a generation for its task: ${String(error)}`);
    }
  };
  // An external runtime's run ended, for a session of this host or of a daemon, and said what its
  // messages used: counted in the same table, for whoever the session was, the way `generated` is.
  // A task's run is still counted into `task_usage` by the task runner for the task's own panel;
  // the Usage page reads this table only, so nothing is counted twice there.
  // The server once it is up: prices, other machines and the runtimes read its models when asked.
  let running: AssembledServer | undefined;
  const priceOf = catalogPrice(
    (provider, model) =>
      running?.models.getModel(provider, model) ??
      (getBuiltinModels(provider as never) as Model<Api>[]).find(
        (each) => each.id === model,
      ),
  );
  const runUsage: RunUsageSink = (owner, reported) => {
    if (closed) return;
    const meta = {
      id: owner.sessionId,
      createdAt: 0,
      cwd: owner.cwd,
      ...(owner.agentId === undefined ? {} : { agentId: owner.agentId }),
      ...(owner.conversationId === undefined
        ? {}
        : { conversationId: owner.conversationId }),
    } satisfies SessionMeta;
    const origin = originOf(meta);
    const run = runRows.bySession(owner.sessionId);
    usage.recordAll(
      transcriptEntries(
        {
          sessionId: owner.sessionId,
          agentId: origin.agentId ?? null,
          conversationId: origin.conversationId ?? null,
          routineId: runner.routineOf(meta) ?? null,
          taskId: run?.taskId ?? null,
          runId: run?.id ?? null,
        },
        reported,
        priceOf,
      ),
    );
    wire?.push("usage");
  };
  // What external runtimes' task runs used before this table took transcripts: adopted once,
  // after `task_usage` has filled in its own earlier runs (`UsageStore.adoptable`).
  const adoptTaskUsage = (): void => {
    const entries = usage.adoptable().flatMap((row) => {
      const run = runRows.get(row.runId);
      const task = taskRows.get(row.taskId);
      const tokens = {
        input: row.input,
        output: row.output,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        reasoning: row.reasoning,
      };
      return transcriptEntries(
        {
          sessionId: row.sessionId,
          agentId:
            run?.agentId ?? (task === undefined ? null : executorOf(task)),
          conversationId: task?.originConversationId ?? null,
          routineId: null,
          taskId: row.taskId,
          runId: row.runId,
        },
        [{ at: row.at, provider: row.provider, model: row.model, tokens }],
        priceOf,
      ).map((entry) => ({ ...entry, ref: `task_usage:${row.id}` }));
    });
    const added = usage.adopt(entries);
    if (added > 0) wire?.push("usage");
  };
  const scheduler: Scheduler = new Scheduler({
    store: routines,
    fire: (routineId) => runner.fire(routineId),
    now,
    timer: options.routines?.timer ?? true,
    warn,
  });
  const triggerHub = new TriggerHub({
    store: routines,
    runner,
    captainStatus: routineStatus,
    now,
    changed: routinesChanged,
    warn,
    ...(options.routines?.coalesceMs === undefined
      ? {}
      : { coalesceMs: options.routines.coalesceMs }),
    ...(options.routines?.eventTtlMs === undefined
      ? {}
      : { eventTtlMs: options.routines.eventTtlMs }),
    ...(options.routines?.maxPendingPerRoutine === undefined
      ? {}
      : { maxPendingPerRoutine: options.routines.maxPendingPerRoutine }),
    ...(options.routines?.maxBatch === undefined
      ? {}
      : { maxBatch: options.routines.maxBatch }),
  });
  const secretKey = loadSecretKey(dataDir);
  const exporter = new Exporter({
    store: diagnostics,
    settings: new SettingStore(db),
    credentials: new EncryptedCredentialTable(db, secretKey),
    resource: { version: VERSION, os: platform() },
    changed: () => wire?.pushNow("diagnostics"),
  });
  const rssTriggers = new RssTriggerProvider({
    settings: new SettingStore(db),
    now: options.rss?.now ?? now,
    timer: options.rss?.timer ?? options.routines?.timer ?? true,
    warn,
    ...(options.rss?.fetch === undefined ? {} : { fetch: options.rss.fetch }),
    ...(options.rss?.allowPrivateNetwork === undefined
      ? {}
      : { allowPrivateNetwork: options.rss.allowPrivateNetwork }),
    ...(options.rss?.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.rss.timeoutMs }),
    ...(options.rss?.maxBytes === undefined
      ? {}
      : { maxBytes: options.rss.maxBytes }),
    ...(options.rss?.backoffBaseMs === undefined
      ? {}
      : { backoffBaseMs: options.rss.backoffBaseMs }),
    ...(options.rss?.backoffMaxMs === undefined
      ? {}
      : { backoffMaxMs: options.rss.backoffMaxMs }),
  });
  const webhookTriggers = new WebhookTriggerProvider({
    settings: new SettingStore(db),
    secretKey,
    publicUrl: options.publicUrl,
    now: options.webhook?.now ?? now,
    warn,
    ...(options.webhook?.maxBodyBytes === undefined
      ? {}
      : { maxBodyBytes: options.webhook.maxBodyBytes }),
    ...(options.webhook?.rateLimitMax === undefined
      ? {}
      : { rateLimitMax: options.webhook.rateLimitMax }),
    ...(options.webhook?.rateLimitWindowMs === undefined
      ? {}
      : { rateLimitWindowMs: options.webhook.rateLimitWindowMs }),
  });
  const webMonitorTriggers = new WebMonitorTriggerProvider({
    settings: new SettingStore(db),
    now: options.webMonitor?.now ?? now,
    timer: options.webMonitor?.timer ?? options.routines?.timer ?? true,
    warn,
    ...(options.webMonitor?.fetch === undefined
      ? {}
      : { fetch: options.webMonitor.fetch }),
    ...(options.webMonitor?.allowPrivateNetwork === undefined
      ? {}
      : { allowPrivateNetwork: options.webMonitor.allowPrivateNetwork }),
    ...(options.webMonitor?.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.webMonitor.timeoutMs }),
    ...(options.webMonitor?.maxBytes === undefined
      ? {}
      : { maxBytes: options.webMonitor.maxBytes }),
    ...(options.webMonitor?.backoffBaseMs === undefined
      ? {}
      : { backoffBaseMs: options.webMonitor.backoffBaseMs }),
    ...(options.webMonitor?.backoffMaxMs === undefined
      ? {}
      : { backoffMaxMs: options.webMonitor.backoffMaxMs }),
  });
  const fileWatchTriggers = new FileWatchTriggerProvider({
    settings: new SettingStore(db),
    now: options.fileWatch?.now ?? now,
    timer: options.fileWatch?.timer ?? options.routines?.timer ?? true,
    home: options.fileWatch?.home ?? options.home,
    warn,
    ...(options.fileWatch?.platform === undefined
      ? {}
      : { platform: options.fileWatch.platform }),
    ...(options.fileWatch?.maxFiles === undefined
      ? {}
      : { maxFiles: options.fileWatch.maxFiles }),
    ...(options.fileWatch?.watch === undefined
      ? {}
      : { watch: options.fileWatch.watch }),
    ...(options.fileWatch?.fs === undefined
      ? {}
      : { fs: options.fileWatch.fs }),
    ...(options.fileWatch?.backoffBaseMs === undefined
      ? {}
      : { backoffBaseMs: options.fileWatch.backoffBaseMs }),
    ...(options.fileWatch?.backoffMaxMs === undefined
      ? {}
      : { backoffMaxMs: options.fileWatch.backoffMaxMs }),
  });
  const etaEventBus = new EtaEventBus({ warn });
  const etaEventsTriggers = new EtaEventsTriggerProvider({
    bus: etaEventBus,
    conversations,
    agents,
    now,
    warn,
  });
  triggerHub.register(rssTriggers);
  triggerHub.register(webhookTriggers);
  triggerHub.register(webMonitorTriggers);
  triggerHub.register(fileWatchTriggers);
  triggerHub.register(etaEventsTriggers);
  runner.setRunFinishedListener((routineId) =>
    triggerHub.onRunFinished(routineId),
  );
  const routineService = new RoutineService({
    store: routines,
    scheduler,
    triggers: triggerHub,
    now,
    changed: routinesChanged,
  });

  // Other machines. What the primary does for them needs the server (its models) and the
  // product's own hooks and tables, none of which exist yet, so it reads them when asked.
  const remoteAccess = new RemoteAccess({
    settings: new SettingStore(db),
    hostname: options.hostname ?? "127.0.0.1",
    port: () => running?.server.port ?? 0,
    hostId: () => machines.primary()?.id,
    publicUrl: options.publicUrl,
    tunnelUrl: options.tunnelUrl,
    tailscale: options.tailscale,
    access: options.access,
    initialEnabled: options.tailscaleServe?.enabled,
    initialPort: options.tailscaleServe?.port,
    probe: options.tailscaleServe?.probe,
    onCloudVm: options.onCloudVm,
    changed: () => wire?.pushNow("machines"),
    warn,
  });
  const later: {
    taskRunner?: TaskRunner;
    watchScheduler?: WatchScheduler;
    captainSupervisor?: CaptainSupervisor;
    hooks?: Required<SessionHooks>;
    inbox?: Inbox;
    plugins?: Plugins;
    mcp?: McpService;
  } = {};
  const placeStore = new PlaceStore(db);
  // A released host sends machines to its release for the daemon: the one the settings name.
  const upgradeSettings = new SettingStore(db);
  options.daemonBuilds?.follow(() => upstreamOf(upgradeSettings));
  const hub = new MachineHub({
    machines,
    changed: () => {
      wire?.pushNow("machines");
      // A machine that came up may be the one a run was waiting for.
      later.taskRunner?.pump();
    },
    warn,
    linked: (event) =>
      diagnostics.log(
        linkEntry(event, machines.get(event.machineId)?.name ?? ""),
      ),
    builds: options.daemonBuilds,
    ...(options.tailscale === undefined
      ? {}
      : {
          identify: async (request: Request) => {
            const address = peerAddressOf(request);
            return address === undefined
              ? undefined
              : await options.tailscale!.ownNode(address);
          },
        }),
    serve: (link) =>
      serveLink(link, {
        taskRun: (session) => {
          const run = runRows.bySession(session);
          const task = run === undefined ? undefined : taskRows.get(run.taskId);
          // The agent the session is: a mentioned agent's own, else the task's executor.
          const agentId =
            run?.agentId ?? (task === undefined ? null : executorOf(task));
          if (
            run === undefined ||
            agentId == null ||
            run.machineId === null ||
            run.workspace === null
          )
            return undefined;
          return {
            // What the session is held in: the key it was made with, which is what the daemon
            // files its prompt and tools under, whatever run is working in it now.
            key: sessionKeyOf(run),
            agentId,
            machineId: run.machineId,
            cwd: run.workspace,
          };
        },
        conversations,
        projects,
        machines,
        models: () => running?.models,
        hooks: () => later.hooks,
        approvals: () => later.inbox?.approvals() ?? [],
        // MCP's credentials are made below, before any link is up.
        mcpCredential: async (raw) => {
          if (later.mcp === undefined) throw new Error("the host is starting");
          return await later.mcp.relay(raw);
        },
        generated,
        warn,
      }),
  });
  const onMachine = new MachinePlaces({
    hub,
    ...(options.places === undefined ? {} : { local: options.places }),
  });
  const mirrors = new SessionMirrors(hub, (id) => machines.get(id)?.name);
  const mcp = new McpService({
    db,
    key: secretKey,
    dataDir,
    home: options.home ?? homedir(),
    agents: () => agents.list().map(({ id, name }) => ({ id, name })),
    // Read when a session opens or the settings page asks; the plugins are made just below.
    pluginSources: ({ agentId }) => later.plugins?.mcpSourcesFor(agentId) ?? [],
    // Where a project's .mcp.json is: only a project on this machine is writable from here.
    projectDirectory: (projectId) => {
      const project = projects.get(projectId);
      if (project === undefined) return undefined;
      const machine = machines.get(project.machineId);
      if (machine?.kind !== "primary") return undefined;
      return { path: project.path };
    },
    publicUrl: options.publicUrl,
    changed: () => {
      wire?.pushNow("mcp");
      // A plugin's server shows its sign-in; one that just signed in or out moved it.
      wire?.pushNow("plugins");
    },
    warn,
    ...options.mcp,
  });
  later.mcp = mcp;
  // The plugins agents use: what is on disk, what the user configured and what each may read.
  const plugins = new Plugins({
    db,
    dataDir,
    key: secretKey,
    agents,
    machines,
    hub,
    changed: () => {
      wire?.pushNow("plugins");
      wire?.pushNow("agents");
      wire?.pushNow("mcp");
    },
    warn,
    fetchFn: mcp.refreshFetch,
  });
  later.plugins = plugins;
  const storedSecrets = hostSecrets(
    new EncryptedCredentialTable(db, secretKey),
    join(dataDir, "config.json"),
  );
  diagnostics.setSecrets(() => [
    ...[options.access?.token ?? options.accessToken].filter(
      (token) => token !== undefined,
    ),
    ...exporter.secrets(),
    ...plugins.redactionsFor(undefined).map(({ value }) => value),
    ...storedSecrets(),
  ]);
  const router = new RemoteSessionsRouter({
    conversations,
    runs: runRows,
    machines,
    hub,
    models: () => running?.models,
    rows: () => mirrors.rows(),
  });
  const remotePlace = new RemotePlace({
    hub,
    runUsage: (owner, reported) => runUsage(owner, reported),
    mirrors,
    models: () => running?.models,
    defaults: async () => (await running?.defaults()) ?? {},
    hooks: () => later.hooks,
    plugins,
    home: options.home ?? homedir(),
    forward: (action, args) => router.forward(action, args),
    warn,
  });

  const memberPending = new MemberPending();
  const targets = new ConversationTargets({
    conversations,
    timeline,
    pending: memberPending,
  });
  const created = (id: string): void => targets.add(id);

  // The task board, and the artifacts its cards list.
  const artifactRows = new ArtifactStore(db);
  const artifactsOf = (taskId: string) => artifactRows.latestOfTask(taskId);
  // Files attached to messages and to tasks' comments.
  const attachments = new AttachmentStore(db, dataDir);
  const board = new TaskBoard({
    attachments,
    db,
    tasks: taskRows,
    runs: runRows,
    cards: new TaskCards({
      db,
      tasks: taskRows,
      timeline,
      conversations,
      projects,
      machines,
      agents,
      artifactsOf,
    }),
    conversations,
    projects,
    machines,
    agents,
    artifactsOf,
    changed,
    warn,
  });
  const inbox = new Inbox({
    interactions,
    settings: new SettingStore(db),
    timeline,
    changed: () => {
      wire?.pushNow("inbox");
      // The notifications are the same questions, said for outside the app: they move with them.
      wire?.pushNow("notifications");
      captainChangeObserver?.();
    },
    warn,
  });
  const captainStore = new CaptainStore(db);
  const captainAudit = new CaptainAudit(dataDir);
  const captainMemory = new CaptainMemory({
    db,
    dataDir,
    agents,
    projects,
    conversations,
  });
  // Reading the web: pages and searches, for every session that has the tools.
  const web =
    options.web === undefined ? undefined : new Web({ ...options.web, warn });
  // Where a channel that writes into this conversation is bound: Captain's own, or the group.
  const channelTargetOf = (
    conversationId: string | null,
  ): StoredTarget | undefined => {
    const conversation =
      conversationId === null ? undefined : conversations.get(conversationId);
    if (conversation === undefined) return undefined;
    return conversation.kind === "captain"
      ? { kind: "captain" }
      : { kind: "group", id: conversation.id };
  };
  // The name of the agent that wrote a reply, as it is now when the words go out; with none, they go unnamed.
  const speakerOf = (replyId: string): string | undefined => {
    const agentId = timeline.get(replyId)?.agentId;
    return (
      (agentId == null ? undefined : agents.get(agentId)?.name.trim()) ||
      undefined
    );
  };
  // A reply that answers a message a channel wrote (its thread's root carries `data.channel`, which
  // only the host writes) goes back to that message's sender. Anything else goes nowhere.
  const channelOf = (run: {
    replyId: string;
    conversationId: string;
  }):
    | {
        target: StoredTarget;
        to: { channelId: string; senderId: string; chat?: string };
        speaker: string | undefined;
      }
    | undefined => {
    const reply = timeline.get(run.replyId);
    const root =
      reply?.rootMessageId == null
        ? undefined
        : timeline.get(reply.rootMessageId);
    const mark = root?.author === "system" ? root.data.channel : undefined;
    const target = channelTargetOf(run.conversationId);
    if (typeof mark !== "object" || mark === null || target === undefined)
      return undefined;
    const { channelId, senderId, chat } = mark as {
      channelId?: unknown;
      senderId?: unknown;
      chat?: unknown;
    };
    if (typeof channelId !== "string" || typeof senderId !== "string")
      return undefined;
    return {
      target,
      to: {
        channelId,
        senderId,
        ...(typeof chat === "string" ? { chat } : {}),
      },
      speaker: speakerOf(run.replyId),
    };
  };
  // An agent's words go back to the sender they answer, and to every sender of the channels that
  // mirror this conversation (the sender they answer has them already, and is skipped there).
  const sayToChannels = async (run: {
    replyId: string;
    conversationId: string;
    said: string;
  }): Promise<void> => {
    const channels = made.channels;
    if (channels === undefined) return;
    const block = `${run.replyId}:text`;
    const via = channelOf(run);
    if (via !== undefined)
      await channels.reply(via.target, via.to, run.said, via.speaker, block);
    const target = channelTargetOf(run.conversationId);
    if (target !== undefined)
      await channels.mirrorText(
        target,
        block,
        run.said,
        speakerOf(run.replyId),
      );
  };
  // A file an agent sent: to the sender its words would go to; and to every sender of the channels
  // that mirror this conversation, which also makes up for a send to that sender that did not work.
  const channelFile = async (run: {
    replyId: string;
    conversationId: string;
    messageId: string;
    file: ChannelFile;
    caption: string;
  }): Promise<string> => {
    const channels = made.channels;
    const block = `${run.messageId}:file`;
    const via = channelOf(run);
    let said =
      "Not sent to a chat app: this turn was not started by a message from one.";
    if (via !== undefined && channels !== undefined) {
      const outcome = await channels.sendFile(
        via.target,
        via.to,
        run.file,
        run.caption,
        via.speaker,
        block,
      );
      said = outcome.sent
        ? via.to.chat === undefined
          ? `Also sent to the sender's direct chat on ${outcome.via}.`
          : `Also sent to the channel it came from on ${outcome.via}.`
        : `Not sent to the chat app: ${outcome.reason}.`;
    }
    const target = channelTargetOf(run.conversationId);
    const mirrored =
      channels === undefined || target === undefined
        ? 0
        : await channels.mirrorFile(
            target,
            block,
            run.file,
            run.caption,
            speakerOf(run.replyId),
          );
    return mirrored === 0
      ? said
      : `${said} Mirrored to ${mirrored} chat account${mirrored === 1 ? "" : "s"}.`;
  };
  // What a person wrote goes to every sender of the channels that mirror this conversation: the
  // words, then each file. A person is the user in eta (author "user") or a sender of a channel (a
  // "system" row with `data.channel`, which only the host writes); a channel's own sender is not
  // sent it back. Other rows (cards, Captain's, reviews) are not. A held message gets here when a
  // lane takes it, not when it is written.
  const userSaid = async (message: MessageView): Promise<void> => {
    later.watchScheduler?.ingestEvent({
      kind: "group_message",
      conversationId: message.conversationId,
    });
    const channels = made.channels;
    const target = channelTargetOf(message.conversationId);
    if (channels === undefined || target === undefined) return;
    const mark = message.author === "system" ? message.data.channel : undefined;
    const via =
      typeof mark === "object" && mark !== null
        ? (mark as {
            channelId?: unknown;
            platform?: unknown;
            senderName?: unknown;
          })
        : undefined;
    const from =
      message.author === "user"
        ? ({ eta: true } as const)
        : typeof via?.channelId === "string" &&
            typeof via.platform === "string" &&
            typeof via.senderName === "string"
          ? {
              channelId: via.channelId,
              platform: via.platform,
              name: via.senderName,
            }
          : undefined;
    if (from === undefined) return;
    // A channel's text starts with the host's header line and an empty line; the words follow.
    const body =
      "eta" in from
        ? message.text
        : message.text.slice(
            message.text.includes("\n\n")
              ? message.text.indexOf("\n\n") + 2
              : 0,
          );
    const files = attachments.carried(message.data).map((record) => {
      // Read once, however many senders it goes to; a file that is gone fails each of them alike.
      let bytes: Promise<ChannelFile> | undefined;
      return {
        name: record.name,
        load: () =>
          (bytes ??= readFile(attachments.pathOf(record)).then((data) => ({
            name: record.name,
            contentType: record.contentType,
            bytes: new Uint8Array(data),
          }))),
      };
    });
    await channels.mirrorUser(target, message.id, from, body, files);
  };
  // The sender of a channel message sees "typing" from when its reply starts until it ends, whatever way.
  const typing = new Map<string, () => void>();
  const runHooks = combineRunHooks([
    {
      started: (run) => {
        const via = channelOf(run);
        if (via === undefined || made.channels === undefined) return;
        typing.set(run.replyId, made.channels.typing(via.target, via.to));
      },
      afterRun: (run) => {
        typing.get(run.replyId)?.();
        typing.delete(run.replyId);
        if (run.status !== "done") return;
        later.watchScheduler?.ingestEvent({
          kind: "group_message",
          conversationId: run.conversationId,
        });
        made.captain?.replyEnded(run.replyId);
        return sayToChannels(run);
      },
    },
  ]);
  const engine = new Engine({
    db,
    attachments,
    shell: (machine) => transportOn(machine, hub),
    models: () => running?.models,
    agents,
    machines,
    projects,
    conversations,
    policies,
    timeline,
    changed,
    warn,
    remote: remotePlace,
    runUsage,
    stopGraceMs: options.replies?.stopGraceMs,
    pluginStamp: (agent) => plugins.stampOf(agent.id),
    pluginsRead: () => plugins.registry.refresh(),
    sessionStamp: (conversationId) =>
      `${made.captain?.memoryEnabled({ conversationId }) === false ? ":memory-paused" : ""}:base:${
        captainStore.latestPrompt("global", "base")?.version ?? 0
      }:web:${web?.searchable === true ? 1 : 0}`,
    runHooks,
    channelFile,
    messaged: userSaid,
  });
  // The executors of tasks: a fresh session of the agent that made a task for each run, on the
  // machine of the task's project.
  const transport = (machine: MachineRecord) => transportOn(machine, hub);
  /** Where a session runs: its row knows, and a session with no row is this process's. */
  const machineOfSession = (sessionId: string): MachineRecord | undefined => {
    const machineId =
      conversations.ofSession(sessionId)?.machineId ??
      runRows.bySession(sessionId)?.machineId;
    return machineId === undefined || machineId === null
      ? machines.primary()
      : machines.get(machineId);
  };
  const taskWorkspaceFor = workspaceChooser({
    conversations,
    projects,
    machines,
    transport,
  });
  const taskSettings = new SettingStore(db);
  const memoryGovernanceSettings = new SettingStore(db);
  // External waits (#1285): the host checks them, with the read-only adapters, from the machine a
  // watch was made on (its `gh` when the host has no GitHub token), and wakes the task when one ends.
  const watchStore = new TaskWatchStore(db);
  const watchProbe = (
    spec: Parameters<ReturnType<typeof adapterProbe>>[0],
    machineId: string | null,
    options: { signal: AbortSignal },
  ) => {
    const machine = machineId === null ? undefined : machines.get(machineId);
    return adapterProbe({
      githubToken: () => {
        let saved: ReturnType<typeof savedToken>;
        try {
          saved = savedToken(dataDir);
        } catch {
          saved = undefined;
        }
        return hostGithubToken(process.env, saved);
      },
      transport: machine === undefined ? undefined : () => transport(machine),
    })(spec, options);
  };
  // Waits on eta's own events (#1285 H) read the board, and are told when it moves.
  const taskOf = (id: string) => {
    const task = taskRows.get(id);
    return task === undefined
      ? undefined
      : {
          id: task.id,
          number: task.number,
          title: task.title,
          status: task.status,
        };
  };
  const agentName = (id: string) => agents.get(id)?.name;
  const watchEvents = {
    task: taskOf,
    subtasks: (id: string) =>
      board
        .graph()
        .childrenOf(id)
        .map((child) => ({
          id: child.id,
          number: child.number,
          title: child.title,
          status: child.status,
        })),
    activity: (id: string) => board.activity(id),
    agentName,
    executor: (id: string) => {
      const task = taskRows.get(id);
      return task === undefined ? null : executorOf(task);
    },
    groupReplies: groupRepliesReader(db, agentName),
  };
  const watchScheduler = new WatchScheduler({
    store: watchStore,
    probe: watchProbe,
    checkEvent: (watch) =>
      checkEventWatch(eventWatchOf(watch.spec), watch, watchEvents),
    ended: (ending) => later.taskRunner?.wakeFromWatch(ending),
    warn,
  });
  later.watchScheduler = watchScheduler;
  const taskRunner = new TaskRunner({
    watches: {
      store: watchStore,
      probe: watchProbe,
      poke: () => watchScheduler.poke(),
      events: watchEvents,
    },
    board,
    tasks: taskRows,
    runs: runRows,
    agents,
    machines,
    projects,
    conversations,
    timeline,
    engine,
    attachments,
    transport,
    jjStore,
    dataDir,
    hooks: runHooks,
    changed: (touched) => changed(touched),
    usage: taskUsage,
    warn,
    reactToResults: () => boardSettings(taskSettings).reactToResults,
    isCaptain: (agentId) => made.captain?.identity()?.agentId === agentId,
  });
  later.taskRunner = taskRunner;
  void taskUsage
    .backfill()
    .catch((error: unknown) =>
      warn(
        `[eta] could not fill in the usage of earlier task runs: ${String(error)}`,
      ),
    )
    .then(() => adoptTaskUsage())
    .catch((error: unknown) =>
      warn(
        `[eta] could not count earlier task runs on the Usage page: ${String(error)}`,
      ),
    );
  const captain = new CaptainService({
    dataDir,
    db,
    home: options.home ?? homedir(),
    store: captainStore,
    audit: captainAudit,
    agents,
    machines,
    plugins,
    projects,
    conversations,
    policies,
    timeline,
    attachments,
    inbox,
    memory: captainMemory,
    engine,
    created,
    board,
    tasks: taskRows,
    runs: runRows,
    runner: taskRunner,
    changed,
    warn,
    workspaceFor: taskWorkspaceFor,
    resolvePath: async (machine, raw) => {
      try {
        return await onMachine.ask(machine, { op: "resolve", path: raw });
      } catch (error) {
        throw wireFailure(error, raw);
      }
    },
    routines: routineService,
    channels: () => made.channels,
    modelLevels: (model) => {
      const models = running?.models;
      if (models === undefined) return undefined;
      const { provider, modelId } = parseModelId(model);
      const found = models.getModel(provider, modelId);
      return found === undefined ? undefined : thinkingLevelsFor(found);
    },
  });
  made.captain = captain;
  made.engine = engine;
  captainConversation = () => captain.identity()?.conversationId;
  inbox.onOpened((interaction) => captain.inboxOpened(interaction));
  inbox.onSettled((interaction, sourceInteractionId) =>
    captain.inboxSettled(interaction, sourceInteractionId),
  );
  const captainSupervisor = new CaptainSupervisor({
    store: captainStore,
    audit: captainAudit,
    captain,
    board,
    runs: runRows,
    machines,
    inbox,
    timer: options.routines?.timer ?? true,
    warn,
    changed: () => wire?.pushNow("captain"),
  });
  later.captainSupervisor = captainSupervisor;
  // Chat channels: direct messages from people on a channel's list, written into a conversation
  // as rows of the system (never of the user) that say where they came from.
  const answerCaptainInbox: Parameters<
    typeof captainSessionTools
  >[0]["answerInbox"] = async (interactionId, response) =>
    await inbox.answerWith(
      interactionId,
      response,
      async (sessionId, questionId, value) => {
        const machine = router.machineOf(sessionId);
        if (machine !== undefined) {
          const result = (await router.forward("answer", {
            session: sessionId,
            questionId,
            response: value,
          })) as { answered?: unknown } | undefined;
          return result?.answered === true;
        }
        const managed = await running?.sessions.session(sessionId);
        return managed?.session.ask?.answer(questionId, value) === true;
      },
    );

  const channelDecisions = createDecisions({
    board,
    timeline,
    inbox,
    proposals: {
      pending: (conversationId) => captain.pendingProposals(conversationId),
      decide: async (operationId, decision) =>
        await captain.decideOperation(operationId, decision),
    },
    agentName: (agentId) => agents.get(agentId)?.name,
    answer: async (interactionId, response) =>
      await answerCaptainInbox(interactionId, response),
  });
  const channels = new ChannelService({
    store: new ChannelStore(db, secretKey, options.channels?.now ?? now),
    adapters: [
      createTelegramAdapter({
        longPollSeconds: options.channels?.longPollSeconds,
        apiBase: options.channels?.apiBase,
      }),
      createWeixinAdapter(options.channels?.weixin),
      createDiscordAdapter(options.channels?.discord),
    ],
    group: (id) => {
      const conversation = conversations.get(id);
      return conversation === undefined || conversation.kind !== "group"
        ? undefined
        : { name: conversation.name, usable: !conversation.archived };
    },
    captain: async () =>
      captainOn ? (await captain.conversation()).conversationId : undefined,
    // The group of a channel nobody gave a target: Captain alone, in Captain's own project, which
    // always exists. With Captain the only member it is the steward, so what is written there wakes it.
    makeGroup: async ({ name }) => {
      if (!captainOn)
        throw new Error(
          "Captain is off, so a group for the channel cannot be made; choose a group",
        );
      const { agent } = await captain.conversation();
      const project = ensureHome({ dataDir, machines, projects }, agent);
      if (groupNamed(conversations, project.id, name) !== undefined)
        throw new Error(
          `a group named "${name}" already exists; choose it as the target, or give the channel another name`,
        );
      const group = createGroup(
        { agents, machines, projects, conversations },
        { projectId: project.id, agentIds: [agent.id], name },
      );
      created(group.id);
      changed([group.id]);
      return group.id;
    },
    members: (groupId) =>
      conversations.participants(groupId).flatMap((participant) => {
        const agent = agents.get(participant.agentId);
        return agent === undefined ? [] : [{ id: agent.id, name: agent.name }];
      }),
    deliver: async (input) => {
      const files: string[] = [];
      for (const image of input.images)
        files.push(
          (
            await attachments.save(
              { conversationId: input.conversationId },
              image,
            )
          ).id,
        );
      await engine.send({
        conversationId: input.conversationId,
        text: input.text,
        author: "system",
        data: input.data,
        mentions: input.mentions,
        mode: "queue",
        clientId: input.clientId,
        attachments: files,
      });
    },
    decisions: channelDecisions,
    changed: () => wire?.pushNow("channels"),
    warn,
    now: options.channels?.now ?? now,
    timer: options.channels?.timer ?? options.routines?.timer ?? true,
    fetch: options.channels?.fetch,
    allowPrivateNetwork: options.channels?.allowPrivateNetwork,
    timeoutMs: options.channels?.timeoutMs,
    backoffBaseMs: options.channels?.backoffBaseMs,
    backoffMaxMs: options.channels?.backoffMaxMs,
    weixinLoginPollMs: options.channels?.weixinLoginPollMs,
  });
  made.channels = channels;
  captainChangeObserver = () => {
    captainSupervisor.requestTick();
    triggerHub.captainChanged();
  };
  board.onChange((change) => {
    // A task some wait was on is gone: that wait is checked now, and ends.
    if (change.kind === "removed")
      watchScheduler.ingestEvent({
        kind: "task",
        taskId: change.taskId,
        parentId: null,
      });
    captain.refreshAssignments();
    captainSupervisor.requestTick();
    wire?.pushNow("captain");
  });
  // Where a task was proposed and who made it, for the events the routines filter on.
  const taskOriginOf = (task: TaskRecord | undefined) => {
    const originId = task?.originConversationId ?? null;
    const group = originId === null ? undefined : conversations.get(originId);
    const creator = task?.createdBy.agentId ?? null;
    return {
      groupId: group?.id ?? null,
      groupName: group?.name ?? null,
      groupKind:
        group === undefined
          ? null
          : group.kind === CAPTAIN_KIND
            ? ("captain" as const)
            : ("group" as const),
      creator,
      creatorName:
        creator === null ? null : (agents.get(creator)?.name ?? null),
    };
  };
  board.onStatusChange((change) => {
    watchScheduler.ingestEvent({
      kind: "task",
      taskId: change.task.id,
      parentId: change.task.parentId,
    });
    const assigneeId = executorOf(change.task);
    const assigneeName =
      assigneeId === null ? null : (agents.get(assigneeId)?.name ?? null);
    const occurredAt = now();
    etaEventBus.emit({
      type: TASK_STATUS_CHANGED_TRIGGER,
      eventId: `task-status:${change.task.id}:${crypto.randomUUID()}`,
      occurredAt,
      payload: {
        taskId: change.task.id,
        number: change.task.number,
        title: change.task.title,
        from: change.from,
        to: change.to,
        assignee: assigneeId,
        assigneeName,
        ...taskOriginOf(change.task),
        actor: change.actor,
        reason: change.reason,
        occurredAt,
      },
    });
  });
  taskRunner.onRunFinished(({ run, task }) => {
    if (
      run.status !== "completed" &&
      run.status !== "failed" &&
      run.status !== "interrupted"
    ) {
      return;
    }
    const assigneeId =
      run.agentId ?? (task === undefined ? null : executorOf(task));
    const assigneeName =
      assigneeId === null ? null : (agents.get(assigneeId)?.name ?? null);
    const occurredAt = run.finishedAt ?? now();
    etaEventBus.emit({
      type: TASK_RUN_FINISHED_TRIGGER,
      eventId: `task-run:${run.id}:finished`,
      occurredAt,
      payload: {
        taskId: run.taskId,
        number: task?.number ?? 0,
        title: task?.title ?? "",
        runId: run.id,
        status: run.status,
        reason: run.error,
        errorCode: run.errorCode,
        agentId: run.agentId,
        assignee: assigneeId,
        assigneeName,
        ...taskOriginOf(task),
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        occurredAt,
      },
    });
  });
  // Nothing is running yet, so the runs the last process left going cannot be.
  taskRunner.recover();
  // A parent's status is a copy of what its subtasks make: one the last process left stale is
  // made again now, before the queue is looked at, so what waits for it reads the right one.
  const corrected = board.reconcile();
  if (corrected.length > 0)
    warn(
      `[eta] corrected the status of ${corrected.length} parent task(s) from their subtasks`,
    );
  // Done and cancelled tasks left quiet are put away, now and every hour.
  const archiver = new TaskArchiver({
    board,
    settings: taskSettings,
    timer: options.routines?.timer ?? true,
    warn,
  });
  archiver.start();
  // Drafts nobody answered are settled as the user's setting says, looked at every half minute.
  const draftExpirer = new TaskDraftExpirer({
    board,
    settings: taskSettings,
    timer: options.routines?.timer ?? true,
    warn,
  });
  draftExpirer.start();
  // A copy of the database a day, as the backup settings say.
  const dailyBackups = new DailyBackups({
    dataDir,
    settings: new SettingStore(db),
    version: VERSION,
    timer: options.routines?.timer ?? true,
    warn,
  });
  dailyBackups.start();

  const limits = { ...DEFAULT_LIMITS, ...options.artifactLimits };
  const artifactsRoot = join(dataDir, "artifacts");
  const artifacts = new ArtifactService({
    store: artifactRows,
    root: artifactsRoot,
    limits,
    kinds: KINDS,
    key: loadKey(join(artifactsRoot, ".preview-key")),
    changed: () => wire?.pushNow("artifacts"),
  });
  const artifactRoutes = createArtifactRoutes(artifacts);
  const attachmentRoutes = createAttachmentRoutes(attachments);

  const taskAsks = new TaskAsks({
    tasks: taskRows,
    timeline,
    runs: runRows,
    agents,
    board,
    runner: taskRunner,
    conversations,
    engine,
    inbox,
    answer: async (interactionId, response) =>
      await answerCaptainInbox(interactionId, response),
    captainOwns: (interaction, makerId) =>
      captain.identity()?.agentId === makerId ||
      captain.assignmentForInbox(interaction) !== undefined,
    enabled: () => boardSettings(taskSettings).autoAnswerAsks,
    changed: () => wire?.pushNow("inbox"),
    warn,
    timeoutMs: options.tasks?.askTimeoutMs,
  });
  inbox.onOpened((interaction) => taskAsks.opened(interaction));
  // What waits on a person is offered, with buttons, to the channels that write into its conversation.
  const announceToChannels = (
    conversationId: string | null,
    prompt: PromptIn,
  ) => {
    const target = channelTargetOf(conversationId);
    if (target !== undefined) void channels.announce(target, prompt);
  };
  board.onDrafted((draft) =>
    announceToChannels(
      draft.conversationId,
      channelDecisions.draftPrompt(draft),
    ),
  );
  inbox.onOpened((interaction) =>
    announceToChannels(
      interaction.conversationId,
      channelDecisions.questionPrompt(interaction),
    ),
  );
  // What Captain proposes waits on the person too: it goes where the conversation it came from is bound.
  captain.proposals.onProposed((proposed) =>
    announceToChannels(
      proposed.originConversationId,
      channelDecisions.proposalPrompt(proposed.operation),
    ),
  );

  // Each feature that adds tools, tool middleware or a question observer to sessions is one entry
  // here; the order is the order its tools and middleware are installed in.
  const productHooks: SessionHooks[] = [
    { toolMiddleware: approvalMiddleware(inbox) },
    {
      toolMiddleware: ({ meta }) =>
        captain.identity()?.agentId === meta.agentId
          ? [
              {
                name: "captain-redaction",
                after(_name, _args, result) {
                  return redactToolResult(result);
                },
              },
            ]
          : [],
    },
    {
      sessionTools: captainSessionTools({
        service: captain,
        agents,
        projects,
        conversations,
        timeline,
        board,
        tasks: taskRows,
        inbox,
        attachments,
        memory: captainMemory,
        server: () => running,
        router,
        answerInbox: answerCaptainInbox,
        dataDir,
      }),
      /**
       * Captain may not have the task tools (see `captain/pin.ts`), and a session's pin
       * outlives the build that wrote it: another build on this data directory installs them and
       * widens the pin, and the next Captain-aware open would then fail every run with
       * `configured_tools_unavailable`. Narrowing the pin here is what keeps Captain runnable.
       */
      sessionAttach: async ({ meta, session }) => {
        if (captain.identity()?.agentId !== meta.agentId) return;
        const dropped = repairCaptainToolPin(session);
        if (dropped.length > 0)
          warn(
            `[eta] session ${meta.id}: took tools Captain may not have off its pin: ${dropped.join(", ")}`,
          );
      },
    },
    {
      sessionTools: engine.sessionTools,
      askObserve: engine.askObserve,
      sessionAttach: engine.sessionAttach,
    },
    { sessionTools: runner.sessionTools },
    {
      // A step moved in a task's session: its page is told. The journal takes the ledger a moment
      // after the event, so the page reads it a moment later.
      sessionAttach: ({ meta, session }) => {
        const on = kernelOn(session.kernel.ctx);
        const moved = () => taskSteps.changedSoon(meta.id, 100);
        on("task:created", moved);
        on("task:updated", moved);
        on("task:removed", moved);
        return Promise.resolve();
      },
    },
    {
      sessionTools: taskSessionTools({
        board,
        agents,
        runner: taskRunner,
        asks: taskAsks,
        workspaceFor: taskWorkspaceFor,
        groupInfo: (conversationId, agentId) => {
          const conversation = conversations.get(conversationId);
          if (
            conversation?.kind !== "group" ||
            !conversations
              .participants(conversationId)
              .some((member) => member.agentId === agentId)
          )
            throw new Error(
              "The linked group is unavailable or you are not a member.",
            );
          return engine.describe(conversationId, agentId);
        },
        captain: {
          isCaptain: (agentId) => captain.identity()?.agentId === agentId,
        },
      }),
    },
    {
      sessionTools: artifactSessionTools({
        artifacts,
        board,
        limits,
        taskOfRun,
        placeOf: (sessionId) => {
          const machine = machineOfSession(sessionId);
          if (machine?.kind === "primary") return undefined;
          return {
            machine: machine?.name ?? "a machine eta no longer knows",
            host: machines.primary()?.name ?? "the eta machine",
          };
        },
        workingRunOf: (taskId, agentId, sessionId) => {
          const bySession = runRows.bySession(sessionId);
          if (
            bySession !== undefined &&
            bySession.taskId === taskId &&
            (bySession.status === "starting" || bySession.status === "running")
          )
            return bySession.id;
          const task = taskRows.get(taskId);
          const lane =
            task !== undefined && executorOf(task) === agentId ? null : agentId;
          return taskRunner.workingRunOf(taskId, lane)?.id;
        },
        isCaptain: (agentId) => captain.identity()?.agentId === agentId,
        agentName: (agentId) => agents.get(agentId)?.name,
        conversationArtifactPublished: (conversationId, agentId, artifact) =>
          engine.artifactPublished(conversationId, agentId, artifact),
      }),
    },
    {
      sessionTools: pluginSessionTools({
        plugins,
        transportOf: (meta) => {
          const machine = machineOfSession(meta.id);
          if (machine === undefined) throw new Error("no such machine");
          return transport(machine);
        },
      }),
      toolMiddleware: ({ meta }) => [
        redactionMiddleware(() => plugins.redactionsFor(meta.agentId)),
      ],
    },
    {
      askObserve: (meta: SessionMeta) => inbox.askObserve(originOf(meta)),
    },
    ...(web === undefined
      ? []
      : [
          {
            sessionTools: webSessionTools(web),
            sessionAttach: ({ meta, session }) => {
              if (syncWebSearchSession(session, web)) {
                warn(
                  `[eta] session ${meta.id}: took disabled web_search off its pin`,
                );
              }
              return Promise.resolve();
            },
          } satisfies SessionHooks,
        ]),
    { sessionTools: widgetSessionTools() },
    runTracer(diagnostics),
  ];
  // What the product's tools are, as a daemon's sessions get them (specs the daemon calls back).
  later.hooks = combineSessionHooks(productHooks);
  const sessionHooks = later.hooks;
  later.inbox = inbox;

  return {
    engine,
    board,
    archiver,
    draftExpirer,
    watches: { store: watchStore, scheduler: watchScheduler },
    exporter,
    hub,
    remoteAccess,
    captain,
    captainSupervisor,
    channels,
    scheduler,
    routines: {
      store: routines,
      runner,
      service: routineService,
      triggers: triggerHub,
    },
    sessionHooks,
    memoryEnabledFor: (meta) => captain.memoryEnabled(meta),
    memoryContextFor: (meta) => {
      const owner = heldIn(meta.conversationId);
      const isCaptain =
        meta.agentId !== undefined &&
        captain.identity()?.agentId === meta.agentId;
      const sessionKind =
        owner === "routine"
          ? "routine"
          : owner === "task"
            ? "task"
            : isCaptain
              ? "captain"
              : "conversation";
      const agent =
        meta.agentId === undefined ? undefined : agents.get(meta.agentId);
      return {
        ...(meta.agentId === undefined
          ? {}
          : {
              agentMemoryPath: join(
                agentHome(options.dataDir, meta.agentId),
                ".eta",
                "MEMORY.md",
              ),
            }),
        ...(agent === undefined ? {} : { author: agent.name }),
        sessionKind,
        autoConsolidate: () =>
          memorySettings(memoryGovernanceSettings).autoConsolidate,
        trashDays: () => memorySettings(memoryGovernanceSettings).trashDays,
      };
    },
    baseSystemPromptFor: () => captain.basePrompt(),
    generated,
    skillDirsFor: (meta) => plugins.skillDirsFor(meta),
    runtimeExtrasFor: (meta) => plugins.runtimeExtrasFor(meta),
    mcp,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === WELL_KNOWN_HOST_PATH) {
        if (request.method !== "GET" && request.method !== "HEAD")
          return new Response("method not allowed", { status: 405 });
        const hostId = machines.primary()?.id;
        if (hostId === undefined)
          return new Response("not ready", { status: 503 });
        return new Response(
          request.method === "HEAD" ? null : JSON.stringify({ hostId }),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            },
          },
        );
      }
      return (
        (await hub.route(request)) ??
        (await mcp.route(request)) ??
        (await artifactRoutes(request)) ??
        (await attachmentRoutes(request)) ??
        (await webhookTriggers.route(request)) ??
        upgradeRoutes(request, dataDir)
      );
    },
    remote: router,
    endpoints: [hub.endpoint],
    setPrivateNetwork: (privateNetwork) => {
      rssTriggers.setPrivateNetwork(privateNetwork);
      webMonitorTriggers.setPrivateNetwork(privateNetwork);
      channels.setPrivateNetwork(privateNetwork);
    },
    setWebSearch: (webSearch) => {
      if (web === undefined) return;
      web.setSearchConfig(webSearch);
      for (const managed of running?.sessions.openSessions() ?? []) {
        syncWebSearchSession(managed.session, web);
      }
    },
    close: async () => {
      closed = true;
      // Before anything closes: a startup reconcile still running must not publish a route now.
      remoteAccess.close();
      await exporter.close();
      // The runs stop first: they work through the links and the session host.
      archiver.stop();
      draftExpirer.stop();
      dailyBackups.stop();
      captainSupervisor.stop();
      await channels.stop();
      await triggerHub.stop();
      taskSteps.stop();
      await watchScheduler.stop();
      await taskRunner.detach();
      hub.close();
      mirrors.detach();
      plugins.close();
      await mcp.close();
      await captainAudit.close();
      await web?.close();
      await search.close();
    },
    async mount(server) {
      running = server;
      wire = server.wire;
      search.start();
      if (captainOn) await captain.ensure();
      // Sessions on other machines show on this wire like any other; the ones that already
      // exist are known from the participants that hold them.
      mirrors.attach(server.wire, () =>
        machines
          .list()
          .filter((machine) => machine.kind === "daemon")
          .flatMap((machine) =>
            [
              ...conversations.sessionsOn(machine.id),
              ...runRows.sessionsOn(machine.id),
            ].map((session) => ({ session, machineId: machine.id })),
          ),
      );
      const pending = new Set([
        "agents",
        "machines",
        "projects",
        "places",
        "conversations",
        ...(captainOn ? ["captain"] : []),
        "routines",
        "channels",
        "tasks",
        "artifacts",
        "inbox",
        "notifications",
        "usage",
        "diagnostics",
        "data",
        "plugins",
        "mcp",
        "skills",
        ...(options.acp === undefined ? [] : ["acp"]),
      ]);
      let ready!: () => void;
      const everyone = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const applied = (name: string) => () => {
        pending.delete(name);
        if (pending.size === 0) ready();
      };
      const shared = { agents, machines, projects, conversations, timeline };
      const savedProxy = new SettingStore(db).get(PROXY_KEY);
      githubProxy.prefix = typeof savedProxy === "string" ? savedProxy : "";
      await plugins.start();
      const catalogCache = new CatalogCache(db, {
        maxRowBytes: 8 * 1024 * 1024,
        maxTotalBytes: 16 * 1024 * 1024,
      });
      const composio = new Composio({
        db,
        key: secretKey,
        settings: new SettingStore(db),
        cache: catalogCache,
        ...(options.composio?.baseUrl === undefined
          ? {}
          : { baseUrl: options.composio.baseUrl }),
        ...(options.composio?.timeoutMs === undefined
          ? {}
          : { timeoutMs: options.composio.timeoutMs }),
        ...(options.composio?.maxBytes === undefined
          ? {}
          : { maxBytes: options.composio.maxBytes }),
        ...(options.composio?.now === undefined
          ? {}
          : { now: options.composio.now }),
      });
      // A connected toolkit is a plugin of the agents; the sessions behind them are made from what
      // Composio says is connected, without holding up the start.
      plugins.setVirtual(composio);
      triggerHub.register(
        new ComposioTriggerProvider({
          composio,
          ...(options.composio?.pusherUrl === undefined
            ? {}
            : { pusherUrl: options.composio.pusherUrl }),
          ...(options.composio?.webSocket === undefined
            ? {}
            : { webSocket: options.composio.webSocket }),
          ...(options.composio?.now === undefined
            ? {}
            : { now: options.composio.now }),
          ...(options.composio?.catalogTtlMs === undefined
            ? {}
            : { catalogTtlMs: options.composio.catalogTtlMs }),
          ...(options.composio?.activityTimeoutMs === undefined
            ? {}
            : { activityTimeoutMs: options.composio.activityTimeoutMs }),
          ...(options.composio?.pongTimeoutMs === undefined
            ? {}
            : { pongTimeoutMs: options.composio.pongTimeoutMs }),
          ...(options.composio?.chunkTimeoutMs === undefined
            ? {}
            : { chunkTimeoutMs: options.composio.chunkTimeoutMs }),
          ...(options.composio?.reconnectBaseMs === undefined
            ? {}
            : { reconnectBaseMs: options.composio.reconnectBaseMs }),
          ...(options.composio?.reconnectMaxMs === undefined
            ? {}
            : { reconnectMaxMs: options.composio.reconnectMaxMs }),
          warn,
        }),
      );
      void composio.follow().catch(() => undefined);
      server.mount(
        "plugins",
        pluginsPlugin(
          {
            plugins,
            agents,
            market: new Market({
              settings: new SettingStore(db),
              plugins,
              dataDir,
              cache: catalogCache,
              composio,
            }),
            composio,
            mcp,
            icons: new IconCache(db),
            settings: new SettingStore(db),
          },
          applied("plugins"),
        ),
      );
      server.mount(
        "agents",
        agentsPlugin(
          {
            ...shared,
            policies,
            dataDir,
            db,
            engine,
            runner: taskRunner,
            plugins,
            changed,
            runtimes: options.runtimes,
            modelLevels: (model) => {
              const { provider, modelId } = parseModelId(model);
              const found = server.models.getModel(provider, modelId);
              return found === undefined ? undefined : thinkingLevelsFor(found);
            },
            machineRuntimes: async (machineId, fresh) => {
              const link = hub.link(machineId);
              if (link === undefined)
                throw new Error(
                  `${machines.get(machineId)?.name ?? machineId} is not online`,
                );
              const { runtimes } = await link.daemon(
                "runtimes",
                { fresh },
                { timeoutMs: 60_000 },
              );
              return runtimes;
            },
            runtimeAccount: options.runtimeAccount,
            machineRuntimeAccount: async (machineId, runtime) => {
              const link = hub.link(machineId);
              if (link === undefined)
                throw new Error(
                  `${machines.get(machineId)?.name ?? machineId} is not online`,
                );
              return await link.daemon(
                "runtimeAccount",
                { runtime },
                { timeoutMs: 70_000 },
              );
            },
            capturePrompt: (input) => {
              captainStore.appendPromptVersion({
                subjectId: input.agentId,
                kind: input.kind,
                content: input.content,
                actorAgentId: input.actorAgentId,
              });
            },
          },
          applied("agents"),
        ),
      );
      const acpService =
        options.acp === undefined
          ? undefined
          : new AcpService({
              local: options.acp,
              machines,
              link: (machineId) => hub.link(machineId),
              agents: () => agents.list(),
              groupCountOf: (agentId) =>
                conversations
                  .list()
                  .filter(
                    (conversation) =>
                      conversation.kind === "group" &&
                      conversations.participant(conversation.id, agentId) !==
                        undefined,
                  ).length,
              isAgentBusy: (agentId) =>
                timeline.agentStatuses().has(agentId) ||
                runRows.openOfAgent(agentId).length > 0,
              deleteAgent: (agentId, reason) =>
                deleteAgent(
                  {
                    dataDir,
                    db,
                    agents,
                    machines,
                    projects,
                    policies,
                    engine,
                    runner: taskRunner,
                  },
                  agentId,
                  { reason },
                ),
              afterAgentsDeleted: () => {
                changed("all");
                wire?.pushNow("tasks");
                wire?.pushNow("acp");
              },
              changed: () => wire?.pushNow("acp"),
            });
      server.mount(
        "machines",
        machinesPlugin(
          {
            machines,
            hub,
            removePreview: (machineId) =>
              previewRemoveMachine(
                {
                  machines,
                  agents,
                  projects,
                  conversations,
                  runs: runRows,
                  timeline,
                },
                machineId,
              ),
            remove: async (machineId) =>
              await removeMachine(
                {
                  dataDir,
                  db,
                  machines,
                  agents,
                  projects,
                  conversations,
                  policies,
                  timeline,
                  engine,
                  runs: runRows,
                  runner: taskRunner,
                  hub,
                  targets,
                  attachments,
                  mirrors,
                  plugins,
                  acp: acpService,
                  changed,
                  pushAfterRemove: () => {
                    wire?.pushNow("tasks");
                    wire?.pushNow("acp");
                    wire?.pushNow("artifacts");
                  },
                },
                machineId,
              ),
            changed: () => {
              changed();
              // The limit may have moved: runs that were waiting for a slot can start.
              taskRunner.pump();
            },
            defaultUrl: async () => await remoteAccess.defaultDaemonUrl(),
            phoneUrl: async () => await remoteAccess.defaultPhoneUrl(),
            addresses: async () => await remoteAccess.addresses(),
            setTailscaleServe: async (input) =>
              await remoteAccess.setTailscaleServe(input),
            tailscale: options.tailscale,
            builds: options.daemonBuilds,
            ssh: options.ssh ?? sshRunner(join(dataDir, "run")),
            accessToken: () => options.access?.token ?? options.accessToken,
          },
          applied("machines"),
        ),
      );
      server.mount(
        "projects",
        projectsPlugin(
          {
            ...shared,
            hub,
            places: placeStore,
            onMachine,
            changed,
            windowsPty: windowsPty(dataDir),
          },
          applied("projects"),
        ),
      );
      server.mount(
        "places",
        placesPlugin(
          {
            machines,
            projects,
            places: placeStore,
            onMachine,
            changed: () => wire?.pushNow("places"),
          },
          applied("places"),
        ),
      );
      server.mount(
        "conversations",
        conversationsPlugin(
          {
            ...shared,
            policies,
            engine,
            attachments,
            targets,
            pending: memberPending,
            search,
            changed,
            created,
          },
          applied("conversations"),
        ),
      );
      if (captainOn)
        server.mount(
          "captain",
          captainPlugin(
            { service: captain, policies, conversations, changed },
            applied("captain"),
          ),
        );
      server.mount(
        "routines",
        routinesPlugin(
          {
            store: routines,
            service: routineService,
            runner,
            scheduler,
            triggers: triggerHub,
            webhook: webhookTriggers,
            now,
            changed: routinesChanged,
          },
          applied("routines"),
        ),
      );
      server.mount(
        "channels",
        channelsPlugin({ service: channels }, applied("channels")),
      );
      server.mount(
        "memory",
        memoryPlugin(
          {
            dataDir,
            agents,
            projects,
            settings: memoryGovernanceSettings,
          },
          applied("memory"),
        ),
      );
      server.mount(
        "tasks",
        tasksPlugin(
          {
            board,
            runner: taskRunner,
            usage: taskUsage,
            steps: taskSteps,
            workspaceFor: taskWorkspaceFor,
            settings: taskSettings,
            attachments,
            settingsChanged: () => {
              archiver.sweep();
              draftExpirer.sweep();
            },
          },
          applied("tasks"),
        ),
      );
      server.mount(
        "artifacts",
        artifactsPlugin({ artifacts, board }, applied("artifacts")),
      );
      // The questions the user may answer where they stand; the others are somebody else's to
      // answer, and a banner for them would point at something that does not open.
      const questionIsVisible = (interaction: InteractionView) =>
        interaction.status !== "pending" ||
        (captain.assignmentForInbox(interaction) === undefined &&
          !taskAsks.holds(interaction));
      server.mount(
        "inbox",
        inboxPlugin(
          {
            inbox,
            visible: questionIsVisible,
          },
          applied("inbox"),
        ),
      );
      server.mount(
        "notifications",
        notificationsPlugin(
          {
            inbox,
            captain: () => captainNotificationsOf(timeline, captain.identity()),
            visible: questionIsVisible,
          },
          applied("notifications"),
        ),
      );
      const subscriptions = new Subscriptions({
        machines: () =>
          machines.list().map((machine) => ({
            id: machine.id,
            name: machine.name,
            primary: machine.kind === "primary",
            online:
              machine.kind === "primary" ||
              (machine.status === "online" &&
                hub.link(machine.id) !== undefined),
          })),
        runtimes: async (machine) => {
          if (machine.primary) return (await options.runtimes?.(false)) ?? [];
          const link = hub.link(machine.id);
          if (link === undefined)
            throw new Error(`${machine.name} is not online`);
          return (
            await link.daemon(
              "runtimes",
              { fresh: false },
              { timeoutMs: 60_000 },
            )
          ).runtimes;
        },
        usage: async (machine, runtime) => {
          if (machine.primary) return await options.runtimeUsage?.(runtime);
          const link = hub.link(machine.id);
          if (link === undefined)
            throw new Error(`${machine.name} is not online`);
          return (
            await link.daemon(
              "runtimeUsage",
              { runtime },
              { timeoutMs: 70_000 },
            )
          ).usage;
        },
        warn,
      });
      server.mount(
        "usage",
        usagePlugin(usage, applied("usage"), subscriptions),
      );
      server.mount(
        "data",
        dataPlugin(
          { dataDir, db, settings: new SettingStore(db), version: VERSION },
          applied("data"),
        ),
      );
      server.mount(
        "diagnostics",
        diagnosticsPlugin(
          {
            store: diagnostics,
            exporter,
            dataDir,
            version: VERSION,
            about: () => [
              VERSION_LINE,
              `${platform()} ${release()} ${arch()}, Bun ${Bun.version}`,
              ...server
                .mounted()
                .flatMap((plugin) =>
                  plugin.error === undefined
                    ? []
                    : [
                        diagnostics.scrub(
                          `plugin ${plugin.name}: ${plugin.error}`,
                        ),
                      ],
                ),
            ],
          },
          applied("diagnostics"),
        ),
      );
      server.mount(
        "upgrade",
        upgradePlugin(
          {
            dataDir,
            busy: () => busyAgents(dataDir),
            settings: new SettingStore(db),
            ...options.upgrade,
          },
          applied("upgrade"),
        ),
      );
      server.mount(
        "skills",
        skillFilesPlugin(
          new SkillFileService({ machines, projects, hub }),
          applied("skills"),
        ),
      );
      server.mount("mcp", mcpPlugin({ service: mcp }, applied("mcp")));
      if (acpService !== undefined)
        server.mount("acp", acpPlugin({ service: acpService }, applied("acp")));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `the product plugins did not start: ${[...pending].join(", ")}`,
              ),
            ),
          MOUNT_TIMEOUT_MS,
        );
      });
      try {
        await Promise.race([everyone, late]);
      } finally {
        clearTimeout(timer);
      }
      // Everything the runs need is in place: the queue is looked at now.
      if (options.tasks?.runs !== false) {
        taskRunner.attach();
        // After the runner: a watch that ended while the host was down wakes its task now.
        watchScheduler.start();
      }
      if (captainOn) captainSupervisor.start();
    },
  };
}
