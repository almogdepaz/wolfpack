import type { SessionInspectionResult } from "../session-status-contract.js";
import type { ProgramStatusRecord } from "../program-status-contract.js";
import type { ContinuationSessionSeed } from "./program-status-signal.js";
import type { TaskWorkerLaunch } from "./task-worker-readiness.js";
import type {
  AgentKind,
  CaptureSessionIdentityInput,
  ParentSessionIdentity,
  PublicSessionIdentity,
} from "./session-identity.js";
import type {
  SessionPromptWaitOptions,
  SessionPromptWaitResult,
} from "../session-prompt-contract.js";
import type {
  SessionSendObservationOptions,
  SessionSendObservationResult,
} from "../session-send-contract.js";

export class DuplicateSessionError extends Error {
  readonly code = "DUPLICATE_SESSION" as const;
  constructor(name: string) {
    super(`duplicate session: ${name}`);
    this.name = "DuplicateSessionError";
  }
}

export class UnsupportedTerminalKeyError extends Error {
  readonly code = "UNSUPPORTED_TERMINAL_KEY" as const;
  readonly key: string;

  constructor(key: string) {
    super(`unsupported terminal key: ${key}`);
    this.name = "UnsupportedTerminalKeyError";
    this.key = key;
  }
}

/** How an exact-ID kill ended. */
export const SESSION_KILL_DISPOSITION = {
  KILLED: "killed",
  /** The session had already exited or was unknown; not an error. */
  ALREADY_GONE: "already_gone",
} as const;
export type SessionKillDisposition = (typeof SESSION_KILL_DISPOSITION)[keyof typeof SESSION_KILL_DISPOSITION];

export interface SessionLaunchOptions {
  readonly agentKind?: AgentKind | string;
  readonly restricted?: true;
  readonly chatgptApproval?: string;
  /** A model of the owner's own Pi, for an isolated copy. Only set by the server after the owner's click, never from a create request. */
  readonly piModel?: { readonly provider: string; readonly model: string };
  readonly externalAgent?: CaptureSessionIdentityInput["externalAgent"];
  readonly parentSession?: ParentSessionIdentity;
  readonly model?: string;
  readonly initialPrompt?: string;
  readonly autonomous?: true;
  readonly taskWorker?: TaskWorkerLaunch;
}

export interface SessionListFact {
  readonly name: string;
  readonly alive: boolean;
  /** Decimal broker PTY output watermark; absent when connected to an older broker. */
  readonly outputSequence?: string;
  readonly identity?: PublicSessionIdentity;
  /** Root OSC 7501 program status record held by the broker; absent when none was reported. */
  readonly programStatus?: ProgramStatusRecord;
}

export interface CapturePaneOptions {
  /** Maximum broker scrollback rows to include; zero captures only the visible screen. */
  readonly scrollbackLines?: number;
}

/** Exact-ID, non-streaming visible-screen capture from the broker's current geometry. */
export interface SessionSnapshotCapture {
  readonly session: string;
  readonly sessionId: string;
  readonly text: string;
  readonly capturedAtMs: number;
  readonly cols: number;
  readonly rows: number;
}

/** The one restricted session that currently has ChatGPT model access. */
export interface RestrictedPlanAccess {
  readonly sessionId: string;
  readonly session?: string;
  readonly model: string;
  readonly profile: string;
  /** In the middle of a turn; otherwise Pi waits for its owner. */
  readonly working: boolean;
}

export interface SessionBackend {
  /** Broker backends only: the session with ChatGPT model access, if any. */
  restrictedPlanAccess?(): RestrictedPlanAccess | undefined;
  /**
   * Broker backends only: ends that session's model access, keeping its terminal. False if it is not the active
   * one. Graceful lets a response being written (such as an "access ended" event) reach Pi first.
   */
  stopRestrictedPlan?(sessionId: string, graceful?: boolean): boolean;
  /** Live-only session names for terminal attach/control consumers. */
  list(): Promise<string[]>;
  /** Authoritative complete session table for canonical runtime projection. */
  listSessionFacts(): Promise<SessionListFact[]>;
  /** One request-triggered status seed; never called by continuation evaluation or timers. */
  seedContinuationSession?(sessionId: string): Promise<ContinuationSessionSeed>;
  listIdentities(): Promise<Record<string, PublicSessionIdentity>>;
  inspectSession(selector: string, options?: { exactId: true }): Promise<SessionInspectionResult>;
  /** Observe raw lifecycle facts for an exact UUID, even before any name cache is populated. */
  onSessionLifecycleById(sessionId: string, cb: (event: SessionLifecycleEvent) => void, delivery?: "observed"): () => void;
  createSession(
    name: string,
    cwd: string,
    cmd: string | undefined,
    loadSettings: () => { agentCmd: string },
    options?: SessionLaunchOptions,
  ): Promise<PublicSessionIdentity>;
  killSession(name: string): Promise<void>;
  /**
   * Kill the exact broker identity captured at creation; never resolve a reusable name.
   * A session that already exited or is unknown is not an error: it resolves `already_gone`.
   */
  killSessionById(sessionId: string): Promise<SessionKillDisposition>;
  hasSession(name: string): Promise<boolean>;
  capturePane(name: string, options?: CapturePaneOptions): Promise<string>;
  /** Capture only a live session with this durable broker UUID; names are never resolved here. */
  captureSessionSnapshotById(sessionId: string): Promise<SessionSnapshotCapture>;
  resize(name: string, cols: number, rows: number): Promise<void>;
  send(name: string, text: string, noEnter?: boolean): Promise<void>;
  sendKey(name: string, key: string): Promise<void>;
  sessionDir(name: string): string | undefined;
  cleanupOrphans(): Promise<void>;
}

