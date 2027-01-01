import { createAutonomy } from "./autonomy.js";
import { createHash } from "node:crypto";
import { createContinuation, mutateContinuation, operationHash, runnableSteps, continuationSummary, ContinuationError, type Continuation, type MutationResult } from "./domain.js";
import { canonicalContinuationArtifactPath, inspectContinuationArtifact, readContinuationReport, referencesIsolatedCopy } from "./digest.js";
import { ContinuationStore } from "./store.js";
import { projectContinuationOwner } from "./projection.js";
import { continuationDue } from "./evaluator.js";

export const CONTINUATION_MUTATION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  create: ["ownerSessionId", "goal", "items", "steps", "autonomy"], add: ["items", "steps", "edges", "backgrounds"], bind: ["itemId", "taskId"],
  withdraw: ["stepId"], start: ["stepId"], finish: ["stepId", "attemptId", "status", "ref"], report: ["itemId", "status", "resultRef"],
  consume: ["itemId", "status", "digest"], escalate: ["reason", "scope", "question", "choices"],
  approach: ["gateId", "approachId", "hypothesis", "difference", "test", "evidence"],
  recover: ["gateId", "approachId", "diagnosis", "evidence"],
  assess: ["gateId", "approachId", "status", "evidence", "lessons", "direction", "cost", "risks"],
  decide: ["decisionId", "action", "reportIndex", "newSessionId", "stepId", "additional", "ref", "choiceId"],
  "set-state": ["state"], complete: ["status", "evidence"],
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export interface ContinuationSession {
  sessionId: string; projectPath: string; alive: boolean;
  /** Runs in the sandbox, so it is hostile and takes no part in any continuation. */
  restricted?: true;
}
export interface ContinuationGatewayOptions {
  store: ContinuationStore;
  session(id: string): ContinuationSession | undefined;
  dead?(id: string): boolean;
  now?(): number;
  committed?(id: string, seedOwner?: string): void;
}
export interface ContinuationView {
  record: Continuation; summary: string; runnable: string[]; due: ReturnType<typeof continuationDue>; result?: MutationResult;
}
function creationRecordId(owner: string, opId: string): string {
  const bytes = createHash("sha256").update(JSON.stringify([owner, opId])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export class ContinuationGateway {
  private creationTail = Promise.resolve();
  constructor(readonly options: ContinuationGatewayOptions) {}
  private view(record: Continuation, result?: MutationResult): ContinuationView {
    const dead = new Set(record.items.flatMap(item => item.childSessionId && this.options.dead?.(item.childSessionId) ? [item.childSessionId] : []));
    return { record, summary: continuationSummary(record), runnable: runnableSteps(record).map(s => s.id),
      due: continuationDue(record, { now: (this.options.now ?? Date.now)(), dead }), ...(result && { result }) };
  }
  async get(id: string): Promise<ContinuationView> { return this.view(await this.options.store.get(id)); }
  private artifactRoots(owner: string, child?: string): string[] {
    return [this.options.session(owner)?.projectPath, child ? this.options.session(child)?.projectPath : undefined]
      .filter((path): path is string => !!path);
  }

  /** Hold the record lock across selection and inspection, without changing the record. */
  async readReport(query: URLSearchParams): Promise<Buffer> {
    const { id, owner, itemId, revision, status, digest, decisionId, reportIndex } = Object.fromEntries(query);
    const fields = ["id", "owner", "itemId", "revision", "status", "digest"];
    if (decisionId !== undefined) fields.push("decisionId", "reportIndex");
    if (query.size !== fields.length || !fields.every(key => query.get(key))
      || !id || !UUID.test(id) || !owner || !UUID.test(owner) || !digest || !/^[a-f0-9]{64}$/.test(digest)
      || (reportIndex !== undefined && !/^(0|[1-9]\d?)$/.test(reportIndex))) {
      throw new ContinuationError(400, "CONTINUATION_INVALID", "invalid report selector");
    }
    return this.options.store.transact(id, record => {
      const item = record.items.find(i => i.id === itemId);
      const outcome = decisionId === undefined ? item?.outcome : record.decisions.find(d =>
        d.id === decisionId && !d.resolution && d.reason === "conflicting_outcome"
        && d.scope.kind === "item" && d.scope.id === itemId)?.reports?.[Number(reportIndex)];
      if (record.id !== id || record.owner.sessionId !== owner || String(record.revision) !== revision
        || !item || !outcome?.resultRef || outcome.digest !== digest || outcome.status !== status) {
        throw new ContinuationError(409, "CONTINUATION_CONFLICT", "report no longer current");
      }
      const roots = this.artifactRoots(owner, outcome.by === "child" ? item.childSessionId : undefined);
      return readContinuationReport(outcome.resultRef, roots, digest);
    });
  }

  async list(owner?: string) {
    const result = await this.options.store.list();
    const records = result.records.filter(r => owner === undefined || r.owner.sessionId === owner);
    return { ...result, records: records.map(record => this.view(record)),
      capacityLimited: records.filter(record => record.wake.decisionCapacityLimited).map(record => record.id) };
  }
  async projectOwners(owners: readonly string[]) {
    const listed = await this.options.store.list();
    const unavailable = listed.uncertain.length > 0 || listed.quarantined.length > 0;
    return new Map(owners.map(owner => [owner, projectContinuationOwner(listed.records, owner, unavailable)]));
  }
  private caller(body: Record<string, unknown>): string | null {
    if (body.callerSession === undefined || body.callerSession === null) return null;
    if (typeof body.callerSession !== "string" || !UUID.test(body.callerSession)) throw new ContinuationError(400, "CONTINUATION_INVALID", "callerSession must be an exact session UUID");
    return body.callerSession;
  }
  private refuseRestricted(id: string): void {
    if (this.options.session(id)?.restricted) throw new ContinuationError(403, "CONTINUATION_RESTRICTED_SESSION", "restricted sessions cannot take part in continuations");
  }
  private validateItems(body: Record<string, unknown>): void {
    if (body.items === undefined) return;
    if (!Array.isArray(body.items)) throw new ContinuationError(400, "CONTINUATION_INVALID", "items must be an array");
    for (const item of body.items) {
      if (!item || typeof item !== "object") throw new ContinuationError(400, "CONTINUATION_INVALID", "invalid item");
      if (typeof item.childSessionId === "string") this.refuseRestricted(item.childSessionId);
      if (item.childSessionId !== undefined && (typeof item.childSessionId !== "string" || !UUID.test(item.childSessionId) || !this.options.session(item.childSessionId)?.alive)) {
        throw new ContinuationError(409, "CONTINUATION_CHILD_NOT_LIVE", "child must name a known live session");
      }
      if (typeof item.resultRef === "string" && referencesIsolatedCopy(item.resultRef)) {
        throw new ContinuationError(400, "CONTINUATION_ARTIFACT_INVALID", "continuation artifact must not be inside an isolated copy");
      }
    }
  }
  async execute(verb: string, body: Record<string, unknown>): Promise<ContinuationView> {
    const fields = CONTINUATION_MUTATION_FIELDS[verb];
    if (!fields || (verb === "create" && body.id !== undefined) || Object.keys(body).some(key => !["callerSession", "opId", "expectRevision", "id", ...fields].includes(key))) {
      throw new ContinuationError(400, "CONTINUATION_INVALID", "unknown continuation verb or request field");
    }
    if (typeof body.opId !== "string" || !UUID.test(body.opId)) throw new ContinuationError(400, "CONTINUATION_INVALID", "opId must be a client UUID; reuse it for retries");
    if (body.expectRevision !== undefined && (!Number.isSafeInteger(body.expectRevision) || Number(body.expectRevision) < 0)) throw new ContinuationError(400, "CONTINUATION_INVALID", "invalid expectRevision");
    const caller = this.caller(body);
    // Before replay, authorization and artifact IO: none of them may answer a restricted session.
    if (caller !== null) this.refuseRestricted(caller);
    if (typeof body.newSessionId === "string") this.refuseRestricted(body.newSessionId);
    const now = new Date((this.options.now ?? Date.now)()).toISOString();
    if (verb === "create") {
      const previous = this.creationTail;
      let release!: () => void;
      this.creationTail = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try {
        const owner = body.ownerSessionId ?? caller;
        if (typeof owner !== "string" || !UUID.test(owner)) throw new ContinuationError(400, "CONTINUATION_INVALID", "ownerSessionId must be an exact UUID");
        this.refuseRestricted(owner);
        if (caller !== null && caller !== owner) throw new ContinuationError(403, "CONTINUATION_CALLER_NOT_ALLOWED", "only an owner or human may create its continuation");
        const hash = body.autonomy === undefined ? undefined : operationHash({ ...body, verb }, caller);
        const replayCreation = (record: Continuation) => {
          const receipt = record.ops.find(op => op.opId === body.opId && op.verb === "create");
          if (!receipt || record.owner.sessionId !== owner || receipt.hash !== hash) {
            throw new ContinuationError(409, "CONTINUATION_EXISTS", "creation identity already exists");
          }
          return this.view(record, receipt.result);
        };
        const listed = await this.options.store.list();
        const existing = listed.records.find(r => r.owner.sessionId === owner && r.ops.some(op => op.opId === body.opId && op.verb === "create"));
        if (existing) return replayCreation(existing);
        const autonomy = body.autonomy === undefined ? undefined : createAutonomy(body.autonomy, caller === null);
        const id = autonomy?.objectiveId ?? creationRecordId(owner, body.opId);
        if (!UUID.test(id)) throw new ContinuationError(400, "CONTINUATION_INVALID", "objectiveId must be a stable UUID");
        if (listed.uncertain.includes(id)) {
          try {
            const recovered = await this.options.store.get(id);
            const view = replayCreation(recovered);
            this.options.committed?.(id, owner);
            return view;
          } catch (error) {
            if (!(error instanceof ContinuationError) || error.code !== "CONTINUATION_NOT_FOUND") throw error;
          }
        }
        if (!this.options.session(owner)?.alive) throw new ContinuationError(409, "CONTINUATION_OWNER_NOT_LIVE", "owner must name a known live session");
        this.validateItems(body);
        const record = createContinuation({ id, owner, goal: body.goal as string, now });
        if (autonomy) {
          // Older readers must not silently apply bounded semantics to this ledger.
          record.format = "wolfpack.continuation/v2";
          record.autonomy = autonomy;
        }
        if (body.items !== undefined || body.steps !== undefined) mutateContinuation(record, { verb: "add", opId: body.opId, items: body.items ?? [], steps: body.steps ?? [] }, caller, now);
        const result = { revision: record.revision };
        record.ops = [{ opId: body.opId, verb, result, ...(hash && { hash }) }];
        await this.options.store.create(record);
        this.options.committed?.(record.id, owner);
        return this.view(record, result);
      } finally { release(); }
    }
    if (typeof body.id !== "string") throw new ContinuationError(400, "CONTINUATION_INVALID", "record id required");
    const id = body.id;
    let seedOwner: string | undefined;
    try {
      const result = await this.options.store.transact(id, record => {
        // Authorization and op replay must precede artifact IO and live-child validation.
        const replay = record.ops.find(op => op.opId === body.opId);
        if (replay) return mutateContinuation(record, { ...body, verb }, caller, now);
        const owner = caller === record.owner.sessionId;
        const reportingChild = verb === "report" && record.items.some(item => item.id === body.itemId && item.childSessionId === caller);
        if (caller !== null && !owner && !reportingChild) throw new ContinuationError(403, "CONTINUATION_CALLER_NOT_ALLOWED", "unrelated agents are read-only; WOLFPACK_SESSION_ID identifies an agent, not a human");
        if (body.expectRevision !== undefined && body.expectRevision !== record.revision) throw new ContinuationError(409, "CONTINUATION_CONFLICT", "stale revision");
        if (verb === "add") this.validateItems(body);
        const command: Record<string, unknown> = { ...body, verb };
        const requestHash = record.autonomy && verb === "report" ? operationHash(command, caller) : undefined;
        if (verb === "report" && body.resultRef !== undefined) {
          if (typeof body.resultRef !== "string") throw new ContinuationError(400, "CONTINUATION_INVALID", "invalid resultRef");
          const roots = this.artifactRoots(record.owner.sessionId, reportingChild ? caller! : undefined);
          let declared: string | undefined;
          try {
            Object.assign(command, inspectContinuationArtifact(body.resultRef, roots));
            const reference = record.items.find(item => item.id === body.itemId)?.resultRef;
            if (reference) declared = canonicalContinuationArtifactPath(reference);
          } catch (error) { throw new ContinuationError(400, "CONTINUATION_ARTIFACT_INVALID", error instanceof Error ? error.message : "invalid artifact"); }
          if (declared !== undefined && declared !== command.resultRef) throw new ContinuationError(400, "CONTINUATION_ARTIFACT_MISMATCH", "reported artifact differs from the predeclared result reference");
        }
        const replacement = typeof body.newSessionId === "string" ? body.newSessionId : undefined;
        const result = mutateContinuation(record, command, caller, now, {
          requestHash,
          deadSessions: new Set(this.options.dead?.(record.owner.sessionId) ? [record.owner.sessionId] : []),
          liveSessions: new Set(replacement && this.options.session(replacement)?.alive ? [replacement] : []),
        });
        if (verb === "decide" && body.action === "replace_owner" && !result.duplicate) seedOwner = replacement;
        return result;
      });
      this.options.committed?.(id, seedOwner);
      return { ...await this.get(id), result };
    } catch (error) {
      if (error instanceof ContinuationError && error.code === "CONTINUATION_CONFLICTING_OUTCOME") this.options.committed?.(id);
      throw error;
    }
  }
}
