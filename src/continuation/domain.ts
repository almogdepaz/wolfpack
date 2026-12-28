import { unicodeCodePointLength } from "../session-prompt-contract.js";
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonical-json.js";
import { isAbsolute } from "node:path";
import { continuationBranch } from "./branch.js";
import { continuationApprovalTarget, DECISION_ACTIONS, decisionActions, reminderKind, wakeWouldRetry } from "../continuation-actions.js";
import { ContinuationError, array, conflict, id, invalid, object, text } from "./validation.js";
import {
  assessApproach, autonomousStartsEnabled, beginApproach, checkCapacity, conclude, gateReady, nodeScope,
  MAX_RECEIPTS, recover, resolveGate, validateAutonomy, workAllowed, type Autonomy, type WorkScope,
} from "./autonomy.js";
export { ContinuationError } from "./validation.js";
export type { AcceptanceGate, Approach, Autonomy } from "./autonomy.js";

export type OutcomeStatus = "completed" | "failed";
export type StepStatus = "pending" | "started" | "succeeded" | "failed" | "skipped" | "unknown";
export interface Outcome { status: OutcomeStatus; digest?: string; resultRef?: string; by: string; at: string }
export interface ContinuationItem extends WorkScope {
  id: string; childSessionId?: string; taskId: string | null; resultRef?: string; deadline?: string;
  outcome: Outcome | null; consumed: { status: OutcomeStatus; digest?: string; opId: string; at: string } | null; gen: number;
}
export interface ContinuationStep extends WorkScope {
  id: string; title: string; gate: "approved" | "human"; rerun: "safe" | "never";
  approval: { by: "owner" | "human"; ref: string; at: string } | null;
  after: string[]; background: string | null; status: StepStatus;
  attempt: { id: string; n: number; startedAt: string } | null;
  outcome: { status: "succeeded" | "failed"; ref?: string; by: string; at: string } | null; gen: number;
}
type OwnerDeliverySupersession = "superseded_by_owner_gone" | "superseded_by_owner_replaced";
export interface DecisionChoice { id: string; label: string; detail?: string }
export interface Decision {
  id: string; reason: string; scope: { kind: "step" | "item" | "record" | "gate"; id?: string };
  openedAt: string; openedRevision: number; reports?: Outcome[];
  question?: string;
  /** Offered by the owner with its question. A human picks one by ID, never by free text. */
  choices?: DecisionChoice[];
  /** Inbox acknowledgement only. The unresolved reminder still blocks the scope. */
  acknowledgedAt?: string;
  /** A stall became a failure without another wake. Fence viewer input to that generation. */
  failureGeneration?: number;
  detail?: "not_writable" | "no_program_status";
  resolution?: { action: string; by: "human"; at: string; opId: string; reportIndex?: number; newSessionId?: string; stepId?: string; additional?: number; ref?: string; choiceId?: string }
    | { action: OwnerDeliverySupersession | "superseded_by_withdrawal" | "superseded_by_progress"; by: "server"; at: string; source?: "viewer_submission" };
  notify: { state: "pending" | "sent" | "no_endpoints" | "failed"; attempts: number; lastAt?: string };
}
export interface WakeKey {
  attempts: number; episode: number; phase: "attempting" | "interrupted" | "written";
  sendOutcome?: "submitted" | "pasted_not_submitted" | "unverified";
  settledMsSinceAttempt: number; lastAttemptAt: string; generation?: number; counting?: boolean;
  viewerResumed?: true;
}
export interface WakeLedger {
  owner: { status: "settled" | "working" | "other" | "unknown"; updatedAtMs: number; settledSince?: number; episode: number };
  decisionCapacityLimited?: boolean;
  keys: Record<string, WakeKey>; undelivered: { settledMs: number; counting?: boolean }; accountedAtMs?: number;
}
export interface Continuation {
  autonomy?: Autonomy;
  format: "wolfpack.continuation/v1" | "wolfpack.continuation/v2"; id: string; revision: number;
  owner: { sessionId: string }; ownerHistory: { sessionId: string; replacedAt: string; decisionId: string }[];
  state: "active" | "paused" | "complete" | "abandoned"; goal: string; terminalAt?: string;
  items: ContinuationItem[]; steps: ContinuationStep[]; decisions: Decision[]; wake: WakeLedger;
  ops: { opId: string; verb: string; result: MutationResult; hash?: string }[];
}
export interface MutationResult { revision: number; duplicate?: boolean; attempt?: ContinuationStep["attempt"] }
export const MAX_ESCALATION_QUESTION = 280;
export const CHOICE_LIMITS = { MIN: 2, MAX: 6, LABEL: 80, DETAIL: 160 } as const;
function visibleLine(value: unknown, name: string, limit: number): string {
  if (typeof value !== "string" || unicodeCodePointLength(value) > limit
    || !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(value) || /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) {
    invalid(`${name} must be non-empty single-line text (at most ${limit} characters)`);
  }
  return value;
}
function escalationQuestion(value: unknown): string {
  return visibleLine(value, "question", MAX_ESCALATION_QUESTION);
}
/** The owner supplies the whole list. Two choices that look the same cannot be told apart by a human. */
function decisionChoices(value: unknown): DecisionChoice[] {
  const choices = array(value).map(entry => {
    const { id: choiceId, label, detail, ...unknown } = object(entry);
    if (Object.keys(unknown).length) invalid("choices accept only id, label and detail");
    return { id: id(choiceId), label: visibleLine(label, "choice label", CHOICE_LIMITS.LABEL),
      ...(detail !== undefined && { detail: visibleLine(detail, "choice detail", CHOICE_LIMITS.DETAIL) }) };
  });
  if (choices.length < CHOICE_LIMITS.MIN || choices.length > CHOICE_LIMITS.MAX
    || new Set(choices.map(c => c.id)).size !== choices.length || new Set(choices.map(c => c.label)).size !== choices.length) {
    invalid(`choices must list ${CHOICE_LIMITS.MIN} to ${CHOICE_LIMITS.MAX} distinct options`);
  }
  return choices;
}
function status(value: unknown): OutcomeStatus {
  if (value !== "completed" && value !== "failed") invalid("invalid outcome status");
  return value;
}
export function createContinuation(input: { id: string; owner: string; goal: string; now: string }): Continuation {
  return { format: "wolfpack.continuation/v1", id: id(input.id), revision: 1, owner: { sessionId: id(input.owner) },
    ownerHistory: [], state: "active", goal: text(input.goal, 200), items: [], steps: [], decisions: [], ops: [],
    wake: { owner: { status: "unknown", updatedAtMs: 0, episode: 0 }, keys: {}, undelivered: { settledMs: 0 } } };
}
/** Fields that point another action at something else. An answer names only its decision and choice. */
function hasTarget(fields: Record<string, unknown>): boolean {
  return fields.stepId !== undefined || fields.newSessionId !== undefined || fields.reportIndex !== undefined;
}
/** Validate persisted data before it becomes authority; malformed records are quarantined. */
export function validateContinuation(value: unknown): value is Continuation {
  try {
    const r = object(value);
    if (r.format !== (r.autonomy === undefined ? "wolfpack.continuation/v1" : "wolfpack.continuation/v2")) return false;
    id(r.id); id(object(r.owner).sessionId); text(r.goal, 200);
    if (!Number.isSafeInteger(r.revision) || Number(r.revision) < 1 || !["active", "paused", "complete", "abandoned"].includes(String(r.state))) return false;
    const items = array(r.items); const steps = array(r.steps); const decisions = array(r.decisions); const ops = array(r.ops);
    if (items.length > 16 || steps.length > 32 || ops.length > MAX_RECEIPTS) return false;
    const date = (v: unknown): void => { if (typeof v !== "string" || !Number.isFinite(Date.parse(v))) invalid("invalid timestamp"); };
    const natural = (v: unknown): boolean => Number.isSafeInteger(v) && Number(v) >= 0;
    const nonnegative = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
    for (const entry of array(r.ownerHistory)) { const h = object(entry); id(h.sessionId); id(h.decisionId); date(h.replacedAt); }
    const terminal = r.state === "complete" || r.state === "abandoned";
    if (terminal) date(r.terminalAt); else if (r.terminalAt !== undefined) return false;
    const wake = object(r.wake); const owner = object(wake.owner); const keys = object(wake.keys);
    if (wake.decisionCapacityLimited !== undefined && typeof wake.decisionCapacityLimited !== "boolean") return false;
    if (!["settled", "working", "other", "unknown"].includes(String(owner.status)) || !natural(owner.episode) || !nonnegative(owner.updatedAtMs)) return false;
    if (owner.settledSince !== undefined && !nonnegative(owner.settledSince)) return false;
    if (!nonnegative(object(wake.undelivered).settledMs) || Object.keys(keys).length > 64) return false;
    if (wake.accountedAtMs !== undefined && !nonnegative(wake.accountedAtMs)) return false;
    if (object(wake.undelivered).counting !== undefined && typeof object(wake.undelivered).counting !== "boolean") return false;
    for (const [key, value] of Object.entries(keys)) {
      const k = object(value); const parts = key.split(":");
      if (key !== "dead:complete") {
        if (parts.length !== 3 || !["outcome", "attempt", "ended", "overdue", "step", "dead"].includes(parts[0]!)) return false;
        const node = [...items, ...steps].find(n => object(n).id === parts[1]);
        if (!node) return false;
        if (["outcome", "overdue", "step", "dead"].includes(parts[0]!) && !/^[1-9]\d*$/.test(parts[2]!)) return false;
        if (["attempt", "ended"].includes(parts[0]!)) id(parts[2]);
      }
      if (!natural(k.attempts) || Number(k.attempts) > 2 || !natural(k.episode) || !["attempting", "interrupted", "written"].includes(String(k.phase)) || !nonnegative(k.settledMsSinceAttempt)) return false;
      if (k.sendOutcome !== undefined && !["submitted", "pasted_not_submitted", "unverified"].includes(String(k.sendOutcome))) return false;
      if (k.generation !== undefined && (!natural(k.generation) || Number(k.generation) < 1)) return false;
      if (k.counting !== undefined && typeof k.counting !== "boolean") return false;
      if (k.viewerResumed !== undefined && (k.viewerResumed !== true || (parts[0] !== "attempt" && parts[0] !== "step") || k.phase !== "written")) return false;
      date(k.lastAttemptAt);
    }
    const outcome = (v: unknown) => {
      const o = object(v); status(o.status); if (!["child", "owner", "owner-plugin"].includes(String(o.by))) invalid("invalid reporter"); date(o.at);
      if (o.digest !== undefined && !/^[a-f0-9]{64}$/.test(text(o.digest, 64))) invalid("invalid digest");
      if (o.resultRef !== undefined && (!o.digest || !isAbsolute(text(o.resultRef, 4096)))) invalid("invalid artifact reference");
    };
    for (const v of items) {
      const i = object(v); id(i.id);
      if (!Number.isSafeInteger(i.gen) || Number(i.gen) < 1) return false;
      if (i.childSessionId !== undefined) id(i.childSessionId);
      if (i.taskId !== null) id(i.taskId);
      if (i.deadline !== undefined) date(i.deadline);
      if (i.resultRef !== undefined && !text(i.resultRef, 4096).startsWith("/")) return false;
      if (i.outcome !== null) outcome(i.outcome);
      if (i.consumed !== null) {
        const c = object(i.consumed); status(c.status); id(c.opId); date(c.at);
        if (i.outcome === null || c.status !== object(i.outcome).status) return false;
        if (c.digest !== undefined && (!/^[a-f0-9]{64}$/.test(text(c.digest, 64)) || c.digest !== object(i.outcome).digest)) return false;
      }
    }
    for (const v of steps) {
      const s = object(v); id(s.id); text(s.title, 200); array(s.after).forEach(id);
      if (!["approved", "human"].includes(String(s.gate)) || !["safe", "never"].includes(String(s.rerun))) return false;
      if (s.rerun === "never" && s.gate !== "human" && (s.approval === null || object(s.approval).by !== "human")) return false;
      if (!Number.isSafeInteger(s.gen) || Number(s.gen) < 1 || !["pending", "started", "succeeded", "failed", "skipped", "unknown"].includes(String(s.status))) return false;
      if (s.approval !== null) { const a = object(s.approval); if (a.by !== "owner" && a.by !== "human") return false; text(a.ref, 500); date(a.at); }
      if (s.gate === "approved" && s.approval === null) return false;
      if (s.attempt !== null) { const a = object(s.attempt); id(a.id); if (!Number.isSafeInteger(a.n) || Number(a.n) < 1) return false; date(a.startedAt); }
      if (s.status === "started" && s.attempt === null) return false;
      if (s.outcome !== null) { const o = object(s.outcome); if (o.status !== "succeeded" && o.status !== "failed") return false; date(o.at); if (o.by !== "owner" && o.by !== "human") return false; if (o.ref !== undefined) text(o.ref, 4096); }
    }
    let open = 0; let resolved = 0;
    for (const v of decisions) {
      const d = object(v); id(d.id); if (!DECISION_ACTIONS[String(d.reason)]) return false;
      const scope = object(d.scope); if (!["record", "step", "item", "gate"].includes(String(scope.kind))) return false;
      if ((scope.kind === "gate") !== (d.reason === "gate_reassessment")) return false;
      if (scope.kind === "gate") {
        if (!(value as Continuation).autonomy?.gates.some(g => g.id === scope.id)) return false;
      } else if (scope.kind !== "record" && !(scope.kind === "step" ? steps : items).some(n => object(n).id === scope.id)) return false;
      if (d.question !== undefined) {
        if (d.reason !== "owner_request" && d.reason !== "ambiguous_side_effect") return false;
        escalationQuestion(d.question);
      }
      if (d.choices !== undefined) {
        if (d.reason !== "owner_request" || d.question === undefined) return false;
        decisionChoices(d.choices);
      }
      date(d.openedAt);
      if (d.failureGeneration !== undefined && (d.reason !== "no_progress_after_wake" || !natural(d.failureGeneration))) return false;
      if (d.acknowledgedAt !== undefined) {
        if (d.reason !== "no_progress_after_wake") return false;
        date(d.acknowledgedAt);
      }
      if (!natural(d.openedRevision) || Number(d.openedRevision) > Number(r.revision)) return false;
      if (d.reports !== undefined) { const reports = array(d.reports); if (reports.length > 64) return false; reports.forEach(outcome); }
      const notify = object(d.notify);
      if (!["pending", "sent", "no_endpoints", "failed"].includes(String(notify.state)) || !Number.isSafeInteger(notify.attempts) || Number(notify.attempts) < 0) return false;
      if (d.resolution) {
        const resolution = object(d.resolution);
        if (resolution.source !== undefined && (resolution.source !== "viewer_submission" || resolution.by !== "server"
          || resolution.action !== "superseded_by_progress" || scope.kind !== "step")) return false;
        if (resolution.by === "human") {
          if (resolution.action === "acknowledge" || !decisionActions(d as unknown as Decision).includes(String(resolution.action))) return false;
          if (d.choices !== undefined && hasTarget(resolution)) return false;
          id(resolution.opId);
          if ((resolution.action === "answer") !== (resolution.choiceId !== undefined)
            || (resolution.choiceId !== undefined && !(d.choices as DecisionChoice[] | undefined)?.some(c => c.id === resolution.choiceId))) return false;
        } else if (resolution.by !== "server") return false;
        else if (resolution.action === "superseded_by_progress") {
          if (d.reason !== "no_progress_after_wake") return false;
        } else if (resolution.action === "superseded_by_withdrawal") {
          if (scope.kind !== "step" || !steps.some(s => object(s).id === scope.id && object(s).status === "skipped")) return false;
        } else if (d.reason !== "wake_undelivered" || !["superseded_by_owner_gone", "superseded_by_owner_replaced"].includes(String(resolution.action))) return false;
        date(resolution.at); resolved++;
      } else open++;
    }
    if (open > 16 || resolved > 32) return false;
    const opIds = new Set<string>();
    for (const v of ops) {
      const op = object(v); const opId = id(op.opId); if (opIds.has(opId)) return false; opIds.add(opId);
      if (r.autonomy && (typeof op.hash !== "string" || !/^[\w-]{43}$/.test(op.hash))) return false;
      if (!["create", "add", "bind", "start", "finish", "report", "consume", "escalate", "decide", "set-state", "complete", "withdraw", "approach", "assess", "recover"].includes(String(op.verb))) return false;
      const result = object(op.result);
      if (!natural(result.revision) || Number(result.revision) < 1 || Number(result.revision) > Number(r.revision)) return false;
      if (result.duplicate !== undefined && typeof result.duplicate !== "boolean") return false;
      if (result.attempt !== undefined && result.attempt !== null) { const a = object(result.attempt); id(a.id); if (!natural(a.n) || Number(a.n) < 1) return false; date(a.startedAt); }
    }
    if (new Set(decisions.map(d => object(d).id)).size !== decisions.length) return false;
    const record = value as Continuation;
    const names = [...record.items, ...record.steps].map(n => n.id);
    if (new Set(names).size !== names.length) return false;
    for (const step of record.steps) {
      if (step.after.some(dep => !names.includes(dep)) || dependencies(record, step.id).has(step.id)) return false;
      if (step.background !== null && !record.items.some(i => i.id === step.background)) return false;
    }
    return validateAutonomy(record) && Buffer.byteLength(JSON.stringify(value)) <= 64 * 1024;
  } catch { return false; }
}
function dependencies(record: Continuation, nodeId: string, visited = new Set<string>()): Set<string> {
  const step = record.steps.find(s => s.id === nodeId);
  for (const dependency of step?.after ?? []) {
    if (visited.has(dependency)) continue;
    visited.add(dependency);
    dependencies(record, dependency, visited);
  }
  return visited;
}
/** The legacy completion pointer has a display nodeId but its wake belongs to the record. */
export function wakeNodeId(key: string): string | undefined {
  return key === "dead:complete" ? undefined : key.split(":")[1];
}
export function isBlocked(record: Continuation, nodeId: string | undefined): boolean {
  if (nodeId === undefined) return record.decisions.some(d => !d.resolution && d.scope.kind === "record");
  const node = [...record.steps, ...record.items].find(n => n.id === nodeId);
  if (node && !workAllowed(record, node)) return true;
  const closure = dependencies(record, nodeId);
  closure.add(nodeId);
  return record.decisions.some(d => !d.resolution && (d.scope.kind === "record" || (d.scope.kind !== "gate" && closure.has(d.scope.id!))));
}
export function dependencySatisfied(record: Continuation, nodeId: string): boolean {
  return record.items.some(i => i.id === nodeId && i.consumed?.status === "completed")
    || record.steps.some(s => s.id === nodeId && s.status === "succeeded");
}
export function runnableSteps(record: Continuation): ContinuationStep[] {
  if (record.state !== "active" || (record.autonomy && !autonomousStartsEnabled())) return [];
  return record.steps.filter(s => (s.status === "pending" || (!record.autonomy && s.status === "failed" && s.rerun === "safe"))
    && (s.gate === "approved" || s.approval?.by === "human")
    && (!record.autonomy || s.rerun !== "never" || canOpenDecision(record, "ambiguous_side_effect", { kind: "step", id: s.id }))
    && s.after.every(dep => dependencySatisfied(record, dep)) && !isBlocked(record, s.id));
}
/** A registered wait or human decision on one gate must not suppress another
 * drained phase. Once no gate can advance, prompt for the final conclusion. */
