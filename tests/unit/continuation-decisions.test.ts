import { expect, test } from "bun:test";
import { createAutonomy } from "../../src/continuation/autonomy.js";
import { evaluateContinuation } from "../../src/continuation/evaluator.js";
import { createContinuation, mutateContinuation, openDecision, runnableSteps, validateContinuation } from "../../src/continuation/domain.js";
let n = 100;
const now = "2026-11-29T00:00:00Z";
const owner = "owner";
function op() { return `operation-${++n}`; }
function fixture() {
  const r = createContinuation({ id: op(), owner, goal: "goal", now });
  mutateContinuation(r, { verb: "add", opId: op(), steps: [
    { id: "publish", title: "publish", gate: "human", rerun: "never" },
    { id: "after", title: "after", gate: "approved", rerun: "safe", approvalRef: "approved", after: ["publish"] },
    { id: "independent", title: "independent", gate: "approved", rerun: "safe", approvalRef: "approved" },
  ] }, owner, now);
  return r;
}

test("acknowledging a failed-step reminder never releases its retry or consumes a human gate", () => {
  const r = fixture();
  const stepId = "independent";
  const attemptId = op();
  mutateContinuation(r, { verb: "start", opId: attemptId, stepId }, owner, now);
  mutateContinuation(r, { verb: "finish", opId: op(), attemptId, stepId, status: "failed" }, owner, now);
  const reminder = openDecision(r, "no_progress_after_wake", { kind: "step", id: stepId }, now, op());
  const gate = openDecision(r, "human_gate", { kind: "step", id: "publish" }, now, op());
  const command = { verb: "decide", action: "acknowledge", decisionId: reminder.id, opId: op(), expectRevision: r.revision };
  expect(() => mutateContinuation(r, command, owner, now)).toThrow();
  expect(() => mutateContinuation(r, { ...command, decisionId: gate.id }, null, now)).toThrow();
  expect(() => mutateContinuation(r, { ...command, expectRevision: undefined }, null, now)).toThrow();
  const steps = structuredClone(r.steps);
  // Older clients can still offer a wake action. Neither that nor pause/resume is retry consent.
  expect(() => mutateContinuation(structuredClone(r), { ...command, action: "retry_wake" }, null, now)).toThrow();
  const paused = structuredClone(r);
  mutateContinuation(paused, { ...command, action: "pause" }, null, now);
  expect(paused.state).toBe("paused");
  mutateContinuation(paused, { verb: "set-state", state: "active", opId: op() }, null, now);
  expect(runnableSteps(paused)).toEqual([]);
  expect(paused.steps).toEqual(steps);
  const result = mutateContinuation(r, command, null, now);
  expect(mutateContinuation(r, command, null, now)).toEqual(result);
  expect(r.decisions[0]).toMatchObject({ acknowledgedAt: now });
  expect(r.decisions.some(d => d.resolution)).toBeFalse();
  expect(r.steps).toEqual(steps);
  expect(runnableSteps(r)).toEqual([]);
  expect(validateContinuation(JSON.parse(JSON.stringify(r)))).toBeTrue();
  expect(() => mutateContinuation(r, { ...command, opId: op() }, null, now)).toThrow();
  mutateContinuation(r, { ...command, opId: op(), action: "retry", expectRevision: r.revision }, null, now);
  expect(runnableSteps(r).map(s => s.id)).toEqual([stepId]);
});

test("a consumed failure replaces the acknowledged item stall without releasing dependents", () => {
  const r = createContinuation({ id: op(), owner, goal: "await worker", now });
  mutateContinuation(r, { verb: "add", opId: op(), items: [{ id: "child" }], steps: [
    { id: "publish", title: "publish", gate: "approved", rerun: "safe", approvalRef: "approved", after: ["child"] },
  ] }, owner, now);
  const stale = openDecision(r, "no_progress_after_wake", { kind: "item", id: "child" }, now, op());
  mutateContinuation(r, { verb: "decide", action: "acknowledge", decisionId: stale.id, opId: op(), expectRevision: r.revision }, null, now);
  for (const verb of ["report", "consume"]) mutateContinuation(r, { verb, itemId: "child", status: "failed", opId: op() }, owner, now);
  const open = r.decisions.filter(d => !d.resolution);
  expect(open).toHaveLength(1);
  expect(open[0]!.id).not.toBe(stale.id);
  expect(open[0]!.acknowledgedAt).toBeUndefined();
  expect(runnableSteps(r)).toEqual([]);
});

