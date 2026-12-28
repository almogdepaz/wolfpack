import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrokerBackend } from "../../src/server/broker-backend.js";
import { createChildEventDelivery } from "../../src/server/child-event-delivery.js";
import { ContinuationRuntime } from "../../src/continuation/runtime.js";
import { ContinuationGateway, type ContinuationSession } from "../../src/continuation/gateway.js";
import { ContinuationStore } from "../../src/continuation/store.js";
import { createContinuation, ContinuationError, openDecision, runnableSteps } from "../../src/continuation/domain.js";
import { writePrivateFile } from "../../src/persistence.js";
import { createSessionDeath } from "../../src/server/session-death.js";
import { createViewerInput } from "../../src/server/viewer-input.js";
import { notifyProgramStatusChanged, notifySessionTable, nextSessionFactMark } from "../../src/server/program-status-signal.js";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
function testRuntime(options: ConstructorParameters<typeof ContinuationRuntime>[0]) {
  const previous = process.env.WOLFPACK_TEST;
  process.env.WOLFPACK_TEST = "1";
  try { return new ContinuationRuntime(options); }
  finally {
    if (previous === undefined) delete process.env.WOLFPACK_TEST;
    else process.env.WOLFPACK_TEST = previous;
  }
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "continuation-runtime-"));
  const owner = Bun.randomUUIDv7(), death = createSessionDeath(), store = new ContinuationStore(root);
  const sessions = new Map<string, ContinuationSession>([[owner, { sessionId: owner, alive: true, projectPath: root }]]);
  let now = 1_800_000_000_000, enabled = true;
  const calls: string[] = [];
  const viewerInput = createViewerInput(() => now);
  const runtime = testRuntime({ store, sessions, sessionDeath: death, now: () => now,
    seed: async id => ({ sessionId: id, name: "owner", projectPath: root, alive: true, programStatus: { id: "", state: "idle", updatedAtMs: now } }),
    typedNotes: () => enabled, lastViewerInputAt: viewerInput.lastViewerInputAt, onViewerSubmission: viewerInput.onViewerSubmission,
    flush: async id => { calls.push(id); return { kind: "busy" }; } });
  cleanup.push(() => { runtime.dispose(); rmSync(root, { recursive: true, force: true }); });
  await runtime.initialize();
  const gateway = new ContinuationGateway({ store, session: id => sessions.get(id), dead: id => sessions.get(id)?.alive === false,
    now: () => now, committed: (id, owner) => runtime.mutated(id, owner) });
  const created = await gateway.execute("create", { callerSession: owner, opId: Bun.randomUUIDv7(), goal: "goal", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "approved" }] });
  await runtime.idle();
  const table = (mark: number, state: "idle" | "working" | null = "idle", stamp = now) => notifySessionTable([{ name: "owner", alive: true,
    identity: { wolfpackSessionId: owner, wolfpackSessionName: "owner", projectPath: root, agentKind: "shell", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() },
    ...(state && { programStatus: { id: "", state, updatedAtMs: stamp } }) }], mark, death);
  const command = async (verb: string, fields: Record<string, unknown>) => {
    const view = await gateway.execute(verb, { id: created.record.id, callerSession: owner, opId: Bun.randomUUIDv7(), ...fields });
    await runtime.idle();
    return view;
  };
  return { root, runtime, gateway, command, store, sessions, table, owner, death, calls, viewerInput, id: created.record.id, setEnabled: (v: boolean) => { enabled = v; }, advance: async (ms: number, evaluate = true) => { now += ms; if (evaluate) runtime.evaluate(created.record.id); await runtime.idle(); }, now: () => now };
}
async function stalledAttempt(outcome: "submitted" | "pasted_not_submitted" | "unverified" = "submitted", exhaust = false) {
  const f = await fixture();
  await f.command("add", { steps: [{ id: "verify", title: "verify", gate: "approved", rerun: "safe", approvalRef: "plan", after: ["check"] }] });
  await f.command("start", { stepId: "check" });
  const backend = Object.create(BrokerBackend.prototype) as BrokerBackend;
  Object.assign(backend, {
    client: { writeInput: () => {} }, viewerInput: f.viewerInput, idToAgentKind: new Map(),
    nameToId: new Map([["owner", f.owner], ["other", Bun.randomUUIDv7()]]),
  });
  const write = (text: string, session = "owner") => expect(backend.writeToTerminal(session, Buffer.from(text))).toBe(true);
  await f.advance(61_000);
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(p => p.reason)).toEqual(["open_attempt"]);
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome, observedMs: 0 });
  await f.runtime.idle();
  if (exhaust) {
    notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() }, f.death);
    await f.runtime.idle();
    await f.advance(45_000);
    const second = await f.runtime.take(f.owner, f.now());
    expect(second.map(p => p.reason)).toEqual(["open_attempt"]);
    await f.runtime.commit(f.owner, second, { delivery: "delivered", outcome, observedMs: 0 });
    await f.runtime.idle();
  }
  await f.advance(599_999);
  write("stale draft");
  await f.advance(1);
  const stalled = await f.store.get(f.id);
  expect(stalled.decisions).toMatchObject([{ reason: "no_progress_after_wake", scope: { kind: "step", id: "check" } }]);
  await f.advance(1, false);
  write("\r");
  await f.runtime.idle();
  expect((await f.store.get(f.id)).decisions).toEqual(stalled.decisions);
  return { ...f, write, backend, stalled, pointers, key: pointers[0]!.key };
}

test("a structured answer survives restart and frees only the ordinary owner wake", async () => {
  const f = await fixture();
  const choices = [{ id: "internal", label: "Internal" }, { id: "beta", label: "Beta", detail: "Invite the testers" }];
  await f.command("escalate", { reason: "owner_request", scope: { kind: "record" }, question: "Which track?", choices });
  await f.advance(61_000);
  expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
  const asked = await f.store.get(f.id);
  const answer = { id: f.id, decisionId: asked.decisions[0]!.id, action: "answer", choiceId: "beta", expectRevision: asked.revision, opId: Bun.randomUUIDv7() };
  // An agent, including the owner that asked, cannot answer for the human.
  await expect(f.gateway.execute("decide", { ...answer, callerSession: f.owner })).rejects.toMatchObject({ status: 403 });
  await expect(f.gateway.execute("decide", { ...answer, expectRevision: asked.revision - 1 })).rejects.toMatchObject({ status: 409 });
  await expect(f.gateway.execute("decide", { ...answer, text: "Nightly" })).rejects.toMatchObject({ status: 400 });
  expect(await f.store.get(f.id)).toEqual(asked);
  f.calls.length = 0;
  await f.gateway.execute("decide", answer);
  await f.runtime.idle();
  // The owner reads the exact choice, also after a server restart.
  const [decision] = (await new ContinuationStore(f.root).get(f.id)).decisions;
  expect(decision).toMatchObject({ choices, question: "Which track?", resolution: { action: "answer", choiceId: "beta", by: "human" } });
  expect(f.calls).toEqual([f.owner]);
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(p => [p.reason, p.nodeId])).toEqual([["approved_step", "check"]]);
  expect((await f.store.get(f.id)).steps[0]).toMatchObject({ status: "pending", attempt: null });
});

