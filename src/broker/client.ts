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
import type { BrokerHandshakeInfo } from "./hello.js";
import { negotiateBrokerHandshake } from "./handshake.js";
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
  /** The prior stream failed while the snapshot owned the exit barrier. Apply only on rollback. */
  priorFailure?: () => void;
  readonly hadSeq: boolean;
  readonly owners: Set<symbol>;
  inFlight: number;
  lastSucceededOwner: symbol | undefined;
  /** A succeeded call's lease was cancelled while a later call owned the session. */
  releasedSuccess: boolean;
}

export interface BrokerSnapshotSubscription {
  readonly response: ControlResponse;
  /** True only while the physical suffix reader still owns a complete cut. */
  readonly pending: boolean;
  /** Transfer the captured suffix, or throw if this cut lost output before adoption. */
  adopt(cb: OutputSubscriber): () => void;
  /** Discard only this cut's retained suffix when another reader owns the stream. */
  discard(): void;
  /** Only complete retained frames may be shared with a historical join. */
  canReplayFrom(floor: bigint): boolean;
  shareFrom(floor: bigint, cb: OutputSubscriber): () => void;
  cancel(): Promise<void>;
}

// Each lease points at its own start in one shared chain. The tail does
// not reference the prefix, so releasing its last reader frees that prefix.
interface SuffixCursor {
  readonly offset: bigint;
  next?: { frame: OutputBinaryFrame; tail: SuffixCursor };
}
interface SuffixReader {
  cursor?: SuffixCursor;
  loss?: Error;
}
interface SnapshotSuffix {
  /** Managed ports transfer by lease, never by a second first-bind backlog. */
  leaseOwner?: symbol;
  tail: SuffixCursor;
  readonly readers: Set<SuffixReader>;
  through: bigint | undefined;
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
function safeWireSeq(seq: unknown): bigint | undefined {
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? BigInt(seq) : undefined;
}

const PENDING_OUTPUT_MAX_BYTES_PER_SESSION = 1024 * 1024;

// Four conflict sockets total per primary, not per UUID. Each can hold at most
// one forwarder (daemon limit: 32 per connection) and one bounded snapshot.
const MAX_CONFLICT_SOCKETS = 4;
const MAX_TRACKED_OUTPUT_UUIDS = 256;
const OUTPUT_CONNECT_TIMEOUT_MS = 1500;

type WireProgress =
  | { kind: "acquiring" | "recovering" }
  | { kind: "live"; floor?: bigint }
  | { kind: "replay"; floor?: bigint; watermark?: bigint };

interface ManagedWireCut {
  readonly owner: symbol;
  attempt: symbol;
  reused: boolean;
  progress: WireProgress;
}

type StreamClient = Pick<BrokerClient, "liveAttempt" | "subscribe" | "unsubscribe" | "subscribeOutput" | "outputSequence" | "snapshotSubscribe" | "snapshotSubscribeAnsi">;

/** Bind capabilities to one UUID. No generic request or input operation escapes. */
export function bindBrokerOutput(client: StreamClient, id: string) {
  return {
    subscribe: (opts: Parameters<StreamClient["subscribe"]>[1]) => client.subscribe(id, { ...opts, managed: true }),
    unsubscribe: () => client.unsubscribe(id),
    subscribeOutput: (cb: OutputSubscriber, liveOnly = false) => client.subscribeOutput(id, cb, liveOnly),
    outputSequence: () => client.outputSequence(id),
    liveAttempt: () => client.liveAttempt(id),
    snapshotSubscribe: (opts: Parameters<StreamClient["snapshotSubscribe"]>[1]) => client.snapshotSubscribe(id, { ...opts, leaseOnly: true }),
    snapshotSubscribeAnsi: (opts: Parameters<StreamClient["snapshotSubscribeAnsi"]>[1]) => client.snapshotSubscribeAnsi(id, { ...opts, leaseOnly: true }),
  };
}
export type BrokerOutputPort = ReturnType<typeof bindBrokerOutput>;
export interface BrokerOutputConnection {
  ready: Promise<BrokerOutputPort>;
  /** Release capacity, notify retired readers, then reconsider canonical exit. */
  close(notifyReleased?: () => void): void;
}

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
  verifyConnection?: (request: BrokerConnectionRequest) => Promise<BrokerHandshakeInfo | null | void>;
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
  onReplayTruncated?: (sessionId: string, through?: bigint, releaseUnused?: () => void) => void;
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
  private readonly verifyConnectionCb: BrokerClientOptions["verifyConnection"];
  private quiescentUnsubscribe = false;
  private readonly onDisconnectCb?: (err?: Error) => void;
  private readonly onProtocolErrorCb?: (err: Error) => void;
  private readonly onEventCb?: EventSubscriber;
  private readonly onResubscribeErrorCb?: (sessionId: string, err: Error) => void;
  private readonly onSubscriptionDroppedCb?: (sessionId: string, lagged: number) => void;
  private readonly onReplayTruncatedCb?: BrokerClientOptions["onReplayTruncated"];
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