export function phaseDrained(record: Continuation): boolean {
  const gates = record.autonomy?.gates;
  if (!gates) return record.steps.every(s => s.status === "succeeded" || s.status === "skipped") && record.items.every(i => i.consumed);
  const ready = gates.filter(g => gateReady(record, g));
  if (!ready.length) return !gates.some(g => g.status === "blocked");
  return ready.some(gate => !record.steps.some(s => s.gateId === gate.id && !["succeeded", "skipped", "failed"].includes(s.status))
    && !record.items.some(i => i.gateId === gate.id && !i.consumed));
}
export function continuationSummary(record: Continuation): string {
  const open = record.decisions.filter(d => !d.resolution);
  if (open.some(d => !reminderKind(record, d))) return "needs_decision";
  if (open.length) return open.some(d => reminderKind(record, d) === "blocked") ? "blocked" : "stalled";
  if (runnableSteps(record).length) return "runnable";
  if (phaseDrained(record)) return record.autonomy && !record.terminalAt ? "reassessment_due" : "done_pending_complete";
  if (record.items.some(i => !i.consumed) || record.steps.some(s => s.status === "started")) return "waiting";
  return "dead_end";
}
function progress(record: Continuation, nodeId: string): void {
  for (const node of [...record.items, ...record.steps]) {
    if (node.id === nodeId || dependencies(record, node.id).has(nodeId)) node.gen++;
  }
}
export const CONTINUATION_NODE_INPUT_FIELDS = {
  items: ["id", "childSessionId", "deadline", "resultRef", "gateId", "approachId"],
  steps: ["id", "title", "gate", "rerun", "approvalRef", "after", "background", "gateId", "approachId"],
} as const;
function add(record: Continuation, command: Record<string, unknown>, caller: string | null, now: string): void {
  const errors: string[] = [];
  for (const kind of ["items", "steps"] as const) {
    const accepted: readonly string[] = CONTINUATION_NODE_INPUT_FIELDS[kind];
    array(command[kind] ?? []).forEach((value, index) => {
      const rejected = Object.keys(object(value)).filter(key => !accepted.includes(key));
      if (rejected.length) errors.push(`${rejected.map(key => `${kind}[${index}].${key}`).join(", ")} not valid; accepts: ${accepted.join(", ")}`);
    });
  }
  if (errors.length) invalid(errors.join("; "));
  for (const value of array(command.items ?? [])) {
    const item = object(value);
    const deadline = item.deadline === undefined ? undefined : text(item.deadline, 40);
    if (deadline && (!Number.isFinite(Date.parse(deadline)) || Date.parse(deadline) <= Date.parse(now)
      || Date.parse(deadline) > Date.parse(now) + 30 * 86400_000)) invalid("deadline must be within the next 30 days");
    record.items.push({ ...nodeScope(record, item), id: id(item.id), ...(item.childSessionId !== undefined && { childSessionId: id(item.childSessionId) }),
      ...(deadline && { deadline }), ...(item.resultRef !== undefined && { resultRef: text(item.resultRef, 4096) }),
      taskId: null, outcome: null, consumed: null, gen: 1 });
  }
  for (const value of array(command.steps ?? [])) {
    const step = object(value);
    if (step.gate !== "approved" && step.gate !== "human") invalid("invalid gate");
    if (step.rerun !== "safe" && step.rerun !== "never") invalid("invalid rerun class");
    if (step.rerun === "never" && step.gate !== "human" && caller !== null) invalid("never-rerun steps require a human gate");
    record.steps.push({ ...nodeScope(record, step), id: id(step.id), title: text(step.title, 200), gate: step.gate, rerun: step.rerun,
      approval: step.gate === "approved" ? { by: caller === null ? "human" : "owner", ref: text(step.approvalRef, 500), at: now } : null,
      after: array(step.after ?? []).map(id), background: step.background === undefined ? null : id(step.background),
      status: "pending", attempt: null, outcome: null, gen: 1 });
  }
  const backgrounds = array(command.backgrounds === undefined ? [] : command.backgrounds);
  if (backgrounds.length > 32) invalid("too many background updates");
  for (const value of backgrounds) {
    const patch = object(value);
    if (Object.keys(patch).some(key => key !== "stepId" && key !== "itemId")) invalid("background update accepts only stepId and itemId");
    const step = record.steps.find(s => s.id === patch.stepId);
    if (!step || (step.status !== "pending" && step.status !== "started")) conflict("background requires a pending or started step");
    const itemId = id(patch.itemId);
    if (!record.items.some(i => i.id === itemId)) invalid("unknown background item");
    // A wait link changes eligibility, not the step or its delivery history.
    step.background = itemId;
  }
  for (const value of array(command.edges ?? [])) {
    const edge = object(value);
    const step = record.steps.find(s => s.id === edge.stepId);
    if (!step || step.status !== "pending") conflict("edges require a pending step");
    step.after = [...new Set([...step.after, ...array(edge.after).map(id)])];
  }
  if (record.items.length > 16 || record.steps.length > 32) invalid("continuation node limit exceeded");
  const names = [...record.items, ...record.steps].map(node => node.id);
  if (new Set(names).size !== names.length) invalid("duplicate node identifier");
  for (const step of record.steps) {
    if (step.after.some(dep => !names.includes(dep)) || dependencies(record, step.id).has(step.id)) invalid("invalid dependency graph");
    if (step.background && !record.items.some(i => i.id === step.background)) invalid("unknown background item");
    if (record.autonomy) {
      for (const dep of [...step.after, step.background].filter(Boolean)) {
        const node = [...record.items, ...record.steps].find(n => n.id === dep)!;
        if (step.gateId !== node.gateId || step.approachId !== node.approachId) invalid("use gate prerequisites between approaches");
      }
    }
  }
}


