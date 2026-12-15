import type { Places } from "@eta/places";
import type { AcpRuntimes } from "@eta/runtime-acp";
import type {
  AssembledServer,
  AssembleOptions,
  ListedRuntimes,
} from "@eta/server";
/**
 * The host: the upstream server floor, plus what a product around it needs.
 *
 * `assembleServer` is the floor (sessions, providers, settings, personas behind one WebSocket).
 * This file puts three things next to it, in one process: the product's SQLite database with its
 * migrations applied, the HTTP side that serves the web, and the access control in front of both.
 * The product (agents, machines, projects, conversations: `product.ts`) is made on that database
 * before the floor, because the floor's per-session hooks are its, and mounted on the floor after.
 */
import type { Database } from "bun:sqlite";
import type { SiteLimits } from "./artifacts/files";
import type { DataDirLock } from "./data-lock";
import type { DiagnosticsStore } from "./diagnostics/store";
import type { LlmOptions, LlmRuntime } from "./llm/runtime";
import type { Advertise } from "./machines/advertise";
import type { DaemonBuilds } from "./machines/builds";
import type { SshRunner } from "./machines/install";
import type { TailscaleProbe } from "./machines/remote-access";
import type {
  ManagedTunnel,
  TunnelConfig,
  TunnelSpawn,
} from "./machines/tunnel";
import type {
  ChannelsTuning,
  ComposioTuning,
  FileWatchTuning,
  McpTuning,
  Product,
  RepliesOptions,
  RoutinesOptions,
  RssTuning,
  TasksOptions,
  WatchTuning,
  WebhookTuning,
  WebMonitorTuning,
} from "./product";
import type { SearchTiming } from "./search/service";
import type { UpgradePluginOptions } from "./upgrade/plugin";
import type { WebOptions } from "./web/service";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { etaCompaction } from "@eta/compaction";
import { createAcpRuntimes } from "@eta/runtime-acp";
import { createOarRuntimes } from "@eta/runtime-oar";
import { assembleServer, composeRuntimes } from "@eta/server";
import { createAccess } from "./access";
import { stageAvatarPins } from "./agents/avatar-pin";
import { backupBeforeMigrating, listBackups, migrationsToRun } from "./backups";
import { completeNextLine } from "./conversations/next-line";
import { acquireDataDirLock } from "./data-lock";
import {
  checkDatabaseIfDue,
  DatabaseFailure,
  databaseFailure,
  noteChecked,
} from "./database-failure";
import {
  advanceMark,
  highestMark,
  keepMarking,
  keepRolledBack,
  rollbackOf,
} from "./database-mark";
import {
  applyMigrations,
  databasePath,
  loadMigrations,
  migrationsAhead,
  openDatabase,
} from "./db";
import { transportEntry } from "./diagnostics/events";
import { lastBlocked } from "./diagnostics/pulse";
import { openDiagnostics } from "./diagnostics/store";
import { createWebRoutes } from "./http";
import { GatewayModels } from "./llm/models";
import { llmPlugin } from "./llm/plugin";
import { openLlm } from "./llm/runtime";
import { buildsIn, defaultBuilds } from "./machines/builds";
import {
  readTailscaleServePreference,
  tailscaleServeNeedsGate,
} from "./machines/remote-access";
import { Tailscale } from "./machines/tailscale";
import {
  normalizeTunnelPublicUrl,
  startCloudflaredTunnel,
} from "./machines/tunnel";
import { clearMigrationInput, stageMigrationInput } from "./model-backfill";
import { createProduct } from "./product";
import { COMPILED } from "./resources";
import { localOrigin } from "./running";
import { SettingStore } from "./settings/store";
import { VERSION } from "./version";

interface TunnelRunnerOverrides {
  binary?: string | undefined;
  startupTimeoutMs?: number | undefined;
  stopGraceMs?: number | undefined;
  spawn?: TunnelSpawn | undefined;
}

export type HostTunnelOption = boolean | (TunnelConfig & TunnelRunnerOverrides);

