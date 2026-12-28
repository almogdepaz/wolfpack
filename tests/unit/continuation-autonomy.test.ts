import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContinuationGateway } from "../../src/continuation/gateway.js";
import { ContinuationStore } from "../../src/continuation/store.js";
import { evaluateContinuation } from "../../src/continuation/evaluator.js";
import { notifyDecisions } from "../../src/continuation/notifications.js";
import { projectContinuationOwner } from "../../src/continuation/projection.js";
import { openDecision, validateContinuation, type Continuation } from "../../src/continuation/domain.js";
import { parseContinuationCommand } from "../../src/cli/continuation.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const uuid = () => Bun.randomUUIDv7();
const owner = uuid(), child = uuid();
const quality = { id: "quality", criterion: "above baseline" };
const independent = { id: "time", criterion: "subsecond" };
const mandate = { criteria: "meet both targets", authority: "test locally", source: "request", constraints: "no publication", leads: "cache" };
const proposal = { hypothesis: "cache", difference: "local", test: "compare", evidence: "profile" };
const result = { evidence: "report", lessons: "too slow", direction: "batch", cost: "1h", risks: "memory" };
const scope = { gateId: "quality", approachId: "first" };
const step = { ...scope, id: "run", gate: "approved", approvalRef: "request", title: "test", rerun: "safe" };
const now = Date.now();
const facts = { now, dead: new Set<string>(), quietUntil: 0, typedNotes: true,
  owner: { alive: true, status: "settled" as const, rootPresent: true, updatedAtMs: now } };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "autonomy-")); roots.push(root);
  const id = uuid();
  let time = now;
  const dead = new Set<string>();
  const restart = () => new ContinuationGateway({ store: new ContinuationStore(root, { now: () => time }), now: () => time,
    session: sessionId => ({ sessionId, projectPath: root, alive: !dead.has(sessionId) }), dead: sessionId => dead.has(sessionId) });
  let gateway = restart();
  const get = () => gateway.get(id);
  const create = (data: Record<string, unknown> = {}, callerSession: string | null = owner) => gateway.execute("create", {
    opId: uuid(), callerSession, ownerSessionId: callerSession ?? owner, goal: "optimize", autonomy: { objectiveId: id, ...mandate, gates: [quality], ...data } });
  const act = async (verb: string, data: Record<string, unknown> = {}, callerSession: string | null = owner) => gateway.execute(verb, {
    id, callerSession, opId: uuid(), expectRevision: (await get()).record.revision, ...data });
  const begin = (approachId = "first", data: Record<string, unknown> = {}) => act("approach", { ...scope, ...proposal, hypothesis: approachId, approachId, ...data });
  const assess = (approachId: string, status: string, data: Record<string, unknown> = {}) => act("assess", { ...scope, ...result, approachId, status, ...data });
  const decide = (decisionId: string, action: string, data: Record<string, unknown> = {}) => act("decide", { decisionId, action, ref: "reviewed", ...data }, null);
  return { id, root, get, create, act, begin, assess, decide, dead, restart(days = 0) { time += days * 86_400_000; gateway = restart(); },
    store: () => gateway.options.store };
}

test("CLI carries owner and human gate commands without granting caller overrides", () => {
  expect(parseContinuationCommand(["assess", "id", "--gate", "quality", "--approach", "first", "--status", "failed", "--evidence", "report", "--expect-revision", "2"], owner).body)
    .toMatchObject({ callerSession: owner, ...scope, status: "failed", evidence: "report", expectRevision: 2 });
  expect(parseContinuationCommand(["decide", "id", "--decision", "d", "--action", "extend", "--ref", "approval", "--additional", "2"], undefined).body)
    .toMatchObject({ decisionId: "d", action: "extend", ref: "approval", additional: 2 });
});

test("only human configuration overrides frozen global, plan and gate limits", async () => {
  const f = fixture();
  await expect(f.create({ defaultLimit: 6 })).rejects.toMatchObject({ status: 403 });
  await expect(f.create({ gates: [{ ...quality, limit: 8 }] })).rejects.toMatchObject({ status: 403 });
  for (const defaultLimit of [0, -1, 1.5, 11, null, "2"]) await expect(f.create({ defaultLimit }, null)).rejects.toMatchObject({ status: 400 });
  for (const gates of [[], [quality, quality], [quality, { ...independent, requires: ["unknown"] }], [{ ...quality, failed: 0 }]]) {
    await expect(f.create({ gates })).rejects.toMatchObject({ status: 400 });
  }
  await f.create({ defaultLimit: 3, gates: [quality, { ...independent, limit: 1 }] }, null);
  f.restart();
  expect((await f.get()).record.autonomy?.gates.map(g => g.limit)).toEqual([3, 1]);
});

