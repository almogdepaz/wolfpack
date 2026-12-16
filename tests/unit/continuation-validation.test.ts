import { expect, test } from "bun:test";
import { createContinuation, mutateContinuation, validateContinuation, type Continuation } from "../../src/continuation/domain.js";
const now = "2026-11-29T00:00:00.000Z";
function fixture() {
  const r = createContinuation({ id: "record", owner: "owner", goal: "goal", now });
  mutateContinuation(r, { verb: "add", opId: "add", items: [{ id: "result" }], steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "approved", after: ["result"] },
  ] }, "owner", now);
  return r;
}
const malformed: Array<[string, (r: Continuation) => void]> = [
  ["unknown owner status", r => { Object.assign(r.wake.owner, { status: "invented" }); }],
  ["negative episode", r => { r.wake.owner.episode = -1; }],
  ["nonfinite status timestamp", r => { r.wake.owner.updatedAtMs = NaN; }],
  ["negative undelivered time", r => { r.wake.undelivered.settledMs = -1; }],
  ["malformed wake key", r => { r.wake.keys.arbitrary = { attempts: 1, episode: 0, phase: "written", settledMsSinceAttempt: 0, lastAttemptAt: now }; }],
  ["excessive attempts", r => { r.wake.keys["step:check:1"] = { attempts: 999, episode: 0, phase: "written", settledMsSinceAttempt: 0, lastAttemptAt: now }; }],
  ["unknown wake node", r => { r.wake.keys["step:absent:1"] = { attempts: 1, episode: 0, phase: "written", settledMsSinceAttempt: 0, lastAttemptAt: now }; }],
  ["invalid operation receipt", r => { r.ops[0]!.result.revision = -1; }],
  ["duplicate operation ids", r => { r.ops.push(structuredClone(r.ops[0]!)); }],
  ["invalid owner history", r => { r.ownerHistory.push({ sessionId: "old", replacedAt: "not a date", decisionId: "missing" }); }],
  ["invalid consumed digest", r => { r.items[0]!.consumed = { status: "completed", digest: "bad", opId: "op", at: now }; }],
  ["consumed without outcome", r => { r.items[0]!.consumed = { status: "completed", opId: "op", at: now }; }],
  ["invalid deadline", r => { r.items[0]!.deadline = "tomorrow"; }],
  ["relative artifact path", r => { r.items[0]!.resultRef = "relative.json"; }],
  ["invalid terminal timestamp", r => { r.state = "complete"; r.terminalAt = "bad"; }],
];
for (const [name, corrupt] of malformed) test(`persisted validation rejects ${name}`, () => {
  const r = fixture();
  expect(validateContinuation(r)).toBe(true);
  corrupt(r);
  expect(validateContinuation(r)).toBe(false);
});