export interface HostOptions {
  /** Everything the host owns: the database, the sessions, the providers config. */
  dataDir: string;
  /**
   * Check the database before it is used, as after a host that did not stop normally. Otherwise it
   * is checked once a week.
   */
  checkDatabase?: boolean;
  /**
   * Told before migrations run on a database that has been migrated before, which may take a
   * while: whoever waits for the host waits longer.
   */
  onMigrating?: () => void;
  /** Zero, the default, means any free port. */
  port?: number;
  /** The interface to listen on. Defaults to loopback; anything else turns the token gate on. */
  hostname?: string;
  /** The built web (a directory with `index.html`). Without one the host serves the pipe only. */
  webDir?: string;
  /** Turns the token gate on; created (0600) when missing. */
  tokenFile?: string;
  /** Other origins that may open the socket, for a page served elsewhere (the dev server). */
  allowOrigins?: readonly string[];
  /**
   * Whether to load the LLM gateway: subscription accounts (Codex, Grok) and Gemini API keys,
   * served as the `llm` provider, by CLIProxyAPI in a child process. Off by default so a host
   * made for a test does not start one; `main.ts` turns it on. A host whose CPA does not start
   * runs without a gateway and says so. The object form is for tests, which point an upstream
   * at a fake.
   */
  llm?: boolean | LlmOptions;
  /** The model layer, when the caller has its own (a test with scripted answers). */
  models?: AssembleOptions["models"];
  /** Where the agent's home is, for personas. Defaults to the real one. */
  home?: string;
  /** The primary's directories (`@eta/places`); a test hands in one with a home of its own. */
  places?: Places;
  /**
   * MCP for the sessions this host runs (`~/.eta/mcp.json`, the project's `.mcp.json`) is always
   * on; this is a test's tuning (the library's fetch pointed at a fake, and its manager without
   * timers).
   */
  mcp?: McpTuning;
  /** Test tuning for Composio trigger REST/WebSocket endpoints. */
  composio?: ComposioTuning;
  /** Test tuning for built-in RSS / Atom / JSON Feed polling triggers. */
  rss?: RssTuning;
  /** Test tuning for the chat channels. */
  channels?: ChannelsTuning;
  /** Test tuning for built-in inbound webhook triggers. */
  webhook?: WebhookTuning;
  /** Test tuning for built-in webpage / JSON API change-monitoring triggers. */
  webMonitor?: WebMonitorTuning;
  /** Test tuning for built-in local file & directory change-monitoring triggers. */
  fileWatch?: FileWatchTuning;
  /** Test tuning for built-in ESM watch triggers. */
  watch?: WatchTuning;
  /** What a published site may hold; the defaults are for real use, a test makes them small. */
  artifactLimits?: Partial<SiteLimits> | undefined;
  /**
   * The address the user's browser reaches the host at (`https://eta.example.com`), when it is not
   * the one the web page was opened at: where an OAuth sign-in (MCP) returns to.
   */
  publicUrl?: string;
  /**
   * `web_search` for every session: `true` loads the service (off by default until enabled in
   * Settings -> Network); the object form names an external SearXNG or test overrides. Off by
   * default so a host made for a test has no web_search; `main.ts` turns it on.
   */
  web?: boolean | Omit<WebOptions, "warn">;
  /** Whether to apply the config's network settings to the environment. */
  network?: boolean;
  /** The routines' clock and limits, for a caller that moves time by hand (a test). */
  routines?: RoutinesOptions;
  /** Whether tasks run; a test that is about the board and not the runs turns them off. */
  tasks?: TasksOptions;
  /** How long a stopped reply waits for its run; a test shortens it. */
  replies?: RepliesOptions;
  search?: Partial<SearchTiming>;
  /** Whether this host starts El Capitan. Tests that are not about Captain leave it off. */
  captain?: boolean;
  /**
   * The external agent runtimes (built-in and community OAR runtimes: Claude Code, Codex, OpenCode,
   * Pi, Antigravity, Grok Build, Qwen Code, Qoder, CodeBuddy Code, Devin, DeepSeek Harness, Factory
   * Droid, Kimi Code, Muse Code, Bottega, MiniMax Code, Bub, Cybion, Dim, fx, Mister Morph, oi,
   * Mistral Vibe) agents may run on: oar's, on this machine, by default. A test hands in scripted
   * ones; `false` runs none.
   */
  runtimes?: ListedRuntimes | false;
  /**
   * The ACP agents agents may run on, each a runtime `acp.<id>`: the ones `acp.json` in the data
   * directory lists, by default (`~/.eta/acp.json` on an installed host). They are offered
   * beside `runtimes`; `false` offers none.
   */
  acp?: AcpRuntimes | false;
  /**
   * Tailscale on this host (discovering machines, letting the user's own nodes in): `true` reads
   * it through the `tailscale` command; a test hands in one with a scripted command. Off by
   * default; `main.ts` turns it on.
   */
  tailscale?: boolean | Tailscale;
  /** Enable Tailscale HTTPS (`tailscale serve`) on startup; forces the token gate on. */
  tailscaleServe?: boolean;
  /** HTTPS port for Tailscale Serve (default 443). */
  tailscaleServePort?: number;
  /** Tests only: override the HTTPS probe used to verify Tailscale Serve reachability. */
  tailscaleProbe?: TailscaleProbe;
  /** Tests only: override cloud VM detection for direct endpoint discovery. */
  onCloudVm?: boolean;
  /** How the LAN listener is advertised on the local network; the real mDNS one by default. */
  advertise?: Advertise;
  /** Called whenever the dynamic token gate turns on or off at runtime. */
  onGateChange?: (state: {
    tokenFile: string | undefined;
    token: string | undefined;
  }) => void;
  /**
   * This primary's daemon builds (`apps/daemon/scripts/build.ts`): `true` looks where they are
   * (the checkout's `apps/daemon/out/dist`, beside a compiled host, or in its release), a string
   * is a directory of them. Off by default, so a host made for a test leaves daemons at whatever
   * build they are; `main.ts` turns it on.
   */
  daemonBuilds?: boolean | string | DaemonBuilds;
  /**
   * The host's log, when the caller opened it (to catch what is said before the host is up); the
   * caller closes it then. By default the host opens the one in its data directory.
   */
  diagnostics?: DiagnosticsStore;
  /**
   * Managed `cloudflared` tunnel for Tailscale-free remote HTTPS access: `true` starts a Quick
   * Tunnel, or pass `{ mode: "quick" | "named", ... }` (with optional test overrides). Enabling
   * a tunnel always forces the token gate on, even when bound to loopback.
   */
  tunnel?: HostTunnelOption | undefined;
  /** How a daemon is put on another computer; the user's `ssh` by default (a test fakes it). */
  ssh?: SshRunner;
  /** What the update button works with, for a test. */
  upgrade?: Partial<UpgradePluginOptions>;
  /** Pre-acquired exclusive lock on `dataDir`, transferred to the host to release on close. */
  lock?: DataDirLock;
  warn?: (message: string) => void;
}

