import { expect, test } from "bun:test";
import { createContinuation, mutateContinuation, openDecision } from "../../src/continuation/domain.js";
import { continuationDue, evaluateContinuation, CONTINUATION_LIMITS } from "../../src/continuation/evaluator.js";
const start = 1_800_000_000_000, owner = Bun.randomUUIDv7();
function fixture() {
  const record = createContinuation({ id: Bun.randomUUIDv7(), owner, goal: "goal", now: new Date(start).toISOString() });
  mutateContinuation(record, { verb: "add", opId: Bun.randomUUIDv7(), steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "approved" }] }, owner, new Date(start).toISOString());
  return record;
}
const facts = (now: number, stamp = start) => ({ now, owner: { alive: true, status: "settled" as const, updatedAtMs: stamp, rootPresent: true }, dead: new Set<string>(), quietUntil: start, typedNotes: true });
for (const count of [17, 32]) test(`${count} human gates advance through bounded decision batches`, () => {
  const r = createContinuation({ id: Bun.randomUUIDv7(), owner, goal: "gates", now: new Date(start).toISOString() });
  mutateContinuation(r, { verb: "add", opId: Bun.randomUUIDv7(), steps: Array.from({ length: count }, (_, n) => ({ id: `gate-${n}`, title: "gate", gate: "human", rerun: "never" })) }, owner, new Date(start).toISOString());
  const seen: string[] = [];
  while (seen.length < count) {
    evaluateContinuation(r, facts(start));
    const open = r.decisions.filter(d => !d.resolution);
    expect(open.length).toBeGreaterThan(0); expect(open.length).toBeLessThanOrEqual(14);
    for (const decision of open) {
      seen.push(decision.scope.id!);
      mutateContinuation(r, { verb: "decide", opId: Bun.randomUUIDv7(), decisionId: decision.id, action: "approve" }, null, new Date(start).toISOString());
    }
  }
  expect(seen).toEqual(Array.from({ length: count }, (_, n) => `gate-${n}`));
});

test("full decision capacity does not block independent automatic work and reserves delivery slots", () => {
  const r = fixture();
  mutateContinuation(r, { verb: "add", opId: Bun.randomUUIDv7(), steps: Array.from({ length: 17 }, (_, n) => ({ id: `gate-${n}`, title: "gate", gate: "human", rerun: "never" })) }, owner, new Date(start).toISOString());
  // Model a legacy persisted record: public mutation admission now stops at 14.
  for (const step of r.steps.slice(1, 15)) openDecision(r, "human_gate", { kind: "step", id: step.id }, new Date(start).toISOString(), Bun.randomUUIDv7());
  for (const step of r.steps.slice(15, 17)) r.decisions.push({ ...structuredClone(r.decisions[0]!), id: Bun.randomUUIDv7(), scope: { kind: "step", id: step.id } });
  evaluateContinuation(r, facts(start));
  expect(evaluateContinuation(r, facts(start + 45_000)).ready.map(p => p.nodeId)).toEqual(["check"]);
  expect(r.wake.decisionCapacityLimited).toBe(true);
  const reserved = structuredClone(r); reserved.decisions.splice(14);
  evaluateContinuation(reserved, { ...facts(start), owner: { ...facts(start).owner, rootPresent: false } });
  expect(reserved.decisions.some(d => d.reason === "wake_undelivered")).toBe(true);
  evaluateContinuation(r, { ...facts(start), owner: { ...facts(start).owner, alive: false } });
  expect(r.wake.decisionCapacityLimited).toBe(true);
});