// ── Broker streaming/attach methods needed by websocket.ts ──

/**
 * Lifecycle event delivered to `onSessionLifecycle` subscribers.
 *  - `exited`: the broker fires this when a session's child reaps.
 *  - `replay_truncated`: the broker reported `replay_truncated: true` on a
 *    `subscribe` response (ring overrun during the lag window).
 *    Subscribers should force a re-snapshot — in practice the WS layer
 *    closes the viewer with 1011 so the client reconnects and re-prefills
 *    instead of sitting on out-of-sync output.
 *  - `broker_unavailable`: the broker connection has been down longer than
 *    the reconnect grace window. The WS layer closes the viewer with 4004 so
 *    the client can show a broker-down state instead of a frozen terminal.
 */
export type SessionLifecycleEvent =
  | { kind: "exited"; exitCode?: number; signal?: number; finalSeq?: bigint }
  | { kind: "replay_truncated" }
  | { kind: "broker_unavailable" };

export interface SessionPrefill {
  data: Buffer;
  /** Final broker PTY-chunk seq covered by the snapshot; undefined for non-broker backends. */
  seq?: bigint;
}

export interface SessionPrefillOptions {
  /** Limit broker scrollback rows before rendering; omit for backend default. */
  readonly scrollbackLines?: number;
  /**
   * Byte budget for the rendered prefill; omit for no budget. A broker
   * `beginSessionAttach` served by `snapshot_subscribe_ansi` drops whole
   * scrollback lines oldest-first and never cuts the visible screen (so the
   * prefill can exceed the budget when the screen alone does). Every other
   * path (`getSessionPrefill`, the JSON attach fallbacks, the mock backend)
   * keeps the last `maxBytes` from a line boundary.
   */
  readonly maxBytes?: number;
}

export type SessionDataUnsubscribe = (() => void) & {
  /** Resolves once the broker accepts (or rejects) the shared subscription. */
  ready?: Promise<boolean>;
  /** Resolves after this subscriber's final detach reaches the broker. */
  closed?: Promise<void>;
};

export interface SessionAttachLease {
  /** A legacy cut requests replay only when activated; an atomic cut already owns its stream. */
  readonly kind: "atomic" | "legacy";
  readonly prefill: SessionPrefill;
  /** Consume the lease by transferring its live stream to this subscriber. */
  activate(
    cb: (data: Uint8Array, seq?: bigint) => void,
    opts: { readonly onSubscribeError: (err: unknown) => void },
  ): SessionDataUnsubscribe | null;
  /** Release an unactivated lease. Idempotent; a consumed lease is unchanged. */
  cancel(): Promise<void>;
}

export interface PtyBackendMethods {
  onSessionData(
    name: string,
    cb: (data: Uint8Array) => void,
    opts: {
      sinceSeq?: bigint;
      /**
       * Async-failure escape hatch. The broker `subscribe` RPC is fire-and-
       * forget from the caller's perspective — a synchronous unsub function
       * is returned immediately. If the RPC later rejects, the backend has
       * unwound its local refcount but the WS layer's reference to the
       * (now dead) callback is still in `entry.unsubscribe`, leaving the
       * viewer connected with no data stream forever. The callback is
       * REQUIRED so callers can't silently regress the dead-viewer fix;
       * pass `() => {}` for fire-and-forget probe paths that don't care
       * about teardown.
       */
      onSubscribeError: (err: unknown) => void;
    },
  ): SessionDataUnsubscribe | null;
  writeToTerminal(name: string, data: Buffer | string): boolean;
  /**
   * Returns prefill bytes + snapshot seq for the WS attach handler.
   * Async because the broker sources prefill from a snapshot RPC.
   */
  getSessionPrefill(name: string, cols?: number, options?: SessionPrefillOptions): SessionPrefill | Promise<SessionPrefill>;
  /** Own an atomic snapshot/live cut until activation or cancellation.
   * Bind lifecycle observation to its exact ID before issuing the capture RPC. */
  beginSessionAttach(name: string, cols?: number, options?: SessionPrefillOptions, onResolved?: (id: string) => void): Promise<SessionAttachLease>;
  /** Synchronous incarnation used by name-based terminal operations; never refreshes. */
  terminalSessionId(name: string): string | undefined;
  isSessionAlive(name: string): boolean;
  /**
   * Register a lifecycle callback for a session (currently: exit only).
   * Returns null when the backend cannot resolve the name (e.g. broker
   * cache cold or session unknown).
   */
  onSessionLifecycle(
    name: string,
    cb: (event: SessionLifecycleEvent) => void,
  ): (() => void) | null;
}

export interface SessionPromptBackendMethods {
  /**
   * Register output observation for a pinned broker UUID before writing input,
   * then wait only for explicit output containment.
   */
  promptAndWaitForOutput(
    sessionId: string,
    options: SessionPromptWaitOptions,
  ): Promise<SessionPromptWaitResult>;
  /**
   * Write to a pinned broker UUID and report whether the input was delivered
   * and submitted, from output and program status after the write.
   */
  sendAndObserveSubmission(
    sessionId: string,
    options: SessionSendObservationOptions,
  ): Promise<SessionSendObservationResult>;
}
