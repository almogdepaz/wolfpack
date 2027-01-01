import { PLAN_ACTIVITY_KINDS } from "../continuation-projection.js";
import { MAX_REPORT_BYTES } from "./digest.js";
import { CONTINUATION_MUTATION_FIELDS } from "./gateway.js";
import { MANDATE_BYTES, MAX_GATES, NOTE_BYTES } from "./autonomy.js";
import { MAX_GATE_LIMIT, MAX_RECOVERIES } from "../continuation-actions.js";
import { CHOICE_LIMITS, MAX_ESCALATION_QUESTION } from "./domain.js";
type Schema = Record<string, unknown>;
const object = (properties: Record<string, Schema>, required: readonly string[] = []): Schema => ({ type: "object", properties, required, additionalProperties: false });
const string = (maxLength?: number): Schema => ({ type: "string", ...(maxLength && { minLength: 1, maxLength }) });
const uuid: Schema = { type: "string", format: "uuid" };
const nodeId: Schema = { type: "string", pattern: "^(?:[a-z0-9-]{1,32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$" };
const digest: Schema = { type: "string", pattern: "^[a-f0-9]{64}$" };
const integer: Schema = { type: "integer", minimum: 0 };
const ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` });
const note = { ...string(NOTE_BYTES), description: "Visible single-line text, at most 128 JSON-encoded content bytes." };
const mandateText = { ...string(MANDATE_BYTES), description: "Visible single-line text, at most 512 JSON-encoded content bytes." };
const limit = { type: "integer", minimum: 1, maximum: MAX_GATE_LIMIT };
const at = { type: "string", format: "date-time" };
const scope = { gateId: nodeId, approachId: nodeId };
const gate = { id: nodeId, criterion: mandateText, requires: { type: "array", items: nodeId, uniqueItems: true, maxItems: MAX_GATES - 1 }, limit };
const mandate = { objectiveId: uuid, criteria: mandateText, authority: mandateText, source: mandateText, constraints: mandateText, leads: mandateText };
const proposal = { hypothesis: note, difference: note, test: note, evidence: note };
const assessment = { evidence: note, lessons: note, direction: note, cost: note, risks: note };
const gateActions = ["extend", "redirect", "accept_limitation", "stop"];
const approach = object({ id: nodeId, ...proposal, at, status: { enum: ["active", "passed", "failed", "blocked"] },
  recoveries: { type: "array", maxItems: MAX_RECOVERIES, items: object({ diagnosis: note, evidence: note, at }, ["diagnosis", "evidence", "at"]) },
  result: object({ ...assessment, at }, [...Object.keys(assessment), "at"]),
  resolution: object({ action: { enum: gateActions }, ref: note, additional: limit, by: { const: "human" }, at, opId: uuid }, ["action", "ref", "by", "at", "opId"]),
}, ["id", ...Object.keys(proposal), "at", "status", "recoveries"]);
const gateState = object({ ...gate, initialLimit: limit, failed: integer, status: { enum: ["open", "blocked", "passed", "limited", "stopped"] },
  approaches: { type: "array", items: approach } }, [...Object.keys(gate), "initialLimit", "failed", "status", "approaches"]);
const gates = { type: "array", minItems: 1, maxItems: MAX_GATES };
const itemInput = object({ ...scope, id: nodeId, childSessionId: uuid, resultRef: string(4096), deadline: { type: "string", format: "date-time" } }, ["id"]);
const stepInput = object({ ...scope, id: nodeId, title: string(200), gate: { enum: ["approved", "human"] }, rerun: { enum: ["safe", "never"] }, approvalRef: string(500),
  after: { type: "array", items: nodeId, uniqueItems: true, maxItems: 48 }, background: nodeId }, ["id", "title", "gate", "rerun"]);
const question = { ...string(MAX_ESCALATION_QUESTION), description: "Single-line plain text with visible content; control characters and explicit bidi controls are not allowed." };
const visibleText = (maxLength: number): Schema => ({ ...string(maxLength), description: "Visible single-line plain text." });
const choices = { type: "array", minItems: CHOICE_LIMITS.MIN, maxItems: CHOICE_LIMITS.MAX,
  description: "Only with reason owner_request. A human answers with one choice or abandons the Plan; an answer approves and retries nothing.",
  items: object({ id: nodeId, label: visibleText(CHOICE_LIMITS.LABEL), detail: visibleText(CHOICE_LIMITS.DETAIL) }, ["id", "label"]) };
const fields: Record<string, Schema> = {
  id: uuid, callerSession: { anyOf: [uuid, { type: "null" }] }, opId: uuid, expectRevision: integer,
  autonomy: object({ ...mandate, defaultLimit: limit, gates: { ...gates, items: object(gate, ["id", "criterion"]) } }, [...Object.keys(mandate), "gates"]),
  ...scope, ...proposal, ...assessment, diagnosis: note, additional: limit,
  ownerSessionId: uuid, goal: string(200), items: { type: "array", items: itemInput, maxItems: 16 }, steps: { type: "array", items: stepInput, maxItems: 32 },
  backgrounds: { type: "array", maxItems: 32, items: object({ stepId: nodeId, itemId: nodeId }, ["stepId", "itemId"]) },
  edges: { type: "array", maxItems: 32, items: object({ stepId: nodeId, after: { type: "array", items: nodeId, maxItems: 48 } }, ["stepId", "after"]) },
  itemId: nodeId, taskId: uuid, stepId: nodeId, attemptId: uuid, status: { enum: ["completed", "failed", "succeeded"] }, ref: string(4096),
  resultRef: string(4096), digest, question, choices, choiceId: nodeId, reason: { enum: ["owner_request", "ambiguous_side_effect"] },
  scope: object({ kind: { enum: ["record", "step", "item"] }, id: nodeId }, ["kind"]),
  decisionId: nodeId, action: { description: "acknowledge requires expectRevision and only silences the selected inactivity reminder. It does not resolve the blocker. A question with choices accepts only answer or abandon. answer requires expectRevision and choiceId, refuses other targets, and only records that choice. A failed safe step that the question covered stays blocked until retry or skip.", enum: ["answer", "approve", "reject", "mark_succeeded", "mark_failed", "retry", "accept", "clear", "acknowledge", "retry_wake", "pause", "abandon", "skip", "replace_owner", "resume", ...gateActions] },
  reportIndex: integer, newSessionId: uuid, state: { enum: ["paused", "active", "abandoned"] },
};
const required: Readonly<Record<string, readonly string[]>> = {
  create: ["goal"], add: [], withdraw: ["stepId"], bind: ["itemId", "taskId"], start: ["stepId"], finish: ["stepId", "attemptId", "status"],
  approach: ["expectRevision", ...CONTINUATION_MUTATION_FIELDS.approach!],
  recover: ["expectRevision", ...CONTINUATION_MUTATION_FIELDS.recover!],
  assess: ["expectRevision", ...CONTINUATION_MUTATION_FIELDS.assess!],
  report: ["itemId", "status"], consume: ["itemId", "status"], escalate: ["reason", "scope", "question"], decide: ["decisionId", "action"], "set-state": ["state"], complete: [],
};
const viewProperties = { record: ref("ContinuationRecord"), summary: { enum: ["needs_decision", "blocked", "stalled", "runnable", "waiting", "dead_end", "done_pending_complete", "reassessment_due"] },
  runnable: { type: "array", items: nodeId }, due: { type: "array", items: object({ recordId: uuid, revision: { type: "integer", minimum: 0 }, key: string(), nodeId,
    reason: { enum: ["outcome_ready", "open_attempt", "child_ended", "item_overdue", "approved_step", "dead_end"] } }, ["recordId", "revision", "key", "nodeId", "reason"]) }, result: { type: "object" } };
export const continuationDefinitions: Record<string, Schema> = {
  ContinuationOwnerSummary: object({ state: { enum: ["none", "active", "paused", "blocked", "stalled", "needs_decision", "unavailable"] },
    activity: object({ kind: { enum: PLAN_ACTIVITY_KINDS }, text: string(403), at }, ["kind", "text", "at"]),
    headline: { ...string(200), description: "Goal of the first continuation needing a decision, then an unseen reminder, otherwise the first active or paused goal." },
    request: object({ decisionId: nodeId, reason: string(64), text: string(MAX_ESCALATION_QUESTION), openedAt: at }, ["decisionId", "reason", "text", "openedAt"]),
    records: { type: "array", maxItems: 8, items: object({ id: uuid, summary: viewProperties.summary, openDecisions: integer }, ["id", "summary", "openDecisions"]) },
    active: integer, paused: integer, openDecisions: integer, unavailable: { type: "boolean" } }, ["state", "records", "active", "paused", "openDecisions", "unavailable"]),
  ContinuationRecord: {
    type: "object", description: "Durable bounded v1 or autonomous v2 continuation, bounded to 64 KiB. Wake bookkeeping never changes revision; server-computed outcome digests cover artifact bytes.",
    required: ["format", "id", "revision", "owner", "state", "goal", "items", "steps", "decisions", "wake", "ops", "ownerHistory"],
    properties: {
      autonomy: object({ ...mandate, gates: { ...gates, items: gateState },
        conclusion: object({ status: { enum: ["success", "exhausted"] }, evidence: note, at }, ["status", "evidence", "at"]) }, [...Object.keys(mandate), "gates"]),
      format: { enum: ["wolfpack.continuation/v1", "wolfpack.continuation/v2"] }, id: uuid, revision: { type: "integer", minimum: 1 }, owner: object({ sessionId: uuid }, ["sessionId"]),
      state: { enum: ["active", "paused", "complete", "abandoned"] }, goal: string(200),
      items: { type: "array", maxItems: 16, items: { type: "object" } }, steps: { type: "array", maxItems: 32, items: { type: "object" } },
      decisions: { type: "array", maxItems: 48, items: { type: "object", properties: { question, choices, acknowledgedAt: at, failureGeneration: integer } } }, wake: { type: "object" }, ops: { type: "array", maxItems: 64, items: { type: "object" } },
      ownerHistory: { type: "array", items: { type: "object" } }, terminalAt: { type: "string", format: "date-time" } }, additionalProperties: false,
  },
  ContinuationView: object(viewProperties, ["record", "summary", "runnable"]),
  ContinuationResponse: object({ ok: { const: true }, ...viewProperties }, ["ok", "record", "summary", "runnable"]),
  ContinuationApiError: object({ ok: { const: false }, error: object({ code: string(), message: string(), retryable: { type: "boolean" } }, ["code", "message", "retryable"]), record: ref("ContinuationRecord") }, ["ok", "error"]),
};
function field(verb: string, name: string): Schema {
  if (name === "status" && verb === "assess") return { enum: ["passed", "failed", "blocked"] };
  if (name === "status" && verb === "complete") return { enum: ["success", "exhausted"] };
  if (name === "ref" && verb === "decide") return note;
  return fields[name]!;
}
const errors = ["400 ContinuationApiError", "403 ContinuationApiError", "404 ContinuationApiError", "409 ContinuationApiError", "413 ContinuationApiError", "503 ContinuationApiError"];
export const continuationHttp = Object.fromEntries([
  ...Object.entries(CONTINUATION_MUTATION_FIELDS).map(([verb, names]) => [`POST /api/continuations/v1/${verb}`, {
    operationId: `continuation_${verb}`, stable: true, auth: "jwt-when-configured" as const, requestContentType: "application/json" as const,
    request: object(Object.fromEntries([...(verb === "create" ? [] : ["id"]), "callerSession", "opId", "expectRevision", ...names].map(name => [name, field(verb, name)])),
      [...(verb === "create" ? [] : ["id"]), "opId", ...required[verb]!]), response: ref("ContinuationResponse"), errors,
  }] as const),
  ["GET /api/continuations/v1/artifact", { operationId: "continuation_artifact", stable: true, auth: "jwt-when-configured" as const,
    request: {
      ...object({ id: uuid, owner: uuid, itemId: nodeId, revision: { type: "integer", minimum: 1 }, digest,
        status: { enum: ["completed", "failed"] }, decisionId: uuid, reportIndex: integer }, ["id", "owner", "itemId", "revision", "digest", "status"]),
      dependentRequired: { decisionId: ["reportIndex"], reportIndex: ["decisionId"] },
    },
    response: { type: "string", maxLength: MAX_REPORT_BYTES, description: "Uncached text/plain, UTF-8, at most 256 KiB. For an open item conflict supply both decisionId and reportIndex." }, errors }] as const,
  ["GET /api/continuations/v1/get", { operationId: "continuation_get", stable: true, auth: "jwt-when-configured" as const,
    request: object({ id: uuid }, ["id"]), response: ref("ContinuationResponse"), errors }] as const,
  ["GET /api/continuations/v1/list", { operationId: "continuation_list", stable: true, auth: "jwt-when-configured" as const,
    request: object({ owner: uuid }), response: object({ ok: { const: true }, records: { type: "array", items: ref("ContinuationView") }, uncertain: { type: "array", items: uuid }, quarantined: { type: "array", items: string() }, capacityLimited: { type: "array", items: uuid } }, ["ok", "records", "uncertain", "quarantined", "capacityLimited"]), errors }] as const,
]);