export interface Host {
  readonly port: number;
  readonly hostname: string;
  readonly dataDir: string;
  readonly webDir: string | undefined;
  /** The token file, when the gate is on. */
  readonly tokenFile: string | undefined;
  /** The active managed tunnel's external HTTPS origin, when running and known. */
  readonly tunnelUrl: string | undefined;
  readonly db: Database;
  /** What the product made on the database: its engine and the routines' clock. */
  readonly product: Product;
  /** The upstream server: its sessions, wire service and plugin manager. */
  readonly server: AssembledServer;
  /** The LLM gateway, when it is running. */
  readonly llm: LlmRuntime | undefined;
  /** Stop listening, close the sessions and the database. */
  close: () => Promise<void>;
}

type ResolvedTunnelOption = TunnelConfig & TunnelRunnerOverrides;

function resolveTunnelOption(
  tunnel: HostTunnelOption | undefined,
  publicUrl: string | undefined,
): ResolvedTunnelOption | undefined {
  if (tunnel === undefined || tunnel === false) return undefined;
  if (tunnel === true) return { mode: "quick" };
  if (tunnel.mode === "quick") return tunnel;
  const effectivePublicUrl = tunnel.publicUrl ?? publicUrl;
  // Validate early before opening the database or binding the port.
  if (tunnel.token.trim() === "") {
    throw new Error("cloudflared named tunnel requires a non-empty token");
  }
  const normalizedPublicUrl =
    effectivePublicUrl !== undefined && effectivePublicUrl.trim() !== ""
      ? normalizeTunnelPublicUrl(effectivePublicUrl)
      : undefined;
  return {
    ...tunnel,
    publicUrl: normalizedPublicUrl,
  };
}

