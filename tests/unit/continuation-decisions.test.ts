import { expect, test } from "bun:test";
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

test("owner escalation is scoped; human resume resolves it", () => {
  const r = fixture();
  mutateContinuation(r, { verb: "escalate", reason: "owner_request", scope: { kind: "step", id: "independent" }, opId: op() }, owner, now);
  expect(runnableSteps(r)).toEqual([]);
  mutateContinuation(r, { verb: "decide", decisionId: r.decisions[0]!.id, action: "resume", opId: op() }, null, now);
  expect(runnableSteps(r).map(s => s.id)).toEqual(["independent"]);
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

test("edges may be added to pending steps, never removed or made cyclic", () => {
  const r = fixture();
  mutateContinuation(r, { verb: "add", edges: [{ stepId: "independent", after: ["publish"] }], opId: op() }, owner, now);
  expect(r.steps[2]!.after).toEqual(["publish"]);
  expect(runnableSteps(r)).toEqual([]);
  expect(() => mutateContinuation(r, { verb: "add", edges: [{ stepId: "publish", after: ["independent"] }], opId: op() }, owner, now)).toThrow();
});