function ongoing() {
  const r = createContinuation({ id: op(), owner, goal: "timing", now });
  r.format = "wolfpack.continuation/v2";
  r.autonomy = createAutonomy({ objectiveId: r.id, criteria: "under budget", source: "test", authority: "local",
    constraints: "offline", leads: "cache", gates: [{ id: "time", criterion: "fast" }, { id: "memory", criterion: "small" }] }, false);
  const scope = { gateId: "time", approachId: "cache" };
  mutateContinuation(r, { verb: "approach", opId: op(), ...scope, expectRevision: r.revision,
    hypothesis: "cache", difference: "memoize", test: "measure", evidence: "trace" }, owner, now);
  return { r, scope };
}

test("autonomous starts reserve human reconciliation for all interrupted external effects", () => {
  const { r, scope } = ongoing();
  mutateContinuation(r, { verb: "add", opId: op(), steps: Array.from({ length: 13 }, (_, i) => ({
    ...scope, id: "s" + i, title: "send", gate: "approved", rerun: "never", approvalRef: "explicit",
  })) }, null, now);
  for (const step of r.steps.slice(0, 12)) mutateContinuation(r, { verb: "start", opId: op(), stepId: step.id }, owner, now);
  expect(runnableSteps(r)).toHaveLength(0);
  expect(() => mutateContinuation(r, { verb: "start", opId: op(), stepId: "s12" }, owner, now)).toThrow();
  expect(() => openDecision(r, "owner_request", { kind: "record" }, now, op())).toThrow();
  const dead = openDecision(r, "owner_gone", { kind: "record" }, now, op());
  mutateContinuation(r, { verb: "decide", opId: op(), decisionId: dead.id, action: "replace_owner", newSessionId: "next" },
    null, now, { deadSessions: new Set([owner]), liveSessions: new Set(["next"]) });
  expect(r.decisions.filter(d => !d.resolution && d.reason === "ambiguous_side_effect")).toHaveLength(12);
  expect(validateContinuation(r)).toBeTrue();
});

test("admission leaves space to pause and retire every pending autonomous step", () => {
  const { r, scope } = ongoing();
  const step = { ...scope, title: "日".repeat(200), gate: "approved", rerun: "safe", approvalRef: "p".repeat(500) };
  let admitted = 0;
  for (; admitted < 32; admitted++) {
    try {
      mutateContinuation(r, { verb: "add", opId: crypto.randomUUID(), steps: [{ ...step, id: "s" + admitted }] }, owner, now);
    } catch (e) {
      expect(e).toMatchObject({ message: expect.stringContaining("capacity") });
      break;
    }
  }
  expect(admitted).toBeGreaterThan(0);
  expect(admitted).toBeLessThan(32);
  // Rotate the entire receipt window. Control traffic must not eat the
  // headroom reserved to retire admitted work.
  for (let i = 0; i < 64; i++) {
    mutateContinuation(r, { verb: "set-state", state: i % 2 ? "active" : "paused", opId: crypto.randomUUID() }, null, now);
  }
  for (const step of r.steps) mutateContinuation(r, { verb: "withdraw", opId: crypto.randomUUID(), stepId: step.id }, owner, now);
  expect(r.steps.every(s => s.status === "skipped")).toBeTrue();
  expect(validateContinuation(r)).toBeTrue();
});

test("transfer at the admission limit still permits a human to settle every uncertain effect", () => {
  const { r, scope } = ongoing();
  const steps = Array.from({ length: 5 }, (_, i) => ({ ...scope, id: "s" + i, title: "run",
    gate: "approved", rerun: i === 0 ? "never" : "safe", approvalRef: "explicit" }));
  mutateContinuation(r, { verb: "add", opId: op(), steps }, null, now);
  for (const step of steps) {
    const result = mutateContinuation(r, { verb: "start", opId: crypto.randomUUID(), stepId: step.id }, owner, now);
    if (step.id === "s0") continue;
    const finish = { verb: "finish", opId: op(), stepId: step.id, attemptId: result.attempt!.id, status: "succeeded" };
    // Find the largest accepted last reference rather than freezing serialized sizes.
    let low = 0, high = 4096;
    while (low < high) {
      const length = Math.ceil((low + high) / 2);
      try {
        mutateContinuation(structuredClone(r), { ...finish, ref: "日".repeat(length) }, owner, now);
        low = length;
      } catch (error) {
        expect(error).toMatchObject({ message: expect.stringContaining("capacity") });
        high = length - 1;
      }
    }
    expect(low).toBeGreaterThan(0);
    mutateContinuation(r, { ...finish, ref: "日".repeat(low) }, owner, now);
  }
  const dead = openDecision(r, "owner_gone", { kind: "record" }, now, crypto.randomUUID());
  mutateContinuation(r, { verb: "decide", opId: op(), decisionId: dead.id, action: "replace_owner", newSessionId: "next" },
    null, now, { deadSessions: new Set([owner]), liveSessions: new Set(["next"]) });
  const decisionId = r.decisions.find(d => d.reason === "ambiguous_side_effect")!.id;
  mutateContinuation(r, { verb: "decide", opId: op(), decisionId, action: "mark_failed" }, null, now);
  expect(r.steps[0]!.status).toBe("failed");
  expect(validateContinuation(r)).toBeTrue();
});