test("duplicate normalized gate criteria cannot manufacture a second allowance", async () => {
  const f = fixture(), duplicate = { ...independent, criterion: "  ＡBOVE   baseline  " };
  await expect(f.create({ gates: [quality, duplicate] })).rejects.toMatchObject({ status: 400 });
  const { record } = await f.create({ gates: [quality, independent] });
  record.autonomy!.gates[1]!.criterion = duplicate.criterion;
  expect(validateContinuation(record)).toBe(false);
});

test("retained decisions must agree with the corresponding durable gate resolutions", async () => {
  const f = fixture(); await f.create({ defaultLimit: 1 }, null); await f.begin();
  const failed = await f.assess("first", "failed");
  const { record } = await f.decide(failed.record.decisions[0]!.id, "extend", { additional: 1 });
  const resolution = record.decisions[0]!.resolution!;
  if (resolution.by !== "human") throw new Error("expected a human extension");
  resolution.action = "stop"; delete resolution.additional;
  expect(validateContinuation(record)).toBe(false);
  record.decisions = [];
  expect(validateContinuation(record)).toBe(true); // older resolved decisions can expire
});

test("a blocked gate sharing an independent step ID cannot block its assessment", async () => {
  const f = fixture(), other = { gateId: "time", approachId: "other" };
  await f.create({ defaultLimit: 1, gates: [quality, independent] }, null);
  await f.begin(); await f.begin("other", other);
  await f.act("add", { steps: [{ ...step, ...other, id: quality.id }] });
  await f.assess("first", "failed");
  const started = await f.act("start", { stepId: quality.id });
  await f.act("finish", { stepId: quality.id, attemptId: started.result!.attempt!.id, status: "succeeded" });
  const { record } = await f.assess("other", "passed", other);
  expect(record.autonomy!.gates.map(g => g.status)).toEqual(["blocked", "passed"]);
  expect(record.decisions[0]!.resolution).toBeUndefined();
});

test("five evidenced failures charge once, block only dependents and require one human decision", async () => {
  const f = fixture();
  const created = await f.create({ gates: [quality, independent, { id: "ship", criterion: "approved", requires: ["quality"] }] });
  expect(created.record.autonomy?.gates[0]?.limit).toBe(5);
  await f.begin("other", { gateId: "time" });
  await f.act("add", { steps: [{ ...step, gateId: "time", approachId: "other" }] });
  for (let i = 1; i <= 5; i++) {
    const a = `a${i}`;
    const start = await f.begin(a);
    await expect(f.begin("another")).rejects.toThrow();
    await expect(f.assess(a, "failed", { evidence: " " })).rejects.toThrow();
    const opId = uuid(), expectRevision = start.record.revision;
    const [first, second] = await Promise.allSettled([f.assess(a, "failed", { opId, expectRevision }), f.assess(a, "failed", { expectRevision })]);
    expect(first.status).toBe("fulfilled"); expect(second.status).toBe("rejected");
    const replay = await f.assess(a, "failed", { opId, expectRevision });
    expect(replay.record.autonomy!.gates[0]!.failed).toBe(i);
    await expect(f.assess(a, "passed", { opId })).rejects.toMatchObject({ status: 409 });
    expect(replay.record.decisions).toHaveLength(i === 5 ? 1 : 0);
  }
  f.restart();
  await expect(f.begin("sixth")).rejects.toThrow();
  await expect(f.begin("ship", { gateId: "ship" })).rejects.toThrow();
  const blocked = await f.get(), decisionId = blocked.record.decisions[0]!.id;
  expect(blocked.runnable).toEqual(["run"]);
  expect(blocked.record.decisions[0]).toMatchObject({ reason: "gate_reassessment", scope: { kind: "gate", id: "quality" } });
  await expect(f.act("decide", { action: "extend", decisionId, additional: 2, ref: "owner" })).rejects.toMatchObject({ status: 403 });
  await expect(f.decide(decisionId, "extend", { additional: 6 })).rejects.toThrow();
  await expect(f.decide(decisionId, "stop", { stepId: "run" })).rejects.toThrow();
  const extended = await f.decide(decisionId, "extend", { additional: 2 });
  expect(extended.record.autonomy!.gates[0]).toMatchObject({ failed: 5, limit: 7, status: "open" });
  await expect(f.decide(decisionId, "extend", { additional: 1 })).rejects.toThrow();
  await expect(f.decide(decisionId, "stop")).rejects.toThrow();
  await expect(f.begin("sixth", { hypothesis: " A1 " })).rejects.toThrow();
  await f.begin("sixth", { hypothesis: "a1", evidence: "new profile" });
  await f.assess("sixth", "failed");
  await f.begin("last");
  const final = await f.assess("last", "failed");
  expect(final.record.autonomy!.gates[0]).toMatchObject({ failed: 7, limit: 7, status: "blocked" });
});

