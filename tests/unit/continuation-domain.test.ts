import { expect, test } from "bun:test";
import { createContinuation, mutateContinuation, runnableSteps, continuationSummary } from "../../src/continuation/domain.js";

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
