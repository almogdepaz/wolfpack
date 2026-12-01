/**
 * BrokerClient — persistent reconnecting Unix-socket client for the
 * Wolfpack broker daemon.
 *
 * Responsibilities:
 *   - own one persistent connection to the broker socket
 *   - reconnect with exponential backoff when the socket dies
 *   - serialize control_request frames, correlate control_response by id
 *   - demultiplex output_binary frames to per-session subscriber callbacks
 *   - forward event frames to a single global handler
 *   - own the active-subscription set and re-issue `subscribe` RPCs on each
 *     reconnect so output stays flowing across broker hops
 *
 * Reconnect contract:
 *   - in-flight RPCs are rejected with a transport error on disconnect; callers
 *     must retry at the layer that knows whether the request is idempotent.
 *   - per-session output subscribers stay registered across reconnects; the
 *     client re-issues `subscribe` for every session in its active set inside
 *     `handleConnect`, so callers do not need to do it themselves.
 *
 * No SessionBackend coupling — this module is pure transport + RPC plumbing.
 */
import * as net from "node:net";
import * as path from "node:path";

import {
  encodeFrame,
  Frame,
  FrameParser,
  FRAME_KIND_CONTROL_REQUEST,
  FRAME_KIND_CONTROL_RESPONSE,
  FRAME_KIND_EVENT,
  FRAME_KIND_INPUT_BINARY,
  FRAME_KIND_OUTPUT_BINARY,
  INPUT_BINARY_HEADER_BYTES,
  MAX_INPUT_BINARY_PAYLOAD,
  type ControlRequest,
  type ControlResponse,
  type EventBody,
  type OutputBinaryFrame,
} from "./codec.js";
import { resolveWolfpackDir } from "../wolfpack-dir.js";

export type OutputSubscriber = (frame: OutputBinaryFrame) => void;
export type EventSubscriber = (event: EventBody) => void;

const UNKNOWN_METHOD = "unknown_method";

/**
 * Atomic snapshot subscribes for one session that overlap in flight. One
 * connection answers them in issue order, so the last call to settle is the
 * latest issued; the pre-group state is what a failed group restores.
 */
interface SnapshotSubscribeGroup {
  readonly priorOwner: symbol | undefined;
  readonly wasActive: boolean;
  readonly hadSeq: boolean;
  readonly owners: Set<symbol>;
  inFlight: number;
  lastSucceededOwner: symbol | undefined;
  /** A succeeded call's lease was cancelled while a later call owned the session. */
  releasedSuccess: boolean;
}

export interface BrokerSnapshotSubscription {
  readonly response: ControlResponse;
  cancel(): Promise<void>;
}

function snapshotRpcParams(
  sessionId: string,
  params: { scrollbackLines?: number; targetCols?: number },
): Record<string, unknown> {
  return {
    session_id: sessionId,
    ...(params.scrollbackLines !== undefined && { scrollback_lines: params.scrollbackLines }),
    ...(params.targetCols !== undefined && { target_cols: params.targetCols }),
  };
}
const PENDING_OUTPUT_MAX_BYTES_PER_SESSION = 1024 * 1024;

export type BrokerConnectionRequest = (method: string, params?: unknown, opts?: { timeoutMs?: number }) => Promise<unknown>;

export interface BrokerClientOptions {
  /** Absolute path to broker Unix socket. Defaults to `defaultBrokerSocketPath()`. */
  socketPath?: string;
  /** Initial reconnect backoff in ms (default 100ms). */
  reconnectInitialDelayMs?: number;
  /** Reconnect backoff cap in ms (default 5000ms). */
  reconnectMaxDelayMs?: number;
  /** Default per-request timeout in ms (default 10000ms). */
  requestTimeoutMs?: number;
  /**
   * Force-disconnect the socket after this many consecutive RPCs reject with
   * `BrokerRequestTimeoutError`. Defaults to 3. Set to 0 to disable.
   *
   * Rationale: a wedged broker that accepts the socket and answers the
   * initial handshake but never replies to subsequent RPCs looks healthy to
   * TCP — connect/disconnect events never fire, so the existing reconnect
   * path never runs. The TS server then loops forever on 10s request
   * timeouts (observed: 8h zombie state, 2026-05-11). The circuit breaker
   * tears the socket down after N timeouts so the standard reconnect +
   * resubscribe path can recover the next time the broker is healthy.
   */
  requestTimeoutCircuitBreakerThreshold?: number;
  /** Verify each socket before exposing readiness, ordinary RPC/input or replay.
   * The supplied request function is scoped to that socket and expires with it. */
  verifyConnection?: (request: BrokerConnectionRequest) => Promise<void>;
  /** Called after verification on every connection (initial + each reconnect). */
  onConnect?: () => void;
  /** Called when an established connection dies. */
  onDisconnect?: (err?: Error) => void;
  /** Called when the parser/socket hits a fatal protocol error. */
  onProtocolError?: (err: Error) => void;
  /** Global event handler (session_started, session_exited, etc.). */
  onEvent?: EventSubscriber;
  /**
   * Called when an automatic re-`subscribe` issued during reconnect fails.
   * If unset, failures are silently swallowed — caller-driven subscribe()
   * still propagates errors normally.
   */
  onResubscribeError?: (sessionId: string, err: Error) => void;
  /**
   * Called when the circuit breaker trips and the client force-disconnects
   * because too many RPCs in a row timed out. `consecutive` is the count at
   * the moment the breaker fired. The client then runs its usual reconnect
   * sequence; this callback is purely observational (e.g. for logging).
   */
  onCircuitBreak?: (consecutive: number) => void;
  /**
   * Called when the broker sends a `subscription_dropped` event because this
   * connection's forwarder fell too far behind the broadcast channel. The
   * client auto-reissues `subscribe` (live from current position) before
   * calling this, so output resumes. Callers that need a visual re-sync
   * (e.g. snapshot → clear → replay) should trigger it here.
   */
  onSubscriptionDropped?: (sessionId: string, lagged: number) => void;
  /**
   * Called when a `subscribe` response carries `replay_truncated: true`,
   * meaning the ring evicted chunks between `sinceSeq` and the earliest
   * retained entry. Callers should re-snapshot to fill the gap before
   * consuming the live stream.
   */
  onReplayTruncated?: (sessionId: string) => void;
}