function completedItems() {
  const r = createContinuation({ id: op(), owner, goal: "goal", now });
  for (let i = 0; i < 16; i++) {
    const itemId = `item-${i}`;
    for (const cmd of [{ verb: "add", items: [{ id: itemId, resultRef: "/" }] }, { verb: "report", itemId, status: "completed" },
      { verb: "consume", itemId, status: "completed" }]) mutateContinuation(r, { ...cmd, opId: op() }, owner, now);
  }
  return r;
}
function padResultRefs(r: ReturnType<typeof completedItems>, extraBytes: number) {
  for (let i = 0; i < r.items.length; i++) r.items[i]!.resultRef += "x".repeat(Math.floor(extraBytes / r.items.length) + Number(i < extraBytes % r.items.length));
}
for (const state of ["complete", "abandoned"] as const) test(`terminal receipt can retire existing resolved history on ${state}`, () => {
  const r = completedItems(), scope = { kind: "record" } as const;
  const old = openDecision(r, "owner_request", scope, now, op());
  mutateContinuation(r, { verb: "decide", decisionId: old.id, action: "resume", opId: op() }, null, now);
  const open = openDecision(r, "owner_request", scope, now, op());
  const command = { verb: state === "complete" ? "complete" : "set-state", opId: op(), state };
  const small = structuredClone(r);
  mutateContinuation(small, command, owner, now);
  // For complete, only the store's trailing newline exceeds the limit.
  padResultRefs(r, state === "complete" ? 65_536 - Buffer.byteLength(JSON.stringify(small)) : 65_490 - Buffer.byteLength(JSON.stringify(r)));
  expect(validateContinuation(r)).toBe(true);
  const receipt = mutateContinuation(r, command, owner, now);
  expect(r.state).toBe(state);
  expect(r.decisions).toEqual([open]);
  expect(r.ops.at(-1)?.result).toEqual(receipt);
  expect(Buffer.byteLength(JSON.stringify(r)) + 1).toBeLessThanOrEqual(65_536);
});

for (const state of ["complete", "abandoned"] as const) test(`progress resolutions cannot strand a near-limit ${state} transition`, () => {
  const r = completedItems();
  const questions = openDecision(r, "owner_request", { kind: "record" }, now, op());
  const stalled = r.items.slice(0, 10).map(item => openDecision(r, "no_progress_after_wake", { kind: "item", id: item.id }, now, op()).id);
  padResultRefs(r, 65_000 - Buffer.byteLength(JSON.stringify(r)));
  expect(validateContinuation(r)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(r))).toBe(65_000);
  mutateContinuation(r, { verb: state === "complete" ? "complete" : "set-state", state, opId: op() }, owner, now);
  expect(r.state).toBe(state);
  expect(Buffer.byteLength(JSON.stringify(r) + "\n")).toBeLessThanOrEqual(64 * 1024);
  expect(validateContinuation(r)).toBe(true);
  expect(r.decisions.filter(d => !d.resolution)).toEqual([questions]);
  const history = r.decisions.filter(d => d.resolution);
  expect(history.length).toBeGreaterThan(0);
  expect(history.length).toBeLessThan(stalled.length);
  expect(history.map(d => d.id)).toEqual(stalled.slice(-history.length));
});

test("escalation rejects missing, blank, multiline and oversized questions without opening a decision", () => {
  const r = fixture();
  for (const question of [undefined, "   ", "line\nbreak", "x".repeat(281)]) {
    expect(() => mutateContinuation(r, { verb: "escalate", opId: op(), reason: "owner_request", scope: { kind: "record" }, question }, owner, now)).toThrow("question");
    expect(r.decisions).toHaveLength(0);
  }
});

