import { expect, test } from "bun:test";
import { createContinuation, mutateContinuation, runnableSteps, continuationSummary, openDecision, validateContinuation } from "../../src/continuation/domain.js";
import { projectContinuationOwner } from "../../src/continuation/projection.js";

const owner = "01900000-0000-7000-8000-000000000001";
const child = "01900000-0000-7000-8000-000000000002";
const now = "2026-11-29T00:00:00.000Z";
let sequence = 0;
function op() { return `01900000-0000-7000-8000-${String(++sequence).padStart(12, "0")}`; }
function record() { return createContinuation({ id: op(), owner, goal: "approved work", now }); }
function apply(r: ReturnType<typeof record>, command: Record<string, unknown>, caller: string | null = owner) {
  return mutateContinuation(r, { opId: op(), ...command }, caller, now);
}
function graph() {
  const r = record();
  apply(r, { verb: "add", items: [{ id: "review", childSessionId: child }], steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "run checks", after: ["review"] },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  return r;
}

test("add rejects unknown node input fields instead of silently discarding them", () => {
  for (const [kind, node, accepted] of [
    ["items", { id: "review", title: "ignored", typo: true }, "id, childSessionId, deadline, resultRef"],
    ["steps", { id: "check", title: "check", gate: "human", rerun: "safe", typo: true, resultRef: "/lost" }, "id, title, gate, rerun, approvalRef, after, background"],
  ] as const) {
    const r = record();
    expect(() => apply(r, { verb: "add", [kind]: [node] })).toThrow(`accepts: ${accepted}`);
    expect(() => apply(r, { verb: "add", [kind]: [node] })).toThrow(kind === "items" ? "items[0].title, items[0].typo" : "steps[0].typo, steps[0].resultRef");
    expect(r.items).toEqual([]);
    expect(r.steps).toEqual([]);
  }
});

test("owner and human can withdraw only wholly pending branches and supersede scoped decisions", () => {
  for (const caller of [owner, null]) {
    const r = graph();
    openDecision(r, "human_gate", { kind: "step", id: "publish" }, now, op());
    const command = { verb: "withdraw", stepId: "check", opId: op() };
    const result = mutateContinuation(r, command, caller, now);
    expect(r.steps.map(s => s.status)).toEqual(["skipped", "skipped"]);
    expect(r.decisions[0]!.resolution?.action).toBe("superseded_by_withdrawal");
    expect(mutateContinuation(r, command, caller, now)).toEqual(result);
    expect(validateContinuation(r)).toBe(true);
    apply(r, { verb: "report", itemId: "review", status: "completed" });
    apply(r, { verb: "consume", itemId: "review", status: "completed" });
    expect(continuationSummary(r)).toBe("done_pending_complete");
  }
  for (const status of ["started", "succeeded", "failed", "skipped", "unknown"] as const) {
    const r = graph(); r.steps[1]!.status = status;
    const before = structuredClone(r);
    expect(() => apply(r, { verb: "withdraw", stepId: "check" })).toThrow();
    expect(r).toEqual(before);
  }
  expect(() => apply(graph(), { verb: "withdraw", stepId: "check" }, child)).toThrow();
});

test("only human approval permits pre-approved never-rerun steps and survives loading", () => {
  const r = record();
  const command = { verb: "add", steps: [{ id: "once", title: "once", gate: "approved", rerun: "never", approvalRef: "human authorized once" }] };
  expect(() => apply(r, command)).toThrow("never-rerun steps require a human gate");
  apply(r, command, null);
  expect(r.steps[0]!.approval?.by).toBe("human");
  expect(runnableSteps(r).map(s => s.id)).toEqual(["once"]);
  expect(validateContinuation(r)).toBe(true);
  r.steps[0]!.approval!.by = "owner";
  expect(validateContinuation(r)).toBe(false);
});

test("consume preserves approved work and human publication gate", () => {
  const r = graph();
  expect(runnableSteps(r)).toEqual([]);
  apply(r, { verb: "report", itemId: "review", status: "completed" }, child);
  apply(r, { verb: "consume", itemId: "review", status: "completed" });
  expect(runnableSteps(r).map(s => s.id)).toEqual(["check"]);
  expect(() => apply(r, { verb: "complete" })).toThrow();
  const start = op();
  mutateContinuation(r, { verb: "start", stepId: "check", opId: start }, owner, now);
  apply(r, { verb: "finish", stepId: "check", attemptId: start, status: "succeeded" });
  expect(() => apply(r, { verb: "start", stepId: "publish" })).toThrow();
  expect(continuationSummary(r)).not.toBe("done_pending_complete");
});

test("owner abandon preserves failed steps and unresolved decisions just like human abandon", () => {
  for (const caller of [null, owner]) {
    const r = graph();
    apply(r, { verb: "report", itemId: "review", status: "completed" });
    apply(r, { verb: "consume", itemId: "review", status: "completed" });
    const { attempt } = apply(r, { verb: "start", stepId: "check" });
    apply(r, { verb: "finish", stepId: "check", status: "failed", attemptId: attempt!.id });
    openDecision(r, "owner_request", { kind: "record" }, now, op());
    const before = structuredClone(r);
    expect(() => apply(r, { verb: "complete" })).toThrow();
    apply(r, { verb: "set-state", state: "abandoned" }, caller);
    expect(r.state).toBe("abandoned");
    expect(r.terminalAt).toBe(now);
    expect(r.steps).toEqual(before.steps);
    expect(r.decisions).toEqual(before.decisions);
  }
});

test("caller classes deny unrelated agents and child consumption", () => {
  const r = graph();
  expect(() => apply(r, { verb: "report", itemId: "review", status: "completed" }, "stranger")).toThrow();
  expect(() => apply(r, { verb: "consume", itemId: "review", status: "completed" }, child)).toThrow();
  expect(() => apply(r, { verb: "set-state", state: "paused" })).toThrow();
  apply(r, { verb: "set-state", state: "paused" }, null);
  expect(r.state).toBe("paused");
});

test("idempotency precedes stale revision and preserves attempt", () => {
  const r = record();
  apply(r, { verb: "add", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "check" }] });
  const command = { verb: "start", stepId: "check", opId: op(), expectRevision: r.revision };
  const result = mutateContinuation(r, command, owner, now);
  expect(mutateContinuation(r, command, owner, now)).toEqual(result);
  expect(r.steps[0]!.attempt!.n).toBe(1);
  expect(() => apply(r, { verb: "complete", expectRevision: 0 })).toThrow();
});