function retainResolvedDecisions(record: Continuation): void {
  const resolved = record.decisions.filter(d => d.resolution);
  const retire = new Set(resolved.slice(0, Math.max(0, resolved.length - 32)).map(d => d.id));
  record.decisions = record.decisions.filter(d => !retire.has(d.id));
}
/** Fit the final persisted representation, including the store's trailing newline.
 * The array is in opening order, except that an answer moves to the end. Only resolved decisions can be retired. */
export function fitResolvedHistory(record: Continuation, keep?: unknown): void {
  while (Buffer.byteLength(JSON.stringify(record)) + 1 > 64 * 1024) {
    const oldest = record.decisions.findIndex(d => d.resolution && d.id !== keep);
    if (oldest < 0) conflict("record exceeds 64 KiB");
    record.decisions.splice(oldest, 1);
  }
}
/** Without a prior version, reconcile already-finished scopes on upgrade. */
export function supersedeNoProgress(next: Continuation, now: string, previous?: Continuation): boolean {
  const terminal = next.state === "complete" || next.state === "abandoned";
  // A skipped step can acquire a new dead-end question after the skip.
  // Only the transition itself proves its earlier question is obsolete.
  const finished = next.steps.filter(step => (step.status === "succeeded" || (previous && step.status === "skipped"))
    && previous?.steps.find(s => s.id === step.id)?.status !== step.status);
  let changed = false;
  for (const decision of [...next.decisions]) {
    if (decision.resolution || decision.reason !== "no_progress_after_wake") continue;
    // A new failure owns its own alert and push identity. Replace the blocker
    // atomically; a late push for the old stall must not settle this one.
    // An acknowledged failure that is requeued still blocks its scope, so show that too.
    const kind = reminderKind(next, decision);
    if (!terminal && previous && kind !== reminderKind(previous, decision) && (kind === "blocked" || decision.acknowledgedAt)) {
      decision.resolution = { action: "superseded_by_progress", by: "server", at: now };
      // The replacement keeps its predecessor's place. A full record must still accept an outcome.
      const fresh = appendDecision(next, decision.reason, decision.scope, now, Bun.randomUUIDv7());
      if (kind === "blocked" && decision.scope.kind === "step") fresh.failureGeneration = next.steps.find(s => s.id === decision.scope.id)!.gen;
      changed = true;
      continue;
    }
    if (terminal || (decision.scope.kind === "step" && finished.some(step => step.id === decision.scope.id))) {
      decision.resolution = { action: "superseded_by_progress", by: "server", at: now };
      changed = true;
    }
  }
  if (changed) {
    next.revision++;
    retainResolvedDecisions(next);
  }
  return changed;
}
/** Viewer input proves interaction, not approval or a step outcome. Only an
 * unambiguous current attempt can lose its inactivity prompt. */