test("questions reject blank display text and explicit bidi controls on input and reload", () => {
  const r = fixture(), scope = { kind: "record" } as const;
  const d = openDecision(r, "owner_request", scope, now, op());
  for (const question of ["\u200b", " \u200d ", ...Array.from("\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069", c => `Resume${c}?`)]) {
    d.question = question;
    expect(validateContinuation(r)).toBe(false);
    expect(() => mutateContinuation(fixture(), { verb: "escalate", opId: op(), reason: "owner_request", scope, question }, owner, now)).toThrow("question");
  }
});

test("questions allow ordinary RTL and joined text and count astral characters as one code point", () => {
  for (const question of ["هل نتابع؟", "👩‍💻?", "🙂".repeat(280)]) {
    const r = fixture();
    mutateContinuation(r, { verb: "escalate", opId: op(), reason: "owner_request", scope: { kind: "record" }, question }, owner, now);
    expect(r.decisions[0]!.question).toBe(question);
    expect(validateContinuation(r)).toBe(true);
  }
  const command = { verb: "escalate", opId: op(), reason: "owner_request", scope: { kind: "record" }, question: "🙂".repeat(281) };
  expect(() => mutateContinuation(fixture(), command, owner, now)).toThrow("question");
});

test("an open escalation retains its question; legacy decisions still load", () => {
  const r = fixture();
  const ask = (question: string | undefined, opId = op()) => mutateContinuation(r, { verb: "escalate", opId, reason: "owner_request", scope: { kind: "record" }, question }, owner, now);
  const first = op(), receipt = ask("Which target?", first);
  expect(ask(undefined, first)).toEqual(receipt);
  expect(ask("Changed?", first)).toEqual(receipt);
  ask("Which target?");
  const before = structuredClone(r);
  expect(() => ask("Another target?")).toThrow(expect.objectContaining({ status: 409, message: expect.stringContaining(r.decisions[0]!.id) }));
  expect(r).toEqual(before);
  expect(r.decisions).toHaveLength(1);
  expect(r.decisions[0]!.question).toBe("Which target?");
  delete r.decisions[0]!.question;
  expect(validateContinuation(JSON.parse(JSON.stringify(r)))).toBe(true);
  const legacy = structuredClone(r);
  expect(() => ask("Which target now?")).toThrow(expect.objectContaining({ status: 409,
    message: `decision ${r.decisions[0]!.id} is already open for this scope; the new question was not posted. Inspect the existing decision and wait for its resolution.` }));
  expect(r).toEqual(legacy);
  r.decisions[0]!.question = " ";
  expect(validateContinuation(r)).toBe(false);
});

for (const kind of ["escalate", "report"]) test(`${kind} mutations reserve owner recovery capacity`, () => {
  const r = createContinuation({ id: op(), owner, goal: "capacity", now });
  mutateContinuation(r, { verb: "add", opId: op(),
    steps: Array.from({ length: 16 }, (_, i) => ({ id: `s${i}`, title: "step", gate: "human", rerun: "never" })),
    items: Array.from({ length: 16 }, (_, i) => ({ id: `i${i}` })) }, owner, now);
  if (kind === "report") for (const item of r.items) mutateContinuation(r, { verb: "report", opId: op(), itemId: item.id, status: "completed" }, owner, now);
  const command = (i: number) => kind === "escalate"
    ? { verb: "escalate", opId: op(), reason: "ambiguous_side_effect", question: "Did this run?", scope: { kind: "step", id: `s${i}` } }
    : { verb: "report", opId: op(), itemId: `i${i}`, status: "failed" };
  for (let i = 0; i < 14; i++) {
    if (kind === "report") expect(() => mutateContinuation(r, command(i), owner, now)).toThrow("reported outcome conflicts");
    else mutateContinuation(r, command(i), owner, now);
  }
  expect(() => mutateContinuation(r, command(14), owner, now)).toThrow("open decision limit reached");
  expect(r.decisions.filter(d => !d.resolution)).toHaveLength(14);
  if (kind === "report") {
    expect(() => mutateContinuation(r, { ...command(0), digest: "a".repeat(64) }, owner, now)).toThrow("reported outcome conflicts");
    expect(r.decisions[0]!.reports).toHaveLength(3);
  }
  evaluateContinuation(r, { now: Date.parse(now), owner: { alive: false, rootPresent: false, status: "unknown", updatedAtMs: 0 }, dead: new Set([owner]), quietUntil: 0, typedNotes: true });
  const gone = r.decisions.find(d => d.reason === "owner_gone"); expect(gone).toBeDefined();
  mutateContinuation(r, { verb: "decide", opId: op(), decisionId: gone!.id, action: "replace_owner", newSessionId: "replacement" }, null, now,
    { deadSessions: new Set([owner]), liveSessions: new Set(["replacement"]) });
  expect(r.owner.sessionId).toBe("replacement");
});