/**
 * A database that holds less than the host last left in it (`database-mark.ts`): its write-ahead
 * log is copied first. With a backup that holds more, the start stops there; otherwise it goes on
 * and says so in the log, where Problems shows it.
 */
function noteRollback(db: Database, dataDir: string): void {
  const rollback = rollbackOf(db, dataDir, listBackups(dataDir));
  if (rollback === undefined) return;
  const kept = keepRolledBack(dataDir, rollback.expected);
  const lost = `the database lost what was written after ${rollback.found === undefined ? "it was made" : new Date(rollback.found.at).toISOString()} (mark ${rollback.found?.count ?? "none"}, last left at ${rollback.expected.count})${kept === undefined ? "" : `; its write-ahead log is kept as ${kept}`}`;
  if (rollback.newer !== undefined)
    throw new DatabaseFailure("rolledback", lost, {
      backup: rollback.newer.name,
    });
  console.error(`[eta] database: ${lost}, and no backup holds more`);
}

/**
 * The first mark of this run, above every one known. A file that cannot be written (a scanner
 * holding it) leaves the mark behind, which is the safe side: the start goes on.
 */
function markStart(db: Database, dataDir: string): void {
  try {
    advanceMark(db, dataDir, {
      now: Date.now(),
      floor: highestMark(dataDir, listBackups(dataDir)),
    });
  } catch (error) {
    console.warn(
      `[eta] database: the mark was not set: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The database checked when it is due, copied when migrations are to run, and migrated. What goes
 * wrong with it is a `DatabaseFailure`.
 */
function prepareDatabase(db: Database, options: HostOptions): void {
  const migrations = loadMigrations();
  let backup: string | undefined;
  try {
    const checked = checkDatabaseIfDue(db, {
      force: options.checkDatabase === true,
      now: Date.now(),
    });
    noteRollback(db, options.dataDir);
    if (migrationsToRun(db, migrations).length > 0) options.onMigrating?.();
    // What the migrations change can be gone back to.
    backup = backupBeforeMigrating(
      options.dataDir,
      db,
      migrations,
      VERSION,
    )?.path;
    // A migration may need the providers config (0050 does) or the faces agents wear (0081); they
    // are staged, then gone.
    stageMigrationInput(db, join(options.dataDir, "config.json"));
    stageAvatarPins(db);
    try {
      applyMigrations(db, migrations);
    } finally {
      clearMigrationInput(db);
    }
    if (checked) noteChecked(new SettingStore(db), Date.now());
    markStart(db, options.dataDir);
  } catch (error) {
    const known = databaseFailure(error);
    if (known !== undefined) throw known;
    let applied: Set<string>;
    try {
      applied = new Set(
        db
          .query<{ id: string }, []>("SELECT id FROM eta_migrations")
          .all()
          .map((row) => row.id),
      );
    } catch {
      throw error;
    }
    const failed = migrations.find(({ id }) => !applied.has(id))?.id;
    if (failed === undefined) throw error;
    throw new DatabaseFailure(
      "migration",
      `migration ${failed} failed: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
        migration: failed,
        ...(backup === undefined ? {} : { backup }),
      },
    );
  }
}

