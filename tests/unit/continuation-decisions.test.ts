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

const choices = [{ id: "internal", label: "Internal", detail: "Only the development team" }, { id: "beta", label: "Beta" }];
function asked(scope: object = { kind: "record" }) {
  const r = fixture();
  mutateContinuation(r, { verb: "escalate", reason: "owner_request", question: "Which track?", choices, scope, opId: op() }, owner, now);
  return { r, answer: { verb: "decide", decisionId: r.decisions[0]!.id, action: "answer", choiceId: "beta", expectRevision: r.revision, opId: op() } };
}

test("a human answer records only the agent's exact choice, once, for the owner to read", () => {
  const { r, answer } = asked();
  expect(r.decisions[0]!.choices).toEqual(choices);
  expect(validateContinuation(JSON.parse(JSON.stringify(r)))).toBe(true);
  const { steps, items, state, wake } = structuredClone(r);
  const receipt = mutateContinuation(r, answer, null, now);
  expect(r.decisions[0]!.resolution).toEqual({ action: "answer", choiceId: "beta", by: "human", at: now, opId: answer.opId });
  // No approval, retry, step progress or spent wake budget changes.
  expect({ steps: r.steps, items: r.items, state: r.state, wake: r.wake }).toEqual({ steps, items, state, wake });
  expect(runnableSteps(r).map(s => s.id)).toEqual(["independent"]);
  expect(validateContinuation(JSON.parse(JSON.stringify(r)))).toBe(true);
  const after = structuredClone(r);
  expect(mutateContinuation(r, answer, null, now)).toEqual(receipt);
  expect(r).toEqual(after);
  expect(() => mutateContinuation(r, { ...answer, choiceId: "internal", expectRevision: r.revision, opId: op() }, null, now)).toThrow("already resolved");
  expect(r).toEqual(after);
});

test("answers refuse agents, stale or missing revisions, unknown choices and other decisions", () => {
  const { r, answer } = asked({ kind: "step", id: "independent" });
  const before = structuredClone(r);
  const refuse = (patch: object, caller: string | null = null) => {
    expect(() => mutateContinuation(r, { ...answer, opId: op(), ...patch }, caller, now)).toThrow();
    expect(r).toEqual(before);
  };
  refuse({}, owner);
  refuse({}, "stranger");
  refuse({ expectRevision: undefined });
  refuse({ expectRevision: r.revision - 1 });
  refuse({ choiceId: undefined });
  refuse({ choiceId: "nightly" });
  refuse({ choiceId: "Beta" });
  refuse({ action: "resume" });
  refuse({ action: "approve" });
  // A question without choices has no structured answer, and a gate is never answered.
  const plain = fixture();
  mutateContinuation(plain, { verb: "escalate", reason: "owner_request", question: "Go?", scope: { kind: "record" }, opId: op() }, owner, now);
  expect(() => mutateContinuation(plain, { ...answer, decisionId: plain.decisions[0]!.id, expectRevision: plain.revision }, null, now)).toThrow();
  const gate = openDecision(plain, "human_gate", { kind: "step", id: "publish" }, now, op());
  expect(() => mutateContinuation(plain, { ...answer, decisionId: gate.id, expectRevision: plain.revision }, null, now)).toThrow();
  expect(plain.steps[0]!.approval).toBeNull();
});

test("an answer never resumes a paused Plan or approves a human gate", () => {
  const { r, answer } = asked({ kind: "step", id: "publish" });
  mutateContinuation(r, { verb: "set-state", state: "paused", opId: op() }, null, now);
  expect(() => mutateContinuation(r, answer, null, now)).toThrow("stale");
  mutateContinuation(r, { ...answer, opId: op(), expectRevision: r.revision }, null, now);
  expect(r.state).toBe("paused");
  expect(r.steps.find(s => s.id === "publish")).toMatchObject({ status: "pending", approval: null });
  expect(runnableSteps(r)).toEqual([]);
});

const revise = (r: ReturnType<typeof fixture>, command: Record<string, unknown>, caller: string | null = null) =>
  mutateContinuation(r, { opId: op(), expectRevision: r.revision, ...command }, caller, now);
