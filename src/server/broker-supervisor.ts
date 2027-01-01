/** Owns broker connection startup, handshake, recovery and teardown; no session routing. */
import type { RestrictedWaiting } from "./copy-notice.js";
import type { CopyAsks } from "./copy-asks.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { WOLFPACK_DIR } from "../config.js";
import { credentialStore } from "../chatgpt/host";
import { createLogger, errMsg } from "../log.js";
import { defaultEventBus, type EventBus } from "../event-bus.js";
import { BrokerClient, defaultBrokerSocketPath, type BrokerClientOptions } from "../broker/client.js";
import type { EventBody } from "../broker/codec.js";
import type { BrokerVersionInfo } from "../broker/hello.js";
import { negotiateBrokerHandshake } from "../broker/handshake.js";
import { createBrokerBackend, type BrokerBackend, type BrokerBackendOptions, type BrokerClientApi } from "./broker-backend.js";
import { RestrictedGitGuard, type RestrictedGitNotice } from "./restricted-git.js";
import { SessionIdentityStore } from "./session-identity.js";
import { createChildEvents } from "./child-events.js";
import { createSessionDeath } from "./session-death.js";
import { createViewerInput } from "./viewer-input.js";
import type { SessionBackend, PtyBackendMethods, SessionPromptBackendMethods } from "./backend-contract.js";

const log = createLogger("backend");

const BROKER_CONNECT_TIMEOUT_MS = 1500;
/** How often the recovery watchdog re-probes a broker that previously failed.
 *  5s is short enough to recover well within a session-start attempt timeout
 *  and long enough to avoid hot-looping when the broker is genuinely dead. */
const BROKER_WATCHDOG_INTERVAL_MS = 5000;

// ── Backend Router ──

/** Sync probe: does the broker socket file exist? Cheap; never opens it. */
export function checkBrokerSocketExists(socketPath: string = defaultBrokerSocketPath()): boolean {
  try {
    return existsSync(socketPath);
  } catch {
    return false;
  }
}

type SupervisedBroker = SessionBackend & PtyBackendMethods & SessionPromptBackendMethods & Pick<BrokerBackend,
  "ingestEvent" | "revokeRestrictedPlan" | "restrictedProjects" | "handleBrokerConnected" | "handleBrokerDisconnected" | "handleReplayTruncated" | "handleResubscribeError">;
type SupervisorClient = BrokerClientApi & Pick<BrokerClient, "close" | "isConnected" | "start">;

export interface BrokerSupervisorOptions extends Pick<BrokerBackendOptions, "childEvents" | "sessionDeath" | "viewerInput" | "claudeManagedSettingsDropIn"> {
  readonly start?: boolean;
  /** Tells the owner about Git repositories a restricted session created in its project. */
  readonly onRestrictedRepositories?: (notice: RestrictedGitNotice) => void;
  readonly onRestrictedWaiting?: (waiting: RestrictedWaiting) => void;
  readonly copyAsks?: CopyAsks;
  readonly events?: EventBus;
  readonly sessionIdentityStore?: () => SessionIdentityStore;
  readonly socketPath?: string;
  readonly createClient?: (options: BrokerClientOptions) => SupervisorClient;
  readonly createBackend?: (...args: Parameters<typeof createBrokerBackend>) => SupervisedBroker;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly scheduleWatchdog?: (tick: () => Promise<void>, intervalMs: number) => () => void;
}

export class BrokerSupervisor {
  private broker: SupervisedBroker | null;
  private brokerClient: Pick<BrokerClient, "close" | "isConnected"> | null;
  private brokerSocketPath: string;
  private _brokerAvailable: boolean;
  /** Recovery-watchdog timer handle; null when not running. */
  private stopWatchdog: (() => void) | null = null;
  /** Re-entrancy guard — a slow handshake must not stack on top of itself. */
  private watchdogInFlight = false;
  /** From the last successful `hello`; null for a pre-hello broker or no broker. */
  private brokerVersion: BrokerVersionInfo | null = null;
  private connectionGeneration = 0;

  private identityStore?: SessionIdentityStore;
  /** Outlives broker reconnects; while the broker is unavailable it keeps checking and forgets nothing. */
  private readonly restrictedGit = process.platform === "linux" ? new RestrictedGitGuard({
    directory: join(WOLFPACK_DIR, "restricted-git"),
    live: async () => this.isBrokerReady() ? this.broker?.restrictedProjects() : undefined,
    notify: notice => this.options.onRestrictedRepositories?.(notice),
  }) : undefined;
  private closed = false;
  readonly childEvents: ReturnType<typeof createChildEvents>;
  readonly sessionDeath: ReturnType<typeof createSessionDeath>;
  readonly viewerInput: ReturnType<typeof createViewerInput>;