interface PendingRpc {
  resolve: (resp: ControlResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  method: string;
}

export function defaultBrokerSocketPath(): string {
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && xdg.length > 0) {
    return path.join(xdg, "wolfpack-broker.sock");
  }
  return path.join(resolveWolfpackDir(), "broker.sock");
}

export class BrokerNotConnectedError extends Error {
  constructor(message = "broker not connected") {
    super(message);
    this.name = "BrokerNotConnectedError";
  }
}

export class BrokerRequestTimeoutError extends Error {
  constructor(method: string, ms: number) {
    super(`broker request '${method}' timed out after ${ms}ms`);
    this.name = "BrokerRequestTimeoutError";
  }
}

export class BrokerInputBackpressureError extends Error {
  constructor() {
    super("broker input backpressure");
    this.name = "BrokerInputBackpressureError";
  }
}

export class BrokerSubscribeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`broker subscribe failed [${code}]: ${message}`);
    this.name = "BrokerSubscribeError";
    this.code = code;
  }
}

export class BrokerClient {
  private readonly socketPath: string;
  private readonly reconnectInitialDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly requestTimeoutCircuitBreakerThreshold: number;
  private readonly onConnectCb?: () => void;
  private readonly verifyConnectionCb?: (request: BrokerConnectionRequest) => Promise<void>;
  private readonly onDisconnectCb?: (err?: Error) => void;
  private readonly onProtocolErrorCb?: (err: Error) => void;
  private readonly onEventCb?: EventSubscriber;
  private readonly onResubscribeErrorCb?: (sessionId: string, err: Error) => void;
  private readonly onSubscriptionDroppedCb?: (sessionId: string, lagged: number) => void;
  private readonly onReplayTruncatedCb?: (sessionId: string) => void;
  private readonly onCircuitBreakCb?: (consecutive: number) => void;
  /** Consecutive request timeouts since the last successful response.
   *  Drives the circuit breaker that tears down a wedged-but-handshaking
   *  connection. Reset on every non-timeout outcome (ok or other error). */
  private consecutiveRequestTimeouts = 0;

  private socket: net.Socket | null = null;
  private inputBackpressured = false;
  private parser = new FrameParser();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private currentReconnectDelay = 0;

  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly outputSubs = new Map<string, Set<OutputSubscriber>>();
  private readonly pendingOutput = new Map<string, OutputBinaryFrame[]>();
  private readonly pendingOutputBytes = new Map<string, number>();
  /** Sessions the caller has asked us to subscribe to. Re-issued on reconnect. */
  private readonly activeSubscriptions = new Set<string>();
  private readonly pendingSubscriptions = new Map<string, Promise<ControlResponse>>();
  /** Deferred detaches awaiting an in-flight subscribe response. A new
   *  subscriber cancels the detach so the broker stream remains active. */
  private readonly pendingUnsubscribes = new Map<string, Promise<void>>();
  /** Explicit failed-subscription teardowns, superseded by a replacement subscribe. */
  private readonly pendingSubscriptionCancellations = new Map<string, symbol>();
  /** Bumped on every successful connect; scopes per-connection broker facts. */
  private connectionGeneration = 0;
  /** Connection generation whose broker answered `unknown_method` to `snapshot_subscribe_ansi`. */
  private snapshotAnsiUnsupportedGeneration: number | null = null;
  /** Overlapping atomic snapshot subscribes per session, settled in issue order. */
  private readonly snapshotSubscribeGroups = new Map<string, SnapshotSubscribeGroup>();
  /** Identity of the latest provisional atomic snapshot owner per session. */
  private readonly snapshotSubscriptionOwners = new Map<string, symbol>();
  /** Last observed output seq per active session (used for reconnect replay). */
  private readonly activeSubscriptionSeq = new Map<string, bigint | undefined>();
  /** Exit events held until their final output watermark has been delivered. */
  private readonly pendingExitEvents = new Map<string, { event: EventBody; finalSeq: bigint }>();

  private state: "idle" | "connecting" | "verifying" | "connected" | "closed" = "idle";

