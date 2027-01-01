/**
 * BrokerBackend - SessionBackend implementation that delegates every PTY
 * operation to the Rust broker via `BrokerClient` RPC.
 *
 * Identity bridging:
 *   The SessionBackend interface uses string `name`s; the broker addresses
 *   sessions by UUID. This class maintains a `name → session_id` index that
 *   is rebuilt on every `list()` call (the authoritative source of truth)
 *   and updated on `createSession` / `killSession`.
 *
 * capturePane is derived from the `snapshot` RPC by concatenating the
 * `ch` field of each StyledCell - the broker emulator already produces
 * graphemes, so no ANSI stripping is needed.
 *
 * send/sendKey/writeToTerminal go through the binary `input_binary` plane
 * via `BrokerClient.writeInput`; control-plane and stdin remain strictly
 * separate as required by the broker protocol.
 *
 * `onSessionData` registers a refcounted broker `subscribe`: the first
 * subscriber issues a `subscribe` RPC, the last unsubscribe issues an
 * `unsubscribe` RPC. Reconnects re-issue every active subscribe via
 * `BrokerClient.handleConnect`. `getSessionPrefill` fetches a fresh
 * `snapshot` and renders it to ANSI bytes for direct WS prefill.
 */
import type { ClaudeManagedSettingsDropIn } from "../claude-integration.js";
import { createViewerInput } from "./viewer-input.js";
import { DuplicateSessionError, SESSION_KILL_DISPOSITION, UnsupportedTerminalKeyError, type RestrictedPlanAccess } from "./backend-contract.js";
import type {
  CapturePaneOptions,
  SessionKillDisposition,
  PtyBackendMethods,
  SessionAttachLease,
  SessionBackend,
  SessionDataUnsubscribe,
  SessionLaunchOptions,
  SessionLifecycleEvent,
  SessionListFact,
  SessionPrefill,
  SessionPrefillOptions,
  SessionPromptBackendMethods,
  SessionSnapshotCapture,
} from "./backend-contract.js";
import {
  SESSION_PROMPT_OUTCOME,
  SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS,
  SESSION_PROMPT_PENDING_OUTPUT_MAX_BYTES,
  unicodeCodePointLength,
  unicodeCodePointSuffix,
} from "../session-prompt-contract.js";
import type {
  SessionPromptWaitOptions,
  SessionPromptWaitResult,
} from "../session-prompt-contract.js";
import {
  bindBrokerOutput,
  BrokerSubscribeError,
} from "../broker/client.js";
import type {
  BrokerOutputConnection,
  BrokerOutputPort,
  BrokerSnapshotSubscription,
  OutputSubscriber,
} from "../broker/client.js";
import type { ControlResponse, EventBody, OutputBinaryFrame } from "../broker/codec.js";
import type { SessionInspectionResult } from "../session-status-contract.js";
import { SESSION_EXIT_REASON, WOLFPACK_EVENT_KIND, type SessionExitReason } from "../events-contract.js";
import { publishEvent } from "../event-bus.js";
import { notifyProgramStatusChanged, nextSessionFactMark, notifySessionTable, type ContinuationSessionSeed } from "./program-status-signal.js";
import {
  AGENT_KIND,
  detectAgentKindFromCommandArgs,
  resolveAgentCommand,
  supportsAutonomy,
  supportsModelSelection,
} from "../agent-kind.js";
import { SHELL } from "./shell.js";
import { RestrictedPiError, restrictedPiCommand, restrictedShellCommand, type ProjectBaseline, type RestrictedPlanBinding } from "./restricted-pi.js";
import type { RestrictedGitGuard } from "./restricted-git.js";
import { isCopyWork, isInsideCopies } from "./copy-location.js";
import type { RestrictedWaiting } from "./copy-notice.js";
import type { CopyAsks } from "./copy-asks.js";
import { openPiModelTrial } from "./pi-models.js";
import { openApprovedPlan, type RestrictedPlanHost, type RestrictedPlanTrial } from "./restricted-plan.js";
import { CLAUDE_INTEGRATION } from "../claude-integration.js";
import { claudeTaskIntegrationState } from "../config.js";
import { cleanupCreatedSession, taskWorkerHarness } from "./task-worker-readiness.js";
import { TASK_WORKER_DEFAULT_EXTENSION_POLICY } from "../task-worker-policy-contract.js";
import { CMD_REGEX } from "../validation.js";
import { ParentInboxError } from "./parent-inbox.js";
import { createChildEvents } from "./child-events.js";
import { createSessionDeath } from "./session-death.js";
import { createLogger, errMsg } from "../log.js";
import { brokerOutputSequence } from "../broker-output-sequence.js";
import { PROGRAM_STATUS_STATE, parseBrokerProgramStatusRecord } from "../program-status-contract.js";
import type { ProgramStatusRecord } from "../program-status-contract.js";
import {
  SESSION_SEND_DELIVERY,
  SESSION_SEND_FAILURE_REASON,
  SESSION_SEND_OUTCOME,
} from "../session-send-contract.js";
import type {
  SessionSendDelivery,
  SessionSendFailureReason,
  SessionSendObservationOptions,
  SessionSendObservationResult,
  SessionSendOutcome,
  SessionSendWriteGuard,
} from "../session-send-contract.js";
import {
  plainLine,
  renderSnapshotToAnsi,
  renderSnapshotToPlainText,
  trimRenderedPrefill,
  type SnapshotForRender,
} from "../broker/snapshot-render.js";
import {
  extractExternalAgentFromEnv,
  extractParentSessionFromEnv,
  SessionIdentityStore,
  identityEnvVars,
  inferAgentKind,
  toPublicSessionIdentity,
} from "./session-identity.js";
import type {
  AgentKind,
  CaptureSessionIdentityInput,
  ParentSessionIdentity,
  PublicSessionIdentity,
} from "./session-identity.js";
import { resolveSessionSelector } from "./session-selector.js";

const log = createLogger("broker-backend");

/** Cap on scrollback lines requested per `snapshot` RPC. Heavy TUI sessions
 *  (Claude, etc.) empirically blew past 16MB on 2000 lines - JSON-encoded
 *  cells with full attrs run much larger than the rough 30B/cell estimate.
 *  500 lines keeps frames comfortably small while still giving useful context;
 *  the codec cap was also bumped to 64MB for defense-in-depth. */
const SNAPSHOT_SCROLLBACK_LINES = 500;
/**
 * How long a broker disconnect may last before attached viewers are told.
 * Shorter drops stay invisible: the client resubscribes on reconnect.
 */
export const BROKER_UNAVAILABLE_GRACE_MS = 3_000;

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;

export interface BrokerBackendOptions {
  /** Synthetic pre-provisioned trials are separate from operator-approved launches. */
  readonly restrictedPlanTrial?: RestrictedPlanTrial;
  /** The owner's installed Pi; tests supply their own. */
  readonly piPackageDir?: () => string;
  readonly restrictedPlanHost?: RestrictedPlanHost;
  readonly onRestrictedWaiting?: (waiting: RestrictedWaiting) => void;
  /** Requests of sessions in isolated copies. */
  readonly copyAsks?: CopyAsks;
  /** Disables Git repositories a restricted session creates in its project. */
  readonly restrictedGit?: RestrictedGitGuard;
  readonly claudeManagedSettingsDropIn?: ClaudeManagedSettingsDropIn;
  readonly childEvents?: ReturnType<typeof createChildEvents>;
  readonly sessionDeath?: ReturnType<typeof createSessionDeath>;
  readonly viewerInput?: ReturnType<typeof createViewerInput>;
  /** Resolve the owning store lazily, including across supervisor reconnects. */
  readonly sessionIdentityStore?: () => SessionIdentityStore;
  /** Read at each session create; defaults to the effective gate (config flag and current managed drop-in). */
  readonly claudeTaskIntegration?: () => boolean;
}

/** Minimal subset of `BrokerClient` BrokerBackend depends on; eases test mocking. */
export interface BrokerClientApi {
  liveAttempt(id: string): symbol | undefined;
  isSubscribed(id: string): boolean;
  needsCleanOutputConnection?(id: string, sinceSeq?: bigint): boolean;
  observeExit?(id: string, cb: (event: EventBody) => void): () => void;
  openOutputConnection(id: string, onLoss: (error: Error) => void): BrokerOutputConnection;
  request(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<ControlResponse>;
  snapshotSubscribe(
    sessionId: string,
    params?: { scrollbackLines?: number; targetCols?: number; timeoutMs?: number },
  ): Promise<BrokerSnapshotSubscription>;
  snapshotSubscribeAnsi(
    sessionId: string,
    params: { scrollbackLines?: number; targetCols?: number; maxBytes: number; timeoutMs?: number },
  ): Promise<BrokerSnapshotSubscription>;
  writeInput(sessionId: string, data: Uint8Array): void;
  /** Register a per-session output callback; returns an unsubscribe fn. */
  subscribeOutput(sessionId: string, cb: OutputSubscriber, liveOnly?: boolean): () => void;
  /** Issue a `subscribe` RPC and remember the session for reconnect re-issue. */
  subscribe(
    sessionId: string,
    opts?: { sinceSeq?: bigint; timeoutMs?: number; cancelOnFailure?: boolean },
  ): Promise<ControlResponse>;
  /** Issue an `unsubscribe` RPC and drop the session from the active set. */
  unsubscribe(
    sessionId: string,
    opts?: { timeoutMs?: number },
  ): Promise<void>;
  /** Cancel a failed subscription and force remote teardown when connected. */
  cancelSubscription(
    sessionId: string,
    opts?: { timeoutMs?: number },
  ): Promise<void>;
  outputSequence(sessionId: string): bigint | undefined;
}

/** Tmux-style key names → raw byte sequences (mirrors PtyBackend's KEY_MAP). */
const KEY_MAP: Record<string, string> = {
  Enter: "\r",
  Tab: "\t",
  Escape: "\x1b",
  BSpace: "\x7f",
  DC: "\x1b[3~",
  Up: "\x1b[A",
  Down: "\x1b[B",
  Right: "\x1b[C",
  Left: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
  PPage: "\x1b[5~",
  NPage: "\x1b[6~",
  BTab: "\x1b[Z",
  "C-a": "\x01", "C-b": "\x02", "C-c": "\x03", "C-d": "\x04",
  "C-e": "\x05", "C-f": "\x06", "C-g": "\x07", "C-h": "\x08",
  "C-k": "\x0b", "C-l": "\x0c", "C-n": "\x0e", "C-p": "\x10",
  "C-r": "\x12", "C-u": "\x15", "C-w": "\x17", "C-z": "\x1a",
};

interface BrokerSessionInfo {
  id: string;
  name: string;
  cwd: string;
  alive: boolean;
  /** Decimal u64 emitted by protocol-v2 brokers that support activity facts. */
  output_seq?: string;
  /** Root OSC 7501 record; omitted by brokers without program status support. */
  program_status?: unknown;
  command?: string[];
  env?: Array<[string, string]>;
}

interface StyledCell {
  ch: string;
}

interface StyledLine {
  cells?: StyledCell[];
  wrapped?: boolean;
}

interface SnapshotPayload extends SnapshotForRender {
  session_id?: string;
  visible_screen: StyledLine[];
  scrollback?: StyledLine[];
  cols?: number;
  rows?: number;
  captured_at_ms?: number;
  /** Final broker PTY-chunk seq covered at capture time. Present on all broker snapshots. */
  seq?: number;
}

type SnapshotCut =
  | {
      readonly kind: "atomic";
      readonly snapshot: SnapshotPayload;
      readonly outputBoundarySeq: bigint | undefined;
      readonly stream: BrokerSnapshotSubscription;
    }
  | {
      readonly kind: "legacy";
      readonly snapshot: SnapshotPayload;
    };

/** A snapshot cut whose prefill bytes are already rendered and budgeted. */
type AttachCut =
  | {
      readonly kind: "atomic";
      readonly prefill: SessionPrefill;
      readonly outputBoundarySeq: bigint | undefined;
      readonly stream: BrokerSnapshotSubscription;
    }
  | {
      readonly kind: "legacy";
      readonly prefill: SessionPrefill;
    };

type SubscriptionStart =
  | { readonly kind: "subscribe"; readonly sinceSeq: bigint | undefined }
  | {
      readonly kind: "adopt";
      readonly ref: SubscriberRef;
      readonly snapshotSeq: bigint | undefined;
      readonly outputBoundarySeq: bigint | undefined;
      readonly stream: BrokerSnapshotSubscription;
    };

interface SubscriberRegistration {
  unsubscribeData: (() => void) | undefined;
  readonly cb: OutputSubscriber;
  readonly onSubscribeError: (error: unknown) => void;
  readonly sinceSeq: bigint | undefined;
  lastDeliveredSeq: bigint | undefined;
  /** A pending replay cannot claim continuity from incidental live frames. */
  readonly coveredThrough: bigint | undefined;
  readonly ready: Promise<SubscriptionReady>;
  readonly resolveReady: (result: SubscriptionReady) => void;
}

type SubscriptionReady =
  | { readonly ok: true; readonly outputBoundarySeq: bigint | undefined }
  | { readonly ok: false; readonly error: unknown };

interface SubscriberRef {
  readonly subscribers: Set<SubscriberRegistration>;
  /** The first physical subscribe result, used by non-replay registrations. */
  readonly readiness: PromiseWithResolvers<SubscriptionReady>;
  readonly provisional: boolean;
  capture?: BrokerSnapshotSubscription | "requested";
  retiring?: boolean;
  failure?: { error: unknown };
  readonly id: string;
  readonly sinceSeq: bigint | undefined;
  port?: BrokerOutputPort;
  connection?: BrokerOutputConnection;
  accepted?: SubscriptionReady & { ok: true };
  initialAttempt?: symbol;
}

interface SubscriberHandle {
  readonly canAuthorizeInput: () => boolean;
  readonly ready: Promise<SubscriptionReady>;
  readonly outputBoundarySeq: bigint | undefined;
  readonly unsubscribe: SessionDataUnsubscribe;
}

type LifecycleSubscriber = (event: SessionLifecycleEvent) => void;

function lifecycleExit(event: EventBody): Extract<SessionLifecycleEvent, { kind: "exited" }> {
  const finalSeq = brokerOutputSequence(event.final_seq);
  return { kind: "exited", exitCode: typeof event.exit_code === "number" ? event.exit_code : undefined,
    signal: typeof event.signal === "number" ? event.signal : undefined,
    ...(finalSeq !== undefined && { finalSeq: BigInt(finalSeq) }) };
}

type ProgramStatusSubscriber = (record: ProgramStatusRecord | undefined) => void;

/** How one observed send attempt stopped. */
type SendAttemptStop =
  | { readonly kind: "observed" }
  | { readonly kind: "not_delivered"; readonly reason: SessionSendFailureReason };

/**
 * Pause between a submitted input's text and its Enter in a Claude session.
 * Claude Code reads text and Enter that arrive in one chunk as a paste and
 * keeps the Enter as a newline (seen with 2.1.319 for text over ~51
 * characters), so Enter is a separate write once the text has been read.
 * Other harnesses keep text and Enter in one write. Writes to one Claude
 * session are serialized (`BrokerBackend.serializeClaudeWrite`) so another
 * input cannot land between a text and its Enter.
 */
export const SESSION_SUBMIT_SETTLE_MS = 100;
const ENTER_INPUT = "\r";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Each status read inside a send's observation window gets at most this much of it. */
const SESSION_SEND_STATUS_READ_MAX_MS = 200;

/**
 * Root program status around one write, ordered by the broker's stamp rather
 * than by arrival: pacing can deliver a pre-write transition after the write,
 * and a status read can return a snapshot older than an event already pushed.
 * The broker shares this host's wall clock; a stamp equal to the write time is
 * ambiguous and counts as before it. A clear carries no stamp, so its arrival
 * time stands in: a read that returns later may have been taken before it.
 */
/**
 * Root states in which a program waits for input. Claude Code and Pi report `done`
 * between turns; a fresh Pi or a cancelled turn reports `idle`.
 */
function isWaitingState(record: ProgramStatusRecord | undefined): boolean {
  return record?.state === PROGRAM_STATUS_STATE.IDLE || record?.state === PROGRAM_STATUS_STATE.DONE;
}

/**
 * `idle` to any other state keeps its established meaning. `done` counts only when the
 * next state is not waiting: `done` to `idle` or to a re-stamped `done` is not a new turn.
 */
function leftWaitingState(previous: ProgramStatusRecord | undefined, record: ProgramStatusRecord): boolean {
  if (previous?.state === PROGRAM_STATUS_STATE.IDLE) return record.state !== PROGRAM_STATUS_STATE.IDLE;
  if (previous?.state === PROGRAM_STATUS_STATE.DONE) return !isWaitingState(record);
  return false;
}

class SendStatusTimeline {
  /** Latest record stamped at or before the write; undefined when none or unread. */
  baseline: ProgramStatusRecord | undefined;
  /** Records stamped after the write, in stamp order; undefined is a cleared record. */
  readonly after: Array<ProgramStatusRecord | undefined> = [];
  /** Two records share a stamp but not a state, so their order is unknown. */
  ambiguous = false;
  /** Stamp of the newest record, or arrival of a later clear; anything at or before it is stale. */
  private newestMs: number | undefined;
  /** The record that set `newestMs`; undefined when a clear set it. */
  private newest: ProgramStatusRecord | undefined;
  /** Another record shares the newest stamp with a different state. */
  private newestAmbiguous = false;