for (const startedCount of [1, 2]) test(`replacement admits the final open set with ${startedCount} started never-rerun steps`, () => {
  const r = createContinuation({ id: op(), owner, goal: "replacement capacity", now });
  mutateContinuation(r, { verb: "add", opId: op(), steps: Array.from({ length: startedCount }, (_, i) => ({ id: `started-${i}`, title: "started", gate: "human", rerun: "never" })) }, owner, now);
  const facts = { now: Date.parse(now), owner: { alive: true, rootPresent: true, status: "settled" as const, updatedAtMs: 1 }, dead: new Set<string>(), quietUntil: 0, typedNotes: true };
  evaluateContinuation(r, facts);
  for (const gate of r.decisions.filter(d => d.reason === "human_gate")) {
    mutateContinuation(r, { verb: "decide", opId: op(), decisionId: gate.id, action: "approve" }, null, now);
    mutateContinuation(r, { verb: "start", opId: op(), stepId: gate.scope.id }, owner, now);
  }
  mutateContinuation(r, { verb: "add", opId: op(), steps: Array.from({ length: 13 }, (_, i) => ({ id: `ordinary-${i}`, title: "ordinary", gate: "human", rerun: "never" })) }, owner, now);
  for (let i = 0; i < 13; i++) mutateContinuation(r, { verb: "escalate", opId: op(), reason: "ambiguous_side_effect", question: "Did this run?", scope: { kind: "step", id: `ordinary-${i}` } }, owner, now);
  evaluateContinuation(r, { ...facts, owner: { ...facts.owner, alive: false }, dead: new Set([owner]) });
  const gone = r.decisions.find(d => d.reason === "owner_gone")!;
  expect(r.decisions.filter(d => !d.resolution)).toHaveLength(14);
  const command = { verb: "decide", opId: op(), decisionId: gone.id, action: "replace_owner", newSessionId: "replacement" };
  const before = structuredClone(r);
  const replace = () => mutateContinuation(r, command, null, now, { deadSessions: new Set([owner]), liveSessions: new Set(["replacement"]) });
  if (startedCount === 2) {
    expect(replace).toThrow(expect.objectContaining({ status: 409, code: "CONTINUATION_CONFLICT", message: "open decision limit reached" }));
    expect(r).toEqual(before);
  } else {
    replace();
    expect(r.owner.sessionId).toBe("replacement");
    expect(r.steps.find(step => step.id === "started-0")!.status).toBe("unknown");
    const open = r.decisions.filter(d => !d.resolution);
    expect(open).toHaveLength(14);
    expect(open.every(d => d.reason === "ambiguous_side_effect")).toBe(true);
    expect(r.decisions.find(d => d.id === gone.id)!.resolution).toEqual({ action: "replace_owner", by: "human", at: now, opId: command.opId, newSessionId: "replacement" });
  }
});

test("human gate approval unblocks only its step; same decision is idempotent", () => {
  const r = fixture();
  const decision = openDecision(r, "human_gate", { kind: "step", id: "publish" }, now, op());
  const command = { verb: "decide", decisionId: decision.id, action: "approve", opId: op() };
  mutateContinuation(r, command, null, now);
  expect(runnableSteps(r).map(s => s.id)).toEqual(["publish", "independent"]);
  expect(mutateContinuation(r, { ...command, opId: op() }, null, now).duplicate).toBe(true);
  expect(() => mutateContinuation(r, { ...command, opId: op(), action: "reject" }, null, now)).toThrow();
});

test("resolved accept compares the report index, not just the action", () => {
  const r = fixture();
  mutateContinuation(r, { verb: "add", items: [{ id: "result" }], opId: op() }, owner, now);
  mutateContinuation(r, { verb: "report", itemId: "result", status: "completed", opId: op() }, owner, now);
  expect(() => mutateContinuation(r, { verb: "report", itemId: "result", status: "failed", opId: op() }, owner, now)).toThrow();
  const d = r.decisions.find(d => d.reason === "conflicting_outcome")!;
  const command = { verb: "decide", decisionId: d.id, action: "accept", reportIndex: 0, opId: op() };
  mutateContinuation(r, command, null, now);
  expect(mutateContinuation(r, { ...command, opId: op() }, null, now).duplicate).toBe(true);
  expect(() => mutateContinuation(r, { ...command, reportIndex: 1, opId: op() }, null, now)).toThrow();
});

