/**
 * Delivers child events to the parent agent (plan phase 2). The first
 * available path wins:
 * 1. a relay envelope from the server source to a parent endpoint that
 *    advertises `CHILD_EVENT_RELAY_PROTOCOL`;
 * 2. a typed note: one short tagged line typed into the parent terminal, only
 *    while the parent's program status is `idle` or `done`, no viewer typed in
 *    the last 60 s, and the setting allows it;
 * 3. otherwise the parent inbox only (phase 1 already appended the event).
 *
 * A queued event that the parent already received itself (the `agent wait`
 * reply) is dropped before the next note: the note would only repeat it.
 *
 * Runtime `done`, `blocked` (a runtime input request such as a permission
 * prompt) and an explicit `killed` exit are never typed: none is a task
 * outcome or task question, and a typed note starts a parent model turn.
 * Tracked work reports through task mail, and `blocked` still sends the human
 * a needs-input push. These events still go to the relay (whose consumer
 * archives them) and stay in the parent inbox.
 *
 * The typed note carries only enumerated fields and sanitized names. It never
 * types child-controlled text (`message`, `lastLines`), because a child must
 * not write instructions into its parent's prompt.
 */
import { AGENT_STATUS_AUTHORITY, AGENT_STATUS_FRESHNESS, AGENT_STATUS_STATE } from "../agent-status-contract.js";
import type { AgentStatusAuthority, AgentStatusFreshness, AgentStatusState } from "../agent-status-contract.js";
import { CHILD_EVENT, CHILD_EVENT_RELAY_PROTOCOL, CHILD_RUNTIME_SETTLED_TEXT, type ChildEventPayload } from "../child-event-contract.js";
import { PROGRAM_STATUS_KINDS, PROGRAM_STATUS_STATE, type ProgramStatusState } from "../program-status-contract.js";
import {
  SESSION_SEND_DELIVERY,
  SESSION_SEND_OUTCOME,
  type SessionSendObservationResult,
  type SessionSendWriteGuard,
} from "../session-send-contract.js";
import { createLogger, errMsg } from "../log.js";
import { HOST_ENVELOPE_ACCEPTANCE, type VolatileHostEnvelopeRequest, type VolatileHostEnvelopeResult } from "../task-relay/volatile-protocol.js";
import type { ChildEventDelivery } from "./child-events.js";

const log = createLogger("session-observation");

/** The flush result when the note text was written but its Enter was refused. */
const NOTE_RESULT_PARTIAL_WRITE_REFUSED = "partial_write_refused";

export const CHILD_EVENT_NOTE_LIMITS = {
  /** No note while a viewer typed into the parent this recently. */
  VIEWER_QUIET_MS: 60_000,
  /** At most one note per parent in this interval; later events coalesce. */
  MIN_INTERVAL_MS: 15_000,
  /** Events listed in one note; the rest are counted as "+k more". */
  ITEMS: 8,
  /** Events held per parent; the oldest are dropped (and counted) beyond this. */
  PENDING: 50,
  /** Queued events older than this are dropped: the parent never became idle. */
  PENDING_TTL_MS: 30 * 60_000,
  /** Sends that wrote nothing before the queued events are dropped. */
  ATTEMPTS: 3,
  /** With ITEMS this bounds a note to ~600 characters. */
  NAME_CHARS: 40,
} as const;

/** The relay envelope id is derived from the stable event id, so a resend deduplicates. */
const ENVELOPE_ID_PREFIX = "wolfpack.child_event:";
const NOTE_PREFIX = "[wolfpack] child events:";
const NOTE_SUFFIX = "(details: wolfpack agent inbox --json)";
const NOTE_STATES: ReadonlySet<AgentStatusState> = new Set([AGENT_STATUS_STATE.IDLE, AGENT_STATUS_STATE.DONE]);
/** The same states, judged at each write from the root program status (never `blocked`). */
const NOTE_PROGRAM_STATES: ReadonlySet<ProgramStatusState> = new Set([PROGRAM_STATUS_STATE.IDLE, PROGRAM_STATUS_STATE.DONE]);

export interface ParentObservation {
  readonly sessionId: string;
  readonly name: string;
  readonly alive: boolean;
  readonly runtimeState: {
    readonly state: AgentStatusState;
    readonly authority: AgentStatusAuthority;
    readonly freshness: AgentStatusFreshness;
    readonly stale: boolean;
  };
}