  constructor(opts: BrokerClientOptions = {}) {
    this.socketPath = opts.socketPath ?? defaultBrokerSocketPath();
    this.reconnectInitialDelayMs = opts.reconnectInitialDelayMs ?? 100;
    this.reconnectMaxDelayMs = opts.reconnectMaxDelayMs ?? 5000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 10_000;
    this.requestTimeoutCircuitBreakerThreshold =
      opts.requestTimeoutCircuitBreakerThreshold ?? 3;
    this.onConnectCb = opts.onConnect;
    this.verifyConnectionCb = opts.verifyConnection;
    this.onDisconnectCb = opts.onDisconnect;
    this.onProtocolErrorCb = opts.onProtocolError;
    this.onEventCb = opts.onEvent;
    this.onResubscribeErrorCb = opts.onResubscribeError;
    this.onSubscriptionDroppedCb = opts.onSubscriptionDropped;
    this.onReplayTruncatedCb = opts.onReplayTruncated;
    this.onCircuitBreakCb = opts.onCircuitBreak;
  }

  /** Begin connecting. Idempotent if already connecting/connected. */
  start(): void {
    if (this.state === "closed") {
      throw new Error("BrokerClient.start: client has been closed");
    }
    this.connect();
  }

  /** Permanent shutdown. After this, `start()` throws. */
  close(): void {
    this.state = "closed";
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.failPending(new BrokerNotConnectedError("broker client closed"));
    this.activeSubscriptions.clear();
    this.activeSubscriptionSeq.clear();
    for (const sessionId of this.pendingExitEvents.keys()) this.releaseExitIfComplete(sessionId);
    this.pendingSubscriptions.clear();
    this.pendingUnsubscribes.clear();
    this.pendingSubscriptionCancellations.clear();
    this.snapshotSubscribeGroups.clear();
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.inputBackpressured = false;
  }

  isConnected(): boolean {
    return this.state === "connected";
  }