export function resumeFromViewer(record: Continuation, startedAt: number, now: string): boolean {
  const open = record.decisions.filter(d => !d.resolution);
  const decision = open[0];
  if (record.state !== "active" || open.length !== 1 || decision?.reason !== "no_progress_after_wake"
    || decision.scope.kind !== "step" || Date.parse(decision.openedAt) >= startedAt) return false;
  const step = record.steps.find(s => s.id === decision.scope.id);
  if (!step || !workAllowed(record, step) || record.steps.some(s => s !== step && s.status === "started")) return false;
  let wakeKey: string;
  if (step.status === "started" && step.attempt) {
    wakeKey = `attempt:${step.id}:${step.attempt.id}`;
  } else if (step.status === "failed") {
    if (decision.acknowledgedAt || !step.attempt) return false;
    const written = ["step", "dead"].some(kind => {
      const key = record.wake.keys[`${kind}:${step.id}:${step.gen}`];
      return key?.attempts && key.phase === "written" && key.generation === step.gen;
    });
    if (!written && decision.failureGeneration !== step.gen) return false;
    // A viewer can acknowledge the reminder, not authorize a retry.
    decision.acknowledgedAt = now;
    record.revision++;
    fitResolvedHistory(record);
    return true;
  } else {
    // Ignore only this reminder. Require the ordinary start checks, and never
    // infer a retry, human approval, or permission for a non-repeatable step.
    if (step.status !== "pending" || step.attempt || step.rerun !== "safe" || step.gate !== "approved"
      || !runnableSteps({ ...record, decisions: record.decisions.filter(d => d !== decision) }).includes(step)) return false;
    wakeKey = `step:${step.id}:${step.gen}`;
  }
  const key = record.wake.keys[wakeKey];
  if (!key?.attempts || key.phase !== "written" || key.generation !== step.gen) return false;

  decision.resolution = { action: "superseded_by_progress", by: "server", source: "viewer_submission", at: now };
  record.revision++;
  retainResolvedDecisions(record);
  // Preserve the reservation, including any uncertain paste and spent budget.
  key.viewerResumed = true;
  key.settledMsSinceAttempt = 0;
  key.counting = false;
  fitResolvedHistory(record);
  return true;
}
function supersedeOwnerDelivery(record: Continuation, action: OwnerDeliverySupersession, now: string): void {
  for (const decision of record.decisions) {
    if (decision.reason !== "wake_undelivered" || decision.resolution) continue;
    decision.resolution = { action, by: "server", at: now };
    record.revision++;
  }
  retainResolvedDecisions(record);
}
/** Ordinary decisions cannot consume the two owner-recovery slots. */
export function canOpenDecision(record: Continuation, reason: string, scope: Decision["scope"]): boolean {
  const open = record.decisions.filter(d => !d.resolution);
  if (open.some(d => d.reason === reason && d.scope.kind === scope.kind && d.scope.id === scope.id)) return true;
  const retained = open.filter(d => reason !== "owner_gone" || d.reason !== "wake_undelivered");
  if (reason === "owner_gone" || reason === "wake_undelivered") return retained.length < 16;
  // One reserved slot per gate, in addition to the two owner slots.
  const ordinary = retained.filter(d => d.scope.kind !== "gate" && d.reason !== "owner_gone" && d.reason !== "wake_undelivered");
  if (!record.autonomy) return retained.length < 14;
  if (reason === "gate_reassessment") return true;
  // Owner loss can make every in-flight, non-repeatable effect ambiguous at
  // once. Its own decision spends its reservation; other scopes cannot.
  const reserved = record.steps.filter(s => s.rerun === "never" && s.status === "started"
    && !(reason === "ambiguous_side_effect" && scope.kind === "step" && scope.id === s.id)
    && !ordinary.some(d => d.reason === "ambiguous_side_effect" && d.scope.kind === "step" && d.scope.id === s.id));
  return ordinary.length + reserved.length < 14 - record.autonomy.gates.length;
}
export function openDecision(record: Continuation, reason: string, scope: Decision["scope"], now: string, decisionId: string, question?: string, choices?: DecisionChoice[]): Decision {
  if (!DECISION_ACTIONS[reason]) invalid("unknown decision reason");
  if (scope.kind === "gate") {
    if (reason !== "gate_reassessment" || !record.autonomy?.gates.some(g => g.id === scope.id && g.status === "blocked")) invalid("invalid reassessment");
  } else if (scope.kind !== "record" && !(scope.kind === "step" ? record.steps : record.items).some(n => n.id === scope.id)) invalid("unknown decision scope");
  if (!canOpenDecision(record, reason, scope)) conflict("open decision limit reached");
  if (reason === "owner_gone") supersedeOwnerDelivery(record, "superseded_by_owner_gone", now);
  const existing = record.decisions.find(d => !d.resolution && d.reason === reason && d.scope.kind === scope.kind && d.scope.id === scope.id);
  if (existing) {
    if (question !== undefined && (question !== existing.question || canonicalJson(choices ?? null) !== canonicalJson(existing.choices ?? null))) conflict(`decision ${existing.id} is already open for this scope; the new question was not posted. Inspect the existing decision and wait for its resolution.`);
    return existing;
  }
  return appendDecision(record, reason, scope, now, decisionId, question, choices);
}
/** Append without admission. Callers must hold capacity for this decision. */
function appendDecision(record: Continuation, reason: string, scope: Decision["scope"], now: string, decisionId: string, question?: string, choices?: DecisionChoice[]): Decision {
  const decision: Decision = { id: id(decisionId), reason, ...(question !== undefined && { question }), ...(choices && { choices }), scope: structuredClone(scope), openedAt: now,
    openedRevision: ++record.revision, notify: { state: "pending", attempts: 0 } };
  record.decisions.push(decision);
  return decision;
}
function skipBranch(steps: ContinuationStep[]): void {
  for (const step of steps) { step.status = "skipped"; step.gen++; }
}
/** Bind v2 receipts to the requested effect, not the revision observed on retry.
 * Hash the unmodified request before server-side artifact inspection. */