const step = (id: string, more: object = {}) => ({ id, title: id, gate: "approved", rerun: "safe", approvalRef: "approved", ...more });
function fail(r: ReturnType<typeof fixture>, stepId: string) {
  const attemptId = op();
  revise(r, { verb: "start", stepId, opId: attemptId }, owner);
  revise(r, { verb: "finish", stepId, attemptId, status: "failed" }, owner);
}
/** A question with choices on a Plan whose steps already ran. */
function askedAfter(steps: object[], failed: string[], scope: object = { kind: "record" }) {
  const r = createContinuation({ id: op(), owner, goal: "goal", now });
  revise(r, { verb: "add", steps }, owner);
  for (const id of failed) fail(r, id);
  revise(r, { verb: "escalate", reason: "owner_request", question: "Which track?", choices, scope }, owner);
  return { r, id: r.decisions.at(-1)!.id };
}
const runnable = (r: ReturnType<typeof fixture>) => runnableSteps(r).map(s => s.id);
const holds = (r: ReturnType<typeof fixture>) => r.decisions.filter(d => !d.resolution && d.reason === "no_progress_after_wake").map(d => d.scope.id);
const persists = (r: ReturnType<typeof fixture>) => validateContinuation(JSON.parse(JSON.stringify(r)));

test("a question with choices takes only an answer or abandonment", () => {
  for (const scope of [{ kind: "record" }, { kind: "step", id: "publish" }]) {
    for (const action of ["resume", "approve", "reject", "retry", "skip", "pause", "retry_wake", "acknowledge"]) {
      for (const extra of [{}, { stepId: "publish" }]) {
        const { r } = asked(scope), before = structuredClone(r);
        expect(() => revise(r, { verb: "decide", decisionId: r.decisions[0]!.id, action, ...extra }), action).toThrow();
        expect(r).toEqual(before);
      }
    }
  }
  const { r } = asked();
  revise(r, { verb: "decide", decisionId: r.decisions[0]!.id, action: "abandon" });
  expect(r).toMatchObject({ state: "abandoned", decisions: [{ resolution: { action: "abandon" } }] });
  expect(persists(r)).toBeTrue();
  // A saved record cannot claim another resolution of the same question either.
  for (const resolution of [{ action: "resume" }, { action: "approve", stepId: "publish" }, { action: "answer", choiceId: "beta", stepId: "publish" },
    { action: "answer", choiceId: "beta", newSessionId: "other" }, { action: "answer", choiceId: "beta", reportIndex: 0 }]) {
    const saved = asked().r;
    saved.decisions[0]!.resolution = { ...resolution, by: "human", at: now, opId: op() };
    expect(persists(saved), JSON.stringify(resolution)).toBeFalse();
  }
});

test("a question without choices keeps resume, approve and abandon, and has no answer", () => {
  for (const action of ["resume", "approve", "abandon"]) {
    const r = fixture();
    revise(r, { verb: "escalate", reason: "owner_request", question: "Publish?", scope: { kind: "record" } }, owner);
    const decide = { verb: "decide", decisionId: r.decisions[0]!.id };
    expect(() => revise(r, { ...decide, action: "answer", choiceId: "beta" })).toThrow();
    revise(r, { ...decide, action, ...(action === "approve" && { stepId: "publish" }) });
    expect(r.steps[0]!.approval?.by).toBe(action === "approve" ? "human" : undefined);
    expect(persists(r)).toBeTrue();
  }
});

test("an answer names only its decision and choice, also when it is repeated", () => {
  for (const extra of [{ stepId: "publish" }, { newSessionId: "other" }, { reportIndex: 0 }, { ref: "why" }, { additional: 1 }]) {
    const { r, answer } = asked(), before = structuredClone(r);
    expect(() => mutateContinuation(r, { ...answer, ...extra }, null, now), JSON.stringify(extra)).toThrow();
    expect(() => revise(r, { ...answer, opId: op(), action: "abandon", choiceId: undefined, ...extra }), JSON.stringify(extra)).toThrow();
    expect(r).toEqual(before);
  }
  const { r, answer } = asked();
  const receipt = mutateContinuation(r, answer, null, now), after = structuredClone(r);
  // An exact replay returns its receipt. The same operation ID never confirms another choice or request.
  expect(mutateContinuation(r, { ...answer, expectRevision: 1 }, null, now)).toEqual(receipt);
  for (const changed of [{ choiceId: "internal" }, { decisionId: "other" }, { stepId: "publish" }, { action: "abandon", choiceId: undefined }, { verb: "set-state", state: "abandoned" }]) {
    expect(() => mutateContinuation(r, { ...answer, ...changed }, null, now), JSON.stringify(changed)).toThrow("operation ID reused");
  }
  const [other] = r.ops;
  expect(() => mutateContinuation(r, { ...answer, opId: other!.opId }, null, now)).toThrow("operation ID reused");
  expect(r).toEqual(after);
  expect(persists(r)).toBeTrue();
});