test("an answer never wakes the owner to repeat failed work; an explicit retry does", async () => {
  const f = await fixture();
  const attemptId = Bun.randomUUIDv7();
  await f.command("start", { stepId: "check", opId: attemptId });
  await f.command("finish", { stepId: "check", attemptId, status: "failed" });
  await f.command("escalate", { reason: "owner_request", scope: { kind: "record" }, question: "Which track?", choices: [{ id: "a", label: "A" }, { id: "b", label: "B" }] });
  const human = async (verb: string, fields: Record<string, unknown>) => {
    await f.gateway.execute(verb, { id: f.id, opId: Bun.randomUUIDv7(), ...fields });
    await f.runtime.idle();
  };
  const asked = await f.store.get(f.id);
  await human("decide", { decisionId: asked.decisions[0]!.id, action: "answer", choiceId: "b", expectRevision: asked.revision });
  await human("set-state", { state: "paused" });
  await human("set-state", { state: "active" });
  await f.advance(61_000);
  await f.advance(3_600_000);
  expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
  const held = await new ContinuationStore(f.root).get(f.id);
  expect(held.steps[0]).toMatchObject({ status: "failed", attempt: { id: attemptId, n: 1 } });
  expect(held.decisions[0]).toMatchObject({ resolution: { action: "answer", choiceId: "b" } });
  // The human sees one blocked step, not a silent stop.
  const open = held.decisions.filter(d => !d.resolution);
  expect(open).toMatchObject([{ reason: "no_progress_after_wake", scope: { kind: "step", id: "check" } }]);
  await human("decide", { decisionId: open[0]!.id, action: "retry" });
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(p => [p.reason, p.nodeId])).toEqual([["approved_step", "check"]]);
});

test("only submitted viewer text on the owner retires a stalled attempt without skipping verification", async () => {
  const f = await stalledAttempt();
  f.write("\r");
  f.write("go\r", "other");
  await f.backend.send("owner", "go");
  for (const text of ["\x1b[A", "\r", "\x1b[<64;1;1M", "\r", "   \r", "\u200b\r", "x", "\x7f", "\r", "x", "\x03", "\r", "g", "o"]) f.write(text);
  await f.runtime.idle();
  expect((await f.store.get(f.id)).decisions).toEqual(f.stalled.decisions);
  f.write("\r");
  await f.runtime.idle();
  const resumed = await new ContinuationStore(f.root).get(f.id);
  expect(resumed.decisions).toEqual([{ ...f.stalled.decisions[0], resolution: {
    action: "superseded_by_progress", by: "server", source: "viewer_submission", at: new Date(f.now()).toISOString(),
  } }]);
  expect(resumed.revision).toBe(f.stalled.revision + 1);
  expect(resumed.steps).toEqual(f.stalled.steps);
  expect(resumed.ops).toEqual(f.stalled.ops);
  expect(resumed.wake.keys[f.key]).toMatchObject({ ...f.stalled.wake.keys[f.key], counting: true, settledMsSinceAttempt: 0 });
  await expect(f.gateway.execute("decide", { id: f.id, opId: Bun.randomUUIDv7(), decisionId: resumed.decisions[0]!.id, action: "skip" })).rejects.toThrow("superseded");
  await f.command("finish", { stepId: "check", attemptId: resumed.steps[0]!.attempt!.id, status: "succeeded" });
  expect(runnableSteps(await f.store.get(f.id)).map(step => step.id)).toEqual(["verify"]);
});

for (const outcome of ["submitted", "pasted_not_submitted", "unverified"] as const) test(`viewer resume preserves ${outcome} wake history and rearms only after fresh settled time`, async () => {
  const f = await stalledAttempt(outcome, outcome === "submitted");
  f.write("go\r");
  await f.runtime.idle();
  f.runtime.dispose();
  const store = new ContinuationStore(f.root);
  const runtime = testRuntime({ ...f.runtime.options, store });
  cleanup.unshift(() => runtime.dispose());
  await runtime.initialize();
  notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() }, f.death);
  await runtime.idle();
  await runtime.testHooks!.advance(599_999);
  expect(await runtime.take(f.owner, runtime.now())).toEqual([]);
  expect(await runtime.allows(f.owner, f.pointers)).toBe(false);
  const resumed = await store.get(f.id);
  expect(resumed.decisions.map(d => d.resolution?.by)).toEqual(["server"]);
  expect(resumed.wake.keys[f.key]).toMatchObject({ attempts: outcome === "submitted" ? 2 : 1, sendOutcome: outcome,
    generation: f.stalled.steps[0]!.gen, settledMsSinceAttempt: 599_999 });
  await runtime.testHooks!.advance(1);
  const reopened = await store.get(f.id);
  expect(reopened.decisions.filter(d => !d.resolution).map(d => d.reason)).toEqual(["no_progress_after_wake"]);
  expect(reopened.decisions[1]!.id).not.toBe(f.stalled.decisions[0]!.id);
});

test("viewer resume preserves pending push evidence without retrying the retired question", async () => {
  const f = await stalledAttempt();
  f.runtime.dispose();
  let pushes = 0;
  const runtime = testRuntime({ ...f.runtime.options, push: { getSubscriptionCount: () => 1,
    sendPush: async () => { pushes++; return { sent: 0, failed: 1, pruned: 0 }; } } });
  cleanup.unshift(() => runtime.dispose());
  await runtime.initialize();
  notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() }, f.death);
  await runtime.idle();
  const [before] = (await f.store.get(f.id)).decisions;
  expect(before!.notify).toMatchObject({ state: "pending", attempts: 1 });
  f.write("go\r");
  await runtime.idle();
  await runtime.testHooks!.advance(60_001);
  expect(pushes).toBe(1);
  const [after] = (await f.store.get(f.id)).decisions;
  expect(after!.resolution?.by).toBe("server");
  expect(after!.notify).toEqual(before!.notify);
});

for (const scenario of ["other plan", "second started step", "another due step", "paused", "explicit request", "human gate", "ambiguous effect", "generation changed", "attempt changed"]) {
  test(`viewer submission does not infer a target: ${scenario}`, async () => {
    const f = await stalledAttempt();
    switch (scenario) {
      case "other plan":
        await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "second plan" });
        break;
      case "another due step": case "second started step":
        await f.command("add", { steps: [{ id: "other", title: "other", gate: "approved", rerun: "safe", approvalRef: "plan" }] });
        if (scenario === "second started step") await f.command("start", { stepId: "other" });
        break;
      case "paused": await f.command("set-state", { state: "paused", callerSession: null }); break;
      case "human gate": await f.command("add", { steps: [{ id: "publish", title: "publish", gate: "human", rerun: "never" }] }); break;
      case "explicit request": case "ambiguous effect":
        await f.command("escalate", { reason: scenario === "explicit request" ? "owner_request" : "ambiguous_side_effect",
          scope: { kind: "step", id: "check" }, question: "What next?" });
        break;
      case "generation changed": await f.store.transact(f.id, r => { r.steps[0]!.gen++; }); break;
      case "attempt changed": await f.store.transact(f.id, r => { r.steps[0]!.attempt!.id = Bun.randomUUIDv7(); }); break;
    }
    const before = await f.store.get(f.id);
    f.write("go\r");
    await f.runtime.idle();
    expect(await f.store.get(f.id)).toEqual(before);
  });
}