export function operationHash(command: Record<string, unknown>, caller: string | null): string {
  const input = { ...command, callerSession: caller, expectRevision: undefined };
  return createHash("sha256").update(canonicalJson(input)).digest("base64url");
}

/** An open question blocks its scope. Its answer must not release failed work there as a silent retry.
 * Leave the same blocker as a stalled failure, which only an explicit human action on that step can clear.
 * Ignore pauses and other blockers: they can clear later without retry consent. */
function holdFailedSteps(record: Continuation, answered: Decision, now: string): void {
  // The newest resolution is the last that history may retire, however old its question is.
  record.decisions = [...record.decisions.filter(d => d !== answered), answered];
  // Autonomous failures already need diagnosed recovery.
  if (record.autonomy) return;
  const { kind, id: scopeId } = answered.scope;
  let vacated = true;
  for (const step of record.steps) {
    if (step.status !== "failed" || step.rerun !== "safe") continue;
    if (kind !== "record" && step.id !== scopeId && !dependencies(record, step.id).has(scopeId!)) continue;
    const scope: Decision["scope"] = { kind: "step", id: step.id };
    if (record.decisions.some(d => !d.resolution && d.reason === "no_progress_after_wake" && d.scope.kind === "step" && d.scope.id === step.id)) continue;
    // The first hold takes the question's own place, so a full record still accepts an answer.
    if (!vacated && !canOpenDecision(record, "no_progress_after_wake", scope)) {
      conflict("this answer must keep several failed steps blocked, and the Plan has no room for them. Resolve another decision first.");
    }
    vacated = false;
    appendDecision(record, "no_progress_after_wake", scope, now, Bun.randomUUIDv7()).failureGeneration = step.gen;
  }
}