test("an answer never releases a failed step; only an explicit retry does", () => {
  for (const scope of [{ kind: "record" }, { kind: "step", id: "work" }]) {
    for (const paused of [false, true]) {
      const { r, id } = askedAfter([step("work"), step("next", { after: ["work"] }), step("other")], ["work"], scope);
      const steps = structuredClone(r.steps);
      if (paused) revise(r, { verb: "set-state", state: "paused" });
      revise(r, { verb: "decide", decisionId: id, action: "answer", choiceId: "beta" });
      expect(r.state).toBe(paused ? "paused" : "active");
      // Pausing and resuming is not retry consent, however often it happens.
      for (const state of ["active", "paused", "active"]) revise(r, { verb: "set-state", state });
      expect(r.decisions.find(d => d.id === id)?.resolution).toMatchObject({ action: "answer", choiceId: "beta" });
      expect(r.steps).toEqual(steps);
      // Approved work that never failed is still free to run.
      expect(runnable(r)).toEqual(["other"]);
      expect(() => revise(r, { verb: "start", stepId: "work" }, owner)).toThrow("not runnable");
      expect(persists(r)).toBeTrue();
      const [hold] = r.decisions.filter(d => !d.resolution);
      expect(hold).toMatchObject({ reason: "no_progress_after_wake", scope: { kind: "step", id: "work" } });
      expect(() => revise(r, { verb: "decide", decisionId: hold!.id, action: "retry_wake" })).toThrow();
      revise(r, { verb: "decide", decisionId: hold!.id, action: "retry" });
      expect(runnable(r)).toEqual(["work", "other"]);
      revise(r, { verb: "start", stepId: "work" }, owner);
    }
  }
});

test("an answer holds only failed work that its question covered", () => {
  const steps = [step("first"), step("second"), step("later", { after: ["second"] })];
  const { r, id } = askedAfter(steps, ["first"], { kind: "step", id: "second" });
  revise(r, { verb: "decide", decisionId: id, action: "answer", choiceId: "beta" });
  // The question never held "first", so its ordinary retry policy is untouched.
  expect(holds(r)).toEqual([]);
  expect(runnable(r)).toEqual(["first", "second"]);
  // A question on finished work also blocks what follows it.
  const chain = createContinuation({ id: op(), owner, goal: "goal", now });
  revise(chain, { verb: "add", steps }, owner);
  const attemptId = op();
  revise(chain, { verb: "start", stepId: "second", opId: attemptId }, owner);
  revise(chain, { verb: "finish", stepId: "second", attemptId, status: "succeeded" }, owner);
  fail(chain, "later");
  revise(chain, { verb: "escalate", reason: "owner_request", question: "Which track?", choices, scope: { kind: "step", id: "second" } }, owner);
  revise(chain, { verb: "decide", decisionId: chain.decisions[0]!.id, action: "answer", choiceId: "beta" });
  expect(holds(chain)).toEqual(["later"]);
  expect(runnable(chain)).toEqual(["first"]);
  // A later failure is a new event under the ordinary policy.
  fail(chain, "first");
  expect(runnable(chain)).toEqual(["first"]);
});