for (const order of ["before", "after"]) test(`missing program status ${order} viewer submission cannot silently strand the Plan`, async () => {
  const f = await stalledAttempt();
  const clear = async () => { f.table(nextSessionFactMark(), null); await f.runtime.idle(); };
  if (order === "before") await clear();
  f.write("go\r");
  await f.runtime.idle();
  if (order === "after") await clear();
  await f.advance(3_600_000);
  const record = await f.store.get(f.id);
  const open = record.decisions.filter(d => !d.resolution);
  if (order === "before") expect(open).toEqual(f.stalled.decisions);
  else expect(open).toMatchObject([{ reason: "wake_undelivered", detail: "no_program_status" }]);
});

async function expectReplacementWake(f: Awaited<ReturnType<typeof fixture>>, id: string, reason: "approved_step" | "open_attempt") {
  const resumed = await f.store.get(id);
  f.sessions.get(f.owner)!.alive = false;
  f.death.noteSessionAlive(f.owner);
  f.death.noteSessionExit(f.owner);
  await f.runtime.idle();
  const gone = (await f.store.get(id)).decisions.find(d => !d.resolution && d.reason === "owner_gone")!;
  const next = Bun.randomUUIDv7();
  f.sessions.set(next, { sessionId: next, alive: true, projectPath: f.root });
  await f.gateway.execute("decide", { id, opId: Bun.randomUUIDv7(), decisionId: gone.id, action: "replace_owner", newSessionId: next });
  await f.runtime.idle();
  await f.advance(61_000, false);
  const pointers = await f.runtime.take(next, f.now());
  expect(pointers.map(p => p.reason)).toEqual([reason]);
  const transferred = await f.store.get(id);
  expect(transferred.steps).toEqual(resumed.steps);
  expect(transferred.autonomy).toEqual(resumed.autonomy);
  expect(transferred.wake.keys[pointers[0]!.key]!.attempts).toBe(2);
}

for (const ack of [true, false]) test(`failure after a stall is fresh attention without retry (acknowledged: ${ack})`, async () => {
  const f = await stalledAttempt();
  const previous = f.stalled.decisions[0]!;
  if (ack) await f.command("decide", { decisionId: previous.id, callerSession: null, action: "acknowledge", expectRevision: f.stalled.revision });
  f.write("stale");
  await f.advance(1, false);
  const finish = { stepId: "check", attemptId: f.stalled.steps[0]!.attempt!.id, status: "failed" };
  await f.command("finish", finish);
  await f.advance(1, false);
  f.write("\r");
  await f.runtime.idle();
  const after = await new ContinuationStore(f.root).get(f.id);
  const alert = after.decisions.find(d => !d.resolution)!;
  expect(alert.id).not.toBe(previous.id);
  expect(alert.acknowledgedAt).toBeUndefined();
  expect(alert.notify).toEqual({ state: "pending", attempts: 0 });
  expect((await f.command("finish", finish)).record.decisions).toEqual(after.decisions);
  expect(runnableSteps(after)).toEqual([]);
  f.write("continue\r");
  await f.runtime.idle();
  const seen = await f.store.get(f.id);
  expect(seen.decisions.find(d => d.id === alert.id)?.acknowledgedAt).toBeTruthy();
  expect(seen.steps).toEqual(after.steps);
  expect(runnableSteps(seen)).toEqual([]);
  expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
});

for (const rerun of ["safe", "never"]) test(`terminal follow-through acknowledges a ${rerun} failure beside a paused Plan but cannot trigger a retry`, async () => {
  const f = await fixture();
  if (rerun === "never") {
    await f.command("add", { steps: [{ id: "publish", title: "Publish", gate: "human", rerun },
      { id: "verify", title: "Verify", gate: "approved", approvalRef: "approved", rerun: "safe", after: ["publish"] }] });
    const check = await f.command("start", { stepId: "check" });
    await f.command("finish", { stepId: "check", attemptId: check.record.steps[0]!.attempt!.id, status: "succeeded" });
    const gate = (await f.store.get(f.id)).decisions.find(d => !d.resolution)!;
    await f.command("decide", { decisionId: gate.id, action: "approve", callerSession: null });
  }
  const other = await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "separate" });
  await f.gateway.execute("set-state", { id: other.record.id, opId: Bun.randomUUIDv7(), state: "paused" });
  const stepId = rerun === "safe" ? "check" : "publish";
  const started = await f.command("start", { stepId });
  await f.command("finish", { stepId, attemptId: started.record.steps.find(s => s.id === stepId)!.attempt!.id, status: "failed" });
  await f.advance(61_000);
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(p => p.reason)).toEqual([rerun === "safe" ? "approved_step" : "dead_end"]);
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
  await f.runtime.idle();
  await f.advance(600_000);
  const blocked = await f.store.get(f.id);
  expect(blocked.decisions.at(-1)?.reason).toBe("no_progress_after_wake");
  await f.advance(1, false);
  f.viewerInput.noteViewerWrite(f.owner, Buffer.from("continue\r"));
  await f.runtime.idle();
  const after = await new ContinuationStore(f.root).get(f.id);
  expect(after.decisions.at(-1)?.acknowledgedAt).toBe(new Date(f.now()).toISOString());
  expect(after.decisions.at(-1)?.resolution).toBeUndefined();
  expect(after.steps).toEqual(blocked.steps);
  expect(after.wake.keys).toEqual(blocked.wake.keys);
  expect(runnableSteps(after)).toEqual([]);
  await f.advance(600_001);
  expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
  expect((await f.store.get(other.record.id)).state).toBe("paused");
});

async function resumedPendingStep() {
  const f = await fixture();
  await f.advance(61_000);
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(p => p.reason)).toEqual(["approved_step"]);
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
  await f.runtime.idle();
  await f.advance(600_000);
  const stalled = await f.store.get(f.id);
  expect(stalled.decisions).toMatchObject([{ reason: "no_progress_after_wake" }]);
  await f.advance(1, false);
  f.viewerInput.noteViewerWrite(f.owner, Buffer.from("go\r"));
  await f.runtime.idle();
  const resumed = await new ContinuationStore(f.root).get(f.id);
  expect(resumed.steps).toEqual(stalled.steps);
  expect(resumed.decisions[0]!.resolution).toMatchObject({ source: "viewer_submission", by: "server" });
  expect(runnableSteps(resumed).map(s => s.id)).toEqual(["check"]);
  expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
  return f;
}

test("viewer submission releases a never-started approved step without starting it", async () => {
  const f = await resumedPendingStep();
  const started = await f.command("start", { stepId: "check" });
  expect(started.record.steps[0]!.attempt?.n).toBe(1);
});

test("a replacement owner still receives the approved step after viewer resume", async () => {
  const f = await resumedPendingStep();
  await expectReplacementWake(f, f.id, "approved_step");
});