  admit(record: ProgramStatusRecord | undefined, writtenAtMs: number | undefined): void {
    if (record === undefined) {
      this.newestMs = Math.max(this.newestMs ?? 0, Date.now());
      this.newest = undefined;
      this.newestAmbiguous = false;
    } else if (this.newestMs !== undefined && record.updatedAtMs <= this.newestMs) {
      // Placing a stale record by its stamp could only invent an edge; drop it.
      if (record.updatedAtMs === this.newest?.updatedAtMs && record.state !== this.newest.state) {
        this.ambiguous = true;
        this.newestAmbiguous = true;
      }
      return;
    } else {
      this.newestMs = record.updatedAtMs;
      this.newest = record;
      this.newestAmbiguous = false;
    }
    if (writtenAtMs === undefined) {
      this.baseline = record;
      return;
    }
    // A cleared record carries no stamp, so it only breaks the idle edge.
    if (record === undefined) {
      this.after.push(undefined);
      return;
    }
    if (record.updatedAtMs <= writtenAtMs) {
      // Its order against a cleared record is unknown; ignore rather than guess.
      if (this.after.length === 0) this.baseline = record;
      return;
    }
    this.after.push(record);
  }

  /**
   * The newest admitted root state, by stamp (a clear by its arrival): what a
   * write may be authorized from. Undefined when nothing was admitted or two
   * states share the newest stamp.
   */
  latest(): { readonly record: ProgramStatusRecord | undefined } | undefined {
    if (this.newestMs === undefined || this.newestAmbiguous) return undefined;
    return { record: this.newest };
  }

  /** A record the broker stamped after the write arrived, so the status changed since. */
  changed(): boolean {
    return this.after.some((record) => record !== undefined);
  }

  /**
   * An observed waiting record directly followed by one stamped after the write that left it:
   * `idle` followed by any other state, or `done` followed by a state that is not waiting.
   */
  submitted(): boolean {
    if (this.ambiguous) return false;
    let previous = this.baseline;
    for (const record of this.after) {
      if (record !== undefined && leftWaitingState(previous, record)) return true;
      previous = record;
    }
    return false;
  }
}

interface SendAttemptEvidence {
  readonly noEnter: boolean;
  readonly status: SendStatusTimeline;
  /** No final status read completed inside the window, so the last state is unknown. */
  readonly statusUnknown: boolean;
  readonly outputSeen: boolean;
  /** An earlier attempt of the same send already proved delivery. */
  readonly priorDelivered: boolean;
}

function classifySendAttempt(
  evidence: SendAttemptEvidence,
): { readonly delivery: SessionSendDelivery; readonly outcome: SessionSendOutcome } {
  const { status } = evidence;
  const delivered = evidence.outputSeen || evidence.priorDelivered || status.changed();
  const unverified = { delivery: SESSION_SEND_DELIVERY.UNVERIFIED, outcome: SESSION_SEND_OUTCOME.UNVERIFIED } as const;
  if (evidence.noEnter) {
    return delivered
      ? { delivery: SESSION_SEND_DELIVERY.DELIVERED, outcome: SESSION_SEND_OUTCOME.DELIVERED }
      : unverified;
  }
  if (status.submitted()) {
    return { delivery: SESSION_SEND_DELIVERY.DELIVERED, outcome: SESSION_SEND_OUTCOME.SUBMITTED };
  }
  if (!delivered) return unverified;
  // Only an untouched waiting record proves the program sat on the text:
  // pacing can fold idle->working->idle (or done->working->done) into one record with a new timestamp.
  const pasted = !evidence.statusUnknown
    && !status.ambiguous
    && isWaitingState(status.baseline)
    && status.after.length === 0;
  return {
    delivery: SESSION_SEND_DELIVERY.DELIVERED,
    outcome: pasted ? SESSION_SEND_OUTCOME.PASTED_NOT_SUBMITTED : SESSION_SEND_OUTCOME.UNVERIFIED,
  };
}

function notDeliveredSend(reason: SessionSendFailureReason): SessionSendObservationResult {
  return {
    delivery: SESSION_SEND_DELIVERY.NOT_DELIVERED,
    outcome: SESSION_SEND_OUTCOME.NOT_DELIVERED,
    reason,
    observedMs: 0,
  };
}

/** Live state of one `writeObservedInput` call, handed to its callbacks. */
interface InputObservation<T> {
  /** Set just before the first write. */
  inputSent: boolean;
  /** Wall clock taken just before the submitting write: the Enter when there is one, else the input. */
  inputSentAtMs: number | undefined;
  /** Settle the observation; only the first call counts. */
  finish(result: T): void;
}

interface ObservedInputSpec<T> {
  readonly sessionName: string;
  /** Text to write, without Enter. */
  readonly input: string;
  /** Follow `input` with Enter. */
  readonly submit: boolean;
  /**
   * Claude session: write a submitted, non-empty `input`'s Enter on its own after `SESSION_SUBMIT_SETTLE_MS`
   * (otherwise in the same write), after earlier writes to the session have finished.
   */
  readonly separateEnter: boolean;
  /** Bounds the whole call, subscribe and the wait for earlier writes included; once the text is written, its Enter is still written. */
  readonly timeoutMs: number;
  /**
   * The deadline passed. `subscribed` is false while the output subscription was not ready yet,
   * and true once it was (the call then waited for earlier writes to a Claude session, or observed).
   */
  readonly onTimeout: (subscribed: boolean) => T;
  readonly onLifecycle: (event: SessionLifecycleEvent) => T;
  readonly onSubscribeError: (error: unknown) => T;
  readonly onWriteError: () => T;
  /** Output after the boundary; `observation.inputSent` separates pre-write frames. */
  readonly onOutput: (frame: OutputBinaryFrame, observation: InputObservation<T>) => void;
  /** Runs after the first write, before a separate Enter. */
  readonly onInputSent?: (observation: InputObservation<T>) => void;
  /** Runs after a successful submitting write: the text with Enter, or its separate Enter. */
  readonly onSubmitWritten?: () => void;
  /** Runs synchronously before subscribing, for callers with other evidence sources. */
  readonly bind?: (observation: InputObservation<T>) => void;
  /** Runs once the subscription is ready; a result settles the call without writing. */
  readonly beforeWrite?: () => T | undefined;
  /**
   * Awaited right before each write (the input and a separate Enter), after the
   * wait for earlier writes; false writes nothing more and settles with `onRefused`.
   */
  readonly writeGuard?: {
    readonly allows: () => Promise<boolean>;
    readonly onRefused: () => T;
  };
}

class BrokerRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`broker rpc error [${code}]: ${message}`);
    this.name = "BrokerRpcError";
    this.code = code;
  }
}

function unwrap(resp: ControlResponse): Record<string, unknown> {
  if (resp.status === "ok" && resp.payload) return resp.payload;
  const code = resp.error?.code ?? "internal_error";
  const msg = resp.error?.message ?? "broker request failed";
  throw new BrokerRpcError(code, msg);
}

/** `snapshot_subscribe_ansi` errors that fall back to the JSON atomic cut. */
const ANSI_FALLBACK_CODES: ReadonlySet<string> = new Set(["unknown_method", "prefill_too_large"]);

function nonNegativeSafeSeq(value: unknown): bigint | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
}

function renderSnapshot(snap: SnapshotPayload): string {
  const lines: string[] = [];
  for (const l of snap.scrollback ?? []) lines.push(plainLine(l));
  for (const l of snap.visible_screen ?? []) lines.push(plainLine(l));
  return lines.join("\n");
}

const TEXT_ENCODER = new TextEncoder();
// Stored in the broker's spawn record, not inferred from terminal output or process names.
const RESTRICTED_PI_ENV = "WOLFPACK_RESTRICTED_PI";