function started() {
  const r = fixture(), now = new Date(start).toISOString();
  mutateContinuation(r, { verb: "start", opId: Bun.randomUUIDv7(), stepId: "check" }, owner, now);
  return r;
}
const iso = (ms: number) => new Date(ms).toISOString();
for (const binding of ["childSessionId", "taskId"]) test(`only deadline-bound delegated work defers open attempts (${binding})`, () => {
  const r = started(), deadline = start + CONTINUATION_LIMITS.NO_PROGRESS_MS;
  const attach = (record: typeof r, withDeadline: boolean) => {
    mutateContinuation(record, { verb: "add", opId: Bun.randomUUIDv7(), items: [{ id: "job",
      ...(withDeadline && { deadline: iso(deadline) }), ...(binding === "childSessionId" && { childSessionId: Bun.randomUUIDv7() }) }] }, owner, iso(start));
    if (binding === "taskId") mutateContinuation(record, { verb: "bind", itemId: "job", taskId: Bun.randomUUIDv7(), opId: Bun.randomUUIDv7() }, owner, iso(start));
  };
  attach(r, true);
  for (let i = 0; i <= CONTINUATION_LIMITS.MAX_WAKES; i++) {
    const stamp = start + i * (CONTINUATION_LIMITS.SETTLE_MS + 1);
    evaluateContinuation(r, facts(stamp, stamp));
    expect(evaluateContinuation(r, facts(stamp + CONTINUATION_LIMITS.SETTLE_MS, stamp))).toEqual({ ready: [], nextAt: deadline });
    expect(r.decisions).toEqual([]);
  }
  const reasons = (record: typeof r, time: number) => continuationDue(record, facts(time)).map(p => p.reason);
  expect(reasons(r, deadline)).toEqual(["item_overdue", "open_attempt"]);
  const reportedAt = deadline - CONTINUATION_LIMITS.BOUND_REPORT_MS - 1;
  mutateContinuation(r, { verb: "report", itemId: "job", status: "completed", opId: Bun.randomUUIDv7() }, owner, iso(reportedAt));
  if (binding === "taskId") expect(reasons(r, reportedAt)).toEqual([]);
  expect(reasons(r, reportedAt + CONTINUATION_LIMITS.BOUND_REPORT_MS)[0]).toBe("outcome_ready");
  mutateContinuation(r, { verb: "consume", itemId: "job", status: "completed", opId: Bun.randomUUIDv7() }, owner, iso(deadline));
  expect(reasons(r, deadline)).toEqual(["open_attempt"]);

  const noDeadline = started(); attach(noDeadline, false);
  expect(reasons(noDeadline, start)).toEqual(["open_attempt"]);
  const local = started();
  mutateContinuation(local, { verb: "add", items: [{ id: "job", deadline: iso(deadline) }], opId: Bun.randomUUIDv7() }, owner, iso(start));
  expect(reasons(local, start)).toEqual(["open_attempt"]);
});

test("a delegate outcome drives the owner before a spent attempt can escalate", () => {
  const r = started(), now = iso(start);
  evaluateContinuation(r, facts(start));
  const attempt = r.steps[0]!.attempt!;
  r.wake.keys[`attempt:check:${attempt.id}`] = { phase: "written", attempts: CONTINUATION_LIMITS.MAX_WAKES,
    episode: r.wake.owner.episode, lastAttemptAt: now, settledMsSinceAttempt: 0, sendOutcome: "submitted" };
  mutateContinuation(r, { verb: "add", items: [{ id: "job", deadline: iso(start + 900_000) }], opId: Bun.randomUUIDv7() }, owner, now);
  mutateContinuation(r, { verb: "bind", itemId: "job", taskId: Bun.randomUUIDv7(), opId: Bun.randomUUIDv7() }, owner, now);
  mutateContinuation(r, { verb: "report", itemId: "job", status: "completed", opId: Bun.randomUUIDv7() }, owner, now);
  const nextEpisode = start + 1, at = start + CONTINUATION_LIMITS.BOUND_REPORT_MS;
  expect(evaluateContinuation(r, facts(nextEpisode, nextEpisode)).ready).toEqual([]);
  expect(r.decisions).toEqual([]);
  expect(evaluateContinuation(r, facts(at, nextEpisode)).ready.map(p => p.reason)).toEqual(["outcome_ready"]);
  expect(r.decisions).toEqual([]);

  const blocked = structuredClone(r);
  openDecision(blocked, "owner_request", { kind: "item", id: "job" }, iso(at), Bun.randomUUIDv7());
  mutateContinuation(r, { verb: "consume", itemId: "job", status: "completed", opId: Bun.randomUUIDv7() }, owner, iso(at));
  for (const released of [blocked, r]) {
    evaluateContinuation(released, facts(at, nextEpisode));
    expect(released.decisions.at(-1)).toMatchObject({ reason: "no_progress_after_wake", scope: { kind: "step", id: "check" } });
  }
});