  constructor(private readonly options: BrokerSupervisorOptions = {}) {
    this.childEvents = options.childEvents ?? createChildEvents();
    this.sessionDeath = options.sessionDeath ?? createSessionDeath();
    this.viewerInput = options.viewerInput ?? createViewerInput();
    this.brokerSocketPath = options.socketPath ?? defaultBrokerSocketPath();
    this.broker = null;
    this.brokerClient = null;
    this._brokerAvailable = false;
    if (options.start === false) return;

    if (!checkBrokerSocketExists(this.brokerSocketPath)) {
      throw new Error(`broker socket missing at ${this.brokerSocketPath}; the broker daemon must be running`);
    }
    this.startBrokerClient();
    this._brokerAvailable = true;
    // Also covers sessions, and projects still owed a final check, from before this server started.
    this.restrictedGit?.resume();
    // Watchdog runs for the lifetime of the router so we recover from a
    // mid-life broker wedge (verifyBrokerHandshake tears the client down,
    // and the next tick brings it back).
    this.startWatchdog();
  }

  private startBrokerClient(): void {
    // Bound to this client's backend, not `this.broker`: a watchdog teardown
    // nulls `this.broker` before the old socket's disconnect callback fires.
    let backend: SupervisedBroker | null = null;
    let negotiatedVersion: BrokerVersionInfo | null = null;
    const client = (this.options.createClient ?? (options => new BrokerClient(options)))({
      socketPath: this.brokerSocketPath,
      verifyConnection: async (request) => {
        const generation = ++this.connectionGeneration;
        const version = await negotiateBrokerHandshake(request, this.brokerSocketPath);
        if (this.brokerClient !== client || generation !== this.connectionGeneration) {
          throw new Error("broker handshake generation expired");
        }
        negotiatedVersion = version && { protocolVersion: version.protocolVersion, brokerVersion: version.brokerVersion };
        return version;
      },
      onConnect: () => {
        if (this.brokerClient !== client) return;
        this.brokerVersion = negotiatedVersion;
        this._brokerAvailable = true;
        backend?.handleBrokerConnected();
      },
      onDisconnect: () => {
        if (this.brokerClient === client) {
          this.connectionGeneration++;
          negotiatedVersion = null;
          this.brokerVersion = null;
          this._brokerAvailable = false;
        }
        backend?.handleBrokerDisconnected();
      },
      onProtocolError: (error) => {
        log.warn("broker connection verification/protocol error", { error: errMsg(error), socketPath: this.brokerSocketPath });
      },
      onEvent: (event: EventBody) => {
        this.broker?.ingestEvent(event);
      },
      // The cut identifies which logical consumers still need missing bytes.
      onReplayTruncated: (...args) => {
        this.broker?.handleReplayTruncated(...args);
      },
      onResubscribeError: (sessionId: string, error: Error) => {
        this.broker?.handleResubscribeError(sessionId, error);
      },
      // Surface circuit-breaker trips at warn level so a zombie-broker
      // recovery is visible in the server log. The breaker has already
      // destroyed the socket by the time this fires; reconnect is queued.
      onCircuitBreak: (consecutive: number) => {
        log.warn("broker circuit breaker tripped; forcing reconnect", {
          consecutiveTimeouts: consecutive,
          socketPath: this.brokerSocketPath,
        });
      },
    });
    const events = this.options.events ?? defaultEventBus;
    backend = (this.options.createBackend ?? createBrokerBackend)(client, events.publishEvent.bind(events), {
      childEvents: this.childEvents,
      restrictedPlanHost: process.platform === "linux" ? {
        directory: join(WOLFPACK_DIR, "chatgpt"), secrets: credentialStore(join(WOLFPACK_DIR, "chatgpt")), request: fetch,
      } : undefined,
      restrictedGit: this.restrictedGit,
      copyAsks: this.options.copyAsks,
      onRestrictedWaiting: waiting => this.options.onRestrictedWaiting?.(waiting),
      claudeManagedSettingsDropIn: this.options.claudeManagedSettingsDropIn,
      sessionDeath: this.sessionDeath,
      viewerInput: this.viewerInput,
      sessionIdentityStore: this.options.sessionIdentityStore ?? (() => this.identityStore ??= new SessionIdentityStore()),
    });
    client.start();
    this.brokerClient = client;
    this.broker = backend;
  }