test("viewer resume preserves the autonomous attempt and lets a replacement owner inspect it", async () => {
  const f = await fixture(), id = Bun.randomUUIDv7();
  await f.command("set-state", { state: "abandoned" });
  await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "implement", autonomy: {
    objectiveId: id, criteria: "tested", authority: "test", source: "request", constraints: "local", leads: "code", gates: [{ id: "build", criterion: "tested" }],
  } });
  const scope = { gateId: "build", approachId: "first" };
  await f.command("approach", { ...scope, id, expectRevision: 1, hypothesis: "fix", difference: "first", test: "check", evidence: "red" });
  await f.command("add", { id, steps: ["implement", "verify"].map(step => ({ ...scope, id: step, title: step, gate: "approved", rerun: "safe",
    approvalRef: "plan", after: step === "verify" ? ["implement"] : [] })) });
  await f.command("start", { id, stepId: "implement" });
  await f.advance(61_000, false);
  const pointers = await f.runtime.take(f.owner, f.now());
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
  await f.runtime.idle();
  await f.advance(600_000, false);
  f.runtime.evaluate(id);
  await f.runtime.idle();
  const before = await f.store.get(id);
  expect(before.decisions.map(d => d.reason)).toEqual(["no_progress_after_wake"]);
  await f.advance(1, false);
  f.viewerInput.noteViewerWrite(f.owner, Buffer.from("go\n"));
  await f.runtime.idle();
  const resumed = await f.store.get(id);
  expect(resumed.decisions[0]!.resolution?.by).toBe("server");
  expect(resumed.steps).toEqual(before.steps);
  expect(resumed.autonomy).toEqual(before.autonomy);
  await expectReplacementWake(f, id, "open_attempt");
});

for (const count of [17, 32]) test(`${count} durable gates drain through resolution mutations and expose capacity health`, async () => {
  const f = await fixture();
  const created = await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "gates",
    steps: Array.from({ length: count }, (_, n) => ({ id: `gate-${n}`, title: "gate", gate: "human", rerun: "never" })) });
  await f.runtime.idle();
  expect((await f.gateway.list(f.owner)).capacityLimited).toContain(created.record.id);
  let resolved = 0;
  while (resolved < count) {
    const record = await f.store.get(created.record.id), open = record.decisions.filter(d => !d.resolution);
    expect(open.length).toBeGreaterThan(0); expect(open.length).toBeLessThanOrEqual(14);
    for (const decision of open) {
      await f.gateway.execute("decide", { id: record.id, opId: Bun.randomUUIDv7(), decisionId: decision.id, action: "approve" });
      await f.runtime.idle(); resolved++;
    }
  }
  expect((await f.gateway.list(f.owner)).capacityLimited).not.toContain(created.record.id);
  const restarted = await new ContinuationStore(f.root).get(created.record.id);
  expect(restarted.steps.filter(step => step.approval?.by === "human")).toHaveLength(count);
});

test("multi-record preparation isolates a later failure and rebuilds reservation deadlines", async () => {
  const f = await fixture();
  const second = await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "second", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  await f.runtime.idle(); await f.advance(61_000);
  const transact = f.store.transact.bind(f.store);
  f.store.transact = async (id, operation) => transact(id, async record => {
    const result = await operation(record);
    if (id === second.record.id) throw new Error("second record unavailable");
    return result;
  });
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(p => p.recordId)).toEqual([f.id]);
  expect((await f.store.get(second.record.id)).wake.keys).toEqual({});
  expect(f.runtime.testHooks!.snapshot().timerAt).toBeGreaterThan(f.now());
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
  expect((await f.store.get(f.id)).wake.keys[pointers[0]!.key]!.sendOutcome).toBe("submitted");
});

test("a failed first commit does not prevent the later record receiving its delivery result", async () => {
  const f = await fixture();
  const second = await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "second", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  await f.runtime.idle(); await f.advance(61_000);
  const pointers = await f.runtime.take(f.owner, f.now()); expect(pointers).toHaveLength(2);
  const transact = f.store.transact.bind(f.store);
  f.store.transact = async (id, operation) => transact(id, async record => {
    const result = await operation(record);
    if (id === f.id) throw new Error("first commit unavailable");
    return result;
  });
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
  const later = pointers.find(p => p.recordId === second.record.id)!;
  expect((await f.store.get(second.record.id)).wake.keys[later.key]!.sendOutcome).toBe("submitted");
});

test("a reservation arms no-progress and a generic send exception retains every uncertain attempt", async () => {
  const f = await fixture();
  await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "second", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  await f.runtime.idle(); await f.advance(61_000);
  let reservedDeadline: number | undefined;
  const service = createChildEventDelivery({ hostEnvelope: async () => ({ kind: "unsupported" }),
    send: async () => { reservedDeadline = f.runtime.testHooks!.snapshot().timerAt; throw new Error("before any PTY byte"); },
    typedNotesEnabled: () => true, lastViewerInputAt: () => undefined, childEventConsumed: () => false, now: f.now, continuation: f.runtime,
    resolveParent: () => ({ sessionId: f.owner, name: "owner", alive: true, runtimeState: { state: "idle", authority: "program", freshness: "fresh", stale: false } }) });
  try { await service.flush(f.owner); await f.runtime.idle(); }
  finally { service.dispose(); }
  expect(reservedDeadline).toBe(f.now() + 600_000);
  for (const record of (await f.store.list()).records) expect(Object.values(record.wake.keys)[0]).toMatchObject({ attempts: 1, phase: "written", sendOutcome: "unverified" });
});

for (const guardAt of [1, 2]) for (const throws of [false, true]) test(`real backend guard ${throws ? "error" : "refusal"} at write ${guardAt} preserves write evidence`, async () => {
  const f = await fixture(); await f.advance(61_000);
  const bytes: string[] = [];
  const backend = Object.create(BrokerBackend.prototype) as BrokerBackend;
  Object.assign(backend, {
    viewerInput: f.viewerInput,
    client: { writeInput: (_id: string, data: Uint8Array) => { bytes.push(new TextDecoder().decode(data)); } },
    onSessionLifecycleById: () => () => {}, registerOutputSubscriber: () => ({ ready: Promise.resolve({ ok: true }), unsubscribe: () => {}, canAuthorizeInput: () => true }),
    claudeWriteTails: new Map(), idToInfo: new Map([[f.owner, { name: "owner", alive: true }]]), separateEnter: () => true,
    onProgramStatusById: () => () => {}, rootProgramStatusWithin: async () => ({ alive: true, record: { id: "", state: "idle", updatedAtMs: 1 } }),
  });
  const get = f.store.get.bind(f.store); let checks = 0;
  f.store.get = async id => {
    if (++checks === guardAt) {
      if (throws) throw new ContinuationError(503, "CONTINUATION_UNCERTAIN", "guard read fault");
      const record = await get(id); record.owner.sessionId = Bun.randomUUIDv7(); return record;
    }
    return get(id);
  };
  const service = createChildEventDelivery({ hostEnvelope: async () => ({ kind: "unsupported" }),
    send: (id, name, text, guard) => backend.sendAndObserveSubmission(id, { sessionName: name, text, noEnter: false, observeMs: 2000, ensureSubmitted: true, writeGuard: guard }),
    typedNotesEnabled: () => true, lastViewerInputAt: () => undefined, childEventConsumed: () => false, now: f.now, continuation: f.runtime,
    resolveParent: () => f.runtime.parent(f.owner) });
  try { await service.flush(f.owner); await f.runtime.idle(); }
  finally { service.dispose(); f.store.get = get; }
  expect(bytes).toHaveLength(guardAt - 1);
  const keys = (await get(f.id)).wake.keys;
  if (guardAt === 1) expect(keys).toEqual({});
  else {
    expect(Object.values(keys)[0]).toMatchObject({ attempts: 1, phase: "written" });
    expect(["pasted_not_submitted", "unverified"]).toContain(Object.values(keys)[0]!.sendOutcome ?? "missing");
    for (let episode = 0; episode < 2; episode++) {
      notifyProgramStatusChanged(f.owner, { id: "", state: "working", updatedAtMs: f.now() + 1 }, f.death);
      await f.advance(1000);
      notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() }, f.death);
      await f.runtime.idle(); await f.advance(61_000);
      expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
    }
  }
});