export interface MutationEvidence { requestHash?: string; deadSessions?: ReadonlySet<string>; liveSessions?: ReadonlySet<string> }
function decide(record: Continuation, command: Record<string, unknown>, opId: string, now: string, evidence: MutationEvidence): boolean {
  const decision = record.decisions.find(d => d.id === command.decisionId);
  if (!decision) invalid("unknown decision");
  const action = text(command.action, 32);
  if (decision.scope.kind === "gate") {
    if (command.expectRevision === undefined) conflict("gate reassessment requires expectRevision");
    if (hasTarget(command)) invalid("unexpected gate resolution target");
  }
  if (record.autonomy && action === "retry") conflict("resolve the outcome, then use diagnosed recovery for safe steps");
  if (decision.scope.kind !== "gate" && (command.additional !== undefined || command.ref !== undefined)) invalid("unexpected gate resolution fields");
  if (decision.resolution) {
    const resolution = decision.resolution;
    if (resolution.by !== "human") conflict("decision already superseded by the server");
    if (resolution.action !== action || resolution.additional !== command.additional || resolution.ref !== command.ref || resolution.reportIndex !== command.reportIndex
      || resolution.newSessionId !== command.newSessionId || resolution.stepId !== command.stepId || resolution.choiceId !== command.choiceId) conflict("decision already resolved differently");
    return true;
  }
  if (!decisionActions(decision).includes(action)) invalid(decision.choices ? "answer with one of the offered choices, or abandon the Plan" : "resolution not allowed for this reason");
  if (decision.choices && hasTarget(command)) invalid("unexpected answer target");
  if ((action === "answer") !== (command.choiceId !== undefined)) invalid("only an answer names a choice");
  if (action === "answer") {
    if (command.expectRevision === undefined) conflict("answer requires expectRevision");
    if (!decision.choices?.some(choice => choice.id === command.choiceId)) invalid("unknown choice");
  }
  if (wakeWouldRetry(record, decision)) {
    if (action === "retry_wake") conflict("waking would retry a failed step; choose retry explicitly");
    if (action === "pause") {
      record.state = "paused";
      decision.acknowledgedAt ??= now;
      return false; // Resuming the Plan must not authorize this retry.
    }
  }
  if (action === "acknowledge") {
    if (command.expectRevision === undefined) conflict("acknowledgement requires expectRevision");
    if (decision.acknowledgedAt) return true;
    decision.acknowledgedAt = now;
    return false; // Never resolve the blocker: a failed safe step would become runnable.
  }
  const step = record.steps.find(s => s.id === (decision.scope.id ?? command.stepId));
  const item = record.items.find(i => i.id === decision.scope.id);
  if (record.autonomy && step && !workAllowed(record, step) && decision.scope.kind !== "gate" &&
    ["approve", "reject", "skip", "mark_succeeded", "mark_failed"].includes(action)) conflict("inactive approach");
  const resolve = () => {
    decision.resolution = { action, by: "human", at: now, opId,
      ...(action === "accept" && { reportIndex: Number(command.reportIndex) }),
      ...(action === "replace_owner" && { newSessionId: id(command.newSessionId) }),
      ...(command.stepId !== undefined && { stepId: id(command.stepId) }),
      ...(action === "answer" && { choiceId: id(command.choiceId) }),
    };
  };
  switch (action) {
    case "extend": case "redirect": case "accept_limitation": case "stop":
      resolve(); resolveGate(record, decision, command); break;
    case "approve": {
      const target = continuationApprovalTarget(record.steps, decision.scope, command.stepId);
      if (target.kind !== "ready") invalid("approval requires a human-gated step");
      target.step.approval = { by: "human", ref: "human decision", at: now }; progress(record, target.step.id); break;
    }
    case "reject": case "skip":
      if (!step) invalid("skip requires a step");
      skipBranch(continuationBranch(record.steps, step.id)); break;
    case "mark_succeeded": case "mark_failed": case "retry":
      if (!step) invalid("resolution requires a step");
      step.status = action === "mark_succeeded" ? "succeeded" : action === "mark_failed" ? "failed" : "pending";
      step.outcome = action === "retry" ? null : { status: step.status as "succeeded" | "failed", by: "human", at: now };
      progress(record, step.id); break;
    case "clear": case "accept": {
      if (!item) invalid("resolution requires an item");
      const report = decision.reports?.[Number(command.reportIndex)];
      if (action === "accept" && (!Number.isInteger(command.reportIndex) || !report)) invalid("unknown report index");
      item.outcome = action === "clear" ? null : structuredClone(report!);
      item.consumed = null; progress(record, item.id); break;
    }
    case "replace_owner": {
      const newSessionId = id(command.newSessionId);
      if (!evidence.deadSessions?.has(record.owner.sessionId) || !evidence.liveSessions?.has(newSessionId)) conflict("replacement requires a dead owner and live replacement");
      // Admission must see the final open set. The caller's cloned mutation
      // rolls this resolution back too if replacement exceeds capacity.
      resolve();
      record.ownerHistory.push({ sessionId: record.owner.sessionId, replacedAt: now, decisionId: decision.id });
      record.owner.sessionId = newSessionId;
      record.wake.owner = { status: "unknown", updatedAtMs: 0, episode: record.wake.owner.episode + 1 };
      record.wake.undelivered = { settledMs: 0, counting: false };
      // Only the old owner saw the viewer's prompt. Keep spent wakes and uncertain delivery evidence.
      for (const key of Object.values(record.wake.keys)) delete key.viewerResumed;
      // An acknowledged reminder still blocks its scope. The new owner needs a visible reason.
      for (const reminder of record.decisions) if (!reminder.resolution) delete reminder.acknowledgedAt;
      supersedeOwnerDelivery(record, "superseded_by_owner_replaced", now);
      for (const started of record.steps.filter(s => s.status === "started")) {
        // New autonomous owners inspect and finish an interrupted safe attempt
        // before any diagnosed recovery. Handoff is not a free retry.
        if (record.autonomy && started.rerun === "safe") continue;
        started.status = started.rerun === "safe" ? "pending" : "unknown";
        progress(record, started.id);
        if (started.rerun === "never") openDecision(record, "ambiguous_side_effect", { kind: "step", id: started.id }, now, Bun.randomUUIDv7());
      }
      break;
    }
    case "retry_wake": {
      if (decision.reason === "wake_undelivered") record.wake.undelivered.settledMs = 0;
      else for (const key of Object.keys(record.wake.keys)) {
        if (wakeNodeId(key) === (decision.scope.kind === "record" ? undefined : decision.scope.id)) delete record.wake.keys[key];
      }
      break;
    }
    case "pause": record.state = "paused"; break;
    case "abandon": record.state = "abandoned"; break;
    case "resume": record.state = "active"; break;
    // Information for the owner only. The Plan state, steps, approvals and wake ledger stay as they are.
    case "answer": resolve(); holdFailedSteps(record, decision, now); break;
    default: invalid("resolution requires runtime evidence");
  }
  if (!decision.resolution) resolve();
  retainResolvedDecisions(record);
  return false;
}