test("recovery cannot turn an ambiguous failed step into withdrawable pending work", async () => {
  const f = fixture(); await f.create(); await f.begin();
  await f.act("add", { steps: [step] });
  const started = await f.act("start", { stepId: step.id });
  await f.act("finish", { stepId: step.id, attemptId: started.result!.attempt!.id, status: "failed" });
  const blocked = await f.act("escalate", { reason: "ambiguous_side_effect", scope: { kind: "step", id: step.id }, question: "check outcome" });
  await expect(f.act("recover", { ...scope, diagnosis: "timed out", evidence: "trace" })).rejects.toMatchObject({ status: 409 });
  await expect(f.act("withdraw", { stepId: step.id })).rejects.toMatchObject({ status: 409 });
  expect((await f.get()).record).toEqual(blocked.record);
});

test("exhausted recovery cannot add replacement work but already admitted workers can finish", async () => {
  const f = fixture(); await f.create(); await f.begin();
  await f.act("add", { steps: [step, { ...step, id: "parallel" }] });
  for (let i = 0; i <= 3; i++) {
    const start = await f.act("start", { stepId: step.id });
    await f.act("finish", { stepId: step.id, attemptId: start.result!.attempt!.id, status: "failed" });
    if (i < 3) await f.act("recover", { ...scope, diagnosis: "timeout", evidence: "trace" });
  }
  f.restart();
  await expect(f.act("add", { steps: [{ ...step, id: "retry" }] })).rejects.toMatchObject({ status: 409 });
  await expect(f.act("add", { items: [{ ...scope, id: "retry" }] })).rejects.toMatchObject({ status: 409 });
  const start = await f.act("start", { stepId: "parallel" });
  await f.act("finish", { stepId: "parallel", attemptId: start.result!.attempt!.id, status: "succeeded" });
  await f.assess("first", "blocked");
});

test("safe recovery is separate, diagnosed and bounded, including safe step retries", async () => {
  const f = fixture(); await f.create(); await f.begin();
  await expect(f.act("add", { items: [{ id: "unscoped" }] })).rejects.toThrow();
  await f.act("add", { steps: [step], items: [{ id: "worker", childSessionId: child, ...scope }] });
  await f.act("report", { itemId: "worker", status: "failed" }, child);
  await f.act("consume", { itemId: "worker", status: "failed" });
  await expect(f.act("recover", { ...scope, evidence: "error" })).rejects.toThrow();
  for (let n = 0; n <= 3; n++) {
    const start = await f.act("start", { stepId: "run" });
    const failed = await f.act("finish", { stepId: "run", attemptId: start.result!.attempt!.id, status: "failed" });
    expect(failed.record.autonomy?.gates[0]?.failed).toBe(0);
    expect(failed.runnable).toEqual([]);
    await expect(f.act("start", { stepId: "run" })).rejects.toThrow();
    const recover = f.act("recover", { ...scope, diagnosis: "fixture", evidence: "trace" });
    if (n === 3) await expect(recover).rejects.toThrow(); else await recover;
  }
  f.restart();
  await f.assess("first", "blocked");
  await expect(f.begin("relabel", { hypothesis: "first", evidence: "new" })).rejects.toThrow();
  await f.begin("independent");
  const passed = await f.assess("independent", "passed");
  expect(passed.record.autonomy?.gates[0]).toMatchObject({ failed: 0, status: "passed" });
  await f.act("complete", { status: "success", evidence: "verified" });
});