test("presence enrichment preserves consumption receipt and progress generation", () => {
  const r = graph();
  apply(r, { verb: "report", itemId: "review", status: "completed" }, child);
  apply(r, { verb: "consume", itemId: "review", status: "completed" });
  const receipt = structuredClone(r.items[0]!.consumed);
  const gen = r.items[0]!.gen;
  const result = apply(r, { verb: "report", itemId: "review", status: "completed", digest: "a".repeat(64) }, child);
  expect(result.duplicate).toBe(true);
  expect(r.items[0]!.consumed).toEqual(receipt);
  expect(r.items[0]!.gen).toBe(gen);
  expect(apply(r, { verb: "consume", itemId: "review", status: "completed", digest: "a".repeat(64) }).duplicate).toBe(true);
  expect(r.items[0]!.consumed).toEqual(receipt);
});

test("failed item does not satisfy dependencies; conflicting status blocks only its branch", () => {
  const r = graph();
  apply(r, { verb: "add", steps: [{ id: "independent", title: "independent", gate: "approved", rerun: "safe", approvalRef: "approved" }] });
  apply(r, { verb: "report", itemId: "review", status: "failed" }, child);
  apply(r, { verb: "consume", itemId: "review", status: "failed" });
  expect(runnableSteps(r).map(s => s.id)).toEqual(["independent"]);
  expect(() => apply(r, { verb: "report", itemId: "review", status: "completed" }, child)).toThrow();
  expect(r.decisions[0]?.reason).toBe("conflicting_outcome");
  expect(runnableSteps(r).map(s => s.id)).toEqual(["independent"]);
});

