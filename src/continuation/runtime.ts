import { AGENT_STATUS_AUTHORITY, AGENT_STATUS_FRESHNESS } from "../agent-status-contract.js";
import { createLogger, errMsg } from "../log.js";
import { programStatusAgentState, type ProgramStatusRecord } from "../program-status-contract.js";
import { SESSION_SEND_DELIVERY, type SessionSendObservationResult } from "../session-send-contract.js";
import type { SessionListFact } from "../server/backend-contract.js";
import type { ChildEventFlushResult, ContinuationPointer, ContinuationProvider, ParentObservation } from "../server/child-event-delivery.js";
import { nextSessionFactMark, onProgramStatusChanged, onSessionTable, type ContinuationSessionSeed } from "../server/program-status-signal.js";
import type { createSessionDeath } from "../server/session-death.js";
import { ContinuationError, fitResolvedHistory, resumeFromViewer, supersedeNoProgress, wakeNodeId, type Continuation, type WakeKey } from "./domain.js";
import { CONTINUATION_LIMITS, continuationDue, evaluateContinuation, wakeAttempt, wakeStillCurrent, nextFutureWakeAt, type Evaluation, type EvaluationFacts, type OwnerFact } from "./evaluator.js";
import type { ContinuationSession } from "./gateway.js";
import { ContinuationStore } from "./store.js";

import { nextNotificationAt, notifyDecisions, type ContinuationPush } from "./notifications.js";