test("startup permits the final write for an interrupted attempt but never for recorded uncertain outcomes", async () => {
  for (const outcome of [undefined, "pasted_not_submitted", "unverified"] as const) {
    const f = await fixture(); await f.advance(61_000);
    const first = await f.runtime.take(f.owner, f.now()); expect(first).toHaveLength(1);
    if (outcome) await f.store.transact(f.id, record => {
      record.wake.keys[first[0]!.key]!.phase = "written";
      record.wake.keys[first[0]!.key]!.sendOutcome = outcome;
    });
    f.runtime.dispose();
    const restarted = new ContinuationRuntime(f.runtime.options); cleanup.unshift(() => restarted.dispose());
    await restarted.initialize();
    f.table(nextSessionFactMark()); await restarted.idle();
    await f.advance(61_000, false); restarted.evaluate(f.id); await restarted.idle();
    const next = await restarted.take(f.owner, f.now());
    expect(next).toHaveLength(outcome ? 0 : 1);
    const ledger = (await f.store.get(f.id)).wake.keys[first[0]!.key]!;
    expect(ledger.attempts).toBe(outcome ? 1 : 2);
    expect(ledger.sendOutcome).toBe(outcome);
    expect(await restarted.take(f.owner, f.now())).toHaveLength(0);
  }
});

test("an uncertain create schedules recovery even before the record enters the runtime index", async () => {
  const root = mkdtempSync(join(tmpdir(), "continuation-uncertain-runtime-"));
  let fail = true;
  const store = new ContinuationStore(root, { write: (path, bytes) => { writePrivateFile(path, bytes, true); if (fail) { fail = false; throw new Error("after rename"); } } });
  const previous = process.env.WOLFPACK_TEST; process.env.WOLFPACK_TEST = "1";
  const runtime = new ContinuationRuntime({ store, sessions: new Map(), sessionDeath: createSessionDeath(), seed: async () => undefined,
    typedNotes: () => true, lastViewerInputAt: () => undefined, flush: async () => ({ kind: "nothing_due" }), now: () => 1_800_000_000_000 });
  if (previous === undefined) delete process.env.WOLFPACK_TEST; else process.env.WOLFPACK_TEST = previous;
  cleanup.push(() => { runtime.dispose(); rmSync(root, { recursive: true, force: true }); });
  await runtime.initialize();
  const record = createContinuation({ id: Bun.randomUUIDv7(), owner: Bun.randomUUIDv7(), goal: "goal", now: new Date(runtime.now()).toISOString() });
  await expect(store.create(record)).rejects.toThrow("uncertain");
  expect(runtime.testHooks!.snapshot().timerAt).toBe(runtime.now() + 1000);
  await runtime.testHooks!.advance(1000);
  expect((await store.list()).uncertain).toEqual([]);
});

async function completedBackgrounds(f: Awaited<ReturnType<typeof fixture>>) {
  await f.command("add", { items: [{ id: "first" }, { id: "second" }] });
  for (const itemId of ["first", "second"]) for (const verb of ["report", "consume"]) await f.command(verb, { itemId, status: "completed" });
}
for (const started of [false, true]) test(`relinking preserves the spent wake budget on a ${started ? "started" : "pending"} step`, async () => {
  const f = await fixture();
  await completedBackgrounds(f);
  if (started) await f.command("start", { stepId: "check" });
  for (let i = 0; i < 2; i++) {
    await f.advance(61_000);
    const pointers = await f.runtime.take(f.owner, f.now());
    expect(pointers.map(p => p.reason)).toEqual([started ? "open_attempt" : "approved_step"]);
    await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
    if (i === 0) notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() }, f.death);
    await f.runtime.idle();
  }
  for (const itemId of ["first", "second"]) {
    await f.command("add", { backgrounds: [{ stepId: "check", itemId }] });
    expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
  }
  notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() }, f.death);
  await f.runtime.idle();
  expect((await f.store.get(f.id)).decisions.map(d => d.reason)).toEqual(["no_progress_after_wake"]);
});

test("a relink between take and commit retains the uncertain paste", async () => {
  const f = await fixture();
  await completedBackgrounds(f);
  await f.command("start", { stepId: "check" });
  await f.advance(61_000);
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(p => p.reason)).toEqual(["open_attempt"]);
  await f.command("add", { backgrounds: [{ stepId: "check", itemId: "second" }] });
  expect(await f.runtime.allows(f.owner, pointers)).toBe(true);
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "pasted_not_submitted", observedMs: 0 });
  expect((await f.store.get(f.id)).wake.keys[pointers[0]!.key]).toMatchObject({ attempts: 1, phase: "written", sendOutcome: "pasted_not_submitted" });
  expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
});

test("completion is record-scoped even with a blocked item named complete", async () => {
  const f = await fixture(), itemId = "complete";
  await f.command("add", { items: [{ id: itemId }], edges: [{ stepId: "check", after: [itemId] }] });
  for (const verb of ["report", "consume"]) await f.command(verb, { itemId, status: "failed" });
  await f.command("escalate", { reason: "owner_request", scope: { kind: "item", id: itemId }, question: "Investigate the failure?" });
  await f.command("withdraw", { stepId: "check" });
  await f.runtime.testHooks!.advance(60_000);
  const pointers = await f.runtime.take(f.owner, f.runtime.now());
  expect(pointers).toMatchObject([{ key: "dead:complete", nodeId: "complete" }]);
  expect(await f.runtime.allows(f.owner, pointers)).toBe(true);
  expect((await f.store.get(f.id)).wake.keys["dead:complete"]?.generation).toBeUndefined();
  await f.command("escalate", { reason: "owner_request", scope: { kind: "record" }, question: "Close this assignment?" });
  expect(await f.runtime.allows(f.owner, pointers)).toBe(false);
});