export interface ContinuationPointer {
  readonly autonomous?: true;
  readonly recordId: string; readonly revision: number; readonly key: string; readonly nodeId: string;
  readonly reason: "outcome_ready" | "open_attempt" | "child_ended" | "item_overdue" | "approved_step" | "dead_end";
}
export interface ContinuationProvider {
  take(parentSessionId: string, now: number): Promise<readonly ContinuationPointer[]>;
  commit(parentSessionId: string, keys: readonly ContinuationPointer[], result: SessionSendObservationResult | undefined): Promise<void>;
  allows?(parentSessionId: string, keys: readonly ContinuationPointer[]): Promise<boolean>;
}
export type ChildEventFlushResult = { kind: "sent" | "busy" | "nothing_due" } | { kind: "rate_limited"; untilMs: number } | { kind: "refused"; reason: string };

export interface ChildEventDeliveryDeps {
  hostEnvelope(input: VolatileHostEnvelopeRequest): Promise<VolatileHostEnvelopeResult>;
  /**
   * Types `text` and Enter into the session through the observed, serialized
   * send path, checking `writeGuard` right before each write.
   */
  send(sessionId: string, sessionName: string, text: string, writeGuard: SessionSendWriteGuard): Promise<SessionSendObservationResult>;
  typedNotesEnabled(): boolean;
  lastViewerInputAt(sessionId: string): number | undefined;
  /** The parent already received this event (`agent wait`); a note must not repeat it. */
  childEventConsumed(payload: ChildEventPayload): boolean;
  now(): number;
  resolveParent?(sessionId: string): ParentObservation | undefined;
  continuation?: ContinuationProvider;
  onSlotFree?(sessionId: string): void;
  quietUntil?: number;
}

interface QueuedEvent {
  readonly payload: ChildEventPayload;
  readonly queuedAt: number;
}

interface PendingNotes {
  /** Events waiting for the next note; at most `PENDING`. */
  items: QueuedEvent[];
  /** Waiting events dropped by the `PENDING` bound, counted in the next note. */
  dropped: number;
  attempts: number;

}

export interface ChildEventDeliveryService {
  /** Relay first; otherwise queue a typed note (when the setting allows it). */
  deliver(delivery: ChildEventDelivery): Promise<void>;
  /** Called for each observed session; flushes queued notes when every guard passes. */
  observeParent(parent: ParentObservation): void;
  /** True while some parent has queued notes; keeps the observer running. */
  hasPending(): boolean;
  flush(parentSessionId: string): Promise<ChildEventFlushResult>;
  dispose(): void;
}

function sanitizedName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, CHILD_EVENT_NOTE_LIMITS.NAME_CHARS);
  return cleaned || "child";
}

/** Runtime settlement, runtime input requests and explicit teardown: inbox and relay only, never a typed note. */
function isPassiveForNotes(payload: ChildEventPayload): boolean {
  return payload.event === CHILD_EVENT.DONE || payload.event === CHILD_EVENT.BLOCKED || (payload.event === CHILD_EVENT.EXITED && payload.reason === "killed");
}

/** Enumerated fields only: the event, the input kind and exit details. */
function noteItem(payload: ChildEventPayload): string {
  const name = sanitizedName(payload.childName);
  switch (payload.event) {
    case CHILD_EVENT.BLOCKED: {
      const kind = payload.inputKind && PROGRAM_STATUS_KINDS.includes(payload.inputKind) ? ` (${payload.inputKind})` : "";
      return `${name} blocked${kind}`;
    }
    case CHILD_EVENT.EXITED: {
      const verb = payload.reason === "killed" ? "killed" : "exited";
      const detail = Number.isInteger(payload.exitCode) ? ` (exit code ${payload.exitCode})`
        : Number.isInteger(payload.signal) ? ` (signal ${payload.signal})` : "";
      return `${name} ${verb}${detail}`;
    }
    case CHILD_EVENT.ERROR:
      return `${name} error`;
    case CHILD_EVENT.DONE:
      return `${name} ${CHILD_RUNTIME_SETTLED_TEXT}`;
    case CHILD_EVENT.MESSAGE:
      return `${name} message`;
  }
}

export function childEventNoteText(payloads: readonly ChildEventPayload[], dropped = 0): string {
  const listed = payloads.slice(0, CHILD_EVENT_NOTE_LIMITS.ITEMS).map(noteItem);
  const more = payloads.length - listed.length + dropped;
  return `${NOTE_PREFIX} ${listed.join("; ")}${more > 0 ? `; +${more} more` : ""} ${NOTE_SUFFIX}`;
}