test("reject skips transitive dependents, not independent work", () => {
  const r = fixture();
  const d = openDecision(r, "human_gate", { kind: "step", id: "publish" }, now, op());
  mutateContinuation(r, { verb: "decide", decisionId: d.id, action: "reject", opId: op() }, null, now);
  expect(r.steps.map(s => s.status)).toEqual(["skipped", "skipped", "pending"]);
});

test("owner-request approval preserves scope precedence and only approves human-gated steps", () => {
  for (const scope of [{ kind: "step", id: "independent" }, { kind: "step", id: "publish" }, { kind: "item", id: "result" }, { kind: "record" }] as const) {
    const r = fixture();
    mutateContinuation(r, { verb: "add", items: [{ id: "result" }], opId: op() }, owner, now);
    const decision = openDecision(r, "owner_request", scope, now, op());
    const approve = () => mutateContinuation(r, { verb: "decide", decisionId: decision.id, action: "approve", stepId: "publish", opId: op() }, null, now);
    if (scope.kind === "item" || (scope.kind === "step" && scope.id === "independent")) {
      const before = structuredClone(r);
      expect(approve).toThrow("approval requires a human-gated step");
      expect(r).toEqual(before);
    } else {
      if (scope.kind === "record") expect(() => mutateContinuation(r, { verb: "decide", decisionId: decision.id, action: "approve", opId: op() }, null, now)).toThrow("approval requires a human-gated step");
      approve();
      expect(r.steps.find(s => s.id === "publish")!.approval?.by).toBe("human");
    }
  }
});

test("owner escalation is scoped; human resume resolves it", () => {
  const r = fixture();
  mutateContinuation(r, { verb: "escalate", reason: "owner_request", question: "Proceed?", scope: { kind: "step", id: "independent" }, opId: op() }, owner, now);
  expect(runnableSteps(r)).toEqual([]);
  mutateContinuation(r, { verb: "decide", decisionId: r.decisions[0]!.id, action: "resume", opId: op() }, null, now);
  expect(runnableSteps(r).map(s => s.id)).toEqual(["independent"]);
});

test("owner death supersedes only delivery decisions and retains their notification audit", () => {
  for (const state of ["pending", "sent"] as const) {
    const r = fixture();
    const delivery = openDecision(r, "wake_undelivered", { kind: "record" }, now, op());
    delivery.notify = { state, attempts: state === "sent" ? 1 : 0 };
    const gate = openDecision(r, "human_gate", { kind: "step", id: "publish" }, now, op());
    const stalled = openDecision(r, "no_progress_after_wake", { kind: "step", id: "independent" }, now, op());
    const unchanged = structuredClone([gate, stalled]);
    openDecision(r, "owner_gone", { kind: "record" }, now, op());
    expect(delivery.resolution).toEqual({ action: "superseded_by_owner_gone", by: "server", at: now });
    expect(delivery.notify).toEqual({ state, attempts: state === "sent" ? 1 : 0 });
    expect([gate, stalled]).toEqual(unchanged);
    expect(r.decisions.filter(d => !d.resolution && d.scope.kind === "record").map(d => d.reason)).toEqual(["owner_gone"]);
    expect(validateContinuation(r)).toBe(true);
  }
});

test("replacement resets owner delivery state, supersedes a remaining delivery decision and preserves key budgets", () => {
  const r = fixture();
  const gone = openDecision(r, "owner_gone", { kind: "record" }, now, op());
  const delivery = openDecision(r, "wake_undelivered", { kind: "record" }, now, op());
  const stalled = openDecision(r, "no_progress_after_wake", { kind: "step", id: "independent" }, now, op());
  r.wake.owner = { status: "settled", updatedAtMs: 99, settledSince: 50, episode: 3 };
  r.wake.undelivered = { settledMs: 900_000, counting: true };
  r.wake.keys["step:independent:1"] = { attempts: 2, episode: 3, phase: "written", sendOutcome: "unverified", settledMsSinceAttempt: 600_000, lastAttemptAt: now };
  const keys = structuredClone(r.wake.keys), unchanged = structuredClone(stalled);
  mutateContinuation(r, { verb: "decide", decisionId: gone.id, action: "replace_owner", newSessionId: "replacement", opId: op() }, null, now,
    { deadSessions: new Set([owner]), liveSessions: new Set(["replacement"]) });
  expect(r.decisions.find(d => d.id === delivery.id)!.resolution).toEqual({ action: "superseded_by_owner_replaced", by: "server", at: now });
  expect(r.wake.owner).toEqual({ status: "unknown", updatedAtMs: 0, episode: 4 });
  expect(r.wake.undelivered).toEqual({ settledMs: 0, counting: false });
  expect(r.wake.keys).toEqual(keys); expect(r.decisions.find(d => d.id === stalled.id)).toEqual(unchanged);
  expect(validateContinuation(r)).toBe(true);
});