  private readonly outputConnections = new Map<(error: Error) => void, { id: string; child: BrokerClient }>();
  /** Only a conflict child has a parent barrier. Its events are never canonical. */
  private notifyParentProgress?: () => void;
  /** Shared only by this primary and its children, for synchronous publication. */
  private publishingOutput = new Set<string>();
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly exitObservers = new Map<string, Set<EventSubscriber>>();
  private readonly outputSubs = new Map<string, Set<OutputSubscriber>>();
  private readonly pendingOutput = new Map<string, OutputBinaryFrame[]>();
  // A detach reply cannot retract output already queued on this socket. Keep
  // bounded *negative* evidence: after saturation no historical floor is
  // assumed fresh. A new verified socket resets the history.
  // Entry identity fences a detach reply against a later install on this
  // socket. An absent entry after saturation is unknown, never safe history.
  private readonly outputHistory = new Map<string, { detached: boolean; possibleDrops: number }>();
  private outputHistorySaturated = false;
  private readonly managedCuts = new Map<string, ManagedWireCut>();
  private readonly pendingOutputBytes = new Map<string, number>();
  /** One bounded suffix per session, shared by leases awaiting adoption. */
  private readonly snapshotSuffixes = new Map<string, SnapshotSuffix>();
  /** Sessions the caller has asked us to subscribe to. Re-issued on reconnect. */
  private readonly activeSubscriptions = new Map<string, symbol>();
  private readonly pendingSubscriptions = new Map<string, {
    readonly owner: symbol;
    readonly result: Promise<ControlResponse>;
    cancelOnFailure: boolean;
  }>();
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

  private mayHaveQueuedOutput(id: string): boolean {
    return this.outputHistorySaturated || this.outputHistory.has(id);
  }

  needsCleanOutputConnection(id: string, sinceSeq?: bigint): boolean {
    if (!this.mayHaveQueuedOutput(id)) return false;
    // An overlapping install captures its cut *before* aborting the old
    // producer. Even binaries ending above that cut may be old. A confirmed
    // detach precedes a later live/snapshot cut, but not a historical floor.
    return sinceSeq !== undefined || !this.quiescentUnsubscribe || this.outputHistory.get(id)?.detached !== true;
  }

  private fencePriorDetach(id: string): void {
    const history = this.outputHistory.get(id);
    if (history) this.outputHistory.set(id, { ...history, detached: false });
  }

  private noteOutputRequest(id: string): void {
    const prior = this.outputHistory.get(id);
    if (prior || this.outputHistory.size < MAX_TRACKED_OUTPUT_UUIDS) {
      // Each installed (or possibly installed) forwarder contributes at most
      // one terminal lag notice. Refused installs contribute none.
      const n = prior?.possibleDrops ?? 0;
      this.outputHistory.set(id, { detached: false, possibleDrops: n < Number.MAX_SAFE_INTEGER ? n + 1 : Infinity });
    } else this.outputHistorySaturated = true;
  }

  private detachOutput(id: string, opts: { timeoutMs?: number }): Promise<ControlResponse> {
    const entry = this.outputHistory.get(id);
    return this.requestConnected("unsubscribe", { session_id: id }, opts, reply => {
      if (reply.status === "ok" && entry && this.outputHistory.get(id) === entry) entry.detached = true;
    });
  }

  /** A conflict socket never retries across a broken transport: report loss
   * to this stream only. A subsequent acquisition negotiates a fresh socket. */
  openOutputConnection(id: string, onLoss: (error: Error) => void): BrokerOutputConnection {
    if (!this.isConnected()) throw new BrokerNotConnectedError();
    if (this.outputConnections.size >= MAX_CONFLICT_SOCKETS) {
      throw new BrokerSubscribeError("capacity", "broker output connection capacity reached");
    }
    const ready = Promise.withResolvers<BrokerOutputPort>();
    const child = new BrokerClient({
      socketPath: this.socketPath,
      requestTimeoutMs: this.requestTimeoutMs,
      verifyConnection: request => negotiateBrokerHandshake(request, this.socketPath),
      onConnect: () => {
        clearTimeout(timer);
        ready.resolve(bindBrokerOutput(child, id));
      },
      onDisconnect: () => fail(new BrokerNotConnectedError("broker output connection lost")),
      onProtocolError: e => fail(e),
      onReplayTruncated: () => fail(new BrokerSubscribeError("replay_truncated", "output interval unavailable")),
      onResubscribeError: (_, error) => fail(error),
    });
    const close = (error: Error) => {
      if (!this.outputConnections.delete(fail)) return false;
      clearTimeout(timer);
      child.notifyParentProgress = undefined;
      child.close();
      ready.reject(error);
      return true;
    };
    const fail = (error: Error) => {
      if (!close(error)) return;
      try { onLoss(error); } catch (e) { this.reportProtocolError(toError(e)); }
      this.releaseExitIfComplete(id);
    };
    const timer = setTimeout(() => fail(new BrokerNotConnectedError("broker output handshake timed out")), OUTPUT_CONNECT_TIMEOUT_MS);
    this.outputConnections.set(fail, { id, child });
    child.publishingOutput = this.publishingOutput;
    child.notifyParentProgress = () => this.releaseExitIfComplete(id);
    child.start();
    return { ready: ready.promise, close: notifyReleased => {
      const retired = close(new BrokerNotConnectedError("broker output reader released"));
      try { notifyReleased?.(); } finally { if (retired) this.releaseExitIfComplete(id); }
    } };
  }