test("the order of other blockers cannot turn an answer into a retry", () => {
  // Another record blocker hides the step now. Clearing it later must not release the retry.
  const { r, id } = askedAfter([step("work")], ["work"]);
  const delivery = openDecision(r, "wake_undelivered", { kind: "record" }, now, op());
  const second = op();
  revise(r, { verb: "escalate", reason: "owner_request", question: "Which color?", choices, scope: { kind: "step", id: "work" }, opId: second }, owner);
  revise(r, { verb: "decide", decisionId: id, action: "answer", choiceId: "beta" });
  revise(r, { verb: "decide", decisionId: second, action: "answer", choiceId: "internal" });
  // One hold per step, however many questions covered it.
  expect(holds(r)).toEqual(["work"]);
  revise(r, { verb: "decide", decisionId: delivery.id, action: "retry_wake" });
  expect(runnable(r)).toEqual([]);
  // A new owner inherits the hold, visible again, and no retry.
  const hold = r.decisions.find(d => !d.resolution)!;
  revise(r, { verb: "decide", decisionId: hold.id, action: "acknowledge" });
  const gone = openDecision(r, "owner_gone", { kind: "record" }, now, op());
  mutateContinuation(r, { verb: "decide", decisionId: gone.id, action: "replace_owner", newSessionId: "new", opId: op() }, null, now,
    { deadSessions: new Set([owner]), liveSessions: new Set(["new"]) });
  expect(holds(r)).toEqual(["work"]);
  expect(r.decisions.find(d => d.id === hold.id)!.acknowledgedAt).toBeUndefined();
  expect(runnable(r)).toEqual([]);
  // A reminder the human already dismissed is reused, not repeated.
  const known = askedAfter([step("work")], ["work"]);
  const reminder = openDecision(known.r, "no_progress_after_wake", { kind: "step", id: "work" }, now, op());
  revise(known.r, { verb: "decide", decisionId: known.id, action: "answer", choiceId: "beta" });
  expect(known.r.decisions.filter(d => !d.resolution).map(d => d.id)).toEqual([reminder.id]);
});

test("a full Plan accepts an answer in its question's place, or refuses it whole", () => {
  const names = Array.from({ length: 16 }, (_, i) => "s" + i);
  const fill = (r: ReturnType<typeof fixture>, count: number) => {
    for (const id of names.slice(-count)) openDecision(r, "ambiguous_side_effect", { kind: "step", id }, now, op());
    openDecision(r, "owner_gone", { kind: "record" }, now, op());
    openDecision(r, "wake_undelivered", { kind: "record" }, now, op());
  };
  const full = askedAfter(names.map(id => step(id)), ["s0"]);
  fill(full.r, 13);
  expect(full.r.decisions.filter(d => !d.resolution)).toHaveLength(16);
  revise(full.r, { verb: "decide", decisionId: full.id, action: "answer", choiceId: "beta" });
  expect(holds(full.r)).toEqual(["s0"]);
  expect(full.r.decisions.filter(d => !d.resolution)).toHaveLength(16);
  expect(persists(full.r)).toBeTrue();
  // Two failed steps need two places. Keep the question open instead of dropping a hold or the answer.
  const over = askedAfter(names.map(id => step(id)), ["s0", "s1"]);
  fill(over.r, 13);
  const before = structuredClone(over.r);
  expect(() => revise(over.r, { verb: "decide", decisionId: over.id, action: "answer", choiceId: "beta" })).toThrow("Resolve another decision first");
  expect(over.r).toEqual(before);
  const other = over.r.decisions.find(d => d.reason === "ambiguous_side_effect")!;
  revise(over.r, { verb: "decide", decisionId: other.id, action: "mark_succeeded" });
  over.r.decisions = over.r.decisions.filter(d => d.scope.kind !== "record" || d.id === over.id);
  revise(over.r, { verb: "decide", decisionId: over.id, action: "answer", choiceId: "beta" });
  expect(holds(over.r)).toEqual(["s0", "s1"]);
});