export function continuationNoteText(pointers: readonly ContinuationPointer[]): string {
  const displayed = pointers.slice(0, 2).map(pointer => `${pointer.recordId}@${pointer.revision} ${pointer.nodeId} ${pointer.reason}`).join("; ");
  const more = pointers.length > 2 ? `; +${pointers.length - 2} more` : "";
  const prefix = `[wolfpack] continuation ${displayed}${more}. (automated, not user input) wolfpack continuation show --owner --json.`;
  if (pointers.some(pointer => pointer.autonomous)) {
    return `${prefix} Autonomous Plans only: reuse wolfpack-autonomy or run \`wolfpack autonomy\` if missing. Verify digests; approved work only.`;
  }
  return `${prefix} Verify digests; run approved steps. Reassess the objective; add authorized follow-ups. Withdraw obsolete pending steps. Complete finished records. Do not escalate to block.`;
}

export function createChildEventDelivery(deps: ChildEventDeliveryDeps): ChildEventDeliveryService {
  const pending = new Map<string, PendingNotes>();
  /** Kept apart from the queue: an emptied queue must not reset the rate limit. */
  const lastNoteAt = new Map<string, number>();
  const slots = new Map<string, { inFlight: boolean; notify: boolean; timer?: ReturnType<typeof setTimeout> }>();
  const observations = new Map<string, ParentObservation>();
  let disposed = false;
  const slotFor = (id: string) => {
    let slot = slots.get(id);
    if (!slot) { slot = { inFlight: false, notify: false }; slots.set(id, slot); }
    return slot;
  };
  const signalSlotFree = (id: string) => {
    const slot = slotFor(id);
    if (!slot.notify || disposed) return;
    if (!deps.onSlotFree) { slot.notify = false; return; }
    const until = (lastNoteAt.get(id) ?? -Infinity) + CHILD_EVENT_NOTE_LIMITS.MIN_INTERVAL_MS;
    if (until > deps.now()) {
      if (!slot.timer) {
        slot.timer = setTimeout(() => { slot.timer = undefined; signalSlotFree(id); }, Math.min(until - deps.now(), CHILD_EVENT_NOTE_LIMITS.MIN_INTERVAL_MS));
        slot.timer.unref();
      }
      return;
    }
    slot.notify = false;
    deps.onSlotFree?.(id);
  };

  const prune = (now: number) => {
    for (const [sessionId, at] of lastNoteAt) {
      if (now - at >= CHILD_EVENT_NOTE_LIMITS.MIN_INTERVAL_MS) lastNoteAt.delete(sessionId);
    }
    for (const [sessionId, slot] of slots) {
      if (!slot.inFlight && !slot.notify && !slot.timer && !lastNoteAt.has(sessionId) && !pending.has(sessionId)) {
        slots.delete(sessionId);
      }
    }
    for (const [sessionId, entry] of pending) {
      if (slots.get(sessionId)?.inFlight) continue;
      entry.items = entry.items.filter(item =>
        now - item.queuedAt <= CHILD_EVENT_NOTE_LIMITS.PENDING_TTL_MS && !deps.childEventConsumed(item.payload));
      if (entry.items.length === 0) pending.delete(sessionId);
    }
  };

  /** Drops the oldest waiting events beyond the bound and counts them. */
  const bound = (entry: PendingNotes) => {
    const excess = entry.items.length - CHILD_EVENT_NOTE_LIMITS.PENDING;
    if (excess <= 0) return;
    entry.items.splice(0, excess);
    entry.dropped += excess;
  };

  const enqueue = (payload: ChildEventPayload) => {
    const sessionId = payload.parentSessionId;
    const entry = pending.get(sessionId) ?? { items: [], dropped: 0, attempts: 0 };
    entry.items.push({ payload, queuedAt: deps.now() });
    bound(entry);
    pending.set(sessionId, entry);
  };

  const viewerQuiet = (sessionId: string, now: number): boolean => {
    const viewerInputAt = deps.lastViewerInputAt(sessionId);
    return now >= (deps.quietUntil ?? 0) && (viewerInputAt === undefined || now - viewerInputAt >= CHILD_EVENT_NOTE_LIMITS.VIEWER_QUIET_MS);
  };

  /**
   * The observation guards, checked again at each write (review A2-1): the
   * parent can start working, block or get viewer input after it was observed.
   * The backend refuses a dead parent itself.
   *
   * The first check precedes the note text; every later check of the same send
   * follows written text. Only the first check also refuses a batch that the
   * parent received meanwhile (an `agent wait` reply during the send): nothing
   * is written yet, so the batch goes back to the queue and the next prune
   * drops the received events. A later refusal would leave the written text
   * unsent in the parent input, so after the text only the status guards apply.
   */
  const writeGuard = (sessionId: string, batch: readonly QueuedEvent[]): SessionSendWriteGuard => {
    let beforeText = true;
    return rootStatus => {
      const batchFresh = !beforeText || !batch.some(item => deps.childEventConsumed(item.payload));
      beforeText = false;
      return batchFresh && rootStatus !== undefined && NOTE_PROGRAM_STATES.has(rootStatus.state)
        && deps.typedNotesEnabled() && viewerQuiet(sessionId, deps.now());
    };
  };

  const sendBatch = async (parent: ParentObservation, entry: PendingNotes, pointers: readonly ContinuationPointer[]) => {
    // Take the batch out of the queue: events that arrive during the send wait
    // for the next note, and the bound applies only to them.
    const batch = entry.items;
    const batchDropped = entry.dropped;
    entry.items = [];
    entry.dropped = 0;
    const keepBatch = () => {
      entry.items = [...batch, ...entry.items];
      entry.dropped += batchDropped;
      bound(entry);
    };
    const continuationText = pointers.length ? continuationNoteText(pointers) : "";
    const childText = batch.length ? childEventNoteText(batch.map(item => item.payload), batchDropped) : "";
    const text = [childText, continuationText].filter(Boolean).join(" ");
    lastNoteAt.set(parent.sessionId, deps.now());
    let result: SessionSendObservationResult | undefined;
    try {
      const guard = writeGuard(parent.sessionId, batch);
      const guarded: SessionSendWriteGuard = pointers.length && deps.continuation?.allows
        ? async root => await deps.continuation!.allows!(parent.sessionId, pointers) && guard(root)
        : guard;
      result = await deps.send(parent.sessionId, parent.name, text, guarded);
    } catch (error) {
      // A thrown guard can follow a paste. Only an explicit backend no-write
      // observation permits restoration; unknown exceptions retain the attempt.
      log.warn("typed child-event note failed; not retyped", { parent: parent.name, error: errMsg(error) });
    }
    try {
      if (result?.writeRefused && result.delivery === SESSION_SEND_DELIVERY.NOT_DELIVERED) {
        // The parent stopped waiting before anything was written: keep the note
        // for a later observation without using an attempt.
        keepBatch();
        return;
      }
      if (result?.writeRefused) {
        // The note text was written but the guard refused the Enter (review A4-2):
        // the text may remain unsent in the parent input. Retyping could submit
        // it twice, so the events stay available only through the inbox.
        log.warn("typed child-event note text written but its Enter was refused; events stay in the inbox", {
          result: NOTE_RESULT_PARTIAL_WRITE_REFUSED,
          parent: parent.name,
          parentSessionId: parent.sessionId,
          eventIds: batch.map(item => item.payload.eventId),
        });
      } else if (result?.reason !== undefined) {
        // Nothing was written: keep the events for a bounded number of attempts.
        entry.attempts += 1;
        if (entry.attempts < CHILD_EVENT_NOTE_LIMITS.ATTEMPTS) {
          keepBatch();
          return;
        }
        log.warn("typed child-event note dropped after repeated failures", { parent: parent.name, reason: result.reason, events: batch.length });
      } else if (result && result.outcome !== SESSION_SEND_OUTCOME.SUBMITTED) {
        // Something may sit in the parent input: never type the same events again.
        log.warn("typed child-event note not verified as submitted; not retyped", { parent: parent.name, outcome: result.outcome });
      }
      entry.attempts = 0;
      if (entry.items.length === 0 && pending.get(parent.sessionId) === entry) pending.delete(parent.sessionId);
    } finally {
      // Child-event reconciliation must survive a fenced continuation ledger.
      if (pointers.length) await deps.continuation?.commit(parent.sessionId, pointers, result);
    }
  };

  const flush = async (sessionId: string, observed?: ParentObservation): Promise<ChildEventFlushResult> => {
    if (disposed) return { kind: "refused", reason: "disposed" };
    prune(deps.now());
    const slot = slotFor(sessionId);
    if (slot.inFlight) { slot.notify = true; return { kind: "busy" }; }
    const parent = observed ?? (deps.resolveParent ? deps.resolveParent(sessionId) : observations.get(sessionId));
    const now = deps.now();
    if (!parent?.alive || !deps.typedNotesEnabled()) return { kind: "refused", reason: "not_writable" };
    const { runtimeState } = parent;
    if (runtimeState.authority !== AGENT_STATUS_AUTHORITY.PROGRAM || !NOTE_STATES.has(runtimeState.state)
      || runtimeState.stale || runtimeState.freshness !== AGENT_STATUS_FRESHNESS.FRESH || !viewerQuiet(sessionId, now)) return { kind: "refused", reason: "not_writable" };
    const last = lastNoteAt.get(sessionId);
    if (last !== undefined) {
      slot.notify = true; signalSlotFree(sessionId);
      return { kind: "rate_limited", untilMs: last + CHILD_EVENT_NOTE_LIMITS.MIN_INTERVAL_MS };
    }
    slot.inFlight = true;
    try {
      const pointers = await deps.continuation?.take(sessionId, now) ?? [];
      const entry = pending.get(sessionId) ?? { items: [], dropped: 0, attempts: 0 };
      if (!entry.items.length && !pointers.length) return { kind: "nothing_due" };
      await sendBatch(parent, entry, pointers);
      return { kind: "sent" };
    } finally { slot.inFlight = false; signalSlotFree(sessionId); }
  };

  return {
    async deliver({ childEvent }) {
      if (deps.childEventConsumed(childEvent)) return;
      const relayed = await deps.hostEnvelope({
        targetSession: childEvent.parentSessionId,
        requiredProtocol: CHILD_EVENT_RELAY_PROTOCOL,
        envelopeId: `${ENVELOPE_ID_PREFIX}${childEvent.eventId}`,
        payload: childEvent,
        // A pure function of the event: a resend of the same event deduplicates
        // instead of conflicting. A late send expires and falls back to a note.
        createdAt: childEvent.observedAt,
      }).catch((error: unknown): VolatileHostEnvelopeResult => {
        // Unknown how far the call got, so the envelope may have been accepted.
        log.warn("child-event relay send failed", { error: errMsg(error) });
        return { kind: "failed", code: "RELAY_UNAVAILABLE", acceptance: HOST_ENVELOPE_ACCEPTANCE.UNCERTAIN };
      });
      if (relayed.kind === "accepted") return;
      if (relayed.kind === "failed") {
        // A typed note is a fallback only for an envelope that is definitely not
        // in the parent inbox; otherwise the parent could get the event twice.
        if (relayed.acceptance === HOST_ENVELOPE_ACCEPTANCE.UNCERTAIN) {
          log.warn("child-event relay acceptance uncertain; no typed note", { code: relayed.code });
          return;
        }
        log.warn("child-event relay send failed; using typed note", { code: relayed.code });
      }
      if (deps.typedNotesEnabled() && !isPassiveForNotes(childEvent)) enqueue(childEvent);
    },

    observeParent(parent) {
      if (!pending.has(parent.sessionId) && !deps.continuation) return;
      observations.set(parent.sessionId, parent);
      if (!parent.alive || !deps.typedNotesEnabled()) { pending.delete(parent.sessionId); observations.delete(parent.sessionId); return; }
      if (!pending.has(parent.sessionId) && !deps.continuation) return;
      void flush(parent.sessionId, parent).catch(error => log.warn("typed note flush failed", { error: errMsg(error) }));
    },

    hasPending() {
      prune(deps.now());
      return pending.size > 0;
    },
    flush,
    dispose() { disposed = true; for (const slot of slots.values()) if (slot.timer) clearTimeout(slot.timer); slots.clear(); observations.clear(); },
  };
}