  /**
   * Periodically re-probe the broker when it is marked unavailable so the
   * server self-heals after the daemon comes back. Without this, a wedge
   * that flips `_brokerAvailable` to false at startup or after a circuit-
   * breaker trip keeps the server returning "broker backend unavailable"
   * until the next manual restart — the 8-hour zombie state observed
   * 2026-05-11. See issue #141 for the wedge-itself investigation.
   */
  private startWatchdog(): void {
    if (this.stopWatchdog) return;
    const tick = () => this.watchdogTick().catch((e: unknown) => {
      log.debug("broker watchdog tick failed", { error: errMsg(e) });
    });
    if (this.options.scheduleWatchdog) {
      this.stopWatchdog = this.options.scheduleWatchdog(tick, BROKER_WATCHDOG_INTERVAL_MS);
    } else {
      const timer = setInterval(() => { void tick(); }, BROKER_WATCHDOG_INTERVAL_MS);
      timer.unref?.();
      this.stopWatchdog = () => clearInterval(timer);
    }
  }

  close(): void {
    this.closed = true;
    this.restrictedGit?.stop();
    this.stopWatchdog?.();
    this.stopWatchdog = null;
    this.teardownBrokerClient();
  }

  private async watchdogTick(): Promise<void> {
    if (this.closed || this._brokerAvailable) return;
    if (this.watchdogInFlight) return;
    if (!checkBrokerSocketExists(this.brokerSocketPath)) return;
    this.watchdogInFlight = true;
    try {
      // recheckBroker starts the client if the socket appeared. If the
      // socket was already present (the wedge case: file exists, daemon
      // unresponsive) but `_brokerAvailable` is false because a previous
      // handshake tore the client down, we need to restart the client
      // ourselves so verifyBrokerHandshake has something to probe.
      if (!this.brokerClient) {
        try {
          this.startBrokerClient();
        } catch (e: unknown) {
          log.debug("broker watchdog: client start failed", { error: errMsg(e) });
          this.teardownBrokerClient();
          return;
        }
      }
      const ok = await this.verifyBrokerHandshake();
      if (ok) log.info("broker recovered", { socketPath: this.brokerSocketPath });
    } finally {
      this.watchdogInFlight = false;
    }
  }

  private teardownBrokerClient(): void {
    this.connectionGeneration++;
    // Explicit BrokerClient.close() removes listeners without emitting disconnect.
    this.broker?.revokeRestrictedPlan();
    if (this.brokerClient) {
      try { this.brokerClient.close(); } catch (e: unknown) {
        log.debug("broker client close failed", { error: errMsg(e) });
      }
    }
    this.brokerClient = null;
    this.broker = null;
    this._brokerAvailable = false;
    this.brokerVersion = null;
  }

  /** Current broker instance; consumers pin it for the lifetime of an attach. */
  backend(): SupervisedBroker | null { return this.broker; }

  isBrokerAvailable(): boolean { return this._brokerAvailable; }
  isBrokerReady(): boolean {
    return this._brokerAvailable && this.brokerClient?.isConnected() === true;
  }
  getBrokerSocketPath(): string { return this.brokerSocketPath; }
  getBrokerVersion(): BrokerVersionInfo | null { return this.brokerVersion; }

  /** Re-probe the broker socket. Starts the client if it appeared.
   *  Disappearance is a fatal condition for the broker session pool —
   *  next operation will surface a 4001 to the client. */
  recheckBroker(): boolean {
    if (this.closed) return false;
    const exists = checkBrokerSocketExists(this.brokerSocketPath);
    if (exists && !this.broker) {
      try {
        this.startBrokerClient();
        this._brokerAvailable = true;
        log.info("broker backend initialized (socket appeared)");
      } catch (e: unknown) {
        log.warn("broker client start failed during recheck", { error: errMsg(e) });
        this.teardownBrokerClient();
      }
    } else if (!exists && this.broker) {
      log.error("broker socket disappeared", { socketPath: this.brokerSocketPath });
      this.teardownBrokerClient();
    }
    return this._brokerAvailable;
  }

  /**
   * Wait for this client's verified generation. BrokerClient does not report
   * connected until verifyConnection has negotiated protocol compatibility.
   */
  async verifyBrokerHandshake(): Promise<boolean> {
    if (!this.brokerClient) return false;
    const client = this.brokerClient;

    // Wait for socket connect or short timeout. BrokerClient.start() returns
    // immediately; the connect event fires asynchronously.
    const now = this.options.now ?? Date.now;
    const connectDeadline = now() + BROKER_CONNECT_TIMEOUT_MS;
    while (this.brokerClient === client && !client.isConnected() && now() < connectDeadline) {
      await (this.options.sleep?.(25) ?? new Promise((r) => setTimeout(r, 25)));
    }
    if (!client.isConnected()) {
      if (this.brokerClient === client) {
        log.warn("broker handshake: connect timed out", { socketPath: this.brokerSocketPath });
        this.teardownBrokerClient();
      }
      return false;
    }

    return this.brokerClient === client;
  }

  // ── Session counts (for daemon stop warning) ──

  async getSessionCounts(): Promise<{ broker: number }> {
    const sessions = this.broker ? await this.broker.list() : [];
    return { broker: sessions.length };
  }

}