test("drained phases wake for reassessment; terminal conclusions require evidence and survive ordinary pruning", async () => {
  const f = fixture(); await f.create(); await f.begin();
  await expect(f.act("complete")).rejects.toThrow();
  await expect(f.act("set-state", { state: "abandoned" })).rejects.toThrow();
  await f.act("add", { steps: [step] });
  await expect(f.assess("first", "passed")).rejects.toThrow();
  const started = await f.act("start", { stepId: "run" });
  const drained = await f.act("finish", { stepId: "run", attemptId: started.result!.attempt!.id, status: "succeeded" });
  expect(drained.due).toHaveLength(1);
  await expect(f.act("complete", { status: "success", evidence: "step done" })).rejects.toThrow();
  await f.assess("first", "passed");
  await expect(f.act("complete", { status: "success", evidence: "report", expectRevision: undefined })).rejects.toThrow();
  await f.act("complete", { status: "success", evidence: "report" });
  f.restart(8);
  expect((await f.store().list()).records).toHaveLength(0);
  await expect(f.create()).rejects.toThrow();
  expect((await f.get()).record.autonomy!.conclusion).toMatchObject({ status: "success", evidence: "report" });
  await expect(f.begin()).rejects.toThrow();
});

for (const action of ["accept_limitation", "redirect", "stop"]) test(`${action} preserves history without a measured pass or dependent approval`, async () => {
  const f = fixture();
  await f.create({ defaultLimit: 1, gates: [quality, { ...independent, requires: ["quality"] }] }, null);
  await f.begin(); const failed = await f.assess("first", "failed");
  await expect(f.act("complete", { status: "exhausted", evidence: "report" })).rejects.toThrow();
  const decisionId = failed.record.decisions[0]!.id;
  await expect(f.decide(decisionId, action, { ref: "" })).rejects.toThrow();
  const resolved = await f.decide(decisionId, action);
  expect(resolved.record.autonomy?.gates[0]).toMatchObject({ failed: 1, status: action === "accept_limitation" ? "limited" : "stopped" });
  await expect(f.begin("next", { gateId: "time" })).rejects.toThrow();
  await expect(f.act("complete", { status: "success", evidence: "report" })).rejects.toThrow();
  await f.act("complete", { status: "exhausted", evidence: "report" });
});

test("suspension preserves decisions and history, without refilling existing gates", async () => {
  const saved = process.env.WOLFPACK_APPROACH_LIMIT, starts = process.env.WOLFPACK_AUTONOMOUS_STARTS;
  try {
    const f = fixture(); process.env.WOLFPACK_APPROACH_LIMIT = "5.5";
    await expect(f.create()).rejects.toThrow();
    process.env.WOLFPACK_APPROACH_LIMIT = "1"; await f.create(); await f.begin();
    process.env.WOLFPACK_APPROACH_LIMIT = "7"; process.env.WOLFPACK_AUTONOMOUS_STARTS = "0"; f.restart();
    await expect(fixture().create()).rejects.toThrow();
    await expect(f.act("add", { steps: [step] })).rejects.toThrow();
    await expect(f.act("recover", { ...scope, diagnosis: "outage", evidence: "trace" })).rejects.toThrow();
    const failed = await f.assess("first", "failed");
    expect(failed.record.autonomy?.gates[0]).toMatchObject({ failed: 1, limit: 1, status: "blocked" });
    await f.decide(failed.record.decisions[0]!.id, "extend", { additional: 2 });
    await expect(f.begin("second")).rejects.toThrow();
    process.env.WOLFPACK_AUTONOMOUS_STARTS = "1";
    expect((await f.begin("second")).record.autonomy?.gates[0]).toMatchObject({ failed: 1, limit: 3 });
  } finally {
    if (saved === undefined) delete process.env.WOLFPACK_APPROACH_LIMIT; else process.env.WOLFPACK_APPROACH_LIMIT = saved;
    if (starts === undefined) delete process.env.WOLFPACK_AUTONOMOUS_STARTS; else process.env.WOLFPACK_AUTONOMOUS_STARTS = starts;
  }
});

