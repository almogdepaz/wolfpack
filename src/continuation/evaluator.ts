import { createLogger } from "../log.js";
import { dependencySatisfied, isBlocked, openDecision, runnableSteps, type Continuation, type Decision, type WakeLedger } from "./domain.js";
import type { ContinuationPointer } from "../server/child-event-delivery.js";

const log = createLogger("continuation");
const OPEN_DECISION_LIMIT = 16, RESERVED_OWNER_DECISIONS = 2;
const reservedDecision = (reason: string) => reason === "owner_gone" || reason === "wake_undelivered";
export const CONTINUATION_LIMITS = {
  SETTLE_MS: 45_000, QUIET_MS: 60_000, BOUND_REPORT_MS: 120_000, NO_PROGRESS_MS: 600_000,
  UNDELIVERED_MS: 1_800_000, MAX_TIMER_MS: 3_600_000, MAX_WAKES: 2,
} as const;
export interface OwnerFact { alive: boolean; status: WakeLedger["owner"]["status"]; updatedAtMs: number; rootPresent: boolean }
export interface EvaluationFacts { now: number; owner: OwnerFact; dead: ReadonlySet<string>; quietUntil: number; typedNotes: boolean }
interface Candidate extends ContinuationPointer { at: number }
export interface Evaluation { ready: ContinuationPointer[]; nextAt?: number }
const done = (r: Continuation) => r.items.every(i => i.consumed) && r.steps.every(s => s.status === "succeeded" || s.status === "skipped");
function scope(record: Continuation, nodeId: string | undefined): Decision["scope"] {
  if (nodeId === undefined) return { kind: "record" };
  return { kind: record.items.some(i => i.id === nodeId) ? "item" : "step", id: nodeId };
}
function candidates(record: Continuation, facts: Pick<EvaluationFacts, "now" | "dead">): Candidate[] {
  const keys: Candidate[] = [];
  const add = (reason: Candidate["reason"], key: string, nodeId: string, at = facts.now) => {
    if (!isBlocked(record, nodeId)) keys.push({ recordId: record.id, revision: record.revision, key, nodeId, reason, at });
  };
  for (const item of record.items) {
    if (item.consumed) continue;
    if (item.outcome) add("outcome_ready", `outcome:${item.id}:${item.gen}`, item.id,
      Date.parse(item.outcome.at) + (item.taskId ? CONTINUATION_LIMITS.BOUND_REPORT_MS : 0));
    else {
      if (item.childSessionId && facts.dead.has(item.childSessionId)) add("child_ended", `ended:${item.id}:${item.childSessionId}`, item.id);
      if (item.deadline) add("item_overdue", `overdue:${item.id}:${item.gen}`, item.id, Date.parse(item.deadline));
    }
  }
  for (const step of record.steps) {
    if (step.status === "started" && step.attempt && (!step.background || record.items.some(i => i.id === step.background && i.outcome))) {
      add("open_attempt", `attempt:${step.id}:${step.attempt.id}`, step.id);
    }
  }
  const first = runnableSteps(record)[0];
  if (first) add("approved_step", `step:${first.id}:${first.gen}`, first.id);
  if (!keys.some(key => key.at <= facts.now)) {
    const deadEnd = [...record.items, ...record.steps].find(node => !isBlocked(record, node.id)
      && ("consumed" in node ? node.consumed?.status === "failed" : ["failed", "skipped", "unknown"].includes(node.status))
      && record.steps.some(step => step.status === "pending" && step.after.includes(node.id) && !isBlocked(record, step.id)));
    if (deadEnd) add("dead_end", `dead:${deadEnd.id}:${deadEnd.gen}`, deadEnd.id);
    else if (done(record)) add("dead_end", "dead:complete", "complete");
  }
  return keys;
}
/** Read-only due work for owners; delivery eligibility remains a separate gate. */
export function continuationDue(record: Continuation, facts: Pick<EvaluationFacts, "now" | "dead">): ContinuationPointer[] {
  if (record.state !== "active") return [];
  return candidates(record, facts).filter(key => key.at <= facts.now).map(({ at: _at, ...pointer }) => pointer);
}
/** Rebuild future deadlines before startup has any authoritative owner status. */
export function nextFutureWakeAt(record: Continuation, facts: EvaluationFacts): number | undefined {
  if (record.state !== "active") return undefined;
  const next = Math.min(...candidates(record, facts).filter(key => key.at > facts.now).map(key => key.at));
  return Number.isFinite(next) ? next : undefined;
}
/** Recheck after preparation and immediately before each guarded PTY write. */
export function wakeStillCurrent(record: Continuation, pointer: ContinuationPointer, facts: EvaluationFacts): boolean {
  return record.state === "active" && facts.owner.alive && facts.owner.status === "settled" && facts.owner.rootPresent
    && facts.typedNotes && facts.now >= facts.quietUntil
    && candidates(record, facts).some(candidate => candidate.key === pointer.key && candidate.at <= facts.now);
}
/** Retire progress, not suppression. Pauses and decisions must preserve uncertain pastes. */
function retire(record: Continuation): void {
  for (const [key, ledger] of Object.entries(record.wake.keys)) {
    if (key === "dead:complete") { if (!done(record)) delete record.wake.keys[key]; continue; }
    const [kind, id, generation] = key.split(":");
    const item = record.items.find(i => i.id === id), step = record.steps.find(s => s.id === id);
    const node = item ?? step;
    if (!node || (ledger.generation !== undefined && ledger.generation !== node.gen)
      || (["outcome", "overdue", "step", "dead"].includes(kind!) && String(node.gen) !== generation)
      || (item && item.consumed) || (step && kind === "attempt" && (step.status !== "started" || step.attempt?.id !== generation))
      || (step && kind === "step" && ["started", "succeeded", "skipped", "unknown"].includes(step.status))) delete record.wake.keys[key];
  }
}
/** Pure persisted-state transition. Its caller holds the same lock as HTTP mutations. */
export function evaluateContinuation(record: Continuation, facts: EvaluationFacts): Evaluation {
  const now = facts.now, wake = record.wake;
  const previousStatus = wake.owner.status;
  const elapsed = previousStatus === "settled" ? Math.min(CONTINUATION_LIMITS.MAX_TIMER_MS, Math.max(0, now - (wake.accountedAtMs ?? now))) : 0;
  wake.accountedAtMs = now;
  if (facts.owner.status === "settled" && (previousStatus !== "settled" || facts.owner.updatedAtMs > wake.owner.updatedAtMs)) {
    wake.owner.episode++; wake.owner.settledSince = now;
  } else if (facts.owner.status !== "settled") delete wake.owner.settledSince;
  wake.owner.status = facts.owner.status; wake.owner.updatedAtMs = facts.owner.updatedAtMs;
  retire(record);
  for (const ledger of Object.values(wake.keys)) {
    if (ledger.attempts && ledger.counting !== false) ledger.settledMsSinceAttempt += elapsed;
    ledger.counting = false;
  }
  const undeliveredWasCounting = wake.undelivered.counting;
  wake.undelivered.counting = false;
  delete wake.decisionCapacityLimited;
  if (record.state !== "active") return { ready: [] };
  const open = (reason: string, nodeId: string | undefined, detail?: Decision["detail"]) => {
    const target = scope(record, nodeId);
    const decisions = record.decisions.filter(d => !d.resolution);
    const existing = decisions.some(d => d.reason === reason && d.scope.kind === target.kind && d.scope.id === target.id);
    // Owner death supersedes delivery decisions atomically, freeing those slots.
    const retained = decisions.filter(d => reason !== "owner_gone" || d.reason !== "wake_undelivered");
    if (!existing && (retained.length >= OPEN_DECISION_LIMIT || (!reservedDecision(reason)
      && retained.filter(d => !reservedDecision(d.reason)).length >= OPEN_DECISION_LIMIT - RESERVED_OWNER_DECISIONS))) {
      if (!wake.decisionCapacityLimited) log.warn("continuation decision capacity reached", { id: record.id, reason, openDecisions: decisions.length });
      wake.decisionCapacityLimited = true;
      return;
    }
    const decision = openDecision(record, reason, target, new Date(now).toISOString(), Bun.randomUUIDv7());
    if (detail) decision.detail = detail;
  };
  if (!facts.owner.alive) { open("owner_gone", undefined); return { ready: [] }; }
  for (const step of record.steps) {
    if (step.status === "pending" && step.gate === "human" && step.approval?.by !== "human"
      && step.after.every(id => dependencySatisfied(record, id)) && !isBlocked(record, step.id)) open("human_gate", step.id);
  }
  const available = candidates(record, facts);
  const due = available.filter(key => key.at <= now);
  for (const key of due) {
    const ledger = wake.keys[key.key];
    if (ledger?.attempts) {
      if (ledger.settledMsSinceAttempt >= CONTINUATION_LIMITS.NO_PROGRESS_MS
        || (ledger.attempts >= CONTINUATION_LIMITS.MAX_WAKES && facts.owner.status === "settled" && ledger.episode < wake.owner.episode)) {
        open("no_progress_after_wake", key.key === "dead:complete" ? undefined : key.nodeId);
      }
    }
  }
  const unblocked = due.filter(key => !isBlocked(record, key.nodeId));
  if (unblocked.length && !facts.owner.rootPresent) open("wake_undelivered", undefined, "no_program_status");
  const writable = facts.typedNotes && now >= facts.quietUntil;
  if (unblocked.length && !writable) {
    if (undeliveredWasCounting !== false) wake.undelivered.settledMs += elapsed;
    wake.undelivered.counting = facts.owner.status === "settled";
  }
  else if (!unblocked.length) wake.undelivered.settledMs = 0;
  if (unblocked.length && wake.undelivered.settledMs >= CONTINUATION_LIMITS.UNDELIVERED_MS) open("wake_undelivered", undefined, "not_writable");
  let nextAt: number | undefined;
  const schedule = (at: number) => { if (at > now && Number.isFinite(at)) nextAt = Math.min(nextAt ?? Infinity, at); };
  const ready: ContinuationPointer[] = [];
  for (const key of available) {
    if (isBlocked(record, key.nodeId)) continue;
    if (key.at > now) { schedule(key.at); continue; }
    if (facts.owner.status !== "settled") continue;
    const ledger = wake.keys[key.key];
    if (ledger) ledger.counting = true;
    if (ledger?.attempts) schedule(now + CONTINUATION_LIMITS.NO_PROGRESS_MS - ledger.settledMsSinceAttempt);
    if (!writable) {
      schedule(now + CONTINUATION_LIMITS.UNDELIVERED_MS - wake.undelivered.settledMs);
      if (facts.typedNotes) schedule(facts.quietUntil);
      continue;
    }
    if (ledger && (ledger.attempts >= CONTINUATION_LIMITS.MAX_WAKES || ledger.episode === wake.owner.episode
      || ledger.phase === "attempting" || ledger.sendOutcome === "pasted_not_submitted" || ledger.sendOutcome === "unverified")) continue;
    const settledAt = (wake.owner.settledSince ?? now) + CONTINUATION_LIMITS.SETTLE_MS;
    if (settledAt > now) { schedule(settledAt); continue; }
    const { at: _at, ...pointer } = key;
    ready.push({ ...pointer, revision: record.revision });
  }
  return { ready, ...(nextAt !== undefined && { nextAt }) };
}
