import { CONTINUATION_MUTATION_FIELDS } from "./gateway.js";
import { MAX_ESCALATION_QUESTION } from "./domain.js";
type Schema = Record<string, unknown>;
const object = (properties: Record<string, Schema>, required: readonly string[] = []): Schema => ({ type: "object", properties, required, additionalProperties: false });
const string = (maxLength?: number): Schema => ({ type: "string", ...(maxLength && { minLength: 1, maxLength }) });
const uuid: Schema = { type: "string", format: "uuid" };
const nodeId: Schema = { type: "string", pattern: "^(?:[a-z0-9-]{1,32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$" };
const digest: Schema = { type: "string", pattern: "^[a-f0-9]{64}$" };
const integer: Schema = { type: "integer", minimum: 0 };
const ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` });
const itemInput = object({ id: nodeId, childSessionId: uuid, resultRef: string(4096), deadline: { type: "string", format: "date-time" } }, ["id"]);
const stepInput = object({ id: nodeId, title: string(200), gate: { enum: ["approved", "human"] }, rerun: { enum: ["safe", "never"] }, approvalRef: string(500),
  after: { type: "array", items: nodeId, uniqueItems: true, maxItems: 48 }, background: nodeId }, ["id", "title", "gate", "rerun"]);
const question = { ...string(MAX_ESCALATION_QUESTION), description: "Single-line plain text with visible content; control characters and explicit bidi controls are not allowed." };
const fields: Record<string, Schema> = {
  id: uuid, callerSession: { anyOf: [uuid, { type: "null" }] }, opId: uuid, expectRevision: integer,
  ownerSessionId: uuid, goal: string(200), items: { type: "array", items: itemInput, maxItems: 16 }, steps: { type: "array", items: stepInput, maxItems: 32 },
  backgrounds: { type: "array", maxItems: 32, items: object({ stepId: nodeId, itemId: nodeId }, ["stepId", "itemId"]) },
  edges: { type: "array", maxItems: 32, items: object({ stepId: nodeId, after: { type: "array", items: nodeId, maxItems: 48 } }, ["stepId", "after"]) },
  itemId: nodeId, taskId: uuid, stepId: nodeId, attemptId: uuid, status: { enum: ["completed", "failed", "succeeded"] }, ref: string(4096),
  resultRef: string(4096), digest, question, reason: { enum: ["owner_request", "ambiguous_side_effect"] },
  scope: object({ kind: { enum: ["record", "step", "item"] }, id: nodeId }, ["kind"]),
  decisionId: nodeId, action: { enum: ["approve", "reject", "mark_succeeded", "mark_failed", "retry", "accept", "clear", "retry_wake", "pause", "abandon", "skip", "replace_owner", "resume"] },
  reportIndex: integer, newSessionId: uuid, state: { enum: ["paused", "active", "abandoned"] },
};
const required: Readonly<Record<string, readonly string[]>> = {
  create: ["goal"], add: [], withdraw: ["stepId"], bind: ["itemId", "taskId"], start: ["stepId"], finish: ["stepId", "attemptId", "status"],
  report: ["itemId", "status"], consume: ["itemId", "status"], escalate: ["reason", "scope", "question"], decide: ["decisionId", "action"], "set-state": ["state"], complete: [],
};
const viewProperties = { record: ref("ContinuationRecord"), summary: { enum: ["needs_decision", "runnable", "waiting", "dead_end", "done_pending_complete"] },
  runnable: { type: "array", items: nodeId }, due: { type: "array", items: object({ recordId: uuid, revision: { type: "integer", minimum: 0 }, key: string(), nodeId,
    reason: { enum: ["outcome_ready", "open_attempt", "child_ended", "item_overdue", "approved_step", "dead_end"] } }, ["recordId", "revision", "key", "nodeId", "reason"]) }, result: { type: "object" } };
export const continuationDefinitions: Record<string, Schema> = {
  ContinuationOwnerSummary: object({ state: { enum: ["none", "active", "paused", "needs_decision", "unavailable"] },
    headline: { ...string(200), description: "Goal of the first continuation needing a decision, otherwise the first active or paused goal." },
    records: { type: "array", maxItems: 8, items: object({ id: uuid, summary: viewProperties.summary, openDecisions: integer }, ["id", "summary", "openDecisions"]) },
    active: integer, paused: integer, openDecisions: integer, unavailable: { type: "boolean" } }, ["state", "records", "active", "paused", "openDecisions", "unavailable"]),
  ContinuationRecord: {
    type: "object", description: "Durable v1 continuation, bounded to 64 KiB. Wake bookkeeping never changes revision; server-computed outcome digests cover artifact bytes.",
    required: ["format", "id", "revision", "owner", "state", "goal", "items", "steps", "decisions", "wake", "ops", "ownerHistory"],
    properties: { format: { const: "wolfpack.continuation/v1" }, id: uuid, revision: { type: "integer", minimum: 1 }, owner: object({ sessionId: uuid }, ["sessionId"]),
      state: { enum: ["active", "paused", "complete", "abandoned"] }, goal: string(200),
      items: { type: "array", maxItems: 16, items: { type: "object" } }, steps: { type: "array", maxItems: 32, items: { type: "object" } },
      decisions: { type: "array", maxItems: 48, items: { type: "object", properties: { question } } }, wake: { type: "object" }, ops: { type: "array", maxItems: 64, items: { type: "object" } },
      ownerHistory: { type: "array", items: { type: "object" } }, terminalAt: { type: "string", format: "date-time" } }, additionalProperties: false,
  },
  ContinuationView: object(viewProperties, ["record", "summary", "runnable"]),
  ContinuationResponse: object({ ok: { const: true }, ...viewProperties }, ["ok", "record", "summary", "runnable"]),
  ContinuationApiError: object({ ok: { const: false }, error: object({ code: string(), message: string(), retryable: { type: "boolean" } }, ["code", "message", "retryable"]), record: ref("ContinuationRecord") }, ["ok", "error"]),
};
const errors = ["400 ContinuationApiError", "403 ContinuationApiError", "404 ContinuationApiError", "409 ContinuationApiError", "413 ContinuationApiError", "503 ContinuationApiError"];
export const continuationHttp = Object.fromEntries([
  ...Object.entries(CONTINUATION_MUTATION_FIELDS).map(([verb, names]) => [`POST /api/continuations/v1/${verb}`, {
    operationId: `continuation_${verb}`, stable: true, auth: "jwt-when-configured" as const, requestContentType: "application/json" as const,
    request: object(Object.fromEntries([...(verb === "create" ? [] : ["id"]), "callerSession", "opId", "expectRevision", ...names].map(name => [name, fields[name]!])),
      [...(verb === "create" ? [] : ["id"]), "opId", ...required[verb]!]), response: ref("ContinuationResponse"), errors,
  }] as const),
  ["GET /api/continuations/v1/get", { operationId: "continuation_get", stable: true, auth: "jwt-when-configured" as const,
    request: object({ id: uuid }, ["id"]), response: ref("ContinuationResponse"), errors }] as const,
  ["GET /api/continuations/v1/list", { operationId: "continuation_list", stable: true, auth: "jwt-when-configured" as const,
    request: object({ owner: uuid }), response: object({ ok: { const: true }, records: { type: "array", items: ref("ContinuationView") }, uncertain: { type: "array", items: uuid }, quarantined: { type: "array", items: string() }, capacityLimited: { type: "array", items: uuid } }, ["ok", "records", "uncertain", "quarantined", "capacityLimited"]), errors }] as const,
]);
