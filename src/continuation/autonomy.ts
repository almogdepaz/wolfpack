import { isDeepStrictEqual } from "node:util";
import type { Continuation, Decision } from "./domain.js";
import { ContinuationError, array, conflict, id, invalid, object, text } from "./validation.js";

import { MAX_GATE_LIMIT, MAX_RECOVERIES } from "../continuation-actions.js";

export const MAX_GATES = 4;
export const NOTE_BYTES = 128;
export const MANDATE_BYTES = 512;
const DEFAULT_LIMIT = 5;
type Command = Record<string, unknown>;
type Assessment = { evidence: string; lessons: string; direction: string; cost: string; risks: string; at: string };
export interface WorkScope { gateId?: string; approachId?: string }
export interface Approach {
  id: string; hypothesis: string; difference: string; test: string; evidence: string; at: string;
  recoveries: { diagnosis: string; evidence: string; at: string }[];
  status: "active" | "failed" | "passed" | "blocked";
  result?: Assessment;
  // The ordinary resolved-decision window may roll over before this gate closes.
  resolution?: Extract<Decision["resolution"], { by: "human" }>;
}
export interface AcceptanceGate {
  id: string; criterion: string; requires: string[]; initialLimit: number; limit: number; failed: number;
  status: "open" | "blocked" | "passed" | "limited" | "stopped"; approaches: Approach[];
}
export interface Autonomy {
  objectiveId: string; criteria: string; authority: string; source: string; constraints: string; leads: string;
  gates: AcceptanceGate[]; conclusion?: { status: "success" | "exhausted"; evidence: string; at: string };
}