function toBytes(data: Buffer | string): Uint8Array {
  if (typeof data === "string") return TEXT_ENCODER.encode(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function envValue(env: Array<[string, string]> | undefined, key: string): string | undefined {
  return env?.find(([k]) => k === key)?.[1];
}

function commandAgent(command: string[] | undefined): string | undefined {
  return detectAgentKindFromCommandArgs(command);
}

function brokerSessionAgentKind(session: Pick<BrokerSessionInfo, "env" | "command">): AgentKind | string {
  return inferAgentKind(envValue(session.env, "WOLFPACK_AGENT_KIND") || commandAgent(session.command));
}

interface PendingSessionExit {
  readonly name: string | undefined;
  readonly exitCode: number | undefined;
  readonly signal: number | undefined;
}

/** Retain attribution for delayed exit frames, not an unbounded session history. */
export const RECONCILED_KILL_LIMIT = 1024;

interface KillRequestState {
  name: string | undefined;
  inFlight: number;
  succeeded: boolean;
  settledAt?: number;
  exit?: PendingSessionExit;
}


export class BrokerBackend implements SessionBackend, PtyBackendMethods, SessionPromptBackendMethods {
  private readonly client: BrokerClientApi;
  private readonly nameToId = new Map<string, string>();
  private readonly idToInfo = new Map<string, BrokerSessionInfo>();
  /** Harness of each live session, keyed by session UUID; decides how Enter is written. */
  private readonly idToAgentKind = new Map<string, AgentKind | string>();
  /** Last queued write to each Claude session, keyed by session UUID; see `serializeClaudeWrite`. */
  private readonly claudeWriteTails = new Map<string, Promise<void>>();
  /** Refcount of active onSessionData subscribers, keyed by session UUID. */
  private readonly subscriberRefs = new Map<string, SubscriberRef>();
  private readonly conflictRefs = new Set<SubscriberRef>();
  /** Lifecycle subscribers keyed by session UUID. */
  private readonly lifecycleSubs = new Map<string, Set<LifecycleSubscriber>>();
  private readonly programStatusSubs = new Map<string, Set<ProgramStatusSubscriber>>();
  /**
   * Kill requests per session UUID. `killSessionById` drops the name cache
   * before the broker's `session_exited` arrives, and that event can also
   * overtake the RPC reply, so the exit's reason is decided only once no kill
   * is in flight: `killed` if any request succeeded, otherwise `exit`.
   */
  private readonly killRequests = new Map<string, KillRequestState>();
  private readonly reconciledKills = new Map<string, KillRequestState>();
  private killSequence = 0;
  private brokerUnavailableTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly claudeTaskIntegration: () => boolean;
  /** Model access of sandboxed sessions, one entry each. Closed ones are dropped when the set is read. */
  private readonly modelTrials = new Set<RestrictedPlanTrial>();
  /** Sandboxed Pi that are still starting, by project folder. */
  private readonly pendingModels = new Map<string, AbortController>();
  private identityStore?: SessionIdentityStore;
  readonly childEvents: ReturnType<typeof createChildEvents>;
  readonly sessionDeath: ReturnType<typeof createSessionDeath>;
  readonly viewerInput: ReturnType<typeof createViewerInput>;

  private get identities(): SessionIdentityStore {
    return this.options.sessionIdentityStore?.() ?? (this.identityStore ??= new SessionIdentityStore());
  }

  constructor(
    client: BrokerClientApi,
    private readonly emitEvent: typeof publishEvent = publishEvent,
    private readonly options: BrokerBackendOptions = {},
  ) {
    if (options.restrictedPlanTrial) this.modelTrials.add(options.restrictedPlanTrial);
    this.claudeTaskIntegration = options.claudeTaskIntegration ?? (() => claudeTaskIntegrationState(options.claudeManagedSettingsDropIn).on);
    this.client = client;
    this.childEvents = options.childEvents ?? createChildEvents();
    this.sessionDeath = options.sessionDeath ?? createSessionDeath();
    this.viewerInput = options.viewerInput ?? createViewerInput();
  }

  // ── SessionBackend ──

  private async brokerSessions(): Promise<BrokerSessionInfo[]> {
    const payload = unwrap(await this.client.request("list_sessions", {}));
    return (payload.sessions as BrokerSessionInfo[] | undefined) ?? [];
  }

  async list(): Promise<string[]> {
    return (await this.listSessionFacts()).filter((fact) => fact.alive).map((fact) => fact.name);
  }

  async listSessionFacts(): Promise<SessionListFact[]> {
    const trackedBefore = this.childEvents.childTrackingMark();
    const inboxParents = this.childEvents.inbox.parents();
    const tableMark = this.sessionDeath.sessionTableMark();
    const continuationMark = nextSessionFactMark();
    const killsBeforeRead = this.killSequence;
    // Only sessions known before this read can be missing from it.
    const trialsBeforeRead = this.openTrials().flatMap(trial => trial.sessionId ? [[trial, trial.sessionId] as const] : []);
    const sessions = await this.brokerSessions();
    const identitySessions: Array<{
      wolfpackSessionId: string;
      wolfpackSessionName: string;
      projectPath: string;
      agentKind?: AgentKind | string;
      restricted?: true;
      externalAgent?: CaptureSessionIdentityInput["externalAgent"];
      parentSession?: ParentSessionIdentity;
    }> = sessions.map((s) => ({
      wolfpackSessionId: s.id,
      wolfpackSessionName: s.name,
      projectPath: s.cwd,
      agentKind: brokerSessionAgentKind(s),
      restricted: envValue(s.env, RESTRICTED_PI_ENV) === "1" ? true : undefined,
      parentSession: extractParentSessionFromEnv(s.env),
      externalAgent: extractExternalAgentFromEnv(s.env, "broker_env"),
    }));
    const identitiesById = new Map(
      this.identities.restore(identitySessions).map((identity) => [identity.wolfpackSessionId, toPublicSessionIdentity(identity)]),
    );
    const liveIds = new Set<string>();
    const liveNames = new Set<string>();
    const facts: SessionListFact[] = [];
    for (const s of sessions) {
      const identity = identitiesById.get(s.id);
      const outputSequence = brokerOutputSequence(s.output_seq);
      const programStatus = parseBrokerProgramStatusRecord(s.program_status);
      facts.push({
        name: s.name,
        alive: s.alive,
        ...(outputSequence !== undefined && { outputSequence }),
        ...(identity && { identity }),
        ...(programStatus && { programStatus }),
      });
      if (!s.alive) continue;
      this.nameToId.set(s.name, s.id);
      this.idToInfo.set(s.id, { id: s.id, name: s.name, cwd: s.cwd, alive: s.alive });
      this.idToAgentKind.set(s.id, identity?.agentKind ?? brokerSessionAgentKind(s));
      liveIds.add(s.id);
      liveNames.add(s.name);
    }
    for (const [name, id] of this.nameToId) {
      if (!liveIds.has(id) || !liveNames.has(name)) this.nameToId.delete(name);
    }
    for (const id of this.idToInfo.keys()) {
      if (!liveIds.has(id)) this.idToInfo.delete(id);
    }
    for (const id of this.idToAgentKind.keys()) {
      if (!liveIds.has(id)) this.idToAgentKind.delete(id);
    }
    for (const [trial, id] of trialsBeforeRead) if (!liveIds.has(id)) trial.close();
    try { this.childEvents.inbox.reconcile(liveIds, inboxParents); }
    catch (error) { if (!(error instanceof ParentInboxError)) throw error; }
    // A known child that is dead or gone in this table has exited, even if
    // its exit frame was lost; the lifecycle path shares the deduplication.
    this.childEvents.reconcileChildEvents(liveIds, { trackedBefore, exitReason: id => this.tableExitReason(id), publish: this.emitEvent });
    // Only retire kills settled before this read, after children consumed their reasons.
    for (const [id, kill] of this.killRequests) {
      if (kill.inFlight || kill.settledAt === undefined || kill.settledAt > killsBeforeRead || liveIds.has(id)) continue;
      this.killRequests.delete(id);
      this.reconciledKills.set(id, kill);
      if (this.reconciledKills.size > RECONCILED_KILL_LIMIT) {
        this.reconciledKills.delete(this.reconciledKills.keys().next().value!);
      }
    }
    // Same evidence for the cleanup cascade: a parent dead or gone in this table died.
    this.sessionDeath.noteSessionTable(liveIds, tableMark, facts);
    notifySessionTable(facts, continuationMark, this.sessionDeath);
    return facts;
  }

  /** The reason for an exit found in the session table; undefined while a kill reply is outstanding. */
  private tableExitReason(id: string): SessionExitReason | undefined {
    const kill = this.killRequests.get(id) ?? this.reconciledKills.get(id);
    if (kill && kill.inFlight > 0) return undefined;
    return kill?.succeeded ? SESSION_EXIT_REASON.KILLED : SESSION_EXIT_REASON.EXIT;
  }

  async listIdentities(): Promise<Record<string, PublicSessionIdentity>> {
    const byName: Record<string, PublicSessionIdentity> = {};
    for (const identity of this.identities.list()) {
      byName[identity.wolfpackSessionName] = toPublicSessionIdentity(identity);
    }
    return byName;
  }

  async inspectSession(selector: string, options?: { exactId: true }): Promise<SessionInspectionResult> {
    const sessions = await this.brokerSessions();
    if (options?.exactId) return this.inspectRow(sessions.find(session => session.id === selector));
    const observedAt = new Date(0).toISOString();
    const identities: Record<string, PublicSessionIdentity> = {};
    for (const session of sessions) {
      const parentSession = extractParentSessionFromEnv(session.env);
      identities[session.name] = {
        wolfpackSessionId: session.id,
        wolfpackSessionName: session.name,
        projectPath: session.cwd,
        agentKind: inferAgentKind(
          envValue(session.env, "WOLFPACK_AGENT_KIND") || commandAgent(session.command),
        ),
        createdAt: observedAt,
        updatedAt: observedAt,
        ...(parentSession && { parentSession }),
      };
    }
    const resolved = resolveSessionSelector(selector, sessions.map(session => session.name), identities);
    if (!resolved.ok) return resolved;
    return this.inspectRow(sessions.find(candidate => candidate.id === resolved.identity.wolfpackSessionId));
  }

  private inspectRow(session: BrokerSessionInfo | undefined): SessionInspectionResult {
    if (!session) return { ok: false, code: "NOT_FOUND" };
    const parent = extractParentSessionFromEnv(session.env);
    return {
      ok: true,
      session: session.name,
      sessionId: session.id,
      projectPath: session.cwd,
      harness: brokerSessionAgentKind(session),
      ...(envValue(session.env, RESTRICTED_PI_ENV) === "1" && { restricted: true as const }),
      alive: session.alive,
      ...(parent && { parentSession: { session: parent.wolfpackSessionName, sessionId: parent.wolfpackSessionId } }),
    };
  }

  private hostLaunch(
    name: string,
    cwd: string,
    agentCmd: string,
    agentKind: string,
    options?: SessionLaunchOptions,
  ): { command: string[]; env: Array<[string, string]> } {
    if (agentCmd !== AGENT_KIND.SHELL.id && !CMD_REGEX.test(agentCmd)) {
      throw new Error(`invalid command: ${agentCmd}`);
    }
    const taskWorker = options?.taskWorker;
    const launchCmd = resolveAgentCommand(agentCmd);
    let shellCmd: string;
    let commandArgs: string[] = [];
    if (options?.model !== undefined && !supportsModelSelection(agentCmd)) {
      throw new Error("model selection requires the pi or claude harness");
    }
    if (options?.autonomous && (!supportsAutonomy(agentCmd) || taskWorker || options.parentSession)) {
      throw new Error("autonomy requires a top-level Pi, Claude or Codex coordinator");
    }
    const workerHarness = taskWorker === undefined ? undefined : taskWorkerHarness(taskWorker);
    if (taskWorker !== undefined && (agentCmd !== workerHarness || options?.initialPrompt !== undefined)) {
      throw new Error("task worker requires a matching Pi or Claude harness without an initial prompt");
    }
    // Only the stock claude command is known to accept --channels; wrapper commands launch unchanged.
    const claudeChannels = agentCmd === AGENT_KIND.CLAUDE.id && this.claudeTaskIntegration();
    if (workerHarness === AGENT_KIND.CLAUDE.id && !claudeChannels) {
      throw new Error("Claude task workers require the Claude task integration; run wolfpack setup");
    }
    if (agentCmd === AGENT_KIND.SHELL.id) {
      if (options?.initialPrompt !== undefined) {
        throw new Error("initial prompt requires an agent harness");
      }
      shellCmd = SHELL;
    } else if (taskWorker !== undefined && taskWorker.harness === AGENT_KIND.CLAUDE.id) {
      shellCmd = `{ setopt nonotify nomonitor 2>/dev/null; set +m 2>/dev/null; } ; clear; exec "$@"`;
      commandArgs = [
        taskWorker.executable,
        ...(options?.model !== undefined ? ["--model", options.model] : []),
        "--channels",
        CLAUDE_INTEGRATION.channelSpec,
      ];
    } else if (taskWorker !== undefined) {
      // Test and compatibility callers can provide the pre-policy launch shape;
      // route-owned launches always provide the resolved fields.
      const workerExtensions = taskWorker.extensions ?? [taskWorker.extension];
      const workerPiOptions = taskWorker.piOptions ?? {};
      const workerPiArgs = [
        ...((taskWorker.extensionPolicy ?? TASK_WORKER_DEFAULT_EXTENSION_POLICY) === "inherit" ? [] : ["--no-extensions"]),
        ...workerExtensions.flatMap((extension) => ["--extension", extension]),
        ...(options?.model !== undefined ? ["--model", options.model] : []),
        ...(workerPiOptions.thinking !== undefined ? ["--thinking", workerPiOptions.thinking] : []),
        ...(workerPiOptions.offline ? ["--offline"] : []),
        ...(workerPiOptions.verbose ? ["--verbose"] : []),
      ];
      shellCmd = `{ setopt nonotify nomonitor 2>/dev/null; set +m 2>/dev/null; } ; clear; exec "$@"`;
      commandArgs = [taskWorker.executable, ...workerPiArgs];
    } else {
      // Values travel as positional argv ("$1", "$2", ...), never inside the shell text.
      const positional = (value: string): string => {
        commandArgs.push(value);
        return `"$${commandArgs.length}"`;
      };
      const modelArg = options?.model !== undefined ? ` --model ${positional(options.model)}` : "";
      const channelsArg = claudeChannels ? ` --channels ${positional(CLAUDE_INTEGRATION.channelSpec)}` : "";
      // claude's --channels takes several values; `--` keeps it from consuming the prompt.
      const endOfOptions = claudeChannels ? " --" : "";
      // One ordinary user message: no system overrides, skill body, or extra turn before the objective.
      const prompt = options?.autonomous
        ? "Autonomous mode enabled. Use wolfpack-autonomy if not already loaded. If unavailable, run `wolfpack autonomy` and follow its output. No new permissions.\n\n"
          + (options.initialPrompt ?? "Wait for my objective.")
        : options?.initialPrompt;
      const promptArg = prompt !== undefined ? `${endOfOptions} ${positional(prompt)}` : "";
      shellCmd = `{ setopt nonotify nomonitor 2>/dev/null; set +m 2>/dev/null; } ; clear; ${launchCmd}${modelArg}${channelsArg}${promptArg}; exec ${SHELL}`;
    }

    const taskWorkerEnv: Array<[string, string]> = [];
    if (taskWorker !== undefined) {
      taskWorkerEnv.push(["WOLFPACK_TASK_WORKER", "1"]);
      const port = process.env.WOLFPACK_PORT;
      if (port) taskWorkerEnv.push(["WOLFPACK_PORT", port]);
      const home = process.env.HOME;
      if (home) taskWorkerEnv.push(["HOME", home]);
      if (taskWorker.harness !== AGENT_KIND.CLAUDE.id) taskWorkerEnv.push(...Object.entries(taskWorker.env ?? {}));
    } else if (claudeChannels) {
      // The wolfpack-tasks plugin reaches the task relay through this port.
      const port = process.env.WOLFPACK_PORT;
      if (port) taskWorkerEnv.push(["WOLFPACK_PORT", port]);
    }
    const env: Array<[string, string]> = [
      ["TERM", "xterm-256color"],
      ["COLORTERM", "truecolor"],
      ["LANG", "en_US.UTF-8"],
      ...identityEnvVars({
        wolfpackSessionName: name,
        projectPath: cwd,
        agentKind,
        parentSession: options?.parentSession,
      }),
      ...taskWorkerEnv,
    ];

    return {
      command: [SHELL, "-lic", shellCmd, ...(commandArgs.length > 0 ? ["wolfpack-agent", ...commandArgs] : [])],
      env,
    };
  }

  revokeRestrictedPlan(): void {
    for (const pending of this.pendingModels.values()) pending.abort();
    for (const trial of this.openTrials()) trial.close();
  }

  private openTrials(): RestrictedPlanTrial[] {
    for (const trial of this.modelTrials) if (trial.closed) this.modelTrials.delete(trial);
    return [...this.modelTrials];
  }

  /** Ends the model access of a session that ended or is being killed. */
  private closeTrialOf(sessionId: string): void {
    for (const trial of this.openTrials()) if (trial.sessionId === sessionId) trial.close();
  }

  /** Projects with a live restricted session, from the broker's own table. */
  async restrictedProjects(): Promise<Set<string>> {
    const sessions = await this.brokerSessions();
    return new Set(sessions.filter(s => s.alive && envValue(s.env, RESTRICTED_PI_ENV) === "1").map(s => s.cwd));
  }

  restrictedPlanAccess(): RestrictedPlanAccess[] {
    return this.openTrials().flatMap(({ sessionId, model, profile, working }) => {
      if (!sessionId) return [];
      const session = this.idToInfo.get(sessionId)?.name;
      return [{ sessionId, ...(session && { session }), model, profile, working }];
    });
  }

  stopRestrictedPlan(sessionId: string, graceful = false): boolean {
    const trial = this.openTrials().find(candidate => candidate.sessionId === sessionId);
    if (!trial) return false;
    trial.close(graceful);
    return true;
  }

  private claimPlan(cwd: string, id: string, signal: AbortSignal) {
    const host = this.options.restrictedPlanHost;
    if (!host || process.platform !== "linux") throw new RestrictedPiError("ChatGPT launches are unavailable on this server.");
    return this.claimModel(openApprovedPlan(cwd, id, host, signal));
  }

  private async claimModel<T extends { trial: RestrictedPlanTrial }>(opening: Promise<T>): Promise<T> {
    const opened = await opening;
    if (opened.trial.closed) throw new RestrictedPiError("The launch was cancelled.");
    this.modelTrials.add(opened.trial);
    return opened;
  }

  /**
   * Holds the project for one starting Pi until the broker lists its session or the launch failed; before that
   * nothing else shows it. Two in one folder would overwrite each other's work and share what the owner allows.
   */
  private async reservePi(cwd: string): Promise<{ signal: AbortSignal; release: () => void }> {
    if (this.pendingModels.has(cwd)) throw new RestrictedPiError("Pi is already being started in this project.");
    // Reserve before the first await; a disconnect also cancels a launch waiting on the keyring.
    const pending = new AbortController();
    this.pendingModels.set(cwd, pending);
    const release = () => { this.pendingModels.delete(cwd); };
    try {
      const running = isCopyWork(cwd) ? (await this.brokerSessions()).find(session => session.alive && session.cwd === cwd && brokerSessionAgentKind(session) !== AGENT_KIND.SHELL.id) : undefined;
      if (running) throw new RestrictedPiError(`Pi is already running in this copy, in session ${running.name}. Stop it before starting another.`);
      return { signal: pending.signal, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async createSession(
    name: string,
    cwd: string,
    cmd: string | undefined,
    loadSettings: () => { agentCmd: string },
    options?: SessionLaunchOptions,
  ): Promise<PublicSessionIdentity> {
    if (options?.chatgptApproval !== undefined && !options.restricted) {
      throw new RestrictedPiError("ChatGPT approval requires restricted Pi.");
    }
    if (options?.piModel && !(options.restricted && isCopyWork(cwd) && options.chatgptApproval === undefined)) {
      throw new RestrictedPiError("Models of the installed Pi are only for isolated copies.");
    }
    // A sandboxed shell exists only in an isolated copy; it has no model access and so needs no approval.
    const shell = cmd === AGENT_KIND.SHELL.id && isCopyWork(cwd) && options?.chatgptApproval === undefined && !options?.piModel;
    if (options?.restricted && (!(shell || cmd === AGENT_KIND.PI.id) || (options.agentKind ?? cmd) !== cmd
      || options.parentSession || options.taskWorker || options.autonomous || options.model !== undefined || options.initialPrompt !== undefined)) {
      throw new RestrictedPiError("Restricted sessions require interactive top-level Pi.");
    }
    if (isInsideCopies(cwd) && !(options?.restricted && isCopyWork(cwd))) {
      throw new RestrictedPiError("An isolated copy can only be opened by restricted Pi or a sandboxed shell.");
    }
    if (!options?.restricted || shell) return this.launchClaimed(name, cwd, cmd, loadSettings, options, shell);
    const { signal, release } = await this.reservePi(cwd);
    try {
      // Requests of an earlier session in this copy have nobody waiting for them.
      this.options.copyAsks?.forget(cwd);
      return await this.launchClaimed(name, cwd, cmd, loadSettings, options, shell, signal);
    } finally { release(); }
  }

  private async launchClaimed(
    name: string, cwd: string, cmd: string | undefined, loadSettings: () => { agentCmd: string },
    options: SessionLaunchOptions | undefined, shell: boolean, signal: AbortSignal = new AbortController().signal,
  ): Promise<PublicSessionIdentity> {
    // Only the caller that claimed this capability can revoke it on a failed launch.
    const approved = options?.chatgptApproval !== undefined ? await this.claimPlan(cwd, options.chatgptApproval, signal)
      : options?.piModel ? await this.claimModel(openPiModelTrial({ projectDir: cwd, ...options.piModel, signal, ...(this.options.piPackageDir && { packageDir: this.options.piPackageDir }) })) : undefined;
    const trial = approved?.trial ?? (options?.restricted && !shell ? this.options.restrictedPlanTrial : undefined);
    const binding = approved?.binding ?? trial?.claim();
    let created: BrokerSessionInfo | undefined;
    try {
      const launch = (admit?: (baseline: ProjectBaseline) => Promise<void>) =>
        this.launchSession(name, cwd, cmd, loadSettings, options, binding, admit);
      // A copy needs no guard: the host never runs Git there.
      const guard = options?.restricted && !isCopyWork(cwd) ? this.options.restrictedGit : undefined;
      const { session, agentCmd, agentKind } = await (guard
        // The broker rejects a duplicate name before it spawns anything.
        ? guard.launch(cwd, launch, error => error instanceof DuplicateSessionError) : launch());
      created = session;
      const identity = this.captureCreatedSession(session, cwd, agentKind, options);
      if (trial) {
        const id = session.id;
        trial.activate(id, async () => {
          const row = await this.inspectSession(id, { exactId: true });
          return row.ok && row.alive && row.restricted === true && row.harness === AGENT_KIND.PI.id && row.projectPath === cwd;
        }, {
          onWaiting: turnMs => this.options.onRestrictedWaiting?.({ projectDir: cwd, turnMs }),
          ...(isCopyWork(cwd) && this.options.copyAsks && { onAsk: body => this.options.copyAsks!.receive(cwd, body) }),
        });
      }
      log.info("session created", { name: session.name, id: session.id, cwd, cmd: agentCmd });
      return identity;
    } catch (error) {
      trial?.close();
      if (trial && created?.id) {
        const cleanup = await cleanupCreatedSession(this, { session: created.name, sessionId: created.id });
        if (cleanup === "unconfirmed") {
          throw new RestrictedPiError(`Model trial failed. Cleanup of session ${created.id} is unconfirmed.`, { cause: error });
        }
      }
      throw error;
    }
  }

  private async launchSession(
    name: string, cwd: string, cmd: string | undefined, loadSettings: () => { agentCmd: string },
    options?: SessionLaunchOptions, binding?: RestrictedPlanBinding, admit?: (baseline: ProjectBaseline) => Promise<void>,
  ) {
    const agentCmd = cmd || loadSettings().agentCmd || AGENT_KIND.CLAUDE.id;
    const agentKind = options?.agentKind ?? inferAgentKind(agentCmd);
    let launch: { command: string[]; env: Array<[string, string]> };
    if (options?.restricted) {
      // The broker must exec the boundary itself, never a host login shell or fallback.
      launch = {
        command: agentKind === AGENT_KIND.SHELL.id ? await restrictedShellCommand(cwd) : await restrictedPiCommand(cwd, binding, admit),
        env: [["WOLFPACK_AGENT_KIND", agentKind], [RESTRICTED_PI_ENV, "1"]],
      };
    } else {
      launch = this.hostLaunch(name, cwd, agentCmd, agentKind, options);
    }

    let resp: ControlResponse;
    try {
      resp = await this.client.request("create_session", {
        name,
        cwd,
        ...launch,
        cols: DEFAULT_COLS,
        rows: DEFAULT_ROWS,
      });
    } catch (e: unknown) {
      log.error("createSession: broker request failed", { name, error: errMsg(e) });
      throw e;
    }

    if (resp.status === "error" && resp.error?.code === "duplicate_session_name") {
      throw new DuplicateSessionError(name);
    }
    return { session: unwrap(resp).session as BrokerSessionInfo, agentCmd, agentKind };
  }

  private captureCreatedSession(session: BrokerSessionInfo, cwd: string, agentKind: string, options?: SessionLaunchOptions) {
    this.nameToId.set(session.name, session.id);
    this.idToInfo.set(session.id, {
      id: session.id,
      name: session.name,
      cwd: session.cwd,
      alive: session.alive,
    });
    this.idToAgentKind.set(session.id, agentKind);
    const identity = this.identities.capture({
      wolfpackSessionId: session.id,
      wolfpackSessionName: session.name,
      projectPath: cwd,
      agentKind,
      restricted: options?.restricted,
      parentSession: options?.parentSession,
      externalAgent: options?.externalAgent,
    });
    // Same synchronous step as the identity capture: no observer pass can see
    // this child's lineage before it is tracked as created in this boot.
    if (options?.parentSession) this.childEvents.noteChildCreated(session.id, session.name, options.parentSession);
    this.sessionDeath.noteSessionAlive(session.id);
    return toPublicSessionIdentity(identity);
  }

  async killSession(name: string): Promise<void> {
    const id = await this.resolveId(name);
    if (!id) return;
    await this.killSessionById(id);
  }

  async killSessionById(id: string): Promise<SessionKillDisposition> {
    this.closeTrialOf(id);
    // SIGHUP (1) - interactive bash ignores SIGTERM, but SIGHUP propagates to
    // the foreground process group via the controlling PTY and reliably tears
    // down nested shells (e.g. `bash -lic /bin/zsh`).
    const kill = this.killRequests.get(id) ?? this.reconciledKills.get(id) ?? { name: undefined, inFlight: 0, succeeded: false };
    this.reconciledKills.delete(id);
    kill.name ??= this.idToInfo.get(id)?.name;
    kill.inFlight++;
    this.killRequests.set(id, kill);
    let resp: ControlResponse;
    try {
      resp = await this.client.request("kill_session", { session_id: id, signal: 1 });
      if (resp.status === "ok") kill.succeeded = true;
    } finally {
      kill.inFlight--;
      this.settleKillRequest(id, kill);
    }
    let disposition: SessionKillDisposition = SESSION_KILL_DISPOSITION.KILLED;
    if (resp.status === "error") {
      const code = resp.error?.code;
      // Idempotent: the broker no longer runs this session, so the kill is not an error.
      if (code !== "unknown_session" && code !== "session_not_alive") {
        throw new BrokerRpcError(code ?? "internal_error", resp.error?.message ?? "kill failed");
      }
      disposition = SESSION_KILL_DISPOSITION.ALREADY_GONE;
    }
    const name = this.idToInfo.get(id)?.name;
    if (name !== undefined && this.nameToId.get(name) === id) this.nameToId.delete(name);
    this.idToInfo.delete(id);
    this.idToAgentKind.delete(id);
    this.identities.deleteById(id);
    return disposition;
  }

  async hasSession(name: string): Promise<boolean> {
    const id = await this.resolveId(name);
    if (!id) return false;
    return this.idToInfo.get(id)?.alive ?? false;
  }

  async capturePane(name: string, options?: CapturePaneOptions): Promise<string> {
    const id = await this.resolveId(name);
    if (!id) return "";
    const snap = await this.fetchSnapshot(id, name, "capturePane", undefined, options?.scrollbackLines);
    return renderSnapshot(snap);
  }

  async captureSessionSnapshotById(sessionId: string): Promise<SessionSnapshotCapture> {
    const session = await this.exactSessionInfo(sessionId);
    if (!session.alive) throw new BrokerRpcError("session_not_alive", `session is not alive: ${sessionId}`);
    let snapshot: SnapshotPayload;
    try {
      snapshot = await this.fetchSnapshot(sessionId, session.name, "captureSessionSnapshotById", undefined, 0);
    } catch (error: unknown) {
      if (error instanceof BrokerRpcError && (error.code === "unknown_session" || error.code === "session_not_alive")) {
        throw new BrokerRpcError("session_not_alive", `session ended during capture: ${sessionId}`);
      }
      throw error;
    }
    if (
      snapshot.session_id !== sessionId
      || typeof snapshot.captured_at_ms !== "number"
      || typeof snapshot.cols !== "number"
      || typeof snapshot.rows !== "number"
      || !Number.isInteger(snapshot.captured_at_ms)
      || !Number.isInteger(snapshot.cols)
      || !Number.isInteger(snapshot.rows)
      || snapshot.cols < 1
      || snapshot.rows < 1
    ) {
      throw new BrokerRpcError("invalid_snapshot", "broker returned an invalid exact-ID snapshot");
    }
    return {
      session: session.name,
      sessionId,
      text: renderSnapshotToPlainText(snapshot),
      capturedAtMs: snapshot.captured_at_ms,
      cols: snapshot.cols,
      rows: snapshot.rows,
    };
  }

  async resize(name: string, cols: number, rows: number): Promise<void> {
    const id = await this.resolveId(name);
    if (!id) return;
    unwrap(await this.client.request("resize", { session_id: id, cols, rows }));
  }

  /** A later viewer Enter must not be attributed to text from before a
   * programmatic write, including a separately submitted Enter. */
  private writeNonViewerInput(id: string, text: string): void {
    this.viewerInput.discardDraft(id);
    this.client.writeInput(id, TEXT_ENCODER.encode(text));
  }

  async send(name: string, text: string, noEnter?: boolean): Promise<void> {
    const id = await this.resolveId(name);
    if (!id) return;
    const writeSingle = () => this.writeNonViewerInput(id, noEnter ? text : text + ENTER_INPUT);
    if (!this.separateEnter(id)) {
      writeSingle();
      return;
    }
    await this.serializeClaudeWrite(id, async () => {
      if (noEnter || text === "") {
        writeSingle();
        return;
      }
      this.writeNonViewerInput(id, text);
      await delay(SESSION_SUBMIT_SETTLE_MS);
      this.writeNonViewerInput(id, ENTER_INPUT);
    });
  }

  /** Claude sessions get Enter as its own write; see `SESSION_SUBMIT_SETTLE_MS`. */
  private separateEnter(sessionId: string): boolean {
    return this.idToAgentKind.get(sessionId) === AGENT_KIND.CLAUDE.id;
  }

  /**
   * Runs `write` after every earlier write queued for the Claude session `sessionId`, so a
   * text, its settle gap and its Enter stay together. Other sessions do not wait. A write
   * that throws still releases the queue.
   */
  private async serializeClaudeWrite<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
    const previous = this.claudeWriteTails.get(sessionId);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    this.claudeWriteTails.set(sessionId, tail);
    try {
      // Tails only resolve, so an earlier failure cannot reject this wait.
      await previous;
      return await write();
    } finally {
      release();
      if (this.claudeWriteTails.get(sessionId) === tail) this.claudeWriteTails.delete(sessionId);
    }
  }

  /**
   * Write `text` to a pinned session and judge, from output and the program's
   * OSC 7501 root status, whether it was delivered and submitted.
   */
  async sendAndObserveSubmission(
    sessionId: string,
    options: SessionSendObservationOptions,
  ): Promise<SessionSendObservationResult> {
    const info = this.idToInfo.get(sessionId);
    if (!info?.alive) {
      return notDeliveredSend(this.targetUnavailableOutcome(sessionId, options.sessionName ?? info?.name));
    }
    const first = await this.observeSendAttempt(sessionId, info.name, {
      input: options.text,
      noEnter: options.noEnter,
      separateEnter: this.separateEnter(sessionId),
      observeMs: options.observeMs,
      priorDelivered: false,
      sessionName: options.sessionName,
      onSubmitWritten: options.onSubmitWritten,
      writeGuard: options.writeGuard,
    });
    if (
      options.noEnter
      || !options.ensureSubmitted
      || first.writeRefused
      || first.outcome !== SESSION_SEND_OUTCOME.PASTED_NOT_SUBMITTED
    ) {
      return first;
    }
    const retry = await this.observeSendAttempt(sessionId, info.name, {
      input: "",
      noEnter: false,
      separateEnter: this.separateEnter(sessionId),
      observeMs: options.observeMs,
      priorDelivered: true,
      sessionName: options.sessionName,
      onSubmitWritten: options.onSubmitWritten,
      writeGuard: options.writeGuard,
    });
    // A retry that could not be written sent nothing: the first verdict stands.
    if (retry.delivery === SESSION_SEND_DELIVERY.NOT_DELIVERED) {
      return retry.writeRefused ? { ...first, writeRefused: true } : first;
    }
    return {
      delivery: retry.delivery,
      outcome: retry.outcome,
      observedMs: first.observedMs + retry.observedMs,
      retried: true,
    };
  }

  private async observeSendAttempt(
    sessionId: string,
    name: string,
    attempt: {
      readonly input: string;
      readonly noEnter: boolean;
      readonly separateEnter: boolean;
      readonly observeMs: number;
      readonly priorDelivered: boolean;
      readonly sessionName: string | undefined;
      readonly onSubmitWritten: (() => void) | undefined;
      readonly writeGuard: SessionSendWriteGuard | undefined;
    },
  ): Promise<SessionSendObservationResult> {
    // One deadline covers the baseline read, subscribe, write and final read;
    // nothing after it is evidence. The settle gap before a separate Enter is
    // added so the window after Enter stays `observeMs`.
    const settleMs = attempt.separateEnter && !attempt.noEnter && attempt.input !== "" ? SESSION_SUBMIT_SETTLE_MS : 0;
    const deadlineMs = Date.now() + attempt.observeMs + settleMs;
    const statusReadMs = Math.min(SESSION_SEND_STATUS_READ_MAX_MS, Math.floor(attempt.observeMs / 4));
    const status = new SendStatusTimeline();
    // Write authorization (review A4-1): every pushed record and every read,
    // ordered by stamp, so a read older than a push cannot authorize a write.
    const authority = new SendStatusTimeline();
    let outputSeen = false;
    let observation: InputObservation<SendAttemptStop> | undefined;
    const observed: SendAttemptStop = { kind: "observed" };
    const notDelivered = (reason: SessionSendFailureReason): SendAttemptStop => ({ kind: "not_delivered", reason });
    const stopUnlessWritten = (reason: SessionSendFailureReason): SendAttemptStop =>
      observation?.inputSent ? observed : notDelivered(reason);
    const decided = (): boolean => (attempt.noEnter ? outputSeen || status.changed() : status.submitted());
    // The submitting write must leave room for the final read, and the text
    // room for the settle gap before it; past this, nothing is written.
    const writeByMs = deadlineMs - statusReadMs;
    const windowSpent = (): boolean => Date.now() >= writeByMs - settleMs;
    let writeRefused = false;
    const { writeGuard } = attempt;
    const refusedMark = (): { readonly writeRefused?: true } => (writeRefused ? { writeRefused: true } : {});
    // Listen before reading the baseline so no pushed change falls between them.
    const unsubscribeStatus = this.onProgramStatusById(sessionId, (record) => {
      if (Date.now() > deadlineMs) return;
      authority.admit(record, undefined);
      status.admit(record, observation?.inputSentAtMs);
      if (observation?.inputSent && decided()) observation.finish(observed);
    });
    try {
      const initial = await this.rootProgramStatusWithin(sessionId, Date.now() + statusReadMs, "baseline");
      if (initial) {
        status.admit(initial.record, undefined);
        authority.admit(initial.record, undefined);
      }
      // A timer cannot interrupt a busy turn, so check the clock before subscribing and writing.
      if (windowSpent()) return notDeliveredSend(SESSION_SEND_FAILURE_REASON.TIMED_OUT);
      const targetUnavailableOutcome = () => this.targetUnavailableOutcome(sessionId, attempt.sessionName ?? name);
      const { result: stop } = await this.writeObservedInput<SendAttemptStop>(sessionId, {
        sessionName: name,
        input: attempt.input,
        submit: !attempt.noEnter,
        separateEnter: attempt.separateEnter,
        timeoutMs: writeByMs - Date.now(),
        bind: (bound) => { observation = bound; },
        beforeWrite: () => (windowSpent() ? notDelivered(SESSION_SEND_FAILURE_REASON.TIMED_OUT) : undefined),
        // A subscribe that never became ready is a backend problem; a window spent in the queue is a timeout.
        onTimeout: (subscribed) => stopUnlessWritten(subscribed
          ? SESSION_SEND_FAILURE_REASON.TIMED_OUT
          : SESSION_SEND_FAILURE_REASON.BACKEND_UNAVAILABLE),
        onLifecycle: (event) => stopUnlessWritten(event.kind === "exited"
          ? SESSION_SEND_FAILURE_REASON.TARGET_EXITED
          : SESSION_SEND_FAILURE_REASON.REPLAY_GAP),
        onSubscribeError: (error) => stopUnlessWritten(this.subscribeErrorOutcome(error, targetUnavailableOutcome)),
        // A failed Enter after a written text still delivered the text.
        onWriteError: () => stopUnlessWritten(SESSION_SEND_FAILURE_REASON.BACKEND_UNAVAILABLE),
        onSubmitWritten: attempt.onSubmitWritten,
        // Read the root status again at each write: the baseline read can be
        // stale after the wait for earlier writes or the settle gap. The read's
        // own exact-ID liveness decides, and its record counts only if no newer
        // push or clear arrived meanwhile (review A4-1).
        writeGuard: writeGuard && {
          allows: async () => {
            const current = await this.rootProgramStatusWithin(sessionId, Math.min(writeByMs, Date.now() + statusReadMs), "guard");
            if (current?.alive !== true || this.idToInfo.get(sessionId)?.alive === false) return false;
            authority.admit(current.record, undefined);
            const latest = authority.latest();
            return latest !== undefined && writeGuard(latest.record);
          },
          onRefused: () => {
            writeRefused = true;
            return stopUnlessWritten(SESSION_SEND_FAILURE_REASON.TARGET_UNAVAILABLE);
          },
        },
        onOutput: (frame, current) => {
          if (!current.inputSent || frame.data.length === 0 || Date.now() > deadlineMs) return;
          outputSeen = true;
          if (attempt.noEnter) current.finish(observed);
        },
      });
      if (stop.kind === "not_delivered") return { ...notDeliveredSend(stop.reason), ...refusedMark() };
      const writtenAtMs = observation?.inputSentAtMs;
      let statusUnknown = false;
      if (!decided()) {
        // Pushed changes are paced, so read the final state once, inside the window.
        const final = await this.rootProgramStatusWithin(sessionId, deadlineMs, "final");
        if (final) status.admit(final.record, writtenAtMs);
        else statusUnknown = true;
      }
      return {
        ...classifySendAttempt({
          noEnter: attempt.noEnter,
          status,
          statusUnknown,
          outputSeen,
          priorDelivered: attempt.priorDelivered,
        }),
        observedMs: writtenAtMs === undefined ? 0 : Math.max(0, Math.min(Date.now(), deadlineMs) - writtenAtMs),
        ...refusedMark(),
      };
    } finally {
      unsubscribeStatus();
    }
  }

  /** Reads the root status record and exact-ID liveness, or undefined when the read fails or is not handled by `untilMs`. */
  private async rootProgramStatusWithin(
    sessionId: string,
    untilMs: number,
    phase: "baseline" | "guard" | "final",
  ): Promise<{ readonly record: ProgramStatusRecord | undefined; readonly alive: boolean } | undefined> {
    const timeoutMs = untilMs - Date.now();
    if (timeoutMs <= 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
    try {
      const read = await Promise.race([
        this.exactSessionInfo(sessionId, timeoutMs)
          .then((session) => ({ record: parseBrokerProgramStatusRecord(session.program_status), alive: session.alive })),
        expired,
      ]);
      // A busy turn can run the response before an expired timer, so check the clock and stamp too.
      if (read && (Date.now() > untilMs || (read.record?.updatedAtMs ?? 0) > untilMs)) {
        log.debug(`send ${phase} status read was late`, { sessionId });
        return undefined;
      }
      return read;
    } catch (error: unknown) {
      log.debug(`send ${phase} status read failed`, { sessionId, error: errMsg(error) });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private onProgramStatusById(id: string, cb: ProgramStatusSubscriber): () => void {
    let set = this.programStatusSubs.get(id);
    if (!set) {
      set = new Set();
      this.programStatusSubs.set(id, set);
    }
    set.add(cb);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const s = this.programStatusSubs.get(id);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) this.programStatusSubs.delete(id);
    };
  }

  private publishProgramStatus(id: string, record: ProgramStatusRecord | undefined): void {
    const subs = this.programStatusSubs.get(id);
    if (!subs) return;
    for (const cb of [...subs]) cb(record);
  }

  async promptAndWaitForOutput(
    sessionId: string,
    options: SessionPromptWaitOptions,
  ): Promise<SessionPromptWaitResult> {
    const info = this.idToInfo.get(sessionId);
    const targetUnavailableOutcome = (): SessionPromptWaitResult["outcome"] =>
      this.targetUnavailableOutcome(sessionId, options.sessionName ?? info?.name);
    if (!info?.alive) {
      return {
        outcome: targetUnavailableOutcome(),
        outputBoundarySeq: null,
      };
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let bufferCodePoints = 0;
    const { result, outputBoundarySeq } = await this.writeObservedInput<SessionPromptWaitResult["outcome"]>(sessionId, {
      sessionName: info.name,
      input: options.prompt,
      submit: !options.noEnter,
      separateEnter: this.separateEnter(sessionId),
      timeoutMs: options.timeoutMs,
      onTimeout: () => SESSION_PROMPT_OUTCOME.TIMED_OUT,
      onLifecycle: (event) => event.kind === "exited"
        ? SESSION_PROMPT_OUTCOME.TARGET_EXITED
        : SESSION_PROMPT_OUTCOME.REPLAY_GAP,
      onSubscribeError: (error) => this.subscribeErrorOutcome(error, targetUnavailableOutcome),
      onWriteError: () => SESSION_PROMPT_OUTCOME.BACKEND_UNAVAILABLE,
      onOutput: (frame, observation) => {
        const decoded = decoder.decode(frame.data, { stream: true });
        buffer += decoded;
        bufferCodePoints += unicodeCodePointLength(decoded);
        if (observation.inputSent && buffer.includes(options.outputContains)) {
          observation.finish(SESSION_PROMPT_OUTCOME.MATCHED);
        }
        if (bufferCodePoints > SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS) {
          buffer = unicodeCodePointSuffix(buffer, SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS);
          bufferCodePoints = SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS;
        }
      },
      onInputSent: (observation) => {
        if (buffer.includes(options.outputContains)) {
          observation.finish(SESSION_PROMPT_OUTCOME.MATCHED);
        }
      },
    });
    return { outcome: result, outputBoundarySeq };
  }

  private targetUnavailableOutcome(
    sessionId: string,
    expectedName: string | undefined,
  ): typeof SESSION_PROMPT_OUTCOME.TARGET_REPLACED | typeof SESSION_PROMPT_OUTCOME.TARGET_UNAVAILABLE {
    const currentIdForName = expectedName ? this.nameToId.get(expectedName) : undefined;
    if (currentIdForName !== undefined && currentIdForName !== sessionId) {
      return SESSION_PROMPT_OUTCOME.TARGET_REPLACED;
    }
    return SESSION_PROMPT_OUTCOME.TARGET_UNAVAILABLE;
  }

  private subscribeErrorOutcome<T extends SessionPromptWaitResult["outcome"]>(
    error: unknown,
    targetUnavailableOutcome: () => T,
  ): T | typeof SESSION_PROMPT_OUTCOME.TARGET_EXITED | typeof SESSION_PROMPT_OUTCOME.BACKEND_UNAVAILABLE | typeof SESSION_PROMPT_OUTCOME.REPLAY_GAP {
    if (error instanceof BrokerSubscribeError) {
      if (error.code === "replay_truncated") return SESSION_PROMPT_OUTCOME.REPLAY_GAP;
      if (error.code === "session_not_alive") return SESSION_PROMPT_OUTCOME.TARGET_EXITED;
      if (error.code === "unknown_session") return targetUnavailableOutcome();
    }
    return SESSION_PROMPT_OUTCOME.BACKEND_UNAVAILABLE;
  }

  /**
   * Subscribe to a pinned session's output, establish the output boundary,
   * write `input`, then let the caller decide when the observation ends.
   * Frames at or before the boundary are dropped; frames that arrive before
   * the boundary is known are queued (bounded) and replayed once it is.
   */
  private async writeObservedInput<T>(
    sessionId: string,
    spec: ObservedInputSpec<T>,
  ): Promise<{ readonly result: T; readonly outputBoundarySeq: string | null }> {
    let settled = false;
    let boundaryEstablished = false;
    let effectiveBoundarySeq: bigint | undefined;
    let outputBoundarySeq: string | null = null;
    const pendingOutput: OutputBinaryFrame[] = [];
    let pendingOutputBytes = 0;
    let resolveTerminal!: (result: T) => void;
    const terminal = new Promise<T>((resolve) => {
      resolveTerminal = resolve;
    });
    const observation: InputObservation<T> = {
      inputSent: false,
      inputSentAtMs: undefined,
      finish: (result) => {
        if (settled) return;
        settled = true;
        resolveTerminal(result);
      },
    };
    const settle = async (): Promise<{ readonly result: T; readonly outputBoundarySeq: string | null }> => ({
      result: await terminal,
      outputBoundarySeq,
    });
    const appendOutput = (frame: OutputBinaryFrame): void => {
      if (effectiveBoundarySeq !== undefined && frame.seq <= effectiveBoundarySeq) return;
      spec.onOutput(frame, observation);
    };
    const queuePendingOutput = (frame: OutputBinaryFrame): void => {
      if (frame.data.length === 0) return;
      pendingOutput.push(frame);
      pendingOutputBytes += frame.data.length;
      let overflow = pendingOutputBytes - SESSION_PROMPT_PENDING_OUTPUT_MAX_BYTES;
      while (overflow > 0) {
        const first = pendingOutput[0];
        if (!first) break;
        if (first.data.length <= overflow) {
          pendingOutput.shift();
          pendingOutputBytes -= first.data.length;
          overflow -= first.data.length;
          continue;
        }
        pendingOutput[0] = {
          ...first,
          data: first.data.slice(overflow),
        };
        pendingOutputBytes -= overflow;
        overflow = 0;
      }
    };
    spec.bind?.(observation);
    const deadlineMs = Date.now() + spec.timeoutMs;
    const timer = setTimeout(
      () => observation.finish(spec.onTimeout(boundaryEstablished)),
      spec.timeoutMs,
    );
    const lifecycleUnsubscribe = this.onSessionLifecycleById(sessionId, (event) => {
      if (event.kind !== "replay_truncated") observation.finish(spec.onLifecycle(event));
    });
    const subscriber = this.registerOutputSubscriber(
      sessionId,
      spec.sessionName,
      (frame) => {
        if (boundaryEstablished) appendOutput(frame);
        else queuePendingOutput(frame);
      },
      (error) => observation.finish(spec.onSubscribeError(error)),
    );

    try {
      const readiness = await Promise.race([
        subscriber.ready.then((value) => ({ kind: "ready" as const, value })),
        terminal.then((result) => ({ kind: "terminal" as const, result })),
      ]);
      if (readiness.kind === "terminal") return { result: readiness.result, outputBoundarySeq };
      if (!readiness.value.ok) return await settle();

      for (const candidate of [
        subscriber.outputBoundarySeq,
        readiness.value.outputBoundarySeq,
      ]) {
        if (
          candidate !== undefined
          && (effectiveBoundarySeq === undefined || candidate > effectiveBoundarySeq)
        ) {
          effectiveBoundarySeq = candidate;
        }
      }
      outputBoundarySeq = effectiveBoundarySeq?.toString() ?? null;
      boundaryEstablished = true;
      for (const pending of pendingOutput) appendOutput(pending);
      pendingOutput.length = 0;
      if (settled) return await settle();
      const separateEnter = spec.submit && spec.separateEnter && spec.input !== "";
      const guardAllows = async (): Promise<boolean> => {
        if (!spec.writeGuard || await spec.writeGuard.allows()) return true;
        observation.finish(spec.writeGuard.onRefused());
        return false;
      };
      const write = async (): Promise<void> => {
        // A call that settled or ran out of time while it waited in the queue writes nothing.
        if (settled) return;
        if (!(await guardAllows()) || settled) return;
        const stop = spec.beforeWrite?.();
        if (stop !== undefined) {
          observation.finish(stop);
          return;
        }
        if (Date.now() >= deadlineMs) {
          observation.finish(spec.onTimeout(true));
          return;
        }
        if (!subscriber.canAuthorizeInput()) {
          observation.finish(spec.onSubscribeError(new BrokerSubscribeError("replay_truncated", "observation changed before input")));
          return;
        }
        // Output can arrive while the write is still on the stack; it already
        // follows the input.
        observation.inputSent = true;
        if (!separateEnter) observation.inputSentAtMs = Date.now();
        try {
          this.writeNonViewerInput(sessionId, spec.submit && !separateEnter ? spec.input + ENTER_INPUT : spec.input);
        } catch {
          observation.inputSent = false;
          observation.inputSentAtMs = undefined;
          observation.finish(spec.onWriteError());
          return;
        }
        spec.onInputSent?.(observation);
        if (!separateEnter) {
          if (spec.submit) spec.onSubmitWritten?.();
          return;
        }
        // The text is delivered, so its Enter follows even if the call has settled
        // meanwhile, unless the write guard refuses it.
        await delay(SESSION_SUBMIT_SETTLE_MS);
        if (!(await guardAllows())) return;
        observation.inputSentAtMs = Date.now();
        try {
          this.writeNonViewerInput(sessionId, ENTER_INPUT);
        } catch {
          observation.inputSentAtMs = undefined;
          observation.finish(spec.onWriteError());
          return;
        }
        spec.onSubmitWritten?.();
      };
      if (!spec.separateEnter) {
        await write();
        return await settle();
      }
      // The timer keeps running while earlier writes to this Claude session finish.
      const queued = this.serializeClaudeWrite(sessionId, write);
      await Promise.race([queued, terminal]);
      // Once the text is written, the call returns only after its Enter.
      if (observation.inputSent) await queued;
      return await settle();
    } finally {
      clearTimeout(timer);
      subscriber.unsubscribe();
      lifecycleUnsubscribe?.();
    }
  }

  async sendKey(name: string, key: string): Promise<void> {
    const id = await this.resolveId(name);
    if (!id) return;
    const seq = KEY_MAP[key] ?? (key.length === 1 ? key : null);
    if (seq === null) throw new UnsupportedTerminalKeyError(key);
    this.writeNonViewerInput(id, seq);
  }

  sessionDir(name: string): string | undefined {
    const id = this.nameToId.get(name);
    if (!id) return undefined;
    return this.idToInfo.get(id)?.cwd;
  }

  async cleanupOrphans(): Promise<void> {
    // The broker is the sole owner of its sessions; there is no Wolfpack-side
    // process to leak. Refresh the local index from broker truth so any
    // sessions killed out-of-band drop out of the cache.
    try {
      await this.list();
    } catch (e: unknown) {
      log.debug("cleanupOrphans: list failed", { error: errMsg(e) });
    }
  }

  // ── PtyBackendMethods ──

  /**
   * Register an output callback for a session. Refcounted per UUID: the first
   * subscriber issues a broker `subscribe` RPC, the last unsubscribe issues a
   * matching `unsubscribe`. Returns null if the session isn't in the local
   * cache - caller is expected to have run `list()`/`createSession` first.
   *
   * `sinceSeq` is forwarded to the broker `subscribe` RPC so bytes between
   * the snapshot and live-stream attach are replayed from the ring buffer,
   * closing the snapshot→subscribe gap.
   */
  onSessionData(
    name: string,
    cb: (data: Uint8Array) => void,
    opts: {
      sinceSeq?: bigint;
      onSubscribeError: (err: unknown) => void;
    },
  ): SessionDataUnsubscribe | null {
    const id = this.nameToId.get(name);
    if (!id) return null;
    const subscriber = this.registerOutputSubscriber(
      id,
      name,
      (frame) => cb(frame.data),
      opts.onSubscribeError,
      { kind: "subscribe", sinceSeq: opts.sinceSeq },
    );
    const unsubscribe = subscriber.unsubscribe as SessionDataUnsubscribe;
    unsubscribe.ready = subscriber.ready.then((result) => result.ok);
    return unsubscribe;
  }

  writeToTerminal(name: string, data: Buffer | string): boolean {
    const id = this.nameToId.get(name);
    if (!id) return false;
    try {
      const bytes = toBytes(data);
      this.client.writeInput(id, bytes);
      this.viewerInput.noteViewerWrite(id, bytes);
      return true;
    } catch (e: unknown) {
      this.viewerInput.discardDraft(id);
      log.warn("writeToTerminal failed", { name, error: errMsg(e) });
      return false;
    }
  }

  /** Fetch a side-effect-free snapshot for non-streaming callers. */
  async getSessionPrefill(name: string, cols?: number, options?: SessionPrefillOptions): Promise<SessionPrefill> {
    const id = await this.resolveId(name);
    if (!id) throw new BrokerRpcError("unknown_session", `session not found: ${name}`);
    const snapshot = await this.fetchSnapshot(
      id,
      name,
      "getSessionPrefill",
      cols,
      options?.scrollbackLines,
    );
    const seq = typeof snapshot.seq === "number" ? BigInt(snapshot.seq) : undefined;
    const data = renderSnapshotToAnsi(snapshot);
    return { data: options?.maxBytes === undefined ? data : trimRenderedPrefill(data, options.maxBytes), seq };
  }

  async beginSessionAttach(
    name: string,
    cols?: number,
    options?: SessionPrefillOptions,
    onResolved?: (id: string) => void,
  ): Promise<SessionAttachLease> {
    const id = await this.resolveId(name);
    if (!id) throw new BrokerRpcError("unknown_session", `session not found: ${name}`);
    onResolved?.(id);
    const ref = this.reserveRef(id, undefined);
    ref.capture = "requested";
    let cut: AttachCut;
    try {
      const port = ref.port ?? await this.connectConflict(ref, name);
      cut = await this.fetchAttachCut(port, id, name, cols, options);
      if (cut.kind === "atomic") {
        ref.capture = cut.stream;
        ref.accepted = { ok: true, outputBoundarySeq: cut.outputBoundarySeq };
        ref.readiness.resolve(ref.accepted);
      } else {
        // No forwarder exists until legacy activation requests its own floor.
        this.forgetRef(id, ref);
        ref.connection?.close();
      }
    } catch (error) {
      this.forgetRef(id, ref);
      ref.connection?.close();
      throw error;
    }
    const { prefill } = cut;
    const seq = prefill.seq;
    let state: "pending" | "active" | "cancelled" = "pending";

    return {
      kind: cut.kind,
      prefill,
      activate: (cb, opts) => {
        if (state !== "pending") return null;
        state = "active";
        ref.capture = undefined;
        const subscriber = this.registerOutputSubscriber(
          id,
          name,
          frame => cb(frame.data, frame.seq),
          opts.onSubscribeError,
          cut.kind === "atomic"
            ? {
                kind: "adopt",
                ref, snapshotSeq: seq,
                outputBoundarySeq: cut.outputBoundarySeq,
                stream: cut.stream,
              }
            : { kind: "subscribe", sinceSeq: seq },
        );
        const unsubscribe = subscriber.unsubscribe as SessionDataUnsubscribe;
        unsubscribe.ready = subscriber.ready.then(result => result.ok);
        return unsubscribe;
      },
      cancel: async () => {
        if (state !== "pending") return;
        state = "cancelled";
        if (cut.kind === "atomic") {
          ref.capture = undefined;
          cut.stream.discard();
          if (!ref.subscribers.size && this.ownsRef(id, ref)) {
            this.forgetRef(id, ref);
            if (ref.connection) ref.connection.close();
            else await cut.stream.cancel();
          }
        }
      },
    };
  }

  terminalSessionId(name: string): string | undefined {
    const id = this.nameToId.get(name);
    return id && this.idToInfo.get(id)?.alive ? id : undefined;
  }

  isSessionAlive(name: string): boolean {
    return this.terminalSessionId(name) !== undefined;
  }

  /**
   * Register a lifecycle callback for a session. Currently only "exited" fires.
   * Returns null when the session is unknown to the local cache - caller must
   * have run `list()` / `createSession` first. Idempotent unsub.
   */
  onSessionLifecycle(name: string, cb: LifecycleSubscriber): (() => void) | null {
    const id = this.nameToId.get(name);
    if (!id) return null;
    return this.onSessionLifecycleById(id, cb);
  }

  onSessionLifecycleById(id: string, cb: LifecycleSubscriber, delivery?: "observed"): () => void {
    // One observed exit per exact incarnation, whether it was already parked,
    // arrives during capture, or is first learned through canonical delivery.
    let exited = false;
    const notify: LifecycleSubscriber = delivery === "observed" ? event => {
      if (event.kind === "exited") {
        if (exited) return;
        exited = true;
      }
      cb(event);
    } : cb;
    const off = delivery === "observed" ? this.client.observeExit?.(id, event => notify(lifecycleExit(event))) : undefined;
    let set = this.lifecycleSubs.get(id);
    if (!set) {
      set = new Set();
      this.lifecycleSubs.set(id, set);
    }
    set.add(notify);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      off?.();
      const s = this.lifecycleSubs.get(id);
      if (!s) return;
      s.delete(notify);
      if (s.size === 0) this.lifecycleSubs.delete(id);
    };
  }

  /**
   * Apply a broker event to local state. Wired by `BackendRouter` via
   * `BrokerClient.onEvent`. Unknown event names are ignored - additive
   * protocol changes must not crash the client (per docs/broker-protocol.md).
   */
  ingestEvent(event: EventBody): void {
    switch (event.event) {
      case "session_started": {
        // Read the broker payload directly: this event can arrive before
        // createSession has populated the local caches.
        const session = event.session;
        if (typeof session !== "object" || session === null) return;
        const { id, name, cwd } = session as Record<string, unknown>;
        if (typeof id !== "string" || typeof name !== "string" || typeof cwd !== "string") return;
        this.emitEvent({ kind: WOLFPACK_EVENT_KIND.SESSION_CREATED, sessionId: id, session: name, cwd });
        return;
      }
      case "session_exited": {
        const id = typeof event.session_id === "string" ? event.session_id : undefined;
        if (!id) return;
        this.closeTrialOf(id);
        const info = this.idToInfo.get(id);
        if (info) info.alive = false;
        const exit = lifecycleExit(event);
        this.publishSessionExited(id, info?.name, exit.exitCode, exit.signal);
        const subs = this.lifecycleSubs.get(id);
        if (subs) {
          // Snapshot so a callback that detaches itself doesn't mutate the
          // iterator we're walking.
          for (const cb of Array.from(subs)) {
            try {
              cb(exit);
            } catch (e: unknown) {
              log.debug("lifecycle callback threw", { id, error: errMsg(e) });
            }
          }
        }
        return;
      }
      case "session_resized": {
        // Cols/rows are not cached on BrokerSessionInfo today; nothing to
        // update locally. Kept as an explicit branch so future caching of
        // dims has a single hook.
        return;
      }
      case "snapshot_invalidated":
        return;
      case "program_status_changed":
        // Refresh runtime state now; the root record also rides on
        // list_sessions, so the observer's poll remains the fallback.
        if (typeof event.session_id === "string") {
          const root = parseBrokerProgramStatusRecord(event.program_status);
          this.publishProgramStatus(event.session_id, root);
          notifyProgramStatusChanged(event.session_id, root, this.sessionDeath);
        }
        return;
    }
  }

  private publishSessionExited(id: string, cachedName: string | undefined, exitCode: number | undefined, signal: number | undefined): void {
    try { this.childEvents.inbox.clear(id); }
    catch (error) { if (!(error instanceof ParentInboxError)) throw error; }
    const exit: PendingSessionExit = { name: cachedName, exitCode, signal };
    const kill = this.killRequests.get(id) ?? this.reconciledKills.get(id);
    this.reconciledKills.delete(id);
    if (kill && kill.inFlight > 0) {
      // A kill reply is still outstanding; its outcome decides the reason.
      kill.exit = exit;
      return;
    }
    this.killRequests.delete(id);
    this.emitSessionExited(id, exit, kill?.succeeded ?? false, kill?.name);
  }

  private settleKillRequest(id: string, kill: KillRequestState): void {
    if (kill.inFlight > 0 || this.killRequests.get(id) !== kill) return;
    if (kill.exit) {
      this.killRequests.delete(id);
      this.emitSessionExited(id, kill.exit, kill.succeeded, kill.name);
    } else if (!kill.succeeded) {
      // Nothing was killed; a later exit is natural.
      this.killRequests.delete(id);
    } else {
      kill.settledAt = ++this.killSequence;
    }
  }

  private emitSessionExited(id: string, exit: PendingSessionExit, killed: boolean, killName: string | undefined): void {
    const name = exit.name ?? killName;
    const reason = killed ? SESSION_EXIT_REASON.KILLED : SESSION_EXIT_REASON.EXIT;
    // The parent learns about the exit through its inbox and the event stream.
    this.childEvents.childSessionExited(id, {
      reason,
      ...(exit.exitCode !== undefined && { exitCode: exit.exitCode }),
      ...(exit.signal !== undefined && { signal: exit.signal }),
    }, this.emitEvent);
    // The cleanup cascade treats a lifecycle exit as death evidence.
    this.sessionDeath.noteSessionExit(id);
    this.emitEvent({
      kind: WOLFPACK_EVENT_KIND.SESSION_EXITED,
      sessionId: id,
      ...(name !== undefined && { session: name }),
      reason,
      ...(exit.exitCode !== undefined && { exitCode: exit.exitCode }),
      ...(exit.signal !== undefined && { signal: exit.signal }),
    });
  }

  /**
   * Fan out a `replay_truncated` lifecycle event to subscribers of the
   * given session id for diagnostics. Output consumers receive errors on
   * their own registrations, and only if their coverage was insufficient.
   */
  handleReplayTruncated(id: string, through?: bigint, releaseUnused?: () => void): void {
    const subs = Array.from(this.lifecycleSubs.get(id) ?? []);
    const ref = this.subscriberRefs.get(id);
    if (ref) {
      const name = this.idToInfo.get(id)?.name ?? id;
      this.failOutputSubscribers(id, name, new BrokerSubscribeError("replay_truncated", "output interval unavailable"), ref, through);
    }
    if (ref && !this.subscriberRefs.has(id)) releaseUnused?.();
    for (const cb of subs) {
      try {
        cb({ kind: "replay_truncated" });
      } catch (e: unknown) {
        log.debug("lifecycle replay_truncated callback threw", { id, error: errMsg(e) });
      }
    }
  }

  /** Wired to the broker client's onDisconnect; starts the grace window. */
  handleBrokerDisconnected(): void {
    // Unlike viewers, model authority cannot survive loss of the control connection.
    this.revokeRestrictedPlan();
    if (this.brokerUnavailableTimer) return;
    this.brokerUnavailableTimer = setTimeout(() => {
      this.brokerUnavailableTimer = null;
      this.notifyBrokerUnavailable();
    }, BROKER_UNAVAILABLE_GRACE_MS);
    this.brokerUnavailableTimer.unref?.();
  }

  /** Wired to the broker client's onConnect; a reconnect inside the grace window stays invisible. */
  handleBrokerConnected(): void {
    if (!this.brokerUnavailableTimer) return;
    clearTimeout(this.brokerUnavailableTimer);
    this.brokerUnavailableTimer = null;
  }

  private notifyBrokerUnavailable(): void {
    for (const [id, subs] of Array.from(this.lifecycleSubs)) {
      for (const cb of Array.from(subs)) {
        try {
          cb({ kind: "broker_unavailable" });
        } catch (e: unknown) {
          log.debug("lifecycle broker_unavailable callback threw", { id, error: errMsg(e) });
        }
      }
    }
  }

  handleResubscribeError(id: string, error: Error): void {
    const name = this.idToInfo.get(id)?.name ?? id;
    const ref = this.subscriberRefs.get(id);
    if (!ref) return;
    this.failOutputSubscribers(id, name, error, ref);
  }

  // ── Internals ──

  private ownsRef(id: string, ref: SubscriberRef): boolean {
    return this.subscriberRefs.get(id) === ref || this.conflictRefs.has(ref);
  }

  private forgetRef(id: string, ref: SubscriberRef): void {
    if (this.subscriberRefs.get(id) === ref) this.subscriberRefs.delete(id);
    this.conflictRefs.delete(ref);
  }

  private reserveRef(id: string, sinceSeq: bigint | undefined): SubscriberRef {
    const ref: SubscriberRef = {
      id, sinceSeq, subscribers: new Set(), readiness: Promise.withResolvers<SubscriptionReady>(),
      get provisional() { return this.capture === "requested" || this.capture?.pending === true; },
    };
    // A direct client caller may own the primary without a backend ref.
    // Never replace an unowned stream, including an unresolved subscribe.
    if (this.subscriberRefs.has(id) || this.client.isSubscribed(id) ||
      this.client.needsCleanOutputConnection?.(id, sinceSeq)) this.conflictRefs.add(ref);
    else {
      ref.port = bindBrokerOutput(this.client, id);
      this.subscriberRefs.set(id, ref);
    }
    return ref;
  }

  private async connectConflict(ref: SubscriberRef, name: string): Promise<BrokerOutputPort> {
    ref.connection = this.client.openOutputConnection(ref.id, error => this.failOutputSubscribers(ref.id, name, error, ref));
    return ref.port = await ref.connection.ready;
  }

  private compatibleRef(id: string, sinceSeq: bigint | undefined): SubscriberRef | undefined {
    const matches = (ref: SubscriberRef) => {
      // A reservation participates in cleanup immediately, not in sharing
      // until it actually owns a port or a transport negotiating one.
      if (ref.id !== id || ref.retiring || (!ref.port && !ref.connection)) return false;
      if (sinceSeq === undefined && ref.port && ref.port.liveAttempt() === undefined) return false;
      if (!ref.accepted) {
        return !ref.provisional && ref.sinceSeq === sinceSeq &&
          (sinceSeq === undefined || [...ref.subscribers].every(r => r.lastDeliveredSeq === sinceSeq));
      }
      const through = ref.port?.outputSequence();
      if (sinceSeq !== undefined) return through === sinceSeq || (ref.capture !== "requested" && !!ref.capture?.canReplayFrom(sinceSeq));
      // Joining a replay still behind the response cut risks a frame which
      // combines pre-join replay with live bytes. It cannot be split by seq.
      return ref.sinceSeq === undefined || (through !== undefined &&
        ref.accepted.outputBoundarySeq !== undefined && through >= ref.accepted.outputBoundarySeq);
    };
    const primary = this.subscriberRefs.get(id);
    if (primary && matches(primary)) return primary;
    for (const ref of this.conflictRefs) if (matches(ref)) return ref;
    return undefined;
  }

  private registerOutputSubscriber(
    id: string,
    name: string,
    cb: OutputSubscriber,
    onSubscribeError: (error: unknown) => void,
    start: SubscriptionStart = { kind: "subscribe", sinceSeq: undefined },
  ): SubscriberHandle {
    const sinceSeq = start.kind === "adopt" ? start.snapshotSeq : start.sinceSeq;
    const existingRef = start.kind === "adopt" ? start.ref : this.compatibleRef(id, sinceSeq);
    const outputBoundarySeq = start.kind === "adopt"
      ? start.outputBoundarySeq
      : existingRef
        ? existingRef.port?.outputSequence()
        : undefined;
    let established = start.kind === "adopt";
    let liveFloor = outputBoundarySeq;
    let resolveReady!: (result: SubscriptionReady) => void;
    const ready = new Promise<SubscriptionReady>((resolve) => {
      resolveReady = result => {
        if (result.ok) {
          established = true;
          // Shared readiness describes the original request, not a later live join.
          if (sinceSeq === undefined) liveFloor ??= result.outputBoundarySeq;
        }
        resolve(result);
      };
    });
    const registration: SubscriberRegistration = {
      unsubscribeData: undefined,
      cb,
      onSubscribeError,
      sinceSeq,
      lastDeliveredSeq: sinceSeq,
      get coveredThrough() {
        const floor = sinceSeq ?? liveFloor;
        const last = this.lastDeliveredSeq;
        return established && last !== undefined && (floor === undefined || last > floor) ? last : floor;
      },
      ready,
      resolveReady,
    };
    // Capture the selected attempt before readiness can yield. A caller
    // joining during handshake shares the identity of the first wire request.
    const joinedAttempt = existingRef?.port?.liveAttempt();
    const ref = existingRef ?? this.reserveRef(id, sinceSeq);
    ref.subscribers.add(registration);

    const attachOutput = (): void => {
      const receive: OutputSubscriber = frame => {
        if (registration.lastDeliveredSeq !== undefined && frame.seq <= registration.lastDeliveredSeq) return;
        registration.lastDeliveredSeq = frame.seq;
        registration.cb(frame);
      };
      if (start.kind === "adopt") registration.unsubscribeData = start.stream.adopt(receive);
      else if (sinceSeq !== undefined && ref.capture !== "requested" && ref.capture?.canReplayFrom(sinceSeq)) {
        registration.unsubscribeData = ref.capture.shareFrom(sinceSeq, receive);
      } else registration.unsubscribeData = ref.port!.subscribeOutput(receive, !!existingRef);
    };
    const activate = async (): Promise<void> => {
      try {
        if (!ref.port) await this.connectConflict(ref, name);
        if (!this.ownsRef(id, ref)) return;
        if (ref.subscribers.has(registration)) attachOutput();
        const pending = ref.port!.subscribe({ sinceSeq: registration.sinceSeq, cancelOnFailure: true });
        ref.initialAttempt = ref.port!.liveAttempt();
        const response = await pending;
        const currentSeq = (response.payload as Record<string, unknown> | undefined)?.current_seq;
        ref.accepted = {
          ok: true,
          // A delivered frame or replay floor does not identify the server's
          // live watermark when its response omits an exact current_seq.
          outputBoundarySeq: nonNegativeSafeSeq(currentSeq),
        };
        ref.readiness.resolve(ref.accepted);
        resolveReady(ref.accepted);
      } catch (error: unknown) {
        resolveReady({ ok: false, error });
        this.failOutputSubscribers(id, name, error, ref);
      }
    };

    if (start.kind === "adopt") {
      try {
        if (ref.failure) throw ref.failure.error;
        attachOutput();
        ref.accepted = { ok: true, outputBoundarySeq: start.outputBoundarySeq };
        resolveReady(ref.accepted);
      } catch (error) {
        // This lease lost its suffix before activation. Other consumers may
        // already own a fresh cut; do not fail their registrations.
        ref.subscribers.delete(registration);
        if (!ref.subscribers.size && this.ownsRef(id, ref)) {
          this.forgetRef(id, ref);
          if (ref.connection) ref.connection.close();
          else void start.stream.cancel().catch(err => log.debug("failed lease cleanup", { id, error: errMsg(err) }));
        }
        resolveReady({ ok: false, error });
        onSubscribeError(error);
      }
    } else if (!existingRef) {
      void activate();
    } else if (ref.port) {
      attachOutput();
      void ref.readiness.promise.then(resolveReady);
    } else {
      // No frames can be delivered until the dedicated socket is verified.
      void ref.connection!.ready.then(() => {
        if (this.ownsRef(id, ref) && ref.subscribers.has(registration)) attachOutput();
      }, () => {});
      void ref.readiness.promise.then(resolveReady);
    }

    let released = false;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    const unsubscribe = (() => {
      if (released) return;
      released = true;
      try { registration.unsubscribeData?.(); } catch { /* teardown must not throw */ }
      registration.resolveReady({ ok: false, error: new Error("output subscription cancelled") });
      if (!this.ownsRef(id, ref)) {
        resolveClosed();
        return;
      }
      ref.subscribers.delete(registration);
      if (ref.provisional || ref.subscribers.size !== 0) {
        resolveClosed();
        return;
      }
      this.releaseEmptyRef(ref).catch((error: unknown) => {
        log.debug("unsubscribe rpc failed", { name, id, error: errMsg(error) });
      }).finally(resolveClosed);
    }) as SessionDataUnsubscribe;
    unsubscribe.closed = closed;
    return { ready: registration.ready, outputBoundarySeq, unsubscribe, canAuthorizeInput: () => {
      const expected = joinedAttempt ?? ref.initialAttempt;
      return expected !== undefined && this.ownsRef(id, ref) && ref.subscribers.has(registration)
        && ref.port?.liveAttempt() === expected;
    } };
  }

  private async releaseEmptyRef(ref: SubscriberRef): Promise<void> {
    if (!ref.connection && !ref.accepted) {
      // A compatible caller can still join this not-yet-installed live cut.
      // Don't revoke it until the actual wire result is known.
      await ref.readiness.promise;
    }
    if (ref.retiring || !this.ownsRef(ref.id, ref) || ref.subscribers.size || ref.provisional) return;
    ref.retiring = true;
    try {
      if (ref.connection) ref.connection.close();
      else await ref.port!.unsubscribe();
    } finally { this.forgetRef(ref.id, ref); }
  }

  private failOutputSubscribers(
    id: string,
    name: string,
    error: unknown,
    expectedRef: SubscriberRef,
    through?: bigint,
  ): void {
    const ref = expectedRef;
    if (!this.ownsRef(id, ref)) return;
    const failed = [...ref.subscribers].filter(subscriber => through === undefined ||
      subscriber.coveredThrough === undefined || subscriber.coveredThrough < through);
    if (ref.provisional && (through === undefined || (ref.port?.outputSequence() ?? -1n) < through)) {
      ref.failure = { error };
      ref.capture = undefined;
    }
    if (!failed.length && !ref.failure && (ref.subscribers.size || ref.provisional)) return;
    for (const subscriber of failed) ref.subscribers.delete(subscriber);
    const notify = () => {
      for (const subscriber of failed) {
        try { subscriber.unsubscribeData?.(); } catch { /* ignore */ }
        subscriber.resolveReady({ ok: false, error });
        try { subscriber.onSubscribeError(error); } catch (callbackError: unknown) {
          log.debug("onSubscribeError callback threw", { name, id, error: errMsg(callbackError) });
        }
      }
    };
    log.warn("subscribe rpc failed; unwinding", { name, id, error: errMsg(error) });
    if (!ref.provisional && !ref.subscribers.size) {
      ref.readiness.resolve({ ok: false, error });
      this.forgetRef(id, ref);
      if (ref.connection) return ref.connection.close(notify);
    }
    notify();
  }

  /**
   * Prefer the broker-rendered ANSI cut when the caller has a byte budget;
   * otherwise (or for brokers without it) render the JSON snapshot here.
   */
  private async fetchAttachCut(
    port: BrokerOutputPort,
    id: string,
    name: string,
    targetCols: number | undefined,
    options: SessionPrefillOptions | undefined,
  ): Promise<AttachCut> {
    const scrollbackLines = options?.scrollbackLines ?? SNAPSHOT_SCROLLBACK_LINES;
    const maxBytes = options?.maxBytes;
    if (maxBytes !== undefined) {
      const ansiCut = await this.fetchAnsiAttachCut(port, id, name, targetCols, scrollbackLines, maxBytes);
      if (ansiCut) return ansiCut;
    }
    const cut = await this.fetchSnapshotAndSubscribe(port, id, name, targetCols, scrollbackLines);
    const seq = typeof cut.snapshot.seq === "number" ? BigInt(cut.snapshot.seq) : undefined;
    let data: Buffer;
    try {
      data = renderSnapshotToAnsi(cut.snapshot);
    } catch (error: unknown) {
      if (cut.kind === "atomic") {
        await cut.stream.cancel().catch((cleanupError: unknown) => {
          log.debug("failed atomic prefill render cleanup failed", {
            name,
            id,
            error: errMsg(cleanupError),
          });
        });
      }
      throw error;
    }
    if (maxBytes !== undefined) data = trimRenderedPrefill(data, maxBytes);
    const prefill = { data, seq };
    return cut.kind === "atomic"
      ? { kind: "atomic", prefill, outputBoundarySeq: cut.outputBoundarySeq, stream: cut.stream }
      : { kind: "legacy", prefill };
  }

  /** Atomic cut with broker-rendered prefill; undefined when the broker predates it. */
  private async fetchAnsiAttachCut(
    port: BrokerOutputPort,
    id: string,
    name: string,
    targetCols: number | undefined,
    scrollbackLines: number,
    maxBytes: number,
  ): Promise<AttachCut | undefined> {
    let subscription: BrokerSnapshotSubscription;
    try {
      subscription = await port.snapshotSubscribeAnsi({ scrollbackLines, targetCols, maxBytes });
    } catch (error: unknown) {
      if (error instanceof BrokerSubscribeError && ANSI_FALLBACK_CODES.has(error.code)) {
        // `unknown_method`: broker predates the method. `prefill_too_large`:
        // the visible screen alone exceeds the broker's prefill limit; the
        // JSON cut plus the relay's tail budget still attaches.
        log.debug("beginSessionAttach: no broker-rendered prefill; rendering JSON snapshot", { name, code: error.code });
        return undefined;
      }
      log.warn("beginSessionAttach: ANSI snapshot subscribe failed", { name, error: errMsg(error) });
      throw error;
    }
    const payload = unwrap(subscription.response);
    if (typeof payload.ansi_base64 !== "string") {
      await subscription.cancel().catch((error: unknown) => {
        log.debug("invalid ANSI snapshot cleanup failed", { name, id, error: errMsg(error) });
      });
      throw new BrokerRpcError("invalid_snapshot", "broker returned no ANSI prefill payload");
    }
    return {
      kind: "atomic",
      prefill: {
        data: Buffer.from(payload.ansi_base64, "base64"),
        seq: nonNegativeSafeSeq(payload.seq),
      },
      outputBoundarySeq: nonNegativeSafeSeq(payload.current_seq),
      stream: subscription,
    };
  }

  private async fetchSnapshotAndSubscribe(
    port: BrokerOutputPort,
    id: string,
    name: string,
    targetCols?: number,
    scrollbackLines: number = SNAPSHOT_SCROLLBACK_LINES,
  ): Promise<SnapshotCut> {
    let subscription: BrokerSnapshotSubscription;
    try {
      subscription = await port.snapshotSubscribe({ scrollbackLines, targetCols });
    } catch (error: unknown) {
      if (error instanceof BrokerSubscribeError && error.code === "unknown_method") {
        // Older protocol-v2 brokers lack this atomic RPC. Activation performs
        // the replay-safe subscribe from the snapshot sequence instead.
        log.warn("beginSessionAttach: broker lacks atomic snapshot subscribe; using legacy replay-safe attach", { name });
        return {
          kind: "legacy",
          snapshot: await this.fetchSnapshot(
            id,
            name,
            "beginSessionAttach",
            targetCols,
            scrollbackLines,
          ),
        };
      }
      log.warn("beginSessionAttach: atomic snapshot subscribe failed", { name, error: errMsg(error) });
      throw error;
    }
    const payload = unwrap(subscription.response);
    const snapshot = payload.snapshot;
    if (!snapshot || typeof snapshot !== "object") {
      await subscription.cancel().catch((error: unknown) => {
        log.debug("invalid atomic snapshot cleanup failed", { name, id, error: errMsg(error) });
      });
      throw new BrokerRpcError("invalid_snapshot", "broker returned no atomic snapshot payload");
    }
    return {
      kind: "atomic",
      snapshot: snapshot as SnapshotPayload,
      outputBoundarySeq: nonNegativeSafeSeq(payload.current_seq),
      stream: subscription,
    };
  }

  /** Issue a bounded `snapshot` RPC or reject with the typed broker failure. */
  private async fetchSnapshot(
    id: string,
    name: string,
    callsite: string,
    targetCols?: number,
    scrollbackLines: number = SNAPSHOT_SCROLLBACK_LINES,
  ): Promise<SnapshotPayload> {
    let resp: ControlResponse;
    const params: Record<string, unknown> = {
      session_id: id,
      scrollback_lines: scrollbackLines,
    };
    if (targetCols !== undefined && targetCols > 0) {
      params.target_cols = targetCols;
    }
    try {
      resp = await this.client.request("snapshot", params);
    } catch (error: unknown) {
      log.warn(`${callsite}: snapshot transport failed`, { name, error: errMsg(error) });
      throw error;
    }
    const payload = unwrap(resp);
    const snapshot = payload.snapshot;
    if (!snapshot || typeof snapshot !== "object") {
      throw new BrokerRpcError("invalid_snapshot", "broker returned no snapshot payload");
    }
    return snapshot as SnapshotPayload;
  }

  async seedContinuationSession(sessionId: string): Promise<ContinuationSessionSeed> {
    const session = await this.exactSessionInfo(sessionId);
    const programStatus = parseBrokerProgramStatusRecord(session.program_status);
    return { sessionId, name: session.name, projectPath: session.cwd, alive: session.alive,
      ...(envValue(session.env, RESTRICTED_PI_ENV) === "1" && { restricted: true as const }), ...(programStatus && { programStatus }) };
  }

  private async exactSessionInfo(sessionId: string, timeoutMs?: number): Promise<BrokerSessionInfo> {
    const payload = unwrap(await this.client.request(
      "session_info",
      { session_id: sessionId },
      timeoutMs === undefined ? undefined : { timeoutMs },
    ));
    const session = payload.session;
    if (
      !session
      || typeof session !== "object"
      || (session as BrokerSessionInfo).id !== sessionId
      || typeof (session as BrokerSessionInfo).name !== "string"
      || typeof (session as BrokerSessionInfo).alive !== "boolean"
    ) {
      throw new BrokerRpcError("invalid_session", "broker returned an invalid exact-ID session record");
    }
    return session as BrokerSessionInfo;
  }

  private async resolveId(name: string): Promise<string | undefined> {
    const cached = this.nameToId.get(name);
    if (cached) return cached;
    try {
      await this.list();
    } catch (e: unknown) {
      log.debug("resolveId: list refresh failed", { name, error: errMsg(e) });
    }
    return this.nameToId.get(name);
  }
}

/** Construct a BrokerBackend bound to its broker transport. */
export function createBrokerBackend(client: BrokerClientApi, emitEvent: typeof publishEvent = publishEvent, options: BrokerBackendOptions = {}): BrokerBackend {
  return new BrokerBackend(client, emitEvent, options);
}