  /** Permanent shutdown. After this, `start()` throws. */
  close(): void {
    this.state = "closed";
    for (const fail of this.outputConnections.keys()) fail(new BrokerNotConnectedError("primary broker client closed"));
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
    for (const id of this.snapshotSuffixes.keys()) this.invalidateSuffix(id, new BrokerNotConnectedError("broker client closed"));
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
    return this.requestConnected(method, params, opts);
  }

  private requestConnected(method: string, params: unknown, opts: { timeoutMs?: number }, onResponse?: (response: ControlResponse) => void): Promise<ControlResponse> {
    if (this.state === "closed") {
      return Promise.reject(new BrokerNotConnectedError("broker client closed"));
    }
    if (!this.socket || this.state !== "connected") {
      return Promise.reject(new BrokerNotConnectedError());
    }
    return this.sendRequest(method, params, opts, onResponse);
  }

  /** Only connected requests and the generation-scoped handshake may enter here. */
  private sendRequest(method: string, params: unknown, opts: { timeoutMs?: number }, onResponse?: (response: ControlResponse) => void): Promise<ControlResponse> {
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
      // Apply subscription state before dispatching the next frame in this read.
      const settle = onResponse ? (response: ControlResponse) => {
        try { onResponse(response); } catch (error) { reject(error); return; }
        resolve(response);
      } : resolve;
      this.pending.set(id, { resolve: settle, reject, timer, method });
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
  subscribeOutput(sessionId: string, cb: OutputSubscriber, liveOnly = false): () => void {
    return this.bindOutput(sessionId, cb, !liveOnly);
  }

  private bindOutput(sessionId: string, cb: OutputSubscriber, deliverPending: boolean): () => void {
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
      if (deliverPending) for (const frame of buffered) {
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

  /** Raw death evidence for a viewer which independently fences its output.
   * It never publishes lifecycle or tears down the canonical stream. */
  observeExit(id: string, cb: EventSubscriber): () => void {
    const observers = this.exitObservers.get(id) ?? new Set<EventSubscriber>();
    this.exitObservers.set(id, observers);
    observers.add(cb);
    const parked = this.pendingExitEvents.get(id);
    if (parked) cb(parked.event);
    return () => {
      observers.delete(cb);
      if (!observers.size && this.exitObservers.get(id) === observers) this.exitObservers.delete(id);
    };
  }

  /** Number of distinct sessions with at least one output subscriber. */
  outputSubscriptionCount(): number {
    return this.outputSubs.size;
  }

  /** Atomically snapshot and establish replay/live output on this connection. */
  async snapshotSubscribe(
    sessionId: string,
    params: { scrollbackLines?: number; targetCols?: number; timeoutMs?: number; leaseOnly?: boolean } = {},
  ): Promise<BrokerSnapshotSubscription> {
    return this.atomicSnapshotSubscribe(
      sessionId,
      "snapshot_subscribe",
      snapshotRpcParams(sessionId, params),
      params.timeoutMs, params.leaseOnly,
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
    params: { scrollbackLines?: number; targetCols?: number; maxBytes: number; timeoutMs?: number; leaseOnly?: boolean },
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
        params.timeoutMs, params.leaseOnly,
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
    leaseOnly: boolean | undefined,
    snapshotSeqOf: (payload: Record<string, unknown>) => unknown,
  ): Promise<BrokerSnapshotSubscription> {
    if (this.state !== "connected") throw new BrokerNotConnectedError();
    const owner = Symbol("snapshot subscription owner");
    if (leaseOnly) this.beginManagedCut(sessionId, owner);
    this.fencePriorDetach(sessionId);
    // Joining this earlier RPC is not a wire operation after the snapshot.
    const precedingPlain = this.pendingSubscriptions.get(sessionId);
    let group = this.snapshotSubscribeGroups.get(sessionId);
    if (!group) {
      group = {
        priorOwner: this.activeSubscriptions.get(sessionId),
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
    this.activeSubscriptions.set(sessionId, owner);
    if (!this.activeSubscriptionSeq.has(sessionId)) this.activeSubscriptionSeq.set(sessionId, undefined);
    let response: ControlResponse;
    let claim: ReturnType<BrokerClient["claimSuffix"]> | undefined;
    try {
      response = await this.requestConnected(method, rpcParams, { timeoutMs }, reply => {
        if (reply.status !== "ok") {
          if (this.managedCuts.get(sessionId)?.owner === owner) this.managedCuts.delete(sessionId);
          return;
        }
        this.noteOutputRequest(sessionId);
        if (!this.activeSubscriptions.has(sessionId)) return;
        const seq = snapshotSeqOf((reply.payload ?? {}) as Record<string, unknown>);
        const current = (reply.payload as Record<string, unknown>).current_seq;
        this.acceptManagedCut(sessionId, owner, seq, { current });
        const previous = this.activeSubscriptionSeq.get(sessionId);
        if (typeof seq === "number" && Number.isSafeInteger(seq) && previous !== undefined && previous < BigInt(seq)) {
          // Replacement aborts the old forwarder. Its consumers do not own
          // this snapshot and cannot count the skipped interval as delivered.
          this.reportReplayGap(sessionId, BigInt(seq), () => {
            // If every joined plain observer just released, this accepted
            // snapshot is the remaining owner, including the right to detach.
            if (precedingPlain && this.activeSubscriptions.get(sessionId) === precedingPlain.owner) {
              this.activeSubscriptions.set(sessionId, owner);
            }
          });
        }
        if (!this.activeSubscriptions.has(sessionId)) return;
        claim = this.claimSuffix(sessionId, leaseOnly ? owner : undefined, typeof seq === "number" && Number.isSafeInteger(seq) ? BigInt(seq) : undefined);
        const laterPlain = this.pendingSubscriptions.get(sessionId); // loss handlers may have subscribed
        if (!laterPlain || laterPlain === precedingPlain) this.establishSubscriptionCut(sessionId, seq);
      });
    } catch (error: unknown) {
      this.noteOutputRequest(sessionId);
      this.settleSnapshotSubscribe(sessionId, group);
      // No response is not a refusal: the broker may already have installed
      // the forwarder. Only the still-current managed claim can detach it.
      this.failSubscriptionOwner(sessionId, owner, () => {
        if (leaseOnly) void this.cancelSubscription(sessionId).catch(err => this.reportProtocolError(toError(err)));
        else this.clearSubscriptionState(sessionId);
      });
      throw error;
    }
    if (response.status !== "ok") {
      if (this.settleSnapshotSubscribe(sessionId, group)) this.rollbackSnapshotSubscribes(sessionId, group);
      const code = response.error?.code ?? "internal_error";
      throw new BrokerSubscribeError(code, response.error?.message ?? `${method} failed`);
    }
    group.lastSucceededOwner = owner;
    this.settleSnapshotSubscribe(sessionId, group);
    return {
      response,
      get pending() { return claim?.pending === true; },
      discard: () => claim?.release(),
      canReplayFrom: floor => !!claim?.canReplayFrom(floor),
      shareFrom: (floor, cb) => {
        if (!claim) throw new BrokerNotConnectedError("snapshot subscription no longer active");
        return claim.shareFrom(floor, cb);
      },
      adopt: cb => {
        if (!claim) throw new BrokerNotConnectedError("snapshot subscription no longer active");
        return claim.adopt(cb);
      },
      cancel: async () => {
        claim?.release();
        if (this.activeSubscriptions.get(sessionId) !== owner) {
          // A later call in this group owns the session for now. If it fails,
          // the broker cut is this one's again, so record the release for the
          // rollback to honor instead of handing ownership back.
          if (this.snapshotSubscribeGroups.get(sessionId) === group && group.lastSucceededOwner === owner) {
            group.lastSucceededOwner = undefined;
            group.releasedSuccess = true;
          }
          return;
        }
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
    const currentOwner = this.activeSubscriptions.get(sessionId);
    if (currentOwner === undefined || !group.owners.has(currentOwner)) return;
    if (group.lastSucceededOwner !== undefined) {
      this.activeSubscriptions.set(sessionId, group.lastSucceededOwner);
      return;
    }
    if (group.releasedSuccess) {
      // The broker still holds the released success's cut; finish its cancel.
      this.cancelSubscription(sessionId).catch((error: unknown) => this.reportProtocolError(toError(error)));
      return;
    }
    if (group.priorOwner === undefined) this.activeSubscriptions.delete(sessionId);
    else this.activeSubscriptions.set(sessionId, group.priorOwner);
    if (group.priorFailure) {
      group.priorFailure();
      return;
    }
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
   * A caller that requires remote teardown on failure must request it here,
   * not cancel by session ID after rejection: ownership can change meanwhile.
   */
  async subscribe(
    sessionId: string,
    opts: { sinceSeq?: bigint; timeoutMs?: number; cancelOnFailure?: boolean; managed?: boolean } = {},
  ): Promise<ControlResponse> {
    if (this.state === "closed") {
      throw new BrokerNotConnectedError("broker client closed");
    }
    if (this.state !== "connected") {
      if (opts.cancelOnFailure) this.failPlainSubscribe(sessionId, true);
      throw new BrokerNotConnectedError();
    }
    // A new consumer replaces a detach that was waiting for the initial
    // subscribe RPC. Without this cancellation, the stale detach can clear
    // the shared stream after this caller reuses the in-flight subscription.
    this.pendingUnsubscribes.delete(sessionId);
    this.pendingSubscriptionCancellations.delete(sessionId);
    const pending = this.pendingSubscriptions.get(sessionId);
    const owner = pending?.owner ?? Symbol("plain subscription owner");
    this.activeSubscriptions.set(sessionId, owner);
    // The plain subscription now owns the session: later snapshot calls start
    // a fresh group whose prior state includes it. Late settles of the old
    // group no-op through the group identity / owner checks.
    this.snapshotSubscribeGroups.delete(sessionId);
    if (pending) {
      if (opts.cancelOnFailure) pending.cancelOnFailure = true;
      return pending.result;
    }
    if (!this.activeSubscriptionSeq.has(sessionId)) this.activeSubscriptionSeq.set(sessionId, undefined);
    // Direct callers retain their documented compatibility clamp. Managed
    // readers need their exact floor: replay from before it can coalesce
    // owed and unowed bytes in the same frame.
    const sinceSeq = opts.managed ? opts.sinceSeq : this.wireReplayFloor(opts.sinceSeq);
    if (opts.managed) this.beginManagedCut(sessionId, owner);

    const retire = () => {
      if (this.pendingSubscriptions.get(sessionId)?.owner === owner) this.pendingSubscriptions.delete(sessionId);
    };
    const accepted = (response: ControlResponse) => {
      // With no since_seq the broker promises only bytes AFTER this cut.
      // A replay subscriber still needs every promised frame through it.
      const joining = this.snapshotSubscribeGroups.get(sessionId);
      const stillOwnsStream = this.activeSubscriptions.get(sessionId) === owner ||
        (joining?.priorOwner === owner && joining.lastSucceededOwner === undefined);
      if (this.activeSubscriptions.has(sessionId) && stillOwnsStream) {
        const current = (response.payload as Record<string, unknown> | undefined)?.current_seq;
        const cut = sinceSeq ?? current;
        this.acceptManagedCut(sessionId, owner, cut, sinceSeq === undefined ? undefined : { current });
        this.establishSubscriptionCut(sessionId, cut);
      }
    };
    const attempt = this.issueSubscribe(sessionId, owner, sinceSeq, { timeoutMs: opts.timeoutMs, retire, accepted })
      .catch((error: unknown) => {
        if (!(error instanceof BrokerSubscribeError)) this.noteOutputRequest(sessionId);
        retire(); // also covers timeouts/disconnect, which have no response frame
        this.failSubscriptionOwner(sessionId, owner, () => this.failPlainSubscribe(sessionId, subscription.cancelOnFailure));
        throw error;
      });
    const subscription = { owner, result: attempt, cancelOnFailure: opts.cancelOnFailure === true };
    this.pendingSubscriptions.set(sessionId, subscription);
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
      deferred = pending.result.catch(() => undefined).then(async () => {
        if (this.pendingUnsubscribes.get(sessionId) !== deferred) return;
        this.pendingUnsubscribes.delete(sessionId);
        await this.unsubscribe(sessionId, opts);
      });
      this.pendingUnsubscribes.set(sessionId, deferred);
      await deferred;
      return;
    }

    // Queue the detach before exit callbacks can subscribe again.
    const detach = this.state === "connected" ? this.detachOutput(sessionId, opts) : undefined;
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
      if (pending) await pending.result.catch(() => undefined);
      if (this.pendingSubscriptionCancellations.get(sessionId) !== cancellation) return;
      if (this.state !== "connected") return;
      await this.detachOutput(sessionId, opts);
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

  private beginManagedCut(id: string, owner: symbol): void {
    this.managedCuts.set(id, { owner, attempt: owner, reused: this.mayHaveQueuedOutput(id), progress: { kind: "acquiring" } });
  }

  /** A pending initial live request can be joined. Its identity survives
   * acceptance, but never recovery, even after the replay catches up. */
  liveAttempt(id: string): symbol | undefined {
    const cut = this.managedCuts.get(id);
    if (!this.isConnected() || !cut || cut.progress.kind === "recovering") return undefined;
    if (cut.progress.kind === "replay" && (cut.progress.watermark === undefined ||
      (this.outputSequence(id) ?? -1n) < cut.progress.watermark)) return undefined;
    return cut.attempt;
  }

  private acceptManagedCut(id: string, owner: symbol, seq: unknown, replay?: { current: unknown }): void {
    const cut = this.managedCuts.get(id);
    if (cut?.owner !== owner) return;
    const floor = typeof seq === "bigint" ? seq : safeWireSeq(seq);
    if (cut.reused && floor === undefined) {
      throw new BrokerSubscribeError("invalid_cut", "cannot order queued output without a valid cut");
    }
    cut.progress = replay ? { kind: "replay", floor, watermark: safeWireSeq(replay.current) } : { kind: "live", floor };
  }

  private establishSubscriptionCut(sessionId: string, seq: unknown): void {
    if (typeof seq !== "bigint" && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)) return;
    const cut = BigInt(seq);
    const observed = this.activeSubscriptionSeq.get(sessionId);
    if (observed === undefined || observed < cut) this.activeSubscriptionSeq.set(sessionId, cut);
    this.releaseExitIfComplete(sessionId);
  }

  private failPlainSubscribe(sessionId: string, cancelOnFailure: boolean): void {
    // Unlike recovery's synchronous loss callback, plain callers learn of loss
    // through promise rejection. Capture only this owner's terminal event and
    // deliver it after those rejection handlers have unwound their subscribers.
    const exit = this.pendingExitEvents.get(sessionId);
    this.pendingExitEvents.delete(sessionId);
    if (cancelOnFailure) {
      void this.cancelSubscription(sessionId).catch(err => this.reportProtocolError(toError(err)));
    } else {
      this.clearSubscriptionState(sessionId);
    }
    if (exit) setImmediate(() => {
      // Rejection handlers may have acquired a fresh replay. The terminal
      // fact survives failure; its watermark still fences that replacement.
      this.pendingExitEvents.set(sessionId, exit);
      this.releaseExitIfComplete(sessionId);
    });
  }

  private clearSubscriptionState(sessionId: string, notifyLoss?: () => void): void {
    this.invalidateSuffix(sessionId, new BrokerNotConnectedError("snapshot subscription ended before adoption"));
    this.activeSubscriptions.delete(sessionId);
    this.managedCuts.delete(sessionId);
    this.activeSubscriptionSeq.delete(sessionId);
    this.pendingOutput.delete(sessionId);
    this.pendingOutputBytes.delete(sessionId);
    const exit = this.pendingExitEvents.get(sessionId);
    this.pendingExitEvents.delete(sessionId);
    try { notifyLoss?.(); } finally {
      if (exit) {
        this.pendingExitEvents.set(sessionId, exit);
        this.releaseExitIfComplete(sessionId);
      }
    }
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
    this.quiescentUnsubscribe = false;
    this.outputHistory.clear();
    this.outputHistorySaturated = false;
    for (const cut of this.managedCuts.values()) {
      cut.reused = false; // no output crosses sockets
      cut.progress = { kind: "recovering" };
    }
    const generation = ++this.connectionGeneration;
    const current = () => this.socket === sock && !sock.destroyed && this.connectionGeneration === generation && this.state === "verifying";
    // Fresh connection starts with a clean breaker counter — stale timeouts
    // from the previous (now dead) socket must not bias this one.
    this.consecutiveRequestTimeouts = 0;
    try {
      const handshake = await this.verifyConnectionCb?.((method, params = {}, opts = {}) => current()
        ? this.sendRequest(method, params, opts)
        : Promise.reject(new BrokerNotConnectedError("broker handshake generation expired")));
      if (current()) this.quiescentUnsubscribe = handshake?.quiescentUnsubscribe === true;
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
      for (const [sessionId, owner] of Array.from(this.activeSubscriptions)) this.recoverSubscription(sessionId, owner);
    }
  }

  private failSubscriptionOwner(sessionId: string, owner: symbol, fail: () => void): void {
    if (this.activeSubscriptions.get(sessionId) === owner) {
      fail();
      return;
    }
    const group = this.snapshotSubscribeGroups.get(sessionId);
    if (group?.priorOwner === owner) group.priorFailure = fail;
  }

  private recoverSubscription(sessionId: string, owner: symbol): void {
    const generation = this.connectionGeneration;
    const sinceSeq = this.activeSubscriptionSeq.get(sessionId);
    const failed = (error: unknown) => {
      if (this.connectionGeneration === generation && this.state === "connected") this.loseStream(sessionId, owner, toError(error));
    };
    const cut = this.managedCuts.get(sessionId);
    if (cut?.owner === owner) {
      if (sinceSeq === undefined) {
        failed(new BrokerSubscribeError("replay_truncated", "managed recovery has no exact replay floor"));
        return;
      }
      cut.attempt = Symbol("output recovery");
      cut.progress = { kind: "recovering" };
    }
    this.issueSubscribe(sessionId, owner, sinceSeq, {
      rejected: failed,
      accepted: response => this.acceptManagedCut(sessionId, owner, sinceSeq, {
        current: (response.payload as Record<string, unknown> | undefined)?.current_seq,
      }),
    }).catch(error => {
      // Broker rejections are handled in frame order. Transport failures have
      // no response frame and arrive through the request promise instead.
      if (!(error instanceof BrokerSubscribeError) && this.connectionGeneration === generation) {
        this.noteOutputRequest(sessionId);
        failed(error);
      }
    });
  }

  private loseStream(sessionId: string, owner: symbol, error: Error): void {
    const exit = this.pendingExitEvents.get(sessionId);
    this.pendingExitEvents.delete(sessionId);
    this.invalidateSuffix(sessionId, error);
    this.failSubscriptionOwner(sessionId, owner, () => {
      void this.cancelSubscription(sessionId).catch(err => this.reportProtocolError(toError(err)));
    });
    try { this.onResubscribeErrorCb?.(sessionId, error); } catch { /* subscriber isolation */ }
    if (exit) {
      this.pendingExitEvents.set(sessionId, exit);
      this.releaseExitIfComplete(sessionId);
    }
  }

  private invalidateSuffix(sessionId: string, error: Error): void {
    const suffix = this.snapshotSuffixes.get(sessionId);
    if (!suffix) return;
    this.snapshotSuffixes.delete(sessionId);
    for (const reader of suffix.readers) {
      reader.cursor = undefined;
      reader.loss = error;
    }
    suffix.readers.clear();
  }

  private claimSuffix(sessionId: string, leaseOwner: symbol | undefined, cut: bigint | undefined) {
    const suffix: SnapshotSuffix = this.snapshotSuffixes.get(sessionId) ?? { tail: { offset: 0n }, readers: new Set(), through: cut };
    suffix.leaseOwner = leaseOwner;
    this.snapshotSuffixes.set(sessionId, suffix);
    const reader: SuffixReader = { cursor: suffix.tail };
    suffix.readers.add(reader);
    const release = () => {
      reader.cursor = undefined;
      suffix.readers.delete(reader);
      if (!suffix.readers.size && this.snapshotSuffixes.get(sessionId) === suffix) this.snapshotSuffixes.delete(sessionId);
    };
    const cursorAt = (floor: bigint): SuffixCursor | undefined => {
      if (cut === undefined || floor < cut || !reader.cursor) return undefined;
      let cursor: SuffixCursor = reader.cursor;
      if (floor === cut) return cursor;
      while (cursor.next) {
        const { frame, tail } = cursor.next;
        if (frame.seq === floor) return tail;
        if (frame.seq > floor) break; // no byte offset inside a coalesced frame
        cursor = tail;
      }
      return undefined;
    };
    const bind = (cursor: SuffixCursor | undefined, cb: OutputSubscriber, transfer: boolean) => {
      if (reader.loss) throw reader.loss;
      if (!cursor) throw new BrokerSubscribeError("replay_truncated", "snapshot boundary not retained");
      const off = this.bindOutput(sessionId, cb, false);
      if (transfer) release();
      try {
        while (cursor.next) {
          cb(cursor.next.frame);
          cursor = cursor.next.tail;
        }
        return off;
      } catch (error) {
        off();
        throw error;
      }
    };
    return {
      release,
      get pending() { return reader.cursor !== undefined; },
      canReplayFrom: (floor: bigint) => !!cursorAt(floor),
      shareFrom: (floor: bigint, cb: OutputSubscriber) => bind(cursorAt(floor), cb, false),
      adopt: (cb: OutputSubscriber) => bind(reader.cursor, cb, true),
    };
  }

  private retainSuffixFrame(sessionId: string, suffix: SnapshotSuffix, frame: OutputBinaryFrame): void {
    // Charge at least one unit so empty frames cannot grow the chain without bound.
    const next = { offset: suffix.tail.offset + BigInt(Math.max(1, frame.data.byteLength)) };
    const oldestAllowed = next.offset - BigInt(PENDING_OUTPUT_MAX_BYTES_PER_SESSION);
    for (const reader of suffix.readers) {
      // Readers are inserted at the current tail, in nondecreasing offset order.
      if (reader.cursor!.offset >= oldestAllowed) break;
      reader.loss = new BrokerSubscribeError("replay_truncated", "pending snapshot exceeded output budget");
      reader.cursor = undefined;
      suffix.readers.delete(reader);
    }
    if (!suffix.readers.size) {
      this.snapshotSuffixes.delete(sessionId);
      return;
    }
    suffix.tail.next = { frame, tail: next };
    suffix.tail = next;
    if (suffix.through === undefined || suffix.through < frame.seq) suffix.through = frame.seq;
  }

  private reportReplayGap(sessionId: string, through: bigint | undefined, releaseUnused: () => void): void {
    const captured = this.snapshotSuffixes.get(sessionId)?.through;
    if (through === undefined || captured === undefined || captured < through) {
      this.invalidateSuffix(sessionId, new BrokerSubscribeError("replay_truncated", "snapshot suffix unavailable"));
    }
    try { this.onReplayTruncatedCb?.(sessionId, through, releaseUnused); } catch { /* subscriber isolation */ }
  }

  private wireReplayFloor(sinceSeq: bigint | undefined): number | undefined {
    if (sinceSeq === undefined) return undefined;
    if (sinceSeq > BigInt(Number.MAX_SAFE_INTEGER)) {
      process.emitWarning(`[broker-client] sinceSeq=${sinceSeq} exceeds Number.MAX_SAFE_INTEGER; clamping subscribe.since_seq to ${Number.MAX_SAFE_INTEGER}`);
      return Number.MAX_SAFE_INTEGER;
    }
    return Number(sinceSeq);
  }

  private issueSubscribe(sessionId: string, owner: symbol, sinceSeq: number | bigint | undefined, attempt: {
    timeoutMs?: number;
    retire?: () => void;
    accepted?: (response: ControlResponse) => void;
    rejected?: (error: BrokerSubscribeError) => void;
  }): Promise<ControlResponse> {
    // The protocol requires a JSON number, not a quoted decimal. JSON.rawJSON
    // emits its exact integer token even beyond the JavaScript number range.
    this.fencePriorDetach(sessionId);
    const params = { session_id: sessionId, since_seq: typeof sinceSeq !== "bigint" ? sinceSeq
      : sinceSeq <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(sinceSeq)
      : (JSON as JSON & { rawJSON(source: string): unknown }).rawJSON(sinceSeq.toString()) };
    return this.requestConnected("subscribe", params, { timeoutMs: attempt.timeoutMs }, resp => {
      // A callback triggered by this reply can subscribe again in the same read.
      // It must not join this request, even when this reply is a truncated success.
      attempt.retire?.();
      if (resp.status !== "ok") {
        const error = new BrokerSubscribeError(
          resp.error?.code ?? "unknown",
          resp.error?.message ?? "broker returned an error response",
        );
        attempt.rejected?.(error);
        throw error;
      }
      this.noteOutputRequest(sessionId);
      const payload = resp.payload as Record<string, unknown> | undefined;
      if (payload?.replay_truncated === true) {
        const seq = payload.current_seq;
        this.reportReplayGap(sessionId, typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? BigInt(seq) : undefined, () => {
          if (this.snapshotSuffixes.has(sessionId)) return; // an accepted cut still has a reader
          this.failSubscriptionOwner(sessionId, owner, () => {
            void this.cancelSubscription(sessionId).catch(err => this.reportProtocolError(toError(err)));
          });
        });
      }
      attempt.accepted?.(resp);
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
    for (const fail of this.outputConnections.keys()) fail(new BrokerNotConnectedError("primary broker connection lost"));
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
    if (this.publishingOutput.has(sessionId)) return;
    this.notifyParentProgress?.();
    const pending = this.pendingExitEvents.get(sessionId);
    if (!pending) return;
    const delivered = this.activeSubscriptionSeq.get(sessionId) ?? 0n;
    if (this.activeSubscriptions.has(sessionId) && delivered < pending.finalSeq) return;
    for (const { id, child } of this.outputConnections.values()) {
      if (id === sessionId && (child.outputSequence(id) ?? 0n) < pending.finalSeq) return;
    }
    this.pendingExitEvents.delete(sessionId);
    this.emitEvent(pending.event);
  }

  private offerOutput(frame: { value: OutputBinaryFrame }): void {
    const sessionId = frame.value.sessionId;
    const gate = this.managedCuts.get(sessionId);
    if (gate) {
      const p = gate.progress;
      if (p.kind === "live" || p.kind === "replay") {
        if (p.floor !== undefined && frame.value.seq <= p.floor) return;
        if (gate.reused) {
          // Only serialized, detached live/snapshot cuts reuse this socket.
          // Old in-flight binaries end at or before the accepted floor; the
          // FIFO output queue puts every older lag notice before this frame.
          gate.reused = false;
          const history = this.outputHistory.get(sessionId);
          if (history) history.possibleDrops = 1;
        }
      } else return; // this producer cannot send output until its reply is written
    }
    if (this.activeSubscriptions.has(sessionId)) {
      const prev = this.activeSubscriptionSeq.get(sessionId);
      if (prev === undefined || frame.value.seq > prev) {
        this.activeSubscriptionSeq.set(sessionId, frame.value.seq);
      }
    }
    const suffix = this.snapshotSuffixes.get(sessionId);
    if (suffix) this.retainSuffixFrame(sessionId, suffix, frame.value);
    const subs = this.outputSubs.get(sessionId);
    if (!subs) {
      if (suffix?.leaseOwner) {
        if (!suffix.readers.size) {
          this.loseStream(sessionId, suffix.leaseOwner, new BrokerSubscribeError("replay_truncated", "last pending snapshot exceeded output budget"));
        }
      } else if (!gate && this.activeSubscriptions.has(sessionId)) {
        // Raw first-bind buffering is never a successor to a managed lease.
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
      return;
    }
    for (const cb of Array.from(subs)) {
      if (!subs.has(cb)) continue; // respect a synchronous detach
      try {
        cb(frame.value);
      } catch {
        // subscriber errors are isolated; transport stays up
      }
    }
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
        const id = frame.value.sessionId;
        const publishing = this.publishingOutput;
        const nested = publishing.has(id);
        // Closing the child inside a recipient callback must not remove the
        // primary's publication guard or strand the deferred exit.
        const parent = this.notifyParentProgress;
        publishing.add(id);
        try { this.offerOutput(frame); } finally {
          if (!nested) {
            publishing.delete(id);
            this.releaseExitIfComplete(id);
            if (parent && !this.notifyParentProgress) parent();
          }
        }
        return;
      }
      case FRAME_KIND_EVENT: {
        const ev = frame.value;
        // subscription_dropped is a per-connection output-stream barrier, queued
        // after older output. Resume from the last delivered seq, then notify the caller.
        if (ev.event === "subscription_dropped" && typeof ev.session_id === "string") {
          const sessionId = ev.session_id as string;
          const lagged = typeof ev.lagged === "number" ? ev.lagged as number : 0;
          const owner = this.activeSubscriptions.get(sessionId);
          const managed = this.managedCuts.get(sessionId);
          const history = this.outputHistory.get(sessionId);
          const possibleDrops = history?.possibleDrops;
          if (history && history.possibleDrops > 0) history.possibleDrops--;
          if (managed && managed.owner === owner) {
            // No output from the new producer can precede its written reply.
            if (managed.progress.kind === "acquiring" || managed.progress.kind === "recovering") return;
            if (managed.reused && possibleDrops !== 1) {
              // The notice could be older than this cut. A same-socket
              // replacement might coalesce bytes from a still-live producer
              // with its replay. Neither the floor nor the notice identifies it.
              this.loseStream(sessionId, managed.owner, new BrokerSubscribeError("replay_truncated", "output drop generation unavailable"));
              return;
            }
            managed.reused = false; // this producer ended; the output FIFO is drained through its notice
          }
          if (owner && this.state === "connected") this.recoverSubscription(sessionId, owner);
          if (this.onSubscriptionDroppedCb) {
            try { this.onSubscriptionDroppedCb(sessionId, lagged); } catch { /* swallow */ }
          }
          return;
        }
        if (ev.event === "session_exited" && typeof ev.session_id === "string") {
          for (const cb of Array.from(this.exitObservers.get(ev.session_id) ?? [])) {
            try { cb(ev); } catch (error) { this.reportProtocolError(toError(error)); }
          }
        }
        if (ev.event === "session_exited" && typeof ev.session_id === "string" && typeof ev.final_seq === "string") {
          try {
            const finalSeq = BigInt(ev.final_seq);
            this.pendingExitEvents.set(ev.session_id, { event: ev, finalSeq });
            this.releaseExitIfComplete(ev.session_id);
            return;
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