export function autonomousStartsEnabled(): boolean {
  const value = process.env.WOLFPACK_AUTONOMOUS_STARTS;
  return value === undefined || value === "1";
}
function limit(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > MAX_GATE_LIMIT) invalid(`gate limit must be an integer from 1 to ${MAX_GATE_LIMIT}`);
  return Number(value);
}
function note(value: unknown, bytes = NOTE_BYTES): string {
  const s = text(value, bytes);
  if (!/[^\s\p{Default_Ignorable_Code_Point}]/u.test(s) || /[\p{Cc}\p{Bidi_Control}]/u.test(s) || Buffer.byteLength(JSON.stringify(s)) > bytes + 2) {
    invalid(`expected visible single-line text within ${bytes} JSON bytes`);
  }
  return s;
}
function only(data: Command, fields: string[]): void {
  for (const field of Object.keys(data)) if (!fields.includes(field)) invalid(`unexpected autonomy field: ${field}`);
}
function mandate(data: Command) {
  return { criteria: note(data.criteria, MANDATE_BYTES), authority: note(data.authority, MANDATE_BYTES), source: note(data.source, MANDATE_BYTES),
    constraints: note(data.constraints, MANDATE_BYTES), leads: note(data.leads, MANDATE_BYTES) };
}
function prerequisites(value: unknown, earlier: Set<string>): string[] {
  const required = array(value).map(id);
  if (new Set(required).size !== required.length || required.some(dep => !earlier.has(dep))) invalid("requires must list distinct earlier gates");
  return required;
}
function distinctCriteria(gates: AcceptanceGate[]): boolean {
  return new Set(gates.map(gate => normalize(gate.criterion))).size === gates.length;
}
export function createAutonomy(input: unknown, human: boolean): Autonomy {
  if (!autonomousStartsEnabled()) conflict("autonomous starts suspended");
  const data = object(input);
  only(data, ["objectiveId", "criteria", "authority", "source", "constraints", "leads", "defaultLimit", "gates"]);
  const configured = process.env.WOLFPACK_APPROACH_LIMIT;
  const global = configured === undefined ? DEFAULT_LIMIT : limit(/^\d+$/.test(configured) ? Number(configured) : NaN);
  const override = (value: unknown, fallback: number) => {
    if (value === undefined) return fallback;
    if (!human) throw new ContinuationError(403, "CONTINUATION_CALLER_NOT_ALLOWED", "only humans configure approach limits");
    return limit(value);
  };
  const plan = override(data.defaultLimit, global);
  const inputs = array(data.gates);
  if (!inputs.length || inputs.length > MAX_GATES) invalid(`expected 1 to ${MAX_GATES} acceptance gates`);
  const seen = new Set<string>();
  const gates = inputs.map((input): AcceptanceGate => {
    const gate = object(input);
    only(gate, ["id", "criterion", "requires", "limit"]);
    const name = id(gate.id), initialLimit = override(gate.limit, plan);
    const requires = prerequisites(gate.requires === undefined ? [] : gate.requires, seen);
    if (seen.has(name)) invalid("duplicate acceptance gate");
    seen.add(name);
    return { id: name, criterion: note(gate.criterion, MANDATE_BYTES), requires, initialLimit, limit: initialLimit, failed: 0, status: "open", approaches: [] };
  });
  if (!distinctCriteria(gates)) invalid("duplicate acceptance criterion");
  return { objectiveId: id(data.objectiveId), ...mandate(data), gates };
}
function findGate(record: Continuation, gateId: unknown): AcceptanceGate {
  const gate = record.autonomy?.gates.find(g => g.id === gateId);
  if (!gate) invalid("unknown acceptance gate");
  return gate;
}
export function gateReady(record: Continuation, gate: AcceptanceGate): boolean {
  return gate.status === "open" && gate.requires.every(dep => findGate(record, dep).status === "passed");
}
function active(record: Continuation, scope: Command): Approach {
  const gate = findGate(record, scope.gateId), approach = gate.approaches.at(-1);
  if (!gateReady(record, gate) || approach?.status !== "active" || approach.id !== scope.approachId) conflict("expected the current active approach");
  return approach;
}
export function nodeScope(record: Continuation, data: Command): WorkScope {
  if (!record.autonomy) {
    if (data.gateId !== undefined || data.approachId !== undefined) invalid("bounded work cannot name an approach");
    return {};
  }
  const approach = active(record, data);
  // Admission only: the last diagnosed retry and already accepted workers can finish.
  if (approach.recoveries.length >= MAX_RECOVERIES) conflict("recovery limit reached; cannot add replacement work");
  return { gateId: id(data.gateId), approachId: approach.id };
}
export function workAllowed(record: Continuation, node: WorkScope): boolean {
  if (!record.autonomy) return true;
  const gate = findGate(record, node.gateId), approach = gate.approaches.at(-1);
  return gateReady(record, gate) && approach?.status === "active" && approach.id === node.approachId;
}
function normalize(value: string): string { return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase(); }
function proposal(data: Command) {
  return { hypothesis: note(data.hypothesis), difference: note(data.difference), test: note(data.test), evidence: note(data.evidence) };
}
export function beginApproach(record: Continuation, data: Command, now: string): void {
  const gate = findGate(record, data.gateId);
  if (!gateReady(record, gate) || gate.failed >= gate.limit || gate.approaches.at(-1)?.status === "active") conflict("gate cannot start another approach");
  const next = { id: id(data.approachId), ...proposal(data) };
  for (const prior of gate.approaches) {
    if (prior.id === next.id) conflict("approach id already used");
    if (normalize(prior.hypothesis) === normalize(next.hypothesis) && (prior.status === "blocked" ||
      [prior.evidence, prior.result!.evidence, ...prior.recoveries.map(r => r.evidence)].some(ref => normalize(ref) === normalize(next.evidence)))) {
      conflict("choose an independent hypothesis or supply new evidence for a rejected one");
    }
  }
  gate.approaches.push({ ...next, status: "active", recoveries: [], at: now });
}
export function recover(record: Continuation, data: Command, now: string): void {
  const approach = active(record, data);
  if (approach.recoveries.length >= MAX_RECOVERIES) conflict("recovery limit reached; assess the approach, do not retry");
  // One recovery may rerun multiple failed workers. A pending step can be
  // withdrawn, so requeueing it must not erase an unresolved side effect.
  const retry = record.steps.filter(step => step.gateId === data.gateId && step.approachId === approach.id
    && step.status === "failed" && step.rerun === "safe");
  if (record.decisions.some(d => !d.resolution && d.reason === "ambiguous_side_effect" && d.scope.kind === "step"
    && retry.some(step => step.id === d.scope.id))) conflict("resolve the ambiguous outcome before recovery");
  approach.recoveries.push({ diagnosis: note(data.diagnosis), evidence: note(data.evidence), at: now });
  for (const step of retry) { step.status = "pending"; step.gen++; }
}
function assessment(data: Command, at: string): Assessment {
  return { evidence: note(data.evidence), lessons: note(data.lessons), direction: note(data.direction), cost: note(data.cost), risks: note(data.risks), at };
}
export function assessApproach(record: Continuation, data: Command, now: string): AcceptanceGate {
  const gate = findGate(record, data.gateId), approach = active(record, data);
  const owns = (n: WorkScope) => n.gateId === gate.id && n.approachId === approach.id;
  const steps = record.steps.filter(owns), items = record.items.filter(owns);
  const unresolved = record.decisions.some(({ resolution, scope }) => !resolution && (
    (scope.kind === "step" && steps.some(s => s.id === scope.id))
    || (scope.kind === "item" && items.some(i => i.id === scope.id))));
  if (unresolved || items.some(i => !i.consumed) || steps.some(s => !["succeeded", "failed", "skipped"].includes(s.status))) {
    conflict("resolve outstanding approach work first");
  }
  if (data.status !== "passed" && data.status !== "failed" && data.status !== "blocked") invalid("expected passed, failed or blocked");
  approach.status = data.status;
  approach.result = assessment(data, now);
  if (data.status === "passed") gate.status = "passed";
  if (data.status === "failed" && ++gate.failed === gate.limit) gate.status = "blocked";
  return gate;
}
export function resolveGate(record: Continuation, decision: Decision, data: Command): void {
  const gate = findGate(record, decision.scope.id);
  if (gate.status !== "blocked" || decision.resolution?.by !== "human") conflict("gate is not awaiting reassessment");
  const resolution = decision.resolution;
  resolution.ref = note(data.ref);
  if (resolution.action === "extend") {
    resolution.additional = limit(data.additional);
    gate.limit = limit(gate.limit + resolution.additional);
    gate.status = "open";
  } else {
    if (data.additional !== undefined) invalid("only extend grants additional attempts");
    gate.status = resolution.action === "accept_limitation" ? "limited" : "stopped";
  }
  gate.approaches.at(-1)!.resolution = structuredClone(resolution);
}
export function conclude(record: Continuation, data: Command, now: string): void {
  const plan = record.autonomy!;
  if (record.decisions.some(d => !d.resolution && d.reason !== "no_progress_after_wake") || plan.gates.some(g => g.approaches.at(-1)?.status === "active")) {
    conflict("resolve decisions and reassess active approaches first");
  }
  const expected = plan.gates.every(g => g.status === "passed") ? "success" : "exhausted";
  if (data.status !== expected) conflict(`reassess the objective: completion requires ${expected} with evidence`);
  plan.conclusion = { status: expected, evidence: note(data.evidence), at: now };
}