const log = createLogger("continuation");
interface Preparation { previous?: WakeKey; attempt: WakeKey }
function preparationKey(pointer: ContinuationPointer): string {
  return `${pointer.recordId}/${pointer.key}/${pointer.revision}`;
}
interface RecordIndex { record: Continuation; references: Map<string, number>; compared: Set<string> }
interface CachedStatus { root?: ProgramStatusRecord; stamp: number; eventMark: number; clearMark: number; name?: string }
export interface ContinuationRuntimeOptions {
  store: ContinuationStore; sessions: Map<string, ContinuationSession>; sessionDeath: ReturnType<typeof createSessionDeath>;
  seed(id: string): Promise<ContinuationSessionSeed | undefined>;
  typedNotes(): boolean; lastViewerInputAt(id: string): number | undefined;
  onViewerSubmission?(listener: (sessionId: string, startedAt: number) => void): () => void;
  flush(id: string): Promise<ChildEventFlushResult>; now?(): number; push?: ContinuationPush;
}
/** Event-driven owner of the wake ledger. No evaluation path can call the broker. */
export class ContinuationRuntime implements ContinuationProvider {
  readonly dead = new Set<string>();
  private readonly records = new Map<string, RecordIndex>();
  private readonly statuses = new Map<string, CachedStatus>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  private readonly deadlines = new Map<string, number>();
  private readonly startupPending = new Set<string>();
  private readonly recoveryAttempts = new Map<string, number>();
  private readonly prepared = new Map<string, Preparation>();
  private readonly seeds = new Set<Promise<void>>();
  private readonly notifying = new Set<string>();
  private events = Promise.resolve();
  private readonly stops: (() => void)[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private armedAt?: number;
  private disposed = false;
  private readonly bootAt: number;
  private initialized = false;
  private clockOffset = 0;
  private readonly counters = { evaluations: 0, seedRequests: 0, timerFires: 0 };
  readonly testHooks?: {
    advance(ms: number): Promise<void>;
    snapshot(): { evaluations: number; seedRequests: number; timerFires: number; timerAt?: number };
  };
  constructor(readonly options: ContinuationRuntimeOptions) {
    this.bootAt = this.now();
    if (process.env.WOLFPACK_TEST === "1") this.testHooks = {
      advance: async ms => {
        if (!Number.isFinite(ms) || ms < 0) throw new Error("invalid test clock advance");
        this.clockOffset += ms;
        if (this.armedAt !== undefined && this.armedAt <= this.now()) { if (this.timer) clearTimeout(this.timer); this.fireTimer(); }
        await this.idle();
      },
      snapshot: () => ({ ...this.counters, ...(this.armedAt !== undefined && { timerAt: this.armedAt }) }),
    };
    if (options.onViewerSubmission) this.stops.push(options.onViewerSubmission((owner, startedAt) => {
      const target = options.store.viewerResumeTarget(owner);
      if (!target || this.startupPending.has(target.id)) return;
      const submittedAt = this.now();
      this.enqueue(async () => {
        const changed = await options.store.transact(target.id, record => {
          if (this.disposed || this.dead.has(owner) || record.revision !== target.revision
            || options.store.viewerResumeTarget(owner)?.id !== target.id) return false;
          // Another due step or item is an equally plausible target.
          const facts = this.facts(record);
          if (!facts.owner.rootPresent || continuationDue(record, facts).length) return false;
          return resumeFromViewer(record, startedAt, new Date(submittedAt).toISOString());
        });
        if (changed) this.evaluate(target.id);
      });
    }));
    this.stops.push(options.store.onUncertain((id, error) => {
      log.warn("continuation write uncertain; recovery scheduled", { id, error: errMsg(error) });
      this.recoverLater(id);
    }), onProgramStatusChanged((id, root, source, mark) => {
      if (source !== options.sessionDeath) return;
      this.enqueue(() => { if (this.applyStatus(id, root, mark, true)) this.evaluateOwner(id); });
    }), onSessionTable((facts, mark, source) => {
      if (source === options.sessionDeath) this.enqueue(() => this.table(facts, mark));
    }), options.sessionDeath.onSessionDeath(id => this.enqueue(() => this.markDead(id))));
  }
  now(): number { return (this.options.now ?? Date.now)() + this.clockOffset; }
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    const listed = await this.options.store.list();
    for (const id of listed.uncertain) { this.startupPending.add(id); this.recoverLater(id); }
    for (const { id } of listed.records) this.startupPending.add(id);
    for (const { id } of listed.records) await this.restoreRecord(id);
    this.arm();
  }
  private async restoreRecord(id: string): Promise<void> {
    try {
      const record = await this.options.store.transact(id, r => {
        if (r.state !== "complete" && r.state !== "abandoned") {
          r.wake.owner.status = "unknown"; delete r.wake.owner.settledSince; r.wake.accountedAtMs = this.now();
          // A crash consumed an attempt, not a live delivery verdict. The next
          // settle episode may spend the remaining budget without retyping a
          // recorded pasted_not_submitted or unverified outcome.
          for (const key of Object.values(r.wake.keys)) if (key.phase === "attempting") key.phase = "interrupted";
        }
        if (supersedeNoProgress(r, new Date(this.now()).toISOString())) fitResolvedHistory(r);
        return r;
      });
      this.index(record, 0);
      this.deadlines.delete(id);
      this.recoveryAttempts.delete(id);
      const notification = this.options.push ? nextNotificationAt(record) : undefined;
      // Restore the deadline even if it fell between boot and successful recovery.
      const next = nextFutureWakeAt(record, { now: this.bootAt, dead: this.dead });
      const deadline = Math.min(notification ?? Infinity, next ?? Infinity);
      if (Number.isFinite(deadline)) this.deadlines.set(id, deadline);
      this.startupPending.delete(id);
      // Recovery is not an owner observation. Only evaluate now for a signal
      // that arrived while this record was unavailable.
      if (this.dirty.has(id) || this.statuses.has(record.owner.sessionId) || this.dead.has(record.owner.sessionId)
        || record.items.some(i => i.childSessionId && this.dead.has(i.childSessionId))) this.evaluate(id);
    } catch (error) {
      if (error instanceof ContinuationError && error.code === "CONTINUATION_UNCERTAIN") this.recoverLater(id);
      else throw error;
    }
  }
  private enqueue(operation: () => void | Promise<void>): void {
    this.events = this.events.then(async () => { if (!this.disposed) await operation(); }).catch(error => log.warn("continuation signal failed", { error: errMsg(error) }));
  }
  private index(record: Continuation, mark: number): void {
    if (record.autonomy && record.terminalAt) {
      this.records.delete(record.id);
      return;
    }
    const previous = this.records.get(record.id);
    const refs = [record.owner.sessionId, ...record.items.flatMap(i => i.childSessionId ? [i.childSessionId] : [])];
    this.records.set(record.id, { record, references: new Map(refs.map(id => [id, previous?.references.get(id) ?? mark])), compared: previous?.compared ?? new Set() });
  }
  private applyStatus(id: string, root: ProgramStatusRecord | undefined, mark: number, event: boolean, name?: string): boolean {
    if (this.dead.has(id)) return false;
    const cached = this.statuses.get(id);
    if (cached && event) cached.eventMark = mark;
    if (cached && name !== undefined) cached.name = name;
    // A clear has no program timestamp. Its event mark fences every read that
    // began before it, including positive responses with a newer timestamp.
    if (!event && root && cached && mark < cached.clearMark) return false;
    if (root && cached && root.updatedAtMs <= cached.stamp) return false;
    if (!event && !root && cached && cached.eventMark > mark) return false;
    this.statuses.set(id, { ...(root && { root }), stamp: root?.updatedAtMs ?? cached?.stamp ?? 0,
      eventMark: event ? mark : cached?.eventMark ?? 0, clearMark: event && !root ? mark : cached?.clearMark ?? 0, name: name ?? cached?.name });
    return !!root || !!cached?.root || !cached;
  }
  /** Once restricted, always: a later read without the mark must not lift it. */
  private noteSession(session: ContinuationSession): void {
    const restricted = session.restricted || this.restricted(session.sessionId);
    this.options.sessions.set(session.sessionId, { ...session, ...(restricted && { restricted: true as const }) });
  }
  private restricted(id: string): boolean { return this.options.sessions.get(id)?.restricted === true; }
  private table(facts: readonly SessionListFact[], mark: number): void {
    const alive = new Set<string>();
    for (const fact of facts) {
      const id = fact.identity?.wolfpackSessionId;
      if (!id) continue;
      if (fact.alive) alive.add(id);
      if (!this.dead.has(id)) this.noteSession({ sessionId: id, projectPath: fact.identity!.projectPath, alive: fact.alive, ...(fact.identity!.restricted && { restricted: true as const }) });
      if (this.applyStatus(id, fact.programStatus, mark, false, fact.name)) this.evaluateOwner(id);
    }
    for (const indexed of this.records.values()) {
      let compared = false;
      for (const [id, added] of indexed.references) {
        if (indexed.compared.has(id) || added > mark) continue;
        indexed.compared.add(id); compared = true;
        if (!alive.has(id)) this.markDead(id);
      }
      if (compared) this.evaluate(indexed.record.id);
    }
  }
  private markDead(id: string): void {
    if (this.dead.has(id)) return;
    this.dead.add(id);
    const session = this.options.sessions.get(id);
    if (session) session.alive = false;
    for (const indexed of this.records.values()) if (indexed.references.has(id)) this.evaluate(indexed.record.id);
  }
  private ownerFact(id: string): OwnerFact {
    const cached = this.statuses.get(id), root = cached?.root;
    // Never settled, so nothing is ever ready for it; due work becomes a decision for the human.
    if (this.restricted(id)) return { alive: !this.dead.has(id), rootPresent: false, updatedAtMs: cached?.stamp ?? 0, status: "other" };
    return { alive: !this.dead.has(id), rootPresent: !!root, updatedAtMs: cached?.stamp ?? 0,
      status: !root ? cached ? "other" : "unknown" : root.state === "idle" || root.state === "done" ? "settled" : root.state === "working" ? "working" : "other" };
  }
  quietUntil(id: string): number { return Math.max(this.bootAt + CONTINUATION_LIMITS.QUIET_MS, (this.options.lastViewerInputAt(id) ?? -Infinity) + CONTINUATION_LIMITS.QUIET_MS); }
  private facts(record: Continuation): EvaluationFacts {
    return { now: this.now(), owner: this.ownerFact(record.owner.sessionId), dead: this.dead, quietUntil: this.quietUntil(record.owner.sessionId), typedNotes: this.options.typedNotes() };
  }
  parent(id: string): ParentObservation | undefined {
    const cached = this.statuses.get(id);
    if (!cached?.root || this.dead.has(id) || this.restricted(id)) return undefined;
    return { sessionId: id, name: cached.name ?? id, alive: true, runtimeState: {
      state: programStatusAgentState(cached.root.state),
      authority: AGENT_STATUS_AUTHORITY.PROGRAM, freshness: AGENT_STATUS_FRESHNESS.FRESH, stale: false,
    } };
  }
  mutated(id: string, seedOwner?: string): void {
    const mark = nextSessionFactMark();
    this.enqueue(async () => {
      const record = await this.options.store.get(id);
      this.index(record, mark);
      if (!seedOwner) { this.evaluate(id); return; }
      const seed = (async () => {
        try {
          this.counters.seedRequests++;
          const result = await this.options.seed(seedOwner);
          this.enqueue(() => {
            if (result && !this.dead.has(seedOwner)) {
              this.noteSession({ sessionId: seedOwner, projectPath: result.projectPath, alive: result.alive, ...(result.restricted && { restricted: true as const }) });
              // Seed absence/unavailability is not death evidence.
              if (result.alive) this.applyStatus(seedOwner, result.programStatus, mark, false, result.name);
            }
            this.evaluate(id);
          });
        } catch (error) {
          log.warn("continuation seed unavailable; no retry", { id, owner: seedOwner, error: errMsg(error) });
          this.enqueue(() => this.evaluate(id));
        }
      })();
      this.seeds.add(seed); void seed.finally(() => this.seeds.delete(seed));
    });
  }
  evaluateOwner(owner: string): void { for (const entry of this.records.values()) if (entry.record.owner.sessionId === owner) this.evaluate(entry.record.id); }
  evaluate(id: string): void {
    if (this.disposed) return;
    this.dirty.add(id);
    if (this.startupPending.has(id) || this.running.has(id)) return;
    const work = (async () => {
      while (this.dirty.delete(id) && !this.disposed) {
        try {
          this.counters.evaluations++;
          const evaluated = await this.options.store.transact(id, record => {
            const evaluation = evaluateContinuation(record, this.facts(record));
            return { record: structuredClone(record), evaluation };
          });
          if (this.options.push) {
            this.notifying.add(id);
            try {
              evaluated.record = await notifyDecisions(this.options.store, id, this.options.push, () => this.now(), this.statuses.get(evaluated.record.owner.sessionId)?.name);
            } finally { this.notifying.delete(id); }
          }
          this.publishEvaluation(evaluated.record, evaluated.evaluation);
          if (evaluated.evaluation.ready.length && !this.disposed) await this.options.flush(evaluated.record.owner.sessionId);
        } catch (error) {
          if (error instanceof ContinuationError && error.code === "CONTINUATION_UNCERTAIN") this.recoverLater(id);
          else log.warn("continuation evaluation failed", { id, error: errMsg(error) });
        }
      }
    })().finally(() => { this.running.delete(id); if (this.dirty.has(id) && !this.disposed) this.evaluate(id); });
    this.running.set(id, work);
  }
  private publishEvaluation(record: Continuation, evaluation: Evaluation): void {
    this.index(record, nextSessionFactMark());
    this.recoveryAttempts.delete(record.id);
    this.deadlines.delete(record.id);
    const notification = this.options.push && !this.notifying.has(record.id) ? nextNotificationAt(record) : undefined;
    const next = Math.min(evaluation.nextAt ?? Infinity, notification ?? Infinity);
    if (Number.isFinite(next)) this.deadlines.set(record.id, next);
    this.arm();
  }
  private recoverLater(id: string): void {
    if ((this.deadlines.get(id) ?? 0) > this.now() && this.recoveryAttempts.has(id)) return;
    const attempt = this.recoveryAttempts.get(id) ?? 0;
    this.recoveryAttempts.set(id, attempt + 1);
    this.deadlines.set(id, this.now() + ([1000, 10_000, 60_000][attempt] ?? 600_000));
    this.arm();
  }
  private arm(): void {
    if (this.disposed) return;
    const next = Math.min(...this.deadlines.values());
    if (!Number.isFinite(next)) { if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.armedAt = undefined; return; }
    const at = Math.min(next, this.now() + CONTINUATION_LIMITS.MAX_TIMER_MS);
    if (this.timer && this.armedAt === at) return;
    if (this.timer) clearTimeout(this.timer);
    this.armedAt = at;
    this.timer = setTimeout(() => this.fireTimer(), Math.max(1, at - this.now()));
    this.timer.unref();
  }
  private fireTimer(): void {
    this.counters.timerFires++;
    const earliest = Math.min(...this.deadlines.values());
    const clamped = this.armedAt !== undefined && this.armedAt < earliest;
    this.timer = undefined; this.armedAt = undefined;
    for (const [id, deadline] of this.deadlines) if (deadline <= this.now() || (clamped && deadline === earliest)) {
      this.deadlines.delete(id);
      if (this.startupPending.has(id)) this.enqueue(async () => { await this.restoreRecord(id); this.arm(); });
      else this.evaluate(id);
    }
    this.arm();
  }
  async take(parent: string, _now: number): Promise<readonly ContinuationPointer[]> {
    const pointers: ContinuationPointer[] = [];
    for (const indexed of this.records.values()) {
      if (indexed.record.owner.sessionId !== parent || this.disposed || this.startupPending.has(indexed.record.id)) continue;
      try {
        const taken = await this.options.store.transact(indexed.record.id, record => {
          const ready = record.owner.sessionId === parent ? evaluateContinuation(record, this.facts(record)).ready : [];
          const preparations = new Map<string, Preparation>();
          for (const pointer of ready) {
            const previous = record.wake.keys[pointer.key];
            const nodeId = wakeNodeId(pointer.key);
            const generation = record.autonomy && nodeId === undefined ? pointer.revision
              : [...record.items, ...record.steps].find(node => node.id === nodeId)?.gen;
            const attempt: WakeKey = { attempts: (previous?.attempts ?? 0) + 1, phase: "attempting", episode: record.wake.owner.episode,
              settledMsSinceAttempt: previous?.settledMsSinceAttempt ?? 0, lastAttemptAt: new Date(this.now()).toISOString(), ...(generation && { generation }) };
            record.wake.keys[pointer.key] = attempt;
            preparations.set(preparationKey(pointer), { previous, attempt });
          }
          const evaluation = evaluateContinuation(record, this.facts(record));
          return { ready, preparations, evaluation, record: structuredClone(record) };
        });
        for (const [key, preparation] of taken.preparations) this.prepared.set(key, preparation);
        this.publishEvaluation(taken.record, taken.evaluation);
        for (const pointer of taken.ready) pointers.push(taken.record.autonomy ? { ...pointer, autonomous: true } : pointer);
      } catch (error) {
        this.recoverLater(indexed.record.id);
        log.warn("continuation preparation failed", { id: indexed.record.id, error: errMsg(error) });
      }
    }
    return pointers;
  }
  async allows(parent: string, pointers: readonly ContinuationPointer[]): Promise<boolean> {
    try {
      for (const pointer of pointers) {
        const record = await this.options.store.get(pointer.recordId);
        if (record.owner.sessionId !== parent || !wakeStillCurrent(record, pointer, this.facts(record))) return false;
      }
      return !this.disposed;
    } catch (error) {
      log.warn("continuation write guard refused after read failure", { parent, error: errMsg(error) });
      return false;
    }
  }
  async commit(parent: string, pointers: readonly ContinuationPointer[], result: SessionSendObservationResult | undefined): Promise<void> {
    const errors: { id: string; key: string; error: string }[] = [];
    for (const pointer of pointers) {
      const key = preparationKey(pointer);
      const preparation = this.prepared.get(key);
      try {
        const committed = await this.options.store.transact(pointer.recordId, record => {
          const owned = record.owner.sessionId === parent && !(record.autonomy && record.terminalAt);
          // The phase can advance between the text write and its Enter guard.
          // Preserve evidence of a possible paste, never overwrite a later reservation.
          if (owned && record.autonomy && pointer.key === "dead:complete" && preparation && !record.wake.keys[pointer.key]
            && result?.delivery !== SESSION_SEND_DELIVERY.NOT_DELIVERED && result?.outcome !== "submitted") {
            record.wake.keys[pointer.key] = preparation.attempt;
          }
          const ledger = wakeAttempt(record, pointer);
          if (owned && ledger) {
            if (result?.delivery === SESSION_SEND_DELIVERY.NOT_DELIVERED) {
              const previous = preparation?.previous;
              if (previous) record.wake.keys[pointer.key] = previous;
              else delete record.wake.keys[pointer.key];
            } else {
              ledger.phase = "written";
              ledger.sendOutcome = result?.outcome === "submitted" || result?.outcome === "pasted_not_submitted" ? result.outcome : "unverified";
              ledger.settledMsSinceAttempt = 0; record.wake.undelivered.settledMs = 0;
            }
          }
          const evaluation = evaluateContinuation(record, this.facts(record));
          return { record: structuredClone(record), evaluation };
        });
        this.publishEvaluation(committed.record, committed.evaluation);
        this.evaluate(pointer.recordId);
      } catch (error) {
        errors.push({ id: pointer.recordId, key: pointer.key, error: errMsg(error) });
        this.recoverLater(pointer.recordId);
      } finally { this.prepared.delete(key); }
    }
    if (errors.length) log.warn("continuation commits failed", { errors });
  }
  async idle(): Promise<void> {
    do { await this.events; await Promise.all(this.seeds); await this.events; await Promise.all(this.running.values()); }
    while (this.seeds.size || this.running.size);
  }
  dispose(): void { this.disposed = true; for (const stop of this.stops) stop(); if (this.timer) clearTimeout(this.timer); this.deadlines.clear(); }
}