/** Pure in-memory transition. Digest and live-session validation belong to the server boundary. */
export function mutateContinuation(record: Continuation, command: Record<string, unknown>, caller: string | null, now: string, evidence: MutationEvidence = {}): MutationResult {
  const verb = text(command.verb, 32);
  const item = record.items.find(i => i.id === command.itemId);
  const owner = caller === record.owner.sessionId;
  const human = caller === null;
  const allowed = human ? ["add", "set-state", "decide", "withdraw"].includes(verb)
    : owner ? verb !== "decide" && (verb !== "set-state" || command.state === "abandoned")
    : verb === "report" && caller === item?.childSessionId;
  if (!allowed) throw new ContinuationError(403, "CONTINUATION_CALLER_NOT_ALLOWED", "caller is not allowed; a shell with WOLFPACK_SESSION_ID is an agent, not a human");
  const opId = id(command.opId);
  const previous = record.ops.find(op => op.opId === opId);
  const answer = verb === "decide" && command.action === "answer";
  // A replayed answer must be the same answer. Bounded Plans otherwise keep no request hash.
  const hash = record.autonomy || answer ? evidence.requestHash ?? operationHash(command, caller) : undefined;
  if (previous) {
    if (previous.hash !== hash) conflict("operation ID reused for a different request");
    return structuredClone(previous.result);
  }
  if (record.state === "complete" || record.state === "abandoned") conflict("terminal continuation cannot be mutated");
  if (command.expectRevision !== undefined && command.expectRevision !== record.revision) conflict("stale revision");
  if (record.autonomy) {
    if (["approach", "recover", "assess", "complete"].includes(verb) && command.expectRevision === undefined) conflict("expectRevision required");
    if (["approach", "recover", "add", "start", "bind"].includes(verb) && !autonomousStartsEnabled()) conflict("autonomous starts suspended");
    if (["approach", "recover", "add", "start", "bind", "assess", "complete"].includes(verb) && record.state !== "active") conflict("autonomous continuation paused");
    if (["approach", "recover", "assess"].includes(verb) && isBlocked(record, undefined)) conflict("resolve record decision first");
    if (verb === "set-state" && command.state === "abandoned" && !human) conflict("reassess the objective instead of abandoning it");
    if (item && !workAllowed(record, item)) conflict("inactive approach");
    if (verb === "escalate") {
      const scope = object(command.scope);
      const node = [...record.items, ...record.steps].find(n => n.id === scope.id);
      if (node && !workAllowed(record, node)) conflict("inactive approach");
    }
  }
  const next = structuredClone(record);
  const target = next.items.find(i => i.id === command.itemId);
  const step = next.steps.find(s => s.id === command.stepId);
  let duplicate = false;
  let attempt: ContinuationStep["attempt"] | undefined;
  switch (verb) {
    case "approach": beginApproach(next, command, now); break;
    case "recover": recover(next, command, now); break;
    case "assess": {
      const gate = assessApproach(next, command, now);
      if (gate.status === "blocked") openDecision(next, "gate_reassessment", { kind: "gate", id: gate.id }, now, opId);
      break;
    }
    case "add": add(next, command, caller, now); break;
    case "withdraw": {
      if (!step) invalid("unknown step");
      const branch = continuationBranch(next.steps, step.id);
      if (branch.some(s => s.status !== "pending")) conflict("withdraw requires the step and every dependent to be pending");
      if (next.autonomy && next.decisions.some(d => !d.resolution && d.reason === "ambiguous_side_effect"
        && d.scope.kind === "step" && branch.some(s => s.id === d.scope.id))) conflict("resolve uncertain effects before withdrawal");
      skipBranch(branch);
      for (const decision of next.decisions) {
        if (!decision.resolution && decision.scope.kind === "step" && branch.some(s => s.id === decision.scope.id)) {
          decision.resolution = { action: "superseded_by_withdrawal", by: "server", at: now };
        }
      }
      retainResolvedDecisions(next);
      break;
    }
    case "decide": duplicate = decide(next, command, opId, now, evidence); break;
    case "escalate": {
      const scope = object(command.scope);
      if (scope.kind !== "record" && scope.kind !== "item" && scope.kind !== "step") invalid("invalid scope");
      const reason = text(command.reason, 64);
      if (!["owner_request", "ambiguous_side_effect"].includes(reason)) invalid("owner cannot open this decision reason");
      const question = escalationQuestion(command.question);
      if (command.choices !== undefined && reason !== "owner_request") invalid("choices require reason owner_request");
      const choices = command.choices === undefined ? undefined : decisionChoices(command.choices);
      openDecision(next, reason, { kind: scope.kind, ...(scope.id !== undefined && { id: id(scope.id) }) }, now, opId, question, choices);
      break;
    }
    case "set-state": {
      if (!["paused", "active", "abandoned"].includes(String(command.state))) invalid("invalid state");
      next.state = command.state as "paused" | "active" | "abandoned";
      break;
    }
    case "start": {
      if (!step || !runnableSteps(next).includes(step)) conflict("step is not runnable");
      step.attempt = { id: opId, n: (step.attempt?.n ?? 0) + 1, startedAt: now };
      step.status = "started"; step.outcome = null; progress(next, step.id); attempt = step.attempt;
      break;
    }
    case "finish": {
      if (!step || step.attempt?.id !== command.attemptId) conflict("attempt does not match");
      if (command.status !== "succeeded" && command.status !== "failed") invalid("invalid step outcome");
      const ref = command.ref === undefined ? undefined : text(command.ref, 4096);
      if (step.outcome) {
        if (step.outcome.status !== command.status || step.outcome.ref !== ref) conflict("step outcome conflicts");
        duplicate = true; break;
      }
      if (next.autonomy && (step.status !== "started" || !workAllowed(next, step))) conflict("attempt is no longer active");
      step.status = command.status;
      step.outcome = { status: command.status, ...(ref && { ref }), by: "owner", at: now };
      progress(next, step.id); break;
    }
    case "report": {
      if (!target) invalid("unknown item");
      const reportedStatus = status(command.status);
      const digest = command.digest === undefined ? undefined : text(command.digest, 64);
      if (digest && !/^[a-f0-9]{64}$/.test(digest)) invalid("invalid internal digest");
      const resultRef = digest && command.resultRef !== undefined ? text(command.resultRef, 4096) : undefined;
      const outcome: Outcome = { status: reportedStatus, ...(digest && { digest }), ...(resultRef && { resultRef }), by: owner ? "owner" : "child", at: now };
      if (target.outcome) {
        if (target.outcome.status !== reportedStatus || (digest && target.outcome.digest && target.outcome.digest !== digest)) {
          let decision = record.decisions.find(d => !d.resolution && d.reason === "conflicting_outcome" && d.scope.id === target.id);
          if (!decision) {
            if (!canOpenDecision(record, "conflicting_outcome", { kind: "item", id: target.id })) conflict("open decision limit reached");
            decision = { id: opId, reason: "conflicting_outcome", scope: { kind: "item", id: target.id }, openedAt: now,
              openedRevision: record.revision + 1, reports: [target.outcome], notify: { state: "pending", attempts: 0 } };
            record.decisions.push(decision);
          }
          const reports = decision.reports!;
          if (!reports.some(report => report.status === outcome.status && report.digest === outcome.digest)) {
            if (reports.length >= 64) conflict("conflicting report limit reached");
            const candidate = structuredClone(record);
            candidate.decisions.find(d => d.id === decision!.id)!.reports!.push(outcome);
            candidate.revision++;
            if (Buffer.byteLength(JSON.stringify(candidate)) > 64 * 1024) conflict("record exceeds 64 KiB");
            checkCapacity(candidate);
            Object.assign(record, candidate);
          }
          throw new ContinuationError(409, "CONTINUATION_CONFLICTING_OUTCOME", "reported outcome conflicts");
        }
        duplicate = true;
        if (digest && !target.outcome.digest) { target.outcome = outcome; duplicate = !!target.consumed; }
      } else { target.outcome = outcome; progress(next, target.id); }
      break;
    }
    case "consume": {
      if (!target?.outcome) conflict("item has no outcome");
      const expected = target.outcome;
      if (expected.status !== command.status || expected.digest !== command.digest) conflict("outcome changed; reread before consuming");
      if (target.consumed) { duplicate = true; break; }
      target.consumed = { status: target.outcome.status, ...(target.outcome.digest && { digest: target.outcome.digest }), opId, at: now };
      progress(next, target.id); break;
    }
    case "bind": {
      if (!target) invalid("unknown item");
      const taskId = id(command.taskId);
      if (target.taskId && target.taskId !== taskId) conflict("item is already bound");
      duplicate = target.taskId === taskId; target.taskId = taskId; break;
    }
    case "complete": {
      if (next.autonomy) conclude(next, command, now);
      else if (command.status !== undefined || command.evidence !== undefined) invalid("bounded records have no autonomous conclusion");
      if (!next.steps.every(s => s.status === "succeeded" || s.status === "skipped" || (next.autonomy && s.status === "failed")) || !next.items.every(i => i.consumed)) conflict("approved work remains");
      next.state = "complete"; break;
    }
    default: invalid("unsupported continuation verb");
  }
  if (next.autonomy && (["approach", "recover", "assess"].includes(verb) || (verb === "decide" && command.action === "extend" && !duplicate))) {
    delete next.wake.keys["dead:complete"];
  }
  const reconciled = (verb === "finish" || verb === "consume" || verb === "recover" || verb === "decide" || verb === "set-state" || verb === "complete")
    && supersedeNoProgress(next, now, record);
  const semanticChange = JSON.stringify(next) !== JSON.stringify(record);
  if (semanticChange) next.revision = Math.max(next.revision, record.revision + 1);
  const terminal = next.state === "complete" || next.state === "abandoned";
  if (terminal && !next.terminalAt) next.terminalAt = now;
  const result: MutationResult = { revision: next.revision, ...(duplicate && { duplicate: true }), ...(attempt && { attempt }) };
  next.ops.push({ opId, verb, result: structuredClone(result), ...(hash && { hash }) });
  next.ops = next.ops.slice(-MAX_RECEIPTS);
  // Oversized optional references compete with new work, not the reserved
  // space needed for minimal outcomes, human reconciliation and assessment.
  const admission = ["approach", "recover", "add", "escalate"].includes(verb)
    || (verb === "finish" && command.ref !== undefined) || (verb === "report" && command.resultRef !== undefined);
  checkCapacity(next, admission);
  if (answer) fitResolvedHistory(next, command.decisionId);
  else if (terminal || reconciled || next.autonomy || (verb === "decide" && (command.action === "acknowledge" || command.action === "pause"))) fitResolvedHistory(next);
  else if (Buffer.byteLength(JSON.stringify(next)) > 64 * 1024) conflict("record exceeds 64 KiB");
  Object.assign(record, next);
  return structuredClone(result);
}