/** Replay the immutable history instead of trusting counters from disk. */
export function validateAutonomy(record: Continuation): boolean {
  const plan = record.autonomy, nodes = [...record.items, ...record.steps];
  if (!plan) return plan === undefined && nodes.every(n => n.gateId === undefined && n.approachId === undefined);
  if (record.id !== plan.objectiveId || !Array.isArray(plan.gates) || !plan.gates.length || plan.gates.length > MAX_GATES) return false;
  mandate(object(plan));
  if (!distinctCriteria(plan.gates)) return false;
  const seen = new Set<string>();
  const date = (at: string) => { if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) invalid("invalid approach timestamp"); };
  for (const gate of plan.gates) {
    note(gate.criterion, MANDATE_BYTES); prerequisites(gate.requires, seen);
    if (seen.has(id(gate.id)) || !Array.isArray(gate.approaches)) return false;
    seen.add(gate.id);
    let allowance = limit(gate.initialLimit), failed = 0;
    let state: AcceptanceGate["status"] = "open";
    const ids = new Set<string>();
    for (const approach of gate.approaches) {
      if (state !== "open" || ids.has(id(approach.id)) || !gate.requires.every(dep => findGate(record, dep).status === "passed")) return false;
      ids.add(approach.id); proposal(object(approach)); date(approach.at);
      if (!Array.isArray(approach.recoveries) || approach.recoveries.length > MAX_RECOVERIES) return false;
      for (const recovery of approach.recoveries) { note(recovery.diagnosis); note(recovery.evidence); date(recovery.at); }
      if (approach.status === "active") {
        if (approach !== gate.approaches.at(-1) || approach.result !== undefined || approach.resolution !== undefined) return false;
        continue;
      }
      const result = approach.result!; date(result.at); assessment(object(result), result.at);
      if (approach.status === "passed") state = "passed";
      else if (approach.status === "failed") failed++;
      else if (approach.status !== "blocked") return false;
      const resolution = approach.resolution;
      if (failed === allowance) {
        state = "blocked";
        if (!resolution) continue;
        if (resolution.by !== "human") return false;
        note(resolution.ref); id(resolution.opId); date(resolution.at);
        if (resolution.action === "extend") { allowance = limit(allowance + limit(resolution.additional)); state = "open"; }
        else if (resolution.action === "accept_limitation") state = "limited";
        else if (resolution.action === "stop" || resolution.action === "redirect") state = "stopped";
        else return false;
      } else if (resolution !== undefined) return false;
    }
    const decisions = record.decisions.filter(d => d.reason === "gate_reassessment" && d.scope.id === gate.id);
    const open = decisions.filter(d => !d.resolution);
    // Only the oldest resolved decisions can expire. Within each gate the
    // retained resolutions must be the exact suffix of the durable history.
    const retained = decisions.flatMap(d => d.resolution ? [d.resolution] : []);
    const history = gate.approaches.flatMap(a => a.resolution ? [a.resolution] : []);
    if (retained.length && !isDeepStrictEqual(retained, history.slice(-retained.length))) return false;
    if (open.length !== Number(state === "blocked") || gate.status !== state || gate.failed !== failed || gate.limit !== allowance) return false;
  }
  if (nodes.some(n => !findGate(record, n.gateId).approaches.some(a => a.id === n.approachId))) return false;
  if (record.state !== "complete") return plan.conclusion === undefined;
  const conclusion = plan.conclusion!;
  date(conclusion.at); note(conclusion.evidence);
  return !plan.gates.some(g => g.status === "blocked" || g.approaches.at(-1)?.status === "active")
    && conclusion.status === (plan.gates.every(g => g.status === "passed") ? "success" : "exhausted");
}