test("a spent delegate outcome at decision capacity releases the independent attempt", async () => {
  const f = await fixture(), job = "job", fillers = Array.from({ length: 14 }, (_, i) => ({ id: `q${i}` }));
  await f.command("start", { stepId: "check" });
  await f.command("add", { items: [...fillers, { id: job, deadline: new Date(f.now() + 1_000_000).toISOString() }] });
  await f.command("bind", { itemId: job, taskId: Bun.randomUUIDv7() });
  for (const { id } of fillers) await f.command("escalate", { reason: "owner_request", scope: { kind: "item", id }, question: "Choose?" });
  await f.command("report", { itemId: job, status: "completed" });
  let outcomeKey = "";
  for (const advance of [120_000, 45_001]) {
    await f.runtime.testHooks!.advance(advance);
    const pointers = await f.runtime.take(f.owner, f.runtime.now());
    expect(pointers.map(p => p.reason)).toEqual(["outcome_ready"]);
    outcomeKey = pointers[0]!.key;
    await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
    notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.runtime.now() }, f.death);
    await f.runtime.idle();
  }
  f.calls.length = 0;
  await f.runtime.testHooks!.advance(600_001);
  expect(f.calls).toEqual([f.owner]);
  expect((await f.runtime.take(f.owner, f.runtime.now())).map(p => p.reason)).toEqual(["open_attempt"]);
  const record = await f.store.get(f.id);
  expect(record.wake.decisionCapacityLimited).toBe(true);
  expect(record.decisions.filter(d => !d.resolution).map(d => d.scope.id)).toEqual(fillers.map(i => i.id));
  expect(record.wake.keys[outcomeKey]).toMatchObject({ attempts: 2, phase: "written", sendOutcome: "submitted" });
});

test("when the last delegate report wake escalates, the runtime schedules the unlinked attempt", async () => {
  const f = await fixture();
  await f.command("start", { stepId: "check" });
  await f.command("add", { items: [{ id: "job", deadline: new Date(f.now() + 900_000).toISOString() }] });
  await f.command("bind", { itemId: "job", taskId: Bun.randomUUIDv7() });
  await f.command("report", { itemId: "job", status: "completed" });
  await f.runtime.testHooks!.advance(120_000);
  const outcome = await f.runtime.take(f.owner, f.runtime.now());
  expect(outcome.map(p => p.reason)).toEqual(["outcome_ready"]);
  await f.runtime.commit(f.owner, outcome, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
  await f.runtime.idle();
  f.calls.length = 0;
  await f.runtime.testHooks!.advance(600_000);
  expect((await f.store.get(f.id)).decisions).toMatchObject([{ reason: "no_progress_after_wake", scope: { kind: "item", id: "job" } }]);
  expect(f.calls).toEqual([f.owner]);
  expect((await f.runtime.take(f.owner, f.runtime.now())).map(p => p.reason)).toEqual(["open_attempt"]);
});

test("a blocked delegate cannot disarm the only timer for an independent started step", async () => {
  const f = await fixture(), child = Bun.randomUUIDv7();
  f.sessions.set(child, { sessionId: child, alive: true, projectPath: f.root });
  await f.command("start", { stepId: "check" });
  await f.command("add", { items: [{ id: "job", childSessionId: child, deadline: new Date(f.now() + 120_000).toISOString() }] });
  await f.command("escalate", { reason: "owner_request", scope: { kind: "item", id: "job" }, question: "Which target?" });
  await f.runtime.testHooks!.advance(60_000);
  expect(f.calls).toEqual([f.owner]);
  expect((await f.runtime.take(f.owner, f.runtime.now())).map(p => p.reason)).toEqual(["open_attempt"]);
});

async function prepareAutonomousDrain() {
  const f = await fixture(), id = Bun.randomUUIDv7();
  await f.command("set-state", { state: "abandoned" });
  await f.gateway.execute("create", { callerSession: f.owner, opId: Bun.randomUUIDv7(), goal: "optimize", autonomy: {
    objectiveId: id, criteria: "faster", authority: "test", source: "request", constraints: "local", leads: "cache", gates: [{ id: "speed", criterion: "faster" }],
  } });
  const scope = { id, gateId: "speed", approachId: "first" };
  await f.command("approach", { ...scope, expectRevision: 1, hypothesis: "cache", difference: "local", test: "benchmark", evidence: "profile" });
  await f.runtime.testHooks!.advance(60_000);
  const pointers = await f.runtime.take(f.owner, f.runtime.now());
  expect(pointers).toHaveLength(1);
  expect(await f.runtime.allows(f.owner, pointers)).toBe(true);
  expect(pointers[0]!.autonomous).toBe(true);
  const assess = () => f.command("assess", { ...scope, expectRevision: pointers[0]!.revision, status: "passed",
    evidence: "trace", lessons: "fast", direction: "done", cost: "local", risks: "memory" });
  return { f, id, pointers, assess };
}

test("a reassessment pointer cannot authorize a write or commit against the next drained phase", async () => {
  const { f, id, pointers, assess } = await prepareAutonomousDrain();
  await assess();
  expect(await f.runtime.allows(f.owner, pointers)).toBe(false);
  const next = await f.runtime.take(f.owner, f.runtime.now());
  expect(next).toHaveLength(1);
  expect(await f.runtime.allows(f.owner, pointers)).toBe(false);
  await f.runtime.commit(f.owner, pointers, { delivery: "not_delivered", outcome: "not_delivered", observedMs: 0, writeRefused: true });
  expect((await f.store.get(id)).wake.keys["dead:complete"]?.phase).toBe("attempting");
  expect(await f.runtime.allows(f.owner, next)).toBe(true);
  await f.runtime.commit(f.owner, next, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
  expect((await f.store.get(id)).wake.keys["dead:complete"]?.sendOutcome).toBe("submitted");
});

for (const outcome of ["pasted_not_submitted", "unverified"] as const) test(`stale reassessment with ${outcome} cannot cause a duplicate paste`, async () => {
  const { f, id, pointers, assess } = await prepareAutonomousDrain();
  await assess();
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome, observedMs: 0 });
  await f.runtime.idle();
  expect((await f.store.get(id)).wake.keys["dead:complete"]?.sendOutcome).toBe(outcome);
  expect(await f.runtime.take(f.owner, f.runtime.now())).toEqual([]);
  await f.runtime.testHooks!.advance(600_001);
  expect((await f.store.get(id)).decisions.map(d => d.reason)).toEqual(["no_progress_after_wake"]);
});

test("a drained autonomous phase has one bounded wake and no loop at the decision boundary", async () => {
  const { f, id, pointers } = await prepareAutonomousDrain();
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "unverified", observedMs: 0 });
  await f.runtime.idle();
  expect(await f.runtime.take(f.owner, f.runtime.now())).toEqual([]);
  await f.runtime.testHooks!.advance(600_001);
  const stopped = await f.store.get(id);
  expect(stopped.decisions.map(d => d.reason)).toEqual(["no_progress_after_wake"]);
  expect(stopped.autonomy!.gates[0]!.failed).toBe(0);
  expect(f.runtime.testHooks!.snapshot().timerAt).toBeUndefined();
});

test("module timer rebuilds grace and fires only actionable deadlines", async () => {
  const f = await fixture();
  expect(f.runtime.testHooks!.snapshot().timerAt).toBe(f.now() + 60_000);
  await f.runtime.testHooks!.advance(60_000);
  expect(f.calls).toEqual([f.owner]);
  expect(f.runtime.testHooks!.snapshot().timerFires).toBe(1);
});