test("owner replacement requires authoritative death and preserves ambiguous never attempt", () => {
  const r = fixture();
  const gate = openDecision(r, "human_gate", { kind: "step", id: "publish" }, now, op());
  mutateContinuation(r, { verb: "decide", decisionId: gate.id, action: "approve", opId: op() }, null, now);
  mutateContinuation(r, { verb: "start", stepId: "publish", opId: op() }, owner, now);
  mutateContinuation(r, { verb: "start", stepId: "independent", opId: op() }, owner, now);
  const gone = openDecision(r, "owner_gone", { kind: "record" }, now, op());
  const command = { verb: "decide", decisionId: gone.id, action: "replace_owner", newSessionId: "replacement", opId: op() };
  expect(() => mutateContinuation(r, command, null, now)).toThrow();
  mutateContinuation(r, command, null, now, { deadSessions: new Set([owner]), liveSessions: new Set(["replacement"]) });
  expect(r.owner.sessionId).toBe("replacement");
  expect(r.steps[0]!.status).toBe("unknown");
  expect(r.steps[2]!.status).toBe("pending");
  expect(r.decisions.some(d => d.reason === "ambiguous_side_effect" && !d.resolution)).toBe(true);
  expect(() => mutateContinuation(r, { verb: "complete", opId: op() }, owner, now)).toThrow();
});

test("replacement decisions for long step ids have distinct identities", () => {
  const r = createContinuation({ id: op(), owner, goal: "goal", now });
  for (const suffix of ["a", "b"]) {
    const stepId = "x".repeat(31) + suffix;
    mutateContinuation(r, { verb: "add", steps: [{ id: stepId, title: stepId, gate: "human", rerun: "never" }], opId: op() }, owner, now);
    const d = openDecision(r, "human_gate", { kind: "step", id: stepId }, now, op());
    mutateContinuation(r, { verb: "decide", decisionId: d.id, action: "approve", opId: op() }, null, now);
    mutateContinuation(r, { verb: "start", stepId, opId: op() }, owner, now);
  }
  const gone = openDecision(r, "owner_gone", { kind: "record" }, now, op());
  mutateContinuation(r, { verb: "decide", decisionId: gone.id, action: "replace_owner", newSessionId: "replacement", opId: op() }, null, now,
    { deadSessions: new Set([owner]), liveSessions: new Set(["replacement"]) });
  const ids = r.decisions.filter(d => d.reason === "ambiguous_side_effect").map(d => d.id);
  expect(new Set(ids).size).toBe(2);
  expect(validateContinuation(r)).toBe(true);
});

test("retry_wake resets only the decision-scoped key", () => {
  const r = fixture();
  r.wake.keys["step:independent:1"] = { attempts: 2, episode: 1, phase: "written", sendOutcome: "unverified", settledMsSinceAttempt: 600000, lastAttemptAt: now };
  const d = openDecision(r, "no_progress_after_wake", { kind: "step", id: "independent" }, now, op());
  mutateContinuation(r, { verb: "decide", decisionId: d.id, action: "retry_wake", opId: op() }, null, now);
  expect(r.wake.keys["step:independent:1"]).toBeUndefined();
});

function openRecoveryAndHumanDecisions(r: ReturnType<typeof fixture>, stepId: string) {
  const scope = { kind: "step", id: stepId } as const;
  return ["human_gate", "owner_request", "ambiguous_side_effect", "owner_gone", "wake_undelivered"].map(reason =>
    openDecision(r, reason, reason === "owner_gone" || reason === "wake_undelivered" ? { kind: "record" } : scope, now, op()).id);
}