// Allow the runtime one key per step, up to two per item (death and
// deadline), and the drain pointer. Include the full 16 automatic decisions
// plus owner/timer metadata. Resolved history is retired at the physical cap.
const WAKE_KEY_BYTES = 384;
const RUNTIME_BYTES = 16 * 448 + 1024;
const ASSESSMENT_BYTES = 2048; // five notes and a resolution
export const MAX_RECEIPTS = 64;
const RECEIPT_BYTES = 180; // UUID, verb, revision, duplicate flag, request hash and separator
const RESOLUTION_BYTES = 768;
export const RECORD_BYTES = 64 * 1024;

/** Charge user-controlled bytes separately so a wake or notification cannot
 * consume the space reserved for the last assessment or its resolution. */
export function checkCapacity(record: Continuation, admission = true): void {
  if (!record.autonomy || record.terminalAt) return;
  const decisions = record.decisions.filter(d => !d.resolution && (d.reason === "conflicting_outcome" || d.question));
  let bytes = Buffer.byteLength(JSON.stringify({ ...record, wake: undefined, decisions, ops: [] }));
  // Reserve the whole sliding window so pause/resume and duplicate traffic
  // cannot displace the remaining settlement space. Start receipts also
  // carry attempt data; account for their excess until they roll off.
  bytes += MAX_RECEIPTS * RECEIPT_BYTES;
  for (const op of record.ops) bytes += Math.max(0, Buffer.byteLength(JSON.stringify(op)) + 1 - RECEIPT_BYTES);
  bytes += RUNTIME_BYTES + WAKE_KEY_BYTES * Math.min(64, record.steps.length + 2 * record.items.length + 1);
  for (const gate of record.autonomy.gates) {
    if (gate.approaches.at(-1)?.status === "active") bytes += ASSESSMENT_BYTES;
    if (gate.status === "blocked") bytes += RESOLUTION_BYTES;
  }
  for (const item of record.items) if (!item.consumed) bytes += item.outcome ? 384 : 640;
  // Include attempt and receipt growth through a minimal finish, or a
  // withdrawal. A pending human gate also needs approval plus its receipt.
  for (const step of record.steps) {
    if (step.status === "pending") bytes += step.approval ? 448 : 576;
    if (step.status === "started" || step.status === "unknown") bytes += 128;
  }
  // Reserve a transfer on admission. Once spent on owner history, this
  // space cannot be required again to settle already accepted work.
  if (admission) bytes += 1024;
  if (bytes > RECORD_BYTES) conflict("autonomous work exceeds capacity reserved for reassessment and recovery");
}