test("the maximum gate fits full-width assessments, three recoveries each and the last resolution", async () => {
  const f = fixture(), wide = "x".repeat(128);
  await f.create({ defaultLimit: 10 }, null);
  for (let n = 0; n < 10; n++) {
    const approachId = "a".repeat(31) + n;
    await f.begin(approachId, { hypothesis: wide.slice(1) + n, difference: wide, test: wide, evidence: wide });
    for (let i = 0; i < 3; i++) await f.act("recover", { ...scope, approachId, diagnosis: wide, evidence: wide });
    await f.assess(approachId, "failed", { evidence: wide, lessons: wide, direction: wide, cost: wide, risks: wide });
  }
  f.restart();
  const record = (await f.get()).record;
  expect(record.autonomy!.gates[0]!.failed).toBe(10);
  await f.decide(record.decisions[0]!.id, "stop", { ref: wide });
  await f.act("complete", { status: "exhausted", evidence: wide });
});

test("ordinary admission cannot strand reassessment when decision slots or record bytes run low", async () => {
  const f = fixture(); await f.create({ gates: [quality, independent], defaultLimit: 1 }, null);
  await f.begin(); await f.begin("parallel", { gateId: "time" });
  const other = { gateId: "time", approachId: "parallel" };
  await f.act("add", { steps: Array.from({ length: 14 }, (_, i) => ({ ...step, ...other, id: "s" + i, gate: "human", title: "a".repeat(200) })) });
  await f.store().transact(f.id, r => evaluateContinuation(r, facts));
  const before = await f.get();
  expect(before.record.decisions).toHaveLength(12);
  await expect(f.act("add", { items: Array.from({ length: 14 }, (_, i) => ({ ...other, id: "i" + i, resultRef: "/" + "r".repeat(3100) })) })).rejects.toThrow("capacity");
  expect(await f.get()).toEqual(before);
  const blocked = await f.assess("first", "failed");
  const reassessment = blocked.record.decisions.find(d => d.reason === "gate_reassessment")!;
  await f.decide(reassessment.id, "stop", { ref: "x".repeat(128) });
});

test("resolve uncertain effects before diagnosed recovery, without a free retry", async () => {
  const f = fixture();
  await f.create(); await f.begin(); await f.act("add", { steps: [step] });
  await f.act("start", { stepId: step.id });
  const blocked = await f.act("escalate", { reason: "ambiguous_side_effect", scope: { kind: "step", id: step.id }, question: "check outcome" });
  const decisionId = blocked.record.decisions[0]!.id;
  await expect(f.act("decide", { decisionId, action: "retry" }, null)).rejects.toThrow();
  await f.act("decide", { decisionId, action: "mark_failed" }, null);
  expect((await f.get()).runnable).toEqual([]);
  const recovered = await f.act("recover", { ...scope, diagnosis: "not submitted", evidence: "logs" });
  expect(recovered.runnable).toEqual([step.id]);
});

test("recovery shows an acknowledged failure again while its reminder still blocks the step", async () => {
  const f = fixture(); await f.create(); await f.begin(); await f.act("add", { steps: [step] });
  const started = await f.act("start", { stepId: step.id });
  await f.act("finish", { stepId: step.id, attemptId: started.record.steps[0]!.attempt!.id, status: "failed" });
  const reminder = uuid();
  await f.store().transact(f.id, record => {
    openDecision(record, "no_progress_after_wake", { kind: "step", id: step.id }, new Date(now).toISOString(), reminder);
  });
  const state = async () => projectContinuationOwner([(await f.get()).record], owner, false).state;
  expect(await state()).toBe("blocked");
  await f.decide(reminder, "acknowledge", { ref: undefined });
  expect(await state()).toBe("active");

  const recovered = await f.act("recover", { ...scope, diagnosis: "fixture", evidence: "trace" });
  // Recovery is not permission to clear the reminder, so the owner cannot start and must not look idle by choice.
  expect(recovered.runnable).toEqual([]);
  expect(await state()).toBe("stalled");
  const open = recovered.record.decisions.filter(d => !d.resolution);
  expect(open).toHaveLength(1);
  expect(open[0]).toMatchObject({ scope: { kind: "step", id: step.id }, notify: { state: "pending", attempts: 0 } });
  expect(open[0]!.id).not.toBe(reminder);
  f.restart();
  expect((await f.decide(open[0]!.id, "retry_wake", { ref: undefined })).runnable).toEqual([step.id]);
});