test("add can attach a background before or after start without replaying the previous attempt budget", () => {
  for (const r of [fixture(), started()]) {
    const attempt = r.steps[0]!.attempt;
    const patch = { verb: "add", backgrounds: [{ stepId: "check", itemId: "job" }] };
    expect(() => mutateContinuation(r, { ...patch, opId: Bun.randomUUIDv7() }, owner, iso(start))).toThrow("unknown background item");
    const key = `attempt:check:${attempt?.id}`;
    if (attempt) r.wake.keys[key] = { phase: "written", attempts: 2, episode: 0, settledMsSinceAttempt: 0, lastAttemptAt: iso(start) };
    mutateContinuation(r, { ...patch, items: [{ id: "job" }], opId: Bun.randomUUIDv7() }, owner, iso(start));
    if (!attempt) mutateContinuation(r, { verb: "start", stepId: "check", opId: Bun.randomUUIDv7() }, owner, iso(start));
    else expect(r.steps[0]!.attempt).toEqual(attempt);
    expect(evaluateContinuation(r, facts(start)).ready).toEqual([]);
    expect(continuationDue(r, facts(start))).toEqual([]);
    if (attempt) expect(r.wake.keys[key]?.attempts).toBe(2);
    mutateContinuation(r, { verb: "finish", stepId: "check", attemptId: r.steps[0]!.attempt!.id, status: "succeeded", opId: Bun.randomUUIDv7() }, owner, iso(start));
    expect(() => mutateContinuation(r, { ...patch, opId: Bun.randomUUIDv7() }, owner, iso(start))).toThrow("pending or started step");
  }
});

test("a started background step waits for its item without waking the owner", () => {
  const now = new Date(start).toISOString(), deadline = start + 2 * CONTINUATION_LIMITS.NO_PROGRESS_MS;
  const r = createContinuation({ id: Bun.randomUUIDv7(), owner, goal: "await CI", now });
  mutateContinuation(r, { verb: "add", opId: Bun.randomUUIDv7(), items: [{ id: "ci", deadline: new Date(deadline).toISOString() }],
    steps: [{ id: "check", title: "run CI", gate: "approved", rerun: "safe", approvalRef: "approved", background: "ci" }] }, owner, now);
  mutateContinuation(r, { verb: "start", opId: Bun.randomUUIDv7(), stepId: "check" }, owner, now);
  for (const time of [start, start + CONTINUATION_LIMITS.SETTLE_MS, deadline - 1]) {
    expect(evaluateContinuation(r, facts(time))).toEqual({ ready: [], nextAt: deadline });
    expect(r.decisions).toEqual([]);
  }
  expect(evaluateContinuation(r, facts(deadline)).ready.map(p => p.reason)).toEqual(["item_overdue"]);
  mutateContinuation(r, { verb: "report", opId: Bun.randomUUIDv7(), itemId: "ci", status: "completed" }, owner, new Date(deadline).toISOString());
  expect(evaluateContinuation(r, facts(deadline)).ready.map(p => p.reason)).toEqual(["outcome_ready", "open_attempt"]);
});

test("a failed consumed item gets a bounded dead-end wake budget across settled episodes", () => {
  const r = fixture(), now = new Date(start).toISOString();
  mutateContinuation(r, { verb: "add", opId: Bun.randomUUIDv7(), items: [{ id: "ci" }],
    edges: [{ stepId: "check", after: ["ci"] }] }, owner, now);
  for (const verb of ["report", "consume"]) mutateContinuation(r, { verb, opId: Bun.randomUUIDv7(), itemId: "ci", status: "failed" }, owner, now);
  const wakes: string[] = [];
  for (let i = 0; i < CONTINUATION_LIMITS.MAX_WAKES + 3; i++) {
    const stamp = start + i * (CONTINUATION_LIMITS.SETTLE_MS + 1);
    evaluateContinuation(r, facts(stamp, stamp));
    for (const pointer of evaluateContinuation(r, facts(stamp + CONTINUATION_LIMITS.SETTLE_MS, stamp)).ready) {
      wakes.push(pointer.reason);
      r.wake.keys[pointer.key] = { phase: "written", sendOutcome: "submitted", attempts: (r.wake.keys[pointer.key]?.attempts ?? 0) + 1,
        episode: r.wake.owner.episode, settledMsSinceAttempt: 0, lastAttemptAt: new Date(stamp + CONTINUATION_LIMITS.SETTLE_MS).toISOString() };
    }
  }
  expect(wakes).toEqual(Array(CONTINUATION_LIMITS.MAX_WAKES).fill("dead_end"));
  expect(r.decisions.map(d => [d.reason, d.scope])).toEqual([["no_progress_after_wake", { kind: "item", id: "ci" }]]);
});