test("unchanged repair tables do not evaluate records after their startup comparison", async () => {
  const f = await fixture();
  const stamp = f.now();
  const table = [{ name: "owner", alive: true, identity: { wolfpackSessionId: f.owner, wolfpackSessionName: "owner", projectPath: "/tmp", agentKind: "shell", createdAt: new Date(stamp).toISOString(), updatedAt: new Date(stamp).toISOString() }, programStatus: { id: "", state: "idle" as const, updatedAtMs: stamp } }];
  notifySessionTable(table, nextSessionFactMark(), f.death); await f.runtime.idle();
  const accounted = (await f.store.get(f.id)).wake.accountedAtMs;
  await f.advance(1000, false);
  notifySessionTable(table, nextSessionFactMark(), f.death); await f.runtime.idle();
  expect((await f.store.get(f.id)).wake.accountedAtMs).toBe(accounted);
});

test("mutation seed, grace and provider write-ahead run without observation subscribers", async () => {
  const f = await fixture(); expect(f.calls).toEqual([]);
  await f.advance(60_000); expect(f.calls).toEqual([f.owner]);
  const pointers = await f.runtime.take(f.owner, f.now()); expect(pointers).toHaveLength(1);
  expect((await f.store.get(f.id)).wake.keys[pointers[0]!.key]!.phase).toBe("attempting");
  await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "pasted_not_submitted", observedMs: 0 });
  await f.advance(600_000);
  expect((await f.store.get(f.id)).decisions[0]!.reason).toBe("no_progress_after_wake");
});
for (const state of ["active", "complete"] as const) for (const fault of ["before", "after"]) {
  test(`startup write recovery ${fault} rename restores an ${state} record before evaluation or push`, async () => {
    const f = await fixture(), now = new Date(f.now()).toISOString(), deadline = f.now() + 90_000;
    await f.command("add", { steps: [{ id: "verify", title: "verify", gate: "approved", approvalRef: "plan", rerun: "safe", after: ["check"] }],
      ...(state === "active" && { items: [{ id: "future", deadline: new Date(deadline).toISOString() }] }) });
    f.runtime.dispose();
    const revision = await f.store.transact(f.id, r => {
      r.steps[0]!.status = "succeeded";
      if (state === "complete") { r.steps[1]!.status = "succeeded"; r.state = state; r.terminalAt = now; }
      openDecision(r, "no_progress_after_wake", { kind: "step", id: "check" }, now, Bun.randomUUIDv7());
      return r.revision;
    });
    let inject = true, pushes = 0;
    const store = new ContinuationStore(f.root, { write: (path, bytes) => {
      const fail = inject; inject = false;
      if (fail && fault === "before") throw new Error("before rename");
      writePrivateFile(path, bytes, true);
      if (fail) throw new Error("after rename");
    } });
    const previous = process.env.WOLFPACK_TEST; process.env.WOLFPACK_TEST = "1";
    const runtime = new ContinuationRuntime({ ...f.runtime.options, store,
      push: { getSubscriptionCount: () => 1, sendPush: async () => { pushes++; return { sent: 1, failed: 0, pruned: 0 }; } } });
    if (previous === undefined) delete process.env.WOLFPACK_TEST; else process.env.WOLFPACK_TEST = previous;
    try {
      await runtime.initialize();
      expect(runtime.testHooks!.snapshot().timerAt).toBe(runtime.now() + 1000);
      await runtime.testHooks!.advance(1001);
      const restored = await new ContinuationStore(f.root).get(f.id);
      expect(pushes).toBe(0);
      expect(restored.decisions).toMatchObject([{ reason: "no_progress_after_wake", resolution: { action: "superseded_by_progress" } }]);
      expect(restored.revision).toBe(revision + 1);
      expect(runtime.testHooks!.snapshot().timerAt).toBe(state === "active" ? deadline : undefined);
      if (state === "active") {
        expect(restored.wake.owner.status).toBe("unknown");
        expect(runnableSteps(restored).map(s => s.id)).toEqual(["verify"]);
        notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: runtime.now() }, f.death);
        await runtime.idle();
        await runtime.testHooks!.advance(61_000);
        expect((await runtime.take(f.owner, runtime.now())).map(p => p.reason)).toEqual(["approved_step"]);
      }
    } finally { runtime.dispose(); }
  });
}

test("a skipped dependency keeps one dead-end decision and push across observed restarts", async () => {
  const f = await fixture();
  await f.command("withdraw", { stepId: "check" });
  await f.command("add", { steps: [{ id: "verify", title: "verify", gate: "approved", approvalRef: "plan", rerun: "safe", after: ["check"] }] });
  for (let episode = 0; episode < 2; episode++) {
    await f.runtime.testHooks!.advance(61_000);
    const pointers = await f.runtime.take(f.owner, f.runtime.now());
    expect(pointers.map(p => p.reason)).toEqual(["dead_end"]);
    await f.runtime.commit(f.owner, pointers, { delivery: "delivered", outcome: "submitted", observedMs: 0 });
    notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.runtime.now() }, f.death);
    await f.runtime.idle();
  }
  const before = await f.store.get(f.id);
  expect(before.decisions).toMatchObject([{ reason: "no_progress_after_wake", scope: { kind: "step", id: "check" } }]);
  f.runtime.dispose();
  let pushes = 0;
  for (let restart = 1; restart <= 3; restart++) {
    const store = new ContinuationStore(f.root);
    const runtime = new ContinuationRuntime({ ...f.runtime.options, store, now: () => f.now() + restart * 180_000,
      push: { getSubscriptionCount: () => 1, sendPush: async () => { pushes++; return { sent: 1, failed: 0, pruned: 0 }; } } });
    try {
      await runtime.initialize();
      notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: runtime.now() }, f.death);
      await runtime.idle();
      const after = await store.get(f.id);
      expect(after.revision).toBe(before.revision);
      expect(after.decisions.filter(d => !d.resolution).map(d => d.id)).toEqual([before.decisions[0]!.id]);
      expect(pushes).toBe(1);
    } finally { runtime.dispose(); }
  }
});

for (const state of ["active", "complete", "abandoned"] as const) test(`startup reconciles persisted no-progress once on an ${state} record`, async () => {
  const f = await fixture(), now = new Date(f.now()).toISOString();
  await f.command("add", { steps: [{ id: "verify", title: "verify", gate: "approved", approvalRef: "plan", rerun: "safe", after: ["check"] },
    { id: "other", title: "other", gate: "approved", approvalRef: "plan", rerun: "safe" }] });
  f.runtime.dispose();
  const revision = await f.store.transact(f.id, r => {
    r.state = state;
    r.steps[0]!.status = "succeeded";
    if (state !== "active") { r.terminalAt = now; r.steps[1]!.status = "skipped"; }
    r.steps[2]!.status = state === "complete" ? "skipped" : "failed";
    for (const stepId of ["check", "other"]) openDecision(r, "no_progress_after_wake", { kind: "step", id: stepId }, now, Bun.randomUUIDv7());
    openDecision(r, "owner_request", { kind: "step", id: "other" }, now, Bun.randomUUIDv7());
    if (state !== "active") openDecision(r, "no_progress_after_wake", { kind: "record" }, now, Bun.randomUUIDv7());
    expect(runnableSteps(r)).toEqual([]);
    return r.revision;
  });
  for (let restart = 0; restart < 2; restart++) {
    const runtime = new ContinuationRuntime({ ...f.runtime.options, store: new ContinuationStore(f.root) });
    try { await runtime.initialize(); } finally { runtime.dispose(); }
    const r = await new ContinuationStore(f.root).get(f.id);
    expect(r.revision).toBe(revision + 1);
    expect(r.decisions[0]!.resolution).toMatchObject({ action: "superseded_by_progress", by: "server" });
    expect(r.decisions[2]!.resolution).toBeUndefined();
    if (state === "active") {
      expect(runnableSteps(r).map(s => s.id)).toEqual(["verify"]);
      expect(r.decisions[1]!.resolution).toBeUndefined();
    } else expect(r.decisions.filter(d => !d.resolution)).toEqual([r.decisions[2]!]);
  }
});