test("handoff cannot reissue a failed recovery after the third attempt", async () => {
  const f = fixture(); await f.create(); await f.begin(); await f.act("add", { steps: [step] });
  for (let n = 0; n < 3; n++) {
    const started = await f.act("start", { stepId: "run" });
    await f.act("finish", { stepId: "run", attemptId: started.result!.attempt!.id, status: "failed" });
    await f.act("recover", { ...scope, diagnosis: "fixture", evidence: "trace" });
  }
  await f.act("start", { stepId: "run" });
  f.dead.add(owner);
  await f.store().transact(f.id, r => evaluateContinuation(r, { ...facts, owner: { ...facts.owner, alive: false } }));
  const decisionId = (await f.get()).record.decisions[0]!.id;
  const transferred = await f.act("decide", { decisionId, action: "replace_owner", newSessionId: child }, null);
  expect(transferred.runnable).toEqual([]);
  await expect(f.act("start", { stepId: "run" }, child)).rejects.toThrow();
});

test("a late push callback cannot change a terminal autonomous record", async () => {
  const f = fixture(); await f.create({ defaultLimit: 1 }, null); await f.begin();
  await f.assess("first", "failed");
  let terminal: Continuation | undefined;
  const after = await notifyDecisions(f.store(), f.id, { getSubscriptionCount: () => 1, sendPush: async () => {
    terminal = (await f.act("set-state", { state: "abandoned" }, null)).record;
    return { sent: 1, failed: 0, pruned: 0 };
  } }, Date.now);
  expect(terminal).toEqual(after);
});

test("a drained independent gate remains actionable during a registered wait", async () => {
  const f = fixture();
  await f.create({ gates: [quality, independent] });
  await f.begin();
  await f.act("add", { items: [{ ...scope, id: "waiting", deadline: new Date(now + 60_000).toISOString() }] });
  const free = await f.begin("parallel", { gateId: "time" });
  expect(free.due).toHaveLength(1);
  const wait = await f.assess("parallel", "passed", { gateId: "time" });
  expect(wait.due).toEqual([]);
  expect(wait.summary).toBe("waiting");
});

test("late outcomes cannot reopen a closed scope or change the meaning of a measured pass", async () => {
  const f = fixture(); await f.create(); await f.begin();
  await f.act("add", { items: [{ ...scope, id: "worker", childSessionId: child }] });
  const opId = uuid();
  await f.act("report", { itemId: "worker", status: "completed", opId }, child);
  await f.act("consume", { itemId: "worker", status: "completed" });
  const pass = await f.assess("first", "passed");
  await f.act("report", { itemId: "worker", status: "completed", opId }, child);
  await expect(f.act("report", { itemId: "worker", status: "failed" }, child)).rejects.toThrow();
  expect((await f.get()).record).toEqual(pass.record);
});

test("no silent downgrade, stale or ambiguous objective transfer", async () => {
  const f = fixture(); const { record } = await f.create();
  await expect(f.create({}, child)).rejects.toThrow();
  await expect(f.begin("first", { expectRevision: undefined })).rejects.toThrow();
  await expect(f.begin("first", { expectRevision: 0 })).rejects.toThrow();
  delete record.autonomy;
  expect(validateContinuation(record)).toBe(false);
});

test("pause, owner transfer, corrupted counters and quarantine never renew the budget", async () => {
  const f = fixture(); await f.create(); await f.begin(); await f.assess("first", "failed");
  await f.act("set-state", { state: "paused" }, null);
  await expect(f.begin("second")).rejects.toThrow();
  await f.act("set-state", { state: "active" }, null);
  f.dead.add(owner);
  await f.store().transact(f.id, record => evaluateContinuation(record, { ...facts, owner: { ...facts.owner, alive: false } }));
  const decision = (await f.get()).record.decisions.find(d => d.reason === "owner_gone")!;
  const { record } = await f.act("decide", { decisionId: decision.id, action: "replace_owner", newSessionId: child }, null);
  expect(record.autonomy?.gates[0]?.failed).toBe(1);
  await expect(f.begin("second")).rejects.toMatchObject({ status: 403 });
  record.autonomy!.gates[0]!.failed = 0;
  expect(validateContinuation(record)).toBe(false);
  writeFileSync(join(f.root, `${record.id}.json`), JSON.stringify(record)); f.restart();
  await expect(f.create({}, child)).rejects.toThrow();
});