export function createChildEventDeliveryOwner(onChildEvent: import("./child-events.js").ChildEvents["onChildEvent"]) {
  let installed: ChildEventDeliveryService | undefined;
  const stops = new Set<() => void>();

  /** The server starts one service; the observer consults it. Returns the stop function. */
  function startChildEventDelivery(deps: ChildEventDeliveryDeps): () => void {
    const service = createChildEventDelivery(deps);
    installed = service;
    const unsubscribe = onChildEvent(delivery => {
      void service.deliver(delivery).catch((error: unknown) => {
        log.warn("child-event delivery failed", { error: errMsg(error) });
      });
    });
    const stop = () => {
      unsubscribe();
      service.dispose();
      stops.delete(stop);
      if (installed === service) installed = undefined;
    };
    stops.add(stop);
    return stop;
  }

  function observeChildEventParent(parent: ParentObservation): void {
    installed?.observeParent(parent);
  }

  function hasPendingChildEventNotes(): boolean {
    return installed?.hasPending() ?? false;
  }

  return { startChildEventDelivery, observeChildEventParent, hasPendingChildEventNotes,
    flush(parentSessionId: string) { return installed?.flush(parentSessionId) ?? Promise.resolve<ChildEventFlushResult>({ kind: "refused", reason: "not_started" }); },
    dispose() { for (const stop of stops) stop(); },
  };
}