for (const action of ["finish", "mark_succeeded", "reject", "skip"]) test(`${action} supersedes only no-progress on finished steps`, () => {
  const r = fixture(), skipping = action === "reject" || action === "skip";
  const affected = skipping ? "after" : "independent";
  const attemptId = op();
  if (action === "finish") mutateContinuation(r, { verb: "start", opId: attemptId, stepId: affected }, owner, now);
  const other = openRecoveryAndHumanDecisions(r, affected);
  const stale = openDecision(r, "no_progress_after_wake", { kind: "step", id: affected }, now, op());
  const unrelated = openDecision(r, "no_progress_after_wake", { kind: "step", id: skipping ? "independent" : "publish" }, now, op());
  const recordScope = openDecision(r, "no_progress_after_wake", { kind: "record" }, now, op());
  if (action === "finish") mutateContinuation(r, { verb: "finish", opId: op(), attemptId, stepId: affected, status: "succeeded" }, owner, now);
  else {
    const reason = action === "reject" ? "human_gate" : action === "skip" ? "no_progress_after_wake" : "ambiguous_side_effect";
    const trigger = openDecision(r, reason, { kind: "step", id: skipping ? "publish" : affected }, now, op());
    mutateContinuation(r, { verb: "decide", opId: op(), decisionId: trigger.id, action }, null, now);
    expect(r.decisions.find(d => d.id === trigger.id)?.resolution).toMatchObject({ action, by: "human" });
  }
  expect(r.decisions.find(d => d.id === stale.id)?.resolution).toEqual({ action: "superseded_by_progress", by: "server", at: now });
  for (const id of [...other, unrelated.id, recordScope.id]) {
    const decision = r.decisions.find(d => d.id === id)!;
    if (action === "mark_succeeded" && decision.reason === "ambiguous_side_effect") continue; // human answer above
    expect(decision.resolution).toBeUndefined();
  }
  expect(validateContinuation(r)).toBe(true);
});

for (const terminal of ["complete", "abandoned", "human-abandon"]) test(`${terminal} supersedes record and node no-progress without evicting open decisions`, () => {
  const r = fixture();
  for (const step of r.steps) step.status = "succeeded";
  const other = openRecoveryAndHumanDecisions(r, "after");
  const stale = [{ kind: "record" }, { kind: "step", id: "after" }] as const;
  const ids = stale.map(scope => openDecision(r, "no_progress_after_wake", scope, now, op()).id);
  // Existing history at the persisted limit.
  for (let i = 0; i < 32; i++) r.decisions.unshift({ ...r.decisions[0]!, id: op(), reason: "owner_request",
    resolution: { action: "resume", by: "human", at: now, opId: op() } });
  if (terminal === "human-abandon") {
    const decision = openDecision(r, "owner_request", { kind: "record" }, now, op());
    mutateContinuation(r, { verb: "decide", action: "abandon", decisionId: decision.id, opId: op() }, null, now);
  } else mutateContinuation(r, terminal === "complete" ? { verb: "complete", opId: op() }
    : { verb: "set-state", state: "abandoned", opId: op() }, owner, now);
  for (const id of ids) expect(r.decisions.find(d => d.id === id)?.resolution).toEqual({ action: "superseded_by_progress", by: "server", at: now });
  expect(r.decisions.filter(d => !d.resolution).map(d => d.id)).toEqual(other);
  expect(r.decisions.filter(d => d.resolution)).toHaveLength(32);
  expect(validateContinuation(r)).toBe(true);
});

test("persisted progress supersession is reason-specific, not dependent on current step status", () => {
  const r = fixture();
  const d = openDecision(r, "no_progress_after_wake", { kind: "step", id: "independent" }, now, op());
  const stored = JSON.parse(JSON.stringify(r));
  expect(validateContinuation(stored)).toBe(true);
  stored.decisions[0].resolution = { action: "superseded_by_progress", by: "server", at: now };
  expect(validateContinuation(stored)).toBe(true); // a later retry may have returned the step to pending
  stored.decisions[0].reason = "owner_request";
  expect(validateContinuation(stored)).toBe(false);
  expect(d.resolution).toBeUndefined();
});

test("edges may be added to pending steps, never removed or made cyclic", () => {
  const r = fixture();
  mutateContinuation(r, { verb: "add", edges: [{ stepId: "independent", after: ["publish"] }], opId: op() }, owner, now);
  expect(r.steps[2]!.after).toEqual(["publish"]);
  expect(runnableSteps(r)).toEqual([]);
  expect(() => mutateContinuation(r, { verb: "add", edges: [{ stepId: "publish", after: ["independent"] }], opId: op() }, owner, now)).toThrow();
});