test("settle grace arms a deadline and delivers no key before it", () => {
  const r = fixture();
  const first = evaluateContinuation(r, facts(start));
  expect(first.ready).toEqual([]); expect(first.nextAt).toBe(start + CONTINUATION_LIMITS.SETTLE_MS);
  expect(evaluateContinuation(r, facts(start + CONTINUATION_LIMITS.SETTLE_MS)).ready.map(p => p.key)).toEqual(["step:check:1"]);
});
test("human gates open independently while approved work remains runnable", () => {
  const r = fixture();
  mutateContinuation(r, { verb: "add", opId: Bun.randomUUIDv7(), steps: [{ id: "publish", title: "publish", gate: "human", rerun: "never" }] }, owner, new Date(start).toISOString());
  evaluateContinuation(r, facts(start));
  expect(r.decisions[0]!.reason).toBe("human_gate");
  expect(evaluateContinuation(r, facts(start + 45_000)).ready[0]!.nodeId).toBe("check");
});
test("persisted attempting budgets are retained and escalate after settled no-progress time", () => {
  const r = fixture(); evaluateContinuation(r, facts(start));
  r.wake.keys["step:check:1"] = { attempts: 1, phase: "attempting", episode: r.wake.owner.episode, settledMsSinceAttempt: 0, lastAttemptAt: new Date(start).toISOString() };
  expect(evaluateContinuation(r, facts(start + 45_000)).ready).toEqual([]);
  evaluateContinuation(r, facts(start + 600_000));
  expect(r.decisions[0]!.reason).toBe("no_progress_after_wake");
  expect(r.decisions[0]!.scope).toEqual({ kind: "step", id: "check" });
});
test("paused settled time does not consume a suppressed key's no-progress budget", () => {
  const r = fixture(); evaluateContinuation(r, facts(start));
  r.wake.keys["step:check:1"] = { attempts: 1, phase: "written", sendOutcome: "pasted_not_submitted", episode: r.wake.owner.episode, settledMsSinceAttempt: 0, lastAttemptAt: new Date(start).toISOString() };
  r.state = "paused"; evaluateContinuation(r, facts(start));
  r.state = "active"; evaluateContinuation(r, facts(start + 600_000));
  expect(r.decisions).toEqual([]);
  expect(r.wake.keys["step:check:1"]!.settledMsSinceAttempt).toBe(0);
});

test("a node named complete receives node-scoped no-progress decisions", () => {
  const r = fixture(); r.steps[0]!.id = "complete";
  evaluateContinuation(r, facts(start));
  r.wake.keys["step:complete:1"] = { attempts: 1, phase: "written", sendOutcome: "submitted", episode: r.wake.owner.episode, settledMsSinceAttempt: 0, lastAttemptAt: new Date(start).toISOString() };
  evaluateContinuation(r, facts(start + 600_000));
  expect(r.decisions[0]!.scope).toEqual({ kind: "step", id: "complete" });
});

test("no program status and authoritative death produce decisions, not sends", () => {
  const r = fixture();
  evaluateContinuation(r, { ...facts(start), owner: { alive: true, status: "unknown", updatedAtMs: 0, rootPresent: false } });
  expect(r.decisions[0]!.reason).toBe("wake_undelivered");
  const dead = fixture(); evaluateContinuation(dead, { ...facts(start), owner: { ...facts(start).owner, alive: false } });
  expect(dead.decisions[0]!.reason).toBe("owner_gone");
});