test("retained history never drops the answer that was just given", () => {
  // Old question, then more resolved decisions than a record keeps.
  const { r, id } = askedAfter([step("work"), step("other")], []);
  const resolved = () => ({ ...openDecision(r, "wake_undelivered", { kind: "record" }, now, op()) });
  for (let i = 0; i < 32; i++) revise(r, { verb: "decide", decisionId: resolved().id, action: "retry_wake" });
  expect(r.decisions.filter(d => d.resolution)).toHaveLength(32);
  revise(r, { verb: "decide", decisionId: id, action: "answer", choiceId: "beta" });
  expect(r.decisions.find(d => d.id === id)?.resolution).toMatchObject({ choiceId: "beta" });
  expect(r.decisions.filter(d => d.resolution)).toHaveLength(32);
  expect(persists(r)).toBeTrue();
  // The same holds for the byte limit: older history makes room.
  const big = askedAfter([step("work")], ["work"]);
  for (let i = 0; i < 6; i++) revise(big.r, { verb: "decide", decisionId: openDecision(big.r, "wake_undelivered", { kind: "record" }, now, op()).id, action: "retry_wake" });
  big.r.items = Array.from({ length: 16 }, (_, i) => ({ id: "i" + i, taskId: null, resultRef: "/", outcome: null, consumed: null, gen: 1 }));
  // Exactly full: one more byte would not be saved.
  const free = 64 * 1024 - 1 - Buffer.byteLength(JSON.stringify(big.r));
  big.r.items.forEach((item, i) => { item.resultRef += "x".repeat(Math.floor((free + i) / 16)); });
  expect(Buffer.byteLength(JSON.stringify(big.r))).toBe(64 * 1024 - 1);
  expect(persists(big.r)).toBeTrue();
  revise(big.r, { verb: "decide", decisionId: big.id, action: "answer", choiceId: "beta" });
  expect(big.r.decisions.find(d => d.id === big.id)?.resolution).toMatchObject({ choiceId: "beta" });
  expect(holds(big.r)).toEqual(["work"]);
  expect(runnable(big.r)).toEqual([]);
  expect(persists(big.r)).toBeTrue();
  // With no older history to retire, refuse and keep asking. Never report an answer that was not kept.
  const only = askedAfter([step("work")], []);
  only.r.items = structuredClone(big.r.items);
  const rest = 64 * 1024 - 1 - Buffer.byteLength(JSON.stringify(only.r));
  only.r.items.forEach((item, i) => { item.resultRef = "/" + "x".repeat(item.resultRef!.length - 1 + Math.floor((rest + i) / 16)); });
  expect(Buffer.byteLength(JSON.stringify(only.r))).toBe(64 * 1024 - 1);
  const asking = structuredClone(only.r);
  expect(() => revise(only.r, { verb: "decide", decisionId: only.id, action: "answer", choiceId: "beta" })).toThrow("exceeds 64 KiB");
  expect(only.r).toEqual(asking);
});

test("choices are bounded, visible, distinct and belong only to owner questions", () => {
  const ask = (value: unknown, reason = "owner_request") => {
    const r = fixture();
    mutateContinuation(r, { verb: "escalate", reason, question: "Which track?", choices: value, scope: { kind: "step", id: "independent" }, opId: op() }, owner, now);
    return r;
  };
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: "c" + i, label: "Choice " + i }));
  expect(ask(many(6)).decisions[0]!.choices).toHaveLength(6);
  for (const bad of [null, {}, [], many(1), many(7), ["a", "b"], [choices[0], choices[0]], [choices[0], { id: "other", label: "Internal" }],
    [choices[0], { id: "x" }], [choices[0], { id: "x", label: "\u202eevil" }], [choices[0], { id: "x", label: "a\nb" }], [choices[0], { id: "x", label: "\u200b" }],
    [choices[0], { id: "x", label: "y".repeat(81) }], [choices[0], { id: "x", label: "y", detail: "z".repeat(161) }],
    [choices[0], { id: "X y", label: "y" }], [choices[0], { id: "x", label: "y", approve: true }]]) {
    expect(() => ask(bad), JSON.stringify(bad)).toThrow();
  }
  expect(() => ask(choices, "ambiguous_side_effect")).toThrow();
  const { r } = asked();
  const persisted = (change: (d: any) => void) => { const copy = JSON.parse(JSON.stringify(r)); change(copy.decisions[0]); return validateContinuation(copy); };
  expect(persisted(() => {})).toBe(true);
  expect(persisted(d => { d.choices = many(1); })).toBe(false);
  expect(persisted(d => { d.resolution = { action: "answer", choiceId: "nightly", by: "human", at: now, opId: "o" }; })).toBe(false);
  expect(persisted(d => { d.resolution = { action: "answer", by: "human", at: now, opId: "o" }; })).toBe(false);
  expect(persisted(d => { d.resolution = { action: "resume", choiceId: "beta", by: "human", at: now, opId: "o" }; })).toBe(false);
});

test("an open question keeps its choices; a changed list is refused, not swapped under a reader", () => {
  const { r } = asked();
  const before = structuredClone(r);
  const again = (value: unknown) => mutateContinuation(r, { verb: "escalate", reason: "owner_request", question: "Which track?", choices: value, scope: { kind: "record" }, opId: op() }, owner, now);
  expect(() => again([...choices].reverse())).toThrow("already open");
  expect(() => again(undefined)).toThrow("already open");
  expect(r).toEqual(before);
  again(choices);
  expect(r.decisions).toHaveLength(1);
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