  /** Issue a control_request and resolve when its matching response arrives. */
  request(
    method: string,
    params: unknown = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<ControlResponse> {
    if (this.state === "closed") {
      return Promise.reject(new BrokerNotConnectedError("broker client closed"));
    }
    if (!this.socket || this.state !== "connected") {
      return Promise.reject(new BrokerNotConnectedError());
    }
    return this.sendRequest(method, params, opts);
  }

  /** Only request() and the generation-scoped handshake may enter here. */
  private sendRequest(method: string, params: unknown, opts: { timeoutMs?: number }): Promise<ControlResponse> {
    const id = this.nextId++;
    const req: ControlRequest = { id, method, params };
    let frame: Uint8Array;
    try {
      frame = encodeFrame({ kind: FRAME_KIND_CONTROL_REQUEST, value: req });
    } catch (error) {
      // An oversize request is refused locally; sending it would make the daemon drop the shared connection.
      return Promise.reject(error);
    }
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;

    return new Promise<ControlResponse>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const p = this.pending.get(id);
              if (!p) return;
              this.pending.delete(id);
              p.reject(new BrokerRequestTimeoutError(method, timeoutMs));
              this.recordRequestTimeout();
            }, timeoutMs)
          : null;
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket!.write(frame, (writeErr) => {
        if (!writeErr) return;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        if (p.timer) clearTimeout(p.timer);
        p.reject(writeErr);
      });
    });
  }

  /**
   * Bump the consecutive-timeout counter and, if it crosses the threshold,
   * tear down the socket so the standard reconnect path can recover. The
   * threshold of 0 disables the breaker entirely (used by tests that
   * exercise the legacy timeout behaviour in isolation).
   */
  private recordRequestTimeout(): void {
    const threshold = this.requestTimeoutCircuitBreakerThreshold;
    if (threshold <= 0) return;
    this.consecutiveRequestTimeouts++;
    if (this.consecutiveRequestTimeouts < threshold) return;
    if (this.state !== "connected" || !this.socket) {
      // Already torn down; nothing to do — handleClose will reset state.
      return;
    }
    const consecutive = this.consecutiveRequestTimeouts;
    // Reset BEFORE destroy so handleClose → scheduleReconnect → reconnect
    // path doesn't immediately re-trip on stale state.
    this.consecutiveRequestTimeouts = 0;
    if (this.onCircuitBreakCb) {
      try { this.onCircuitBreakCb(consecutive); } catch { /* swallow */ }
    }
    // destroy triggers 'close' → handleClose → reconnect.
    this.socket.destroy(
      new Error(
        `broker circuit breaker tripped: ${consecutive} consecutive request timeouts`,
      ),
    );
  }

  /**
   * Send input for the given session as one or more ordered input_binary
   * frames, each within the daemon's input ceiling.
   */
  writeInput(sessionId: string, data: Uint8Array): void {
    if (!this.socket || this.state !== "connected") {
      throw new BrokerNotConnectedError();
    }
    if (this.inputBackpressured) {
      throw new BrokerInputBackpressureError();
    }
    const chunkBytes = MAX_INPUT_BINARY_PAYLOAD - INPUT_BINARY_HEADER_BYTES;
    for (let offset = 0; offset === 0 || offset < data.length; offset += chunkBytes) {
      const frame = encodeFrame({
        kind: FRAME_KIND_INPUT_BINARY,
        value: { sessionId, data: data.subarray(offset, offset + chunkBytes) },
      });
      // Every chunk is queued even under backpressure so input is never truncated mid-write.
      if (!this.socket.write(frame)) {
        this.inputBackpressured = true;
      }
    }
  }

  /**
   * Register a per-session output subscriber. Returns an unsubscribe fn.
   * Multiple subscribers per session are supported; each is called for every
   * frame routed to that session_id.
   */
  subscribeOutput(sessionId: string, cb: OutputSubscriber): () => void {
    let set = this.outputSubs.get(sessionId);
    if (!set) {
      set = new Set();
      this.outputSubs.set(sessionId, set);
    }
    set.add(cb);
    const buffered = this.pendingOutput.get(sessionId);
    if (buffered) {
      this.pendingOutput.delete(sessionId);
      this.pendingOutputBytes.delete(sessionId);
      for (const frame of buffered) {
        try { cb(frame); } catch { /* subscriber errors are isolated */ }
      }
    }
    return () => {
      const s = this.outputSubs.get(sessionId);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) this.outputSubs.delete(sessionId);
    };
  }

  /** Number of distinct sessions with at least one output subscriber. */
  outputSubscriptionCount(): number {
    return this.outputSubs.size;
  }

  /** Atomically snapshot and establish replay/live output on this connection. */
  async snapshotSubscribe(
    sessionId: string,
    params: { scrollbackLines?: number; targetCols?: number; timeoutMs?: number } = {},
  ): Promise<BrokerSnapshotSubscription> {
    return this.atomicSnapshotSubscribe(
      sessionId,
      "snapshot_subscribe",
      snapshotRpcParams(sessionId, params),
      params.timeoutMs,
      payload => (payload.snapshot as Record<string, unknown> | undefined)?.seq,
    );
  }

  /**
   * `snapshotSubscribe` with the snapshot rendered to budgeted ANSI prefill by
   * the broker. Brokers that predate it reject with `unknown_method`; that
   * answer is remembered for the rest of this connection (a broker upgrade
   * restarts the broker, so the next connection asks again).
   */
  async snapshotSubscribeAnsi(
    sessionId: string,
    params: { scrollbackLines?: number; targetCols?: number; maxBytes: number; timeoutMs?: number },
  ): Promise<BrokerSnapshotSubscription> {
    if (this.state === "connected" && this.snapshotAnsiUnsupportedGeneration === this.connectionGeneration) {
      throw new BrokerSubscribeError(UNKNOWN_METHOD, "snapshot_subscribe_ansi unsupported on this broker connection");
    }
    const generation = this.connectionGeneration;
    try {
      return await this.atomicSnapshotSubscribe(
        sessionId,
        "snapshot_subscribe_ansi",
        { ...snapshotRpcParams(sessionId, params), max_bytes: params.maxBytes },
        params.timeoutMs,
        payload => payload.seq,
      );
    } catch (error: unknown) {
      if (error instanceof BrokerSubscribeError && error.code === UNKNOWN_METHOD && generation === this.connectionGeneration) {
        this.snapshotAnsiUnsupportedGeneration = generation;
      }
      throw error;
    }
  }

  private async atomicSnapshotSubscribe(
    sessionId: string,
    method: string,
    rpcParams: Record<string, unknown>,
    timeoutMs: number | undefined,
    snapshotSeqOf: (payload: Record<string, unknown>) => unknown,
  ): Promise<BrokerSnapshotSubscription> {
    if (this.state !== "connected") throw new BrokerNotConnectedError();
    const owner = Symbol("snapshot subscription owner");
    let group = this.snapshotSubscribeGroups.get(sessionId);
    if (!group) {
      group = {
        priorOwner: this.snapshotSubscriptionOwners.get(sessionId),
        wasActive: this.activeSubscriptions.has(sessionId),
        hadSeq: this.activeSubscriptionSeq.has(sessionId),
        owners: new Set(),
        inFlight: 0,
        lastSucceededOwner: undefined,
        releasedSuccess: false,
      };
      this.snapshotSubscribeGroups.set(sessionId, group);
    }
    group.owners.add(owner);
    group.inFlight++;
    this.pendingUnsubscribes.delete(sessionId);
    this.pendingSubscriptionCancellations.delete(sessionId);
    this.snapshotSubscriptionOwners.set(sessionId, owner);
    this.activeSubscriptions.add(sessionId);
    if (!this.activeSubscriptionSeq.has(sessionId)) this.activeSubscriptionSeq.set(sessionId, undefined);
    let response: ControlResponse;
    try {
      response = await this.request(method, rpcParams, { timeoutMs });
    } catch (error: unknown) {
      this.settleSnapshotSubscribe(sessionId, group);
      // Transport failure: the broker may or may not have installed the cut.
      if (this.snapshotSubscriptionOwners.get(sessionId) === owner) {
        this.clearSubscriptionState(sessionId);
      }
      throw error;
    }
    if (response.status !== "ok") {
      if (this.settleSnapshotSubscribe(sessionId, group)) this.rollbackSnapshotSubscribes(sessionId, group);
      const code = response.error?.code ?? "internal_error";
      throw new BrokerSubscribeError(code, response.error?.message ?? `${method} failed`);
    }
    const currentOwner = this.snapshotSubscriptionOwners.get(sessionId);
    const currentGroup = currentOwner !== undefined && group.owners.has(currentOwner);
    group.lastSucceededOwner = owner;
    this.settleSnapshotSubscribe(sessionId, group);
    const seq = snapshotSeqOf((response.payload ?? {}) as Record<string, unknown>);
    if (currentGroup) this.establishSubscriptionCut(sessionId, seq);
    return {
      response,
      cancel: async () => {
        if (this.snapshotSubscriptionOwners.get(sessionId) !== owner) {
          // A later call in this group owns the session for now. If it fails,
          // the broker cut is this one's again, so record the release for the
          // rollback to honor instead of handing ownership back.
          if (this.snapshotSubscribeGroups.get(sessionId) === group && group.lastSucceededOwner === owner) {
            group.lastSucceededOwner = undefined;
            group.releasedSuccess = true;
          }
          return;
        }
        this.snapshotSubscriptionOwners.delete(sessionId);
        await this.cancelSubscription(sessionId);
      },
    };
  }

  /** Settle one call of `group`; true when it was the group's last in-flight call. */
  private settleSnapshotSubscribe(sessionId: string, group: SnapshotSubscribeGroup): boolean {
    group.inFlight--;
    if (group.inFlight > 0) return false;
    if (this.snapshotSubscribeGroups.get(sessionId) === group) this.snapshotSubscribeGroups.delete(sessionId);
    return true;
  }

  /**
   * The group's last in-flight call got an error response. An error response
   * installs or replaces nothing on the broker, so undo only the group's
   * provisional bookkeeping: hand ownership back to the latest call that
   * succeeded, or else restore the state from before the group's first call.
   * A stream another viewer already shares keeps its active entry, seq floor
   * and buffered output. Skipped when something outside the group (a plain
   * subscribe, a cancellation) has since taken over the session.
   */
  private rollbackSnapshotSubscribes(sessionId: string, group: SnapshotSubscribeGroup): void {
    const currentOwner = this.snapshotSubscriptionOwners.get(sessionId);
    if (currentOwner === undefined || !group.owners.has(currentOwner)) return;
    if (group.lastSucceededOwner !== undefined) {
      this.snapshotSubscriptionOwners.set(sessionId, group.lastSucceededOwner);
      return;
    }
    if (group.releasedSuccess) {
      // The broker still holds the released success's cut; finish its cancel.
      this.snapshotSubscriptionOwners.delete(sessionId);
      this.cancelSubscription(sessionId).catch((error: unknown) => this.reportProtocolError(toError(error)));
      return;
    }
    if (group.priorOwner === undefined) this.snapshotSubscriptionOwners.delete(sessionId);
    else this.snapshotSubscriptionOwners.set(sessionId, group.priorOwner);
    if (!group.wasActive) this.activeSubscriptions.delete(sessionId);
    if (!group.hadSeq) this.activeSubscriptionSeq.delete(sessionId);
    this.releaseExitIfComplete(sessionId);
  }

  /**
   * Issue a `subscribe` control RPC and remember it as active. Idempotent: if
   * the session is already in the active set, returns the cached response
   * promise without re-asking the broker. The active set is what
   * `handleConnect` re-issues on every reconnect, so callers can call this
   * once per session and trust that output keeps flowing across broker hops.
   *
   * `sinceSeq` matches the protocol field — pass it to ask for a replay from
   * the broker's cache after the given seq before it catches up to live.
   */
  async subscribe(
    sessionId: string,
    opts: { sinceSeq?: bigint; timeoutMs?: number } = {},
  ): Promise<ControlResponse> {
    if (this.state === "closed") {
      throw new BrokerNotConnectedError("broker client closed");
    }
    if (this.state !== "connected") {
      throw new BrokerNotConnectedError();
    }
    // A new consumer replaces a detach that was waiting for the initial
    // subscribe RPC. Without this cancellation, the stale detach can clear
    // the shared stream after this caller reuses the in-flight subscription.
    this.pendingUnsubscribes.delete(sessionId);
    this.pendingSubscriptionCancellations.delete(sessionId);
    this.snapshotSubscriptionOwners.delete(sessionId);
    // The plain subscription now owns the session: later snapshot calls start
    // a fresh group whose prior state includes it. Late settles of the old
    // group no-op through the group identity / owner checks.
    this.snapshotSubscribeGroups.delete(sessionId);
    this.activeSubscriptions.add(sessionId);
    if (opts.sinceSeq !== undefined) {
      // Take max(prev, sinceSeq): never lower the floor below what we've
      // already observed via OUTPUT_BINARY frames. A caller passing a stale
      // sinceSeq would otherwise force redundant replay on reconnect.
      // The broker handles redundancy gracefully but the duplicate bytes
      // are wasted work.
      const prev = this.activeSubscriptionSeq.get(sessionId);
      const next = prev !== undefined && prev > opts.sinceSeq ? prev : opts.sinceSeq;
      this.activeSubscriptionSeq.set(sessionId, next);
    } else if (!this.activeSubscriptionSeq.has(sessionId)) {
      this.activeSubscriptionSeq.set(sessionId, undefined);
    }

    const pending = this.pendingSubscriptions.get(sessionId);
    if (pending) return pending;

    const attempt = this.issueSubscribe(sessionId, opts)
      .then(response => {
        // With no since_seq the broker promises only bytes AFTER this cut.
        // A replay subscriber still needs every promised frame through it.
        const joining = this.snapshotSubscribeGroups.get(sessionId);
        const stillOwnsStream = !this.snapshotSubscriptionOwners.has(sessionId) ||
          (joining?.wasActive && joining.priorOwner === undefined && joining.lastSucceededOwner === undefined);
        if (opts.sinceSeq === undefined && this.activeSubscriptions.has(sessionId) && stillOwnsStream &&
            this.pendingSubscriptions.get(sessionId) === attempt) {
          this.establishSubscriptionCut(sessionId, (response.payload as Record<string, unknown> | undefined)?.current_seq);
        }
        return response;
      })
      .catch((error: unknown) => {
        this.clearSubscriptionState(sessionId);
        throw error;
      })
      .finally(() => {
        if (this.pendingSubscriptions.get(sessionId) === attempt) {
          this.pendingSubscriptions.delete(sessionId);
        }
      });
    this.pendingSubscriptions.set(sessionId, attempt);
    return attempt;
  }

  /**
   * Issue an `unsubscribe` RPC and drop the session from the active set so
   * subsequent reconnects don't re-attach to it. Safe to call even if the
   * session was never subscribed; in that case it just no-ops.
   */
  async unsubscribe(
    sessionId: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<void> {
    const wasActive = this.activeSubscriptions.has(sessionId);
    if (!wasActive || this.state === "closed") return;

    const pending = this.pendingSubscriptions.get(sessionId);
    if (pending) {
      let deferred!: Promise<void>;
      deferred = pending.catch(() => undefined).then(async () => {
        if (this.pendingUnsubscribes.get(sessionId) !== deferred) return;
        this.pendingUnsubscribes.delete(sessionId);
        await this.unsubscribe(sessionId, opts);
      });
      this.pendingUnsubscribes.set(sessionId, deferred);
      await deferred;
      return;
    }

    // Queue the detach before exit callbacks can subscribe again.
    const detach = this.state === "connected" ? this.request("unsubscribe", { session_id: sessionId }, opts) : undefined;
    this.clearSubscriptionState(sessionId);
    await detach;
  }

  /**
   * Cancel a failed logical subscription. Unlike {@link unsubscribe}, this
   * clears reconnect state even when the failed subscribe never marked the
   * session active, and still sends a remote detach when connected.
   */
  async cancelSubscription(
    sessionId: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<void> {
    const cancellation = Symbol("subscription cancellation");
    this.pendingSubscriptionCancellations.set(sessionId, cancellation);
    this.pendingUnsubscribes.delete(sessionId);
    this.clearSubscriptionState(sessionId);
    try {
      const pending = this.pendingSubscriptions.get(sessionId);
      if (pending) await pending.catch(() => undefined);
      if (this.pendingSubscriptionCancellations.get(sessionId) !== cancellation) return;
      if (this.state !== "connected") return;
      await this.request("unsubscribe", { session_id: sessionId }, opts);
    } catch (error: unknown) {
      // A failed forced unsubscribe leaves the broker's connection-local
      // forwarder live. Only this still-current cancellation may fail-close
      // the transport; a replacement subscribe has revoked that authority.
      if (
        this.pendingSubscriptionCancellations.get(sessionId) === cancellation
        && this.state === "connected"
        && this.socket
      ) {
        this.socket.destroy(toError(error));
      }
      throw error;
    } finally {
      if (this.pendingSubscriptionCancellations.get(sessionId) === cancellation) {
        this.pendingSubscriptionCancellations.delete(sessionId);
      }
    }
  }

  /** True iff this session is in the active-subscriptions set. */
  isSubscribed(sessionId: string): boolean {
    return this.activeSubscriptions.has(sessionId);
  }

  /** Number of sessions currently in the active-subscriptions set. */
  activeSubscriptionCount(): number {
    return this.activeSubscriptions.size;
  }

  /** Replay-safe cursor from the caller's initial floor or last delivered output frame. */
  outputSequence(sessionId: string): bigint | undefined {
    return this.activeSubscriptionSeq.get(sessionId);
  }

  private establishSubscriptionCut(sessionId: string, seq: unknown): void {
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return;
    const cut = BigInt(seq);
    const observed = this.activeSubscriptionSeq.get(sessionId);
    if (observed === undefined || observed < cut) this.activeSubscriptionSeq.set(sessionId, cut);
    this.releaseExitIfComplete(sessionId);
  }

  private clearSubscriptionState(sessionId: string, notifyLoss?: () => void): void {
    this.snapshotSubscriptionOwners.delete(sessionId);
    this.activeSubscriptions.delete(sessionId);
    this.activeSubscriptionSeq.delete(sessionId);
    this.pendingOutput.delete(sessionId);
    this.pendingOutputBytes.delete(sessionId);
    const exit = this.pendingExitEvents.get(sessionId);
    this.pendingExitEvents.delete(sessionId);
    try { notifyLoss?.(); } finally { if (exit) this.emitEvent(exit.event); }
  }

  // ── Internals ──

  private connect(): void {
    if (this.state === "closed") return;
    if (this.state === "connecting" || this.state === "verifying" || this.state === "connected") return;
    if (this.socket) return;
    this.state = "connecting";
    this.parser = new FrameParser();
    const sock = net.createConnection(this.socketPath);
    this.socket = sock;
    sock.on("connect", () => { void this.handleConnect(sock); });
    sock.on("data", (chunk: Buffer) => { if (this.socket === sock) this.handleData(chunk); });
    sock.on("drain", () => {
      if (this.socket === sock) this.inputBackpressured = false;
    });
    sock.on("error", () => {
      // Surface via 'close' below — keeps teardown single-pathed.
    });
    sock.on("close", () => { if (this.socket === sock) this.handleClose(); });
  }

  private async handleConnect(sock: net.Socket): Promise<void> {
    if (this.socket !== sock || this.state !== "connecting") return;
    this.state = "verifying";
    const generation = ++this.connectionGeneration;
    const current = () => this.socket === sock && !sock.destroyed && this.connectionGeneration === generation && this.state === "verifying";
    // Fresh connection starts with a clean breaker counter — stale timeouts
    // from the previous (now dead) socket must not bias this one.
    this.consecutiveRequestTimeouts = 0;
    try {
      await this.verifyConnectionCb?.((method, params = {}, opts = {}) => current()
        ? this.sendRequest(method, params, opts)
        : Promise.reject(new BrokerNotConnectedError("broker handshake generation expired")));
    } catch (error) {
      if (current()) {
        this.reportProtocolError(toError(error));
        sock.destroy(toError(error));
      }
      return;
    }
    if (!current()) return;
    this.state = "connected";
    this.currentReconnectDelay = 0;
    try {
      this.onConnectCb?.();
    } catch (e) {
      this.reportProtocolError(toError(e));
    }
    // Re-issue subscribe RPCs for every session in the active set. Snapshot
    // first so a callback that mutates the set during this loop (e.g. via
    // unsubscribe) doesn't trip the iterator. Errors are surfaced through
    // onResubscribeError but never thrown — the connection stays up.
    if (this.activeSubscriptions.size > 0) {
      const ids = Array.from(this.activeSubscriptions);
      for (const sessionId of ids) {
        const sinceSeq = this.activeSubscriptionSeq.get(sessionId);
        this.issueSubscribe(sessionId, { sinceSeq }).catch((err) => {
          if (this.connectionGeneration !== generation || this.state !== "connected") return;
          this.failResubscribe(sessionId, err);
        });
      }
    }
  }

  private failResubscribe(sessionId: string, error: unknown): void {
    this.clearSubscriptionState(sessionId, () => {
      try { this.onResubscribeErrorCb?.(sessionId, toError(error)); } catch { /* subscriber isolation */ }
    });
  }

  private issueSubscribe(
    sessionId: string,
    opts: { sinceSeq?: bigint; timeoutMs?: number },
  ): Promise<ControlResponse> {
    const params: Record<string, unknown> = { session_id: sessionId };
    if (opts.sinceSeq !== undefined) {
      // Protocol field is JSON number (broker expects u64). Guard against
      // bigint→Number precision loss past MAX_SAFE_INTEGER.
      const maxSafeSeq = BigInt(Number.MAX_SAFE_INTEGER);
      if (opts.sinceSeq > maxSafeSeq) {
        process.emitWarning(
          `[broker-client] sinceSeq=${opts.sinceSeq} exceeds Number.MAX_SAFE_INTEGER; clamping subscribe.since_seq to ${Number.MAX_SAFE_INTEGER}`,
        );
        params.since_seq = Number.MAX_SAFE_INTEGER;
      } else {
        params.since_seq = Number(opts.sinceSeq);
      }
    }
    return this.request("subscribe", params, { timeoutMs: opts.timeoutMs }).then((resp) => {
      if (resp.status !== "ok") {
        throw new BrokerSubscribeError(
          resp.error?.code ?? "unknown",
          resp.error?.message ?? "broker returned an error response",
        );
      }
      if (
        (resp.payload as Record<string, unknown> | undefined)?.replay_truncated === true &&
        this.onReplayTruncatedCb
      ) {
        try { this.onReplayTruncatedCb(sessionId); } catch { /* swallow */ }
      }
      return resp;
    });
  }

  private handleData(chunk: Buffer): void {
    try {
      // Detach from Node's possibly-pooled internal buffer so retained
      // slices in decoded frames stay valid past the next 'data' event.
      const detached = new Uint8Array(chunk.length);
      detached.set(chunk);
      this.parser.push(detached);
      const frames = this.parser.drain();
      for (const f of frames) this.dispatch(f);
    } catch (e) {
      const err = toError(e);
      this.reportProtocolError(err);
      if (this.socket) this.socket.destroy(err);
    }
  }

  private handleClose(): void {
    const wasConnected = this.state === "connected" || this.state === "verifying";
    if (this.state !== "closed") this.state = "idle";
    this.socket = null;
    this.inputBackpressured = false;
    this.failPending(new BrokerNotConnectedError("broker disconnected"));
    if (wasConnected) {
      try {
        this.onDisconnectCb?.();
      } catch {
        // swallow — disconnect callback errors must not crash teardown
      }
    }
    if (this.state !== "closed") this.scheduleReconnect();
  }

  private emitEvent(event: EventBody): void {
    if (!this.onEventCb) return;
    try { this.onEventCb(event); } catch { /* subscriber errors are isolated */ }
  }

  private releaseExitIfComplete(sessionId: string): void {
    const pending = this.pendingExitEvents.get(sessionId);
    if (!pending) return;
    const delivered = this.activeSubscriptionSeq.get(sessionId) ?? 0n;
    if (this.activeSubscriptions.has(sessionId) && delivered < pending.finalSeq) return;
    this.pendingExitEvents.delete(sessionId);
    this.emitEvent(pending.event);
  }

  private dispatch(frame: Frame): void {
    // Lifecycle events are best-effort across disconnects. Do not expose any
    // replacement-broker data until its compatibility check succeeds.
    if (this.state === "verifying" && (frame.kind === FRAME_KIND_OUTPUT_BINARY || frame.kind === FRAME_KIND_EVENT)) return;
    switch (frame.kind) {
      case FRAME_KIND_CONTROL_RESPONSE: {
        const id = frame.value.id;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        if (p.timer) clearTimeout(p.timer);
        // Any reply (ok OR error) proves the broker is alive on the request
        // path. Reset the breaker so a transient slow burst doesn't tip us
        // into a force-disconnect.
        this.consecutiveRequestTimeouts = 0;
        p.resolve(frame.value);
        return;
      }
      case FRAME_KIND_OUTPUT_BINARY: {
        const sessionId = frame.value.sessionId;
        if (this.activeSubscriptions.has(sessionId)) {
          const prev = this.activeSubscriptionSeq.get(sessionId);
          if (prev === undefined || frame.value.seq > prev) {
            this.activeSubscriptionSeq.set(sessionId, frame.value.seq);
          }
        }
        const subs = this.outputSubs.get(sessionId);
        if (!subs) {
          if (this.activeSubscriptions.has(sessionId)) {
            const bytes = this.pendingOutputBytes.get(sessionId) ?? 0;
            if (bytes + frame.value.data.byteLength <= PENDING_OUTPUT_MAX_BYTES_PER_SESSION) {
              const buffered = this.pendingOutput.get(sessionId) ?? [];
              buffered.push(frame.value);
              this.pendingOutput.set(sessionId, buffered);
              this.pendingOutputBytes.set(sessionId, bytes + frame.value.data.byteLength);
            } else {
              this.clearSubscriptionState(sessionId, () => this.onReplayTruncatedCb?.(sessionId));
            }
          }
          this.releaseExitIfComplete(sessionId);
          return;
        }
        for (const cb of subs) {
          try {
            cb(frame.value);
          } catch {
            // subscriber errors are isolated; transport stays up
          }
        }
        this.releaseExitIfComplete(sessionId);
        return;
      }
      case FRAME_KIND_EVENT: {
        const ev = frame.value;
        // subscription_dropped is a per-connection output-stream barrier, queued
        // after older output. Resume from the last delivered seq, then notify the caller.
        if (ev.event === "subscription_dropped" && typeof ev.session_id === "string") {
          const sessionId = ev.session_id as string;
          const lagged = typeof ev.lagged === "number" ? ev.lagged as number : 0;
          if (this.activeSubscriptions.has(sessionId) && this.state === "connected") {
            const sinceSeq = this.activeSubscriptionSeq.get(sessionId);
            const generation = this.connectionGeneration;
            this.issueSubscribe(sessionId, { sinceSeq }).catch((err) => {
              if (this.connectionGeneration !== generation || this.state !== "connected") return;
              this.failResubscribe(sessionId, err);
            });
          }
          if (this.onSubscriptionDroppedCb) {
            try { this.onSubscriptionDroppedCb(sessionId, lagged); } catch { /* swallow */ }
          }
          return;
        }
        if (ev.event === "session_exited" && typeof ev.session_id === "string" && typeof ev.final_seq === "string") {
          try {
            const finalSeq = BigInt(ev.final_seq);
            if (this.activeSubscriptions.has(ev.session_id)) {
              this.pendingExitEvents.set(ev.session_id, { event: ev, finalSeq });
              this.releaseExitIfComplete(ev.session_id);
              return;
            }
          } catch {
            // Older/malformed final_seq values fall through to compatibility delivery.
          }
        }
        this.emitEvent(ev);
        return;
      }
      case FRAME_KIND_CONTROL_REQUEST:
      case FRAME_KIND_INPUT_BINARY: {
        // Spec: these flow client→broker only. Receiving them here is a
        // protocol violation — drop the connection and let reconnect retry.
        const err = new Error(
          `unexpected frame kind from broker: 0x${frame.kind.toString(16)}`,
        );
        this.reportProtocolError(err);
        if (this.socket) this.socket.destroy(err);
        return;
      }
    }
  }

  private failPending(err: Error): void {
    if (this.pending.size === 0) return;
    const snapshot = Array.from(this.pending.values());
    this.pending.clear();
    for (const p of snapshot) {
      if (p.timer) clearTimeout(p.timer);
      try {
        p.reject(err);
      } catch {
        // swallow
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.state === "closed") return;
    if (this.reconnectTimer) return;
    const base =
      this.currentReconnectDelay === 0
        ? this.reconnectInitialDelayMs
        : Math.min(this.currentReconnectDelay * 2, this.reconnectMaxDelayMs);
    this.currentReconnectDelay = base;
    // ±20% jitter to avoid thundering-herd reconnect spikes when many
    // wolfpack server instances restart simultaneously and target the same
    // broker. Base value still drives exponential growth for predictable
    // testing; jitter is applied only at scheduling time.
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    const delay = Math.max(0, Math.round(base + jitter));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private reportProtocolError(err: Error): void {
    if (!this.onProtocolErrorCb) return;
    try {
      this.onProtocolErrorCb(err);
    } catch {
      // swallow
    }
  }
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}