test("terminal state refuses new mutations but retains operation replay", () => {
  const r = record();
  const command = { verb: "complete", opId: op() };
  const receipt = mutateContinuation(r, command, owner, now);
  expect(mutateContinuation(r, command, owner, now)).toEqual(receipt);
  expect(() => apply(r, { verb: "add", items: [{ id: "late" }] })).toThrow();
  expect(() => apply(r, { verb: "set-state", state: "active" }, null)).toThrow();
});

test("duplicate conflict reports do not grow the decision or revision", () => {
  const r = graph();
  apply(r, { verb: "report", itemId: "review", status: "completed" }, child);
  expect(() => apply(r, { verb: "report", itemId: "review", status: "failed" }, child)).toThrow();
  const before = structuredClone(r);
  expect(() => apply(r, { verb: "report", itemId: "review", status: "failed" }, child)).toThrow();
  expect(r).toEqual(before);
});

test("add rejects never-approved, duplicate namespace and dependency cycles atomically", () => {
  for (const steps of [
    [{ id: "bad", title: "bad", gate: "approved", rerun: "never", approvalRef: "bad" }],
    [{ id: "review", title: "duplicate", gate: "human", rerun: "safe" }],
    [{ id: "a", title: "a", gate: "human", rerun: "safe", after: ["b"] }, { id: "b", title: "b", gate: "human", rerun: "safe", after: ["a"] }],
  ]) {
    const r = graph();
    const before = structuredClone(r);
    expect(() => apply(r, { verb: "add", steps })).toThrow();
    expect(r).toEqual(before);
  }
});

test("a failed outcome replaces its stall reminder even when no other decision could open", () => {
  const r = record(), ids = Array.from({ length: 14 }, (_, i) => `step-${i}`);
  apply(r, { verb: "add", steps: ids.map(id => ({ id, title: id, gate: "approved", rerun: "safe", approvalRef: "plan" })) });
  const attempts = ids.map(stepId => apply(r, { verb: "start", stepId }).attempt!.id);
  for (const id of ids) openDecision(r, "no_progress_after_wake", { kind: "step", id }, now, op());
  openDecision(r, "wake_undelivered", { kind: "record" }, now, op());
  apply(r, { verb: "finish", stepId: ids[0], attemptId: attempts[0], status: "failed" });
  expect(r.steps[0]!.status).toBe("failed");
  const open = r.decisions.filter(d => !d.resolution);
  expect(open).toHaveLength(15);
  expect(open.at(-1)).toMatchObject({ reason: "no_progress_after_wake", scope: { id: ids[0] }, notify: { state: "pending", attempts: 0 } });
  expect(runnableSteps(r)).toEqual([]);
  expect(validateContinuation(r)).toBe(true);
});

test("a replacement owner's blocked step is visible after the old owner's reminder was acknowledged", () => {
  const r = record(), replacement = op(), reminder = op(), gone = op();
  apply(r, { verb: "add", steps: [{ id: "work", title: "work", gate: "approved", rerun: "safe", approvalRef: "plan" }] });
  apply(r, { verb: "start", stepId: "work" });
  openDecision(r, "no_progress_after_wake", { kind: "step", id: "work" }, now, reminder);
  apply(r, { verb: "decide", decisionId: reminder, action: "acknowledge", expectRevision: r.revision }, null);
  expect(projectContinuationOwner([r], owner, false).state).toBe("active");
  openDecision(r, "owner_gone", { kind: "record" }, now, gone);
  mutateContinuation(r, { opId: op(), verb: "decide", decisionId: gone, action: "replace_owner", newSessionId: replacement }, null, now,
    { deadSessions: new Set([owner]), liveSessions: new Set([replacement]) });
  expect(runnableSteps(r)).toEqual([]);
  expect(projectContinuationOwner([r], replacement, false).state).toBe("stalled");
  apply(r, { verb: "decide", decisionId: reminder, action: "retry_wake" }, null);
  expect(runnableSteps(r).map(s => s.id)).toEqual(["work"]);
});