export async function startHost(options: HostOptions): Promise<Host> {
  const hostname = options.hostname ?? "127.0.0.1";
  const tunnelOption = resolveTunnelOption(options.tunnel, options.publicUrl);
  mkdirSync(options.dataDir, { recursive: true });
  // Acquire the exclusive dataDir lock before touching eta.sqlite, access tokens, or diagnostics.
  const lock = options.lock ?? acquireDataDirLock(options.dataDir);
  let access: ReturnType<typeof createAccess>;
  let db: Database;
  try {
    // The access check comes first: a token file that cannot be read should stop the host before
    // it has opened anything. Enabling a tunnel always forces token gating even on loopback.
    access = createAccess({
      hostname,
      dataDir: options.dataDir,
      tokenFile: options.tokenFile,
      requireToken: tunnelOption !== undefined,
      allowOrigins: options.allowOrigins,
      forceGate: options.tailscaleServe === true,
      onGateChange: options.onGateChange,
    });
    if (options.publicUrl !== undefined) access.allowOrigin(options.publicUrl);
    if (
      tunnelOption?.mode === "named" &&
      tunnelOption.publicUrl !== undefined
    ) {
      access.allowOrigin(tunnelOption.publicUrl);
    }

    try {
      db = openDatabase(databasePath(options.dataDir));
    } catch (error) {
      throw databaseFailure(error) ?? error;
    }
  } catch (error) {
    lock.release();
    throw error;
  }
  const diagnostics = options.diagnostics ?? openDiagnostics(options.dataDir);
  const closeDiagnostics = (): void => {
    if (options.diagnostics === undefined) diagnostics.close();
  };
  let server: AssembledServer;
  let product: Product;
  let llm: LlmRuntime | undefined;
  let tunnel: ManagedTunnel | undefined;
  let activeTunnelUrl: string | undefined =
    tunnelOption?.mode === "named" ? tunnelOption.publicUrl : undefined;
  let revokeQuickTunnelOrigin: (() => void) | undefined;

  const gatewayModels = new GatewayModels();
  try {
    prepareDatabase(db, options);
    const persistedTailscaleServe = readTailscaleServePreference(
      new SettingStore(db),
    );
    const startupTailscaleServe =
      options.tailscaleServe === true || persistedTailscaleServe.enabled;
    const startupTailscaleServePort =
      options.tailscaleServePort ?? persistedTailscaleServe.port;
    // Security invariant: if Tailscale HTTPS is enabled (via CLI or persisted preference), or a
    // route this host published may still be live, turn on the Token Gate BEFORE opening the HTTP
    // listener so traffic proxied from Tailscale Serve is never unauthenticated.
    if (startupTailscaleServe || tailscaleServeNeedsGate(new SettingStore(db)))
      access.setDynamicGate(true);

    const warn = options.warn ?? ((message: string) => console.warn(message));
    const ahead = migrationsAhead(db, loadMigrations());
    if (ahead.length > 0)
      warn(
        `[eta] the database has ${ahead.length} migration(s) this build (${VERSION}) does not carry, the last ${ahead.at(-1)}: another build wrote it`,
      );
    const mcpBridge = COMPILED
      ? {
          command: process.execPath,
          args: ["mcp-bridge"],
        }
      : undefined;
    const acp =
      options.acp === false
        ? undefined
        : (options.acp ??
          createAcpRuntimes({
            configPath: join(options.dataDir, "acp.json"),
            ...(mcpBridge === undefined ? {} : { mcpBridge }),
            warn,
          }));
    const others =
      options.runtimes === false
        ? undefined
        : (options.runtimes ??
          createOarRuntimes({
            warn,
            ...(mcpBridge === undefined ? {} : { mcpBridge }),
          }));
    // Each set answers for its own ids; the catalog is one after the other.
    const runtimes =
      others === undefined && acp === undefined
        ? undefined
        : composeRuntimes([
            ...(others === undefined ? [] : [others]),
            ...(acp === undefined ? [] : [acp]),
          ]);
    product = createProduct({
      db,
      diagnostics,
      dataDir: options.dataDir,
      warn,
      ...(options.routines === undefined ? {} : { routines: options.routines }),
      ...(options.tasks === undefined ? {} : { tasks: options.tasks }),
      ...(options.replies === undefined ? {} : { replies: options.replies }),
      ...(options.search === undefined ? {} : { search: options.search }),
      ...(options.captain === undefined ? {} : { captain: options.captain }),
      artifactLimits: options.artifactLimits,
      publicUrl: options.publicUrl,
      tunnelUrl: () => activeTunnelUrl,
      access,
      tailscaleServe: {
        enabled: startupTailscaleServe,
        port: startupTailscaleServePort,
        probe: options.tailscaleProbe,
      },
      onCloudVm: options.onCloudVm,
      ...(options.advertise === undefined
        ? {}
        : { advertise: options.advertise }),
      ...(options.web === undefined || options.web === false
        ? {}
        : { web: options.web === true ? {} : options.web }),
      hostname,
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.places === undefined ? {} : { places: options.places }),
      ...(runtimes === undefined
        ? {}
        : {
            runtimes: async (fresh) => await runtimes.catalog.list(fresh),
            runtimeCapabilities: (runtime) => runtimes.capabilities?.(runtime),
            runtimeAccount: async (runtime) =>
              await runtimes.catalog.account?.(runtime),
            runtimeUsage: async (runtime) =>
              await runtimes.catalog.usage?.(runtime),
          }),
      ...(acp === undefined ? {} : { acp }),
      ...(options.tailscale === undefined || options.tailscale === false
        ? {}
        : {
            tailscale:
              options.tailscale === true ? new Tailscale() : options.tailscale,
          }),
      ...(options.daemonBuilds === undefined || options.daemonBuilds === false
        ? {}
        : {
            daemonBuilds:
              options.daemonBuilds === true
                ? defaultBuilds(options.dataDir)
                : typeof options.daemonBuilds === "string"
                  ? buildsIn(options.daemonBuilds)
                  : options.daemonBuilds,
          }),
      ...(options.ssh === undefined ? {} : { ssh: options.ssh }),
      ...(options.upgrade === undefined ? {} : { upgrade: options.upgrade }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
      ...(options.composio === undefined ? {} : { composio: options.composio }),
      ...(options.rss === undefined ? {} : { rss: options.rss }),
      ...(options.channels === undefined ? {} : { channels: options.channels }),
      ...(options.webhook === undefined ? {} : { webhook: options.webhook }),
      ...(options.webMonitor === undefined
        ? {}
        : { webMonitor: options.webMonitor }),
      ...(options.fileWatch === undefined
        ? {}
        : { fileWatch: options.fileWatch }),
      ...(options.watch === undefined ? {} : { watch: options.watch }),
      nextLine: {
        complete: (input) =>
          completeNextLine(gatewayModels.chatEndpoint(), input),
      },
    });
    let ready = false;
    const web = createWebRoutes(options.webDir);
    server = await assembleServer({
      dataDir: options.dataDir,
      channelAdapters: {
        register: (registration) => product.channels.register(registration),
      },
      configPath: join(options.dataDir, "config.json"),
      port: options.port,
      hostname,
      build: VERSION,
      // The product's pages (artifacts) first; they answer for their own paths, found or not.
      fetch: async (request) =>
        (await product.fetch(request)) ?? (await web(request)),
      // A browser the gate refused still gets the page, which asks for the token itself. A
      // wrong `/?token=` stays refused, so the one who sent it sees why.
      authorize: (request) => {
        if (!ready) {
          const { pathname } = new URL(request.url);
          if (pathname === "/up" || pathname === "/ws")
            return new Response("starting", { status: 503 });
        }
        const refused = access.authorize(request);
        if (
          refused?.status !== 401 ||
          new URL(request.url).searchParams.has("token")
        )
          return refused;
        return web.shell(request).then((page) => page ?? refused);
      },
      endpoints: product.endpoints,
      remoteSessions: product.remote,
      // The one place this host hands sessions a way to bound their own context. Wired here and
      // nowhere else, so chat turns, task runs and sessions on a remote machine (which runs a
      // host of its own) all get it: without it every session runs unbound, growing past the
      // provider's window instead of compacting. The threshold is the harness's arithmetic — the
      // smaller of `window − reserve` and the 160k ceiling (`DEFAULT_MAX_CONTEXT_TOKENS`), which
      // is what the session's kernel config carries by default.
      compaction: etaCompaction(),
      monthlySummaries: async (schedule) =>
        llm?.gateway.monthlySummaries(schedule, warn) ?? [],
      streamQuotaSummaries: async (schedule, publish) =>
        llm?.gateway.streamQuotaSummaries(schedule, warn, publish),
      // What the product adds to every session it owns: the agent's words in the system prompt,
      // and, from each of its features, tools, tool middleware and an ear for questions.
      agentPromptFor: product.engine.agentPromptFor,
      skillDirsFor: product.skillDirsFor,
      builtinSkillDirsFor: product.builtinSkillDirsFor,
      etaPlatformFor: product.etaPlatformFor,
      runtimeExtrasFor: product.runtimeExtrasFor,
      mcpFor: product.mcp.host.sessionMcp,
      ...product.sessionHooks,
      memoryEnabledFor: product.memoryEnabledFor,
      memoryContextFor: product.memoryContextFor,
      baseSystemPromptFor: product.baseSystemPromptFor,
      generated: product.generated,
      // An agent on an external runtime has its sessions' runs taken by it (`@eta/runtime-oar`,
      // `@eta/runtime-acp`).
      ...(runtimes === undefined ? {} : { runtimes }),
      ...(options.models === undefined ? {} : { models: options.models }),
      ...(options.llm !== undefined && options.llm !== false
        ? { overlayModels: gatewayModels.overlay }
        : {}),
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.network === undefined ? {} : { network: options.network }),
      observe: (event) => diagnostics.log(transportEntry(event, lastBlocked())),
      // `web.privateNetwork` and `web.search` in the config, now and whenever they change: no restart.
      onPrivateNetwork: (privateNetwork) =>
        product.setPrivateNetwork(privateNetwork),
      onWebSearch: (webSearch) => product.setWebSearch(webSearch),
      warn,
    });
    try {
      await product.mount(server);
      // After the server: it has applied the network settings, which the gateway's own
      // requests to the providers then inherit.
      if (options.llm !== undefined && options.llm !== false) {
        llm = await openLlm({
          ...(options.llm === true ? {} : options.llm),
          dataDir: options.dataDir,
          models: gatewayModels,
          warn,
        });
        if (llm !== undefined) {
          const { gateway } = llm;
          await new Promise<void>((resolve) => {
            server.mount(
              "llm",
              llmPlugin({ gateway, models: gatewayModels, warn }, resolve),
            );
          });
        }
      }
      ready = true;
      // Not awaited: the gate is already on, and a failing reconcile (a certificate still being
      // issued, an unreachable tailnet) can take over a minute; the host must not wait for it.
      // `product.remoteAccess.idle()` settles when it is done.
      product.remoteAccess
        .reconcileStartup({ persist: options.tailscaleServe === true })
        .catch((error: unknown) =>
          warn(
            `[eta] Tailscale HTTPS reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      // Start the tunnel once the HTTP server is listening and mounted so the bound port (including
      // `--port 0`) is live and ready to receive forwarded traffic.
      if (tunnelOption !== undefined) {
        const targetUrl = localOrigin(hostname, server.server.port);
        let tunnelExited = false;
        tunnel = await startCloudflaredTunnel({
          config:
            tunnelOption.mode === "quick"
              ? { mode: "quick" }
              : {
                  mode: "named",
                  token: tunnelOption.token,
                  publicUrl: tunnelOption.publicUrl,
                },
          targetUrl,
          binary: tunnelOption.binary,
          startupTimeoutMs: tunnelOption.startupTimeoutMs,
          stopGraceMs: tunnelOption.stopGraceMs,
          spawn: tunnelOption.spawn,
          warn,
          onExit: () => {
            tunnelExited = true;
            activeTunnelUrl = undefined;
            revokeQuickTunnelOrigin?.();
            revokeQuickTunnelOrigin = undefined;
          },
        });
        if (!tunnelExited) {
          activeTunnelUrl = tunnel.url;
          if (tunnel.mode === "quick" && tunnel.url !== undefined) {
            revokeQuickTunnelOrigin = access.allowOrigin(tunnel.url);
          }
        }
      }
    } catch (error) {
      await tunnel?.stop();
      activeTunnelUrl = undefined;
      revokeQuickTunnelOrigin?.();
      revokeQuickTunnelOrigin = undefined;
      await llm?.close();
      await product.close();
      await server.close();
      throw error;
    }
  } catch (error) {
    closeDiagnostics();
    db.close();
    lock.release();
    throw error;
  }

  const marking = keepMarking(db, options.dataDir);
  let closing: Promise<void> | undefined;
  return {
    port: server.server.port,
    hostname,
    dataDir: options.dataDir,
    webDir: options.webDir,
    get tokenFile() {
      return access.tokenFile;
    },
    get tunnelUrl() {
      return activeTunnelUrl;
    },
    db,
    product,
    server,
    llm,
    // Once: a signal and a caller may both ask, and the second has nothing left to close.
    close() {
      closing ??= (async () => {
        await tunnel?.stop();
        activeTunnelUrl = undefined;
        revokeQuickTunnelOrigin?.();
        revokeQuickTunnelOrigin = undefined;
        await product.close();
        await server.close();
        await llm?.close();
        marking.close();
        closeDiagnostics();
        db.close();
        lock.release();
      })();
      return closing;
    },
  };
}