test("restart rebuilds a future item deadline without inventing owner absence", async () => {
  const f = await fixture();
  const deadline = f.now() + 120_000;
  await f.gateway.execute("add", { id: f.id, callerSession: f.owner, opId: Bun.randomUUIDv7(), items: [{ id: "deadline", deadline: new Date(deadline).toISOString() }] });
  await f.runtime.idle(); f.runtime.dispose();
  const previous = process.env.WOLFPACK_TEST; process.env.WOLFPACK_TEST = "1";
  const store = new ContinuationStore(f.root);
  const restarted = new ContinuationRuntime({ ...f.runtime.options, store });
  if (previous === undefined) delete process.env.WOLFPACK_TEST; else process.env.WOLFPACK_TEST = previous;
  cleanup.push(() => restarted.dispose()); await restarted.initialize();
  expect(restarted.testHooks!.snapshot().timerAt).toBe(deadline);
  expect((await store.get(f.id)).decisions).toEqual([]);
});

for (const source of ["table", "seed"]) test(`a positive ${source} begun before a clear cannot restore the root`, async () => {
  const f = await fixture();
  f.table(nextSessionFactMark()); await f.runtime.idle();
  const readMark = nextSessionFactMark(), stamp = f.now() + 100;
  let finish: (() => void) | undefined;
  if (source === "seed") {
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    f.runtime.options.seed = id => new Promise(resolve => {
      finish = () => resolve({ sessionId: id, name: "owner", alive: true, projectPath: f.root, programStatus: { id: "", state: "idle", updatedAtMs: stamp } });
      started();
    });
    f.runtime.mutated(f.id, f.owner); await began;
  }
  notifyProgramStatusChanged(f.owner, undefined, f.death);
  if (finish) finish(); else f.table(readMark, "idle", stamp);
  await f.runtime.idle(); await f.advance(61_000);
  expect(f.runtime.parent(f.owner)).toBeUndefined();
  expect((await f.store.get(f.id)).wake.owner.status).toBe("other");
  expect(f.calls).toEqual([]);
  f.table(nextSessionFactMark(), "idle", stamp); await f.runtime.idle();
  expect(f.runtime.parent(f.owner)?.runtimeState.state).toBe("idle");
  expect((await f.store.get(f.id)).wake.owner.status).toBe("settled");
});

test("a cleared repair row cannot overwrite any later status event, including a duplicate", async () => {
  const f = await fixture(); f.table(nextSessionFactMark()); await f.runtime.idle();
  const readMark = nextSessionFactMark();
  notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() }, f.death);
  f.table(readMark, null); await f.runtime.idle();
  expect((await f.store.get(f.id)).wake.owner.status).toBe("settled");
});

test("startup comparison ignores new references until a later successful table", async () => {
  const f = await fixture(), child = Bun.randomUUIDv7();
  const readMark = nextSessionFactMark();
  f.sessions.set(child, { sessionId: child, alive: true, projectPath: "/tmp" });
  await f.gateway.execute("add", { id: f.id, callerSession: f.owner, opId: Bun.randomUUIDv7(), items: [{ id: "child", childSessionId: child }] });
  await f.runtime.idle(); f.table(readMark); await f.runtime.idle();
  expect(f.runtime.dead.has(child)).toBe(false);
  f.table(nextSessionFactMark()); await f.runtime.idle();
  expect(f.runtime.dead.has(child)).toBe(true);
});

test("session death stays authoritative after later status or table frames", async () => {
  const f = await fixture(); f.death.noteSessionAlive(f.owner); f.death.noteSessionExit(f.owner); await f.runtime.idle();
  notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() + 1 }, f.death);
  f.table(nextSessionFactMark()); await f.runtime.idle();
  expect(f.runtime.parent(f.owner)).toBeUndefined();
  expect((await f.store.get(f.id)).decisions[0]!.reason).toBe("owner_gone");
});

test("long deadlines clamp to one hour and earlier work re-arms the module timer", async () => {
  const f = await fixture();
  notifyProgramStatusChanged(f.owner, { id: "", state: "working", updatedAtMs: f.now() + 1 }, f.death); await f.runtime.idle();
  await f.gateway.execute("add", { id: f.id, callerSession: f.owner, opId: Bun.randomUUIDv7(), items: [{ id: "later", deadline: new Date(f.now() + 5 * 3_600_000).toISOString() }] });
  await f.runtime.idle();
  expect(f.runtime.testHooks!.snapshot().timerAt).toBe(f.now() + 3_600_000);
  const before = f.runtime.testHooks!.snapshot().evaluations;
  await f.runtime.testHooks!.advance(3_600_000);
  expect(f.runtime.testHooks!.snapshot().evaluations).toBe(before + 1);
  const sooner = f.runtime.now() + 120_000;
  await f.gateway.execute("add", { id: f.id, callerSession: f.owner, opId: Bun.randomUUIDv7(), items: [{ id: "sooner", deadline: new Date(sooner).toISOString() }] });
  await f.runtime.idle();
  expect(f.runtime.testHooks!.snapshot().timerAt).toBe(sooner);
});

test("provider refusal re-arms deadlines when writability changes after evaluation", async () => {
  const f = await fixture(); await f.advance(60_000); f.setEnabled(false);
  expect(await f.runtime.take(f.owner, f.now())).toEqual([]);
  expect(f.runtime.testHooks!.snapshot().timerAt).toBe(f.now() + 1_800_000);
});

test("pause after preparation refuses the late write guard without erasing its budget", async () => {
  const f = await fixture(); await f.advance(60_000);
  const pointers = await f.runtime.take(f.owner, f.now());
  await f.gateway.execute("set-state", { id: f.id, opId: Bun.randomUUIDv7(), state: "paused" });
  await f.runtime.idle();
  expect(await f.runtime.allows(f.owner, pointers)).toBe(false);
  expect((await f.store.get(f.id)).wake.keys[pointers[0]!.key]!.attempts).toBe(1);
});

test("clean refusal restores the write budget and older status cannot overwrite working", async () => {
  const f = await fixture(); await f.advance(60_000);
  const pointers = await f.runtime.take(f.owner, f.now());
  await f.runtime.commit(f.owner, pointers, { delivery: "not_delivered", outcome: "not_delivered", observedMs: 0, writeRefused: true });
  expect((await f.store.get(f.id)).wake.keys).toEqual({});
  notifyProgramStatusChanged(f.owner, { id: "", state: "working", updatedAtMs: f.now() + 2 }, f.death);
  notifyProgramStatusChanged(f.owner, { id: "", state: "idle", updatedAtMs: f.now() + 1 }, f.death);
  await f.runtime.idle();
  expect((await f.store.get(f.id)).wake.owner.status).toBe("working");
});
