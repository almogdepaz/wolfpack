import { test, expect } from "bun:test";
import { createContinuation, mutateContinuation, openDecision } from "../../src/continuation/domain";
import { projectContinuationOwner } from "../../src/continuation/projection";
import { DECISION_ACTIONS, MAX_GATE_LIMIT } from "../../src/continuation-actions";
import { planNotes } from "../plan-notes.ts";
import { continuationBadgeHtml } from "../../public/continuation-badge";
import { projectSessionContinuations } from "../../src/server/continuation-routes";

const owner = Bun.randomUUIDv7();
const now = "2026-01-01T00:00:00.000Z";
function record() {
  const r = createContinuation({ id: Bun.randomUUIDv7(), owner, goal: "approved work", now });
  mutateContinuation(r, { verb: "add", opId: Bun.randomUUIDv7(), steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "approved" }] }, owner, now);
  return r;
}

test("stalls and failed work do not count as decisions; real approval takes precedence", () => {
  const r = record();
  const reminder = openDecision(r, "no_progress_after_wake", { kind: "step", id: "check" }, now, Bun.randomUUIDv7());
  const project = () => projectContinuationOwner([r], owner, false);
  expect(project()).toMatchObject({ state: "stalled", openDecisions: 0 });
  expect(continuationBadgeHtml(project())).toContain(">Agent stalled<");
  r.steps[0]!.status = "failed";
  expect(project()).toMatchObject({ state: "blocked", openDecisions: 0 });
  expect(continuationBadgeHtml(project())).toContain(">Plan blocked<");
  reminder.acknowledgedAt = now;
  expect(project()).toMatchObject({ state: "active", openDecisions: 0, records: [{ summary: "blocked" }] });
  openDecision(r, "human_gate", { kind: "step", id: "check" }, now, Bun.randomUUIDv7());
  expect(project()).toMatchObject({ state: "needs_decision", openDecisions: 1 });
  delete reminder.acknowledgedAt;
  expect(project()).toMatchObject({ state: "needs_decision", openDecisions: 1 });
});

test("the latest finished Plan survives a quiet session without becoming a live Plan or request", () => {
  const earlier = record(), latest = record(), foreign = record(), abandoned = record();
  const at = "2026-01-01T00:02:00.000Z";
  for (const r of [earlier, latest, foreign, abandoned]) {
    r.state = "complete";
    r.terminalAt = r === earlier ? now : at;
    r.steps[0]!.status = "succeeded";
  }
  foreign.owner.sessionId = Bun.randomUUIDv7();
  abandoned.state = "abandoned";
  latest.goal = "Ship\nmobile";
  const result = projectContinuationOwner([foreign, abandoned, latest, earlier], owner, false);
  expect(result).toMatchObject({ state: "none", records: [], openDecisions: 0,
    activity: { kind: "complete", text: "Ship mobile", at } });
  expect(continuationBadgeHtml(result)).toBe("");
  expect(projectContinuationOwner([abandoned, foreign], owner, false).activity).toBeUndefined();
});

test("pending results and failed work stay with the owner and never expose report paths", () => {
  const r = record();
  r.items.push({ id: "review", taskId: null, gen: 1, consumed: null,
    outcome: { by: "child", status: "completed", at: now, resultRef: "/private/log" } });
  const read = () => projectContinuationOwner([r], owner, false).activity;
  expect(read()).toEqual({ kind: "result", text: "review · approved work", at: now });
  r.items[0]!.consumed = { at: now, opId: Bun.randomUUIDv7(), status: "completed" };
  expect(read()).toEqual({ kind: "assignment", text: "review · approved work", at: now });
  r.steps[0]!.status = "failed";
  r.steps[0]!.outcome = { status: "failed", by: "owner", at: now };
  expect(read()).toEqual({ kind: "failed", text: "check · approved work", at: now });
  const later = "2026-01-01T00:10:00.000Z";
  openDecision(r, "no_progress_after_wake", { kind: "step", id: "check" }, later, Bun.randomUUIDv7());
  expect(read()).toEqual({ kind: "blocked", text: "approved work", at: later });
  r.steps[0]!.status = "succeeded";
  expect(read()?.kind).toBe("stalled");
});

test("owner projection counts only its nonterminal records and open decisions", () => {
  const active = record(), paused = record(), terminal = record(), other = record();
  paused.state = "paused"; terminal.state = "abandoned"; other.owner.sessionId = Bun.randomUUIDv7();
  for (const value of [active, terminal, other]) openDecision(value, "human_gate", { kind: "step", id: "check" }, now, Bun.randomUUIDv7());
  const decisionId = active.decisions[0]!.id;
  const before = JSON.stringify([active, paused, terminal, other]);
  expect(projectContinuationOwner([active, paused, terminal, other], owner, false)).toEqual({ state: "needs_decision", headline: active.goal, request: { decisionId, reason: "human_gate", text: "check", openedAt: now }, records: [{ id: active.id, summary: "needs_decision", openDecisions: 1 }, { id: paused.id, summary: "dead_end", openDecisions: 0 }], active: 1, paused: 1, openDecisions: 1, unavailable: false });
  expect(JSON.stringify([active, paused, terminal, other])).toBe(before);
  expect(projectContinuationOwner([], owner, true).state).toBe("unavailable");
});

test("headline follows the decision, then active work, then paused work of this owner", () => {
  const paused = record(), active = record(), review = record(), other = record();
  paused.state = "paused"; paused.goal = "Wait for the release";
  active.goal = "Improve recall and accuracy";
  review.goal = "Review <scoring> & metrics";
  other.owner.sessionId = Bun.randomUUIDv7();
  for (const r of [other, review]) openDecision(r, "human_gate", { kind: "step", id: "check" }, now, Bun.randomUUIDv7());
  const project = () => projectContinuationOwner([other, paused, active, review], owner, false);
  expect(project().headline).toBe(review.goal);
  const html = continuationBadgeHtml(project());
  expect(html).not.toContain("scoring");
  expect(html).toContain(">1 decision<");
  review.state = "abandoned";
  expect(project().headline).toBe(active.goal);
  active.state = "complete";
  expect(project().headline).toBe(paused.goal);
  paused.goal = "  Improve\nrecall\u202e and accuracy ";
  expect(project().headline).toBe("Improve recall and accuracy");
  paused.state = "abandoned";
  expect(project().headline).toBeUndefined();
});

test("session projection reports unavailable storage without hiding the session", async () => {
  const projections = await projectSessionContinuations({ get continuationGateway(): never { throw new Error("storage unavailable"); } }, [owner]);
  expect(projections.get(owner)?.state).toBe("unavailable");
});

test("every decision reason and action has an explicit human label", () => {
  const notes = planNotes();
  for (const [reason, actions] of Object.entries(DECISION_ACTIONS)) {
    expect(notes.get("why-" + reason), reason).toMatch(/^[A-Z][^_]+$/);
    for (const action of actions) expect(notes.get("do-" + action), action).toMatch(/^[A-Z][^_]+$/);
  }
  expect(notes.get("gate-extend")).toContain(`(maximum ${MAX_GATE_LIMIT})`);
});

test("badge exposes decision state as an accessible details button", () => {
  const r = record(); openDecision(r, "human_gate", { kind: "step", id: "check" }, now, Bun.randomUUIDv7());
  const html = continuationBadgeHtml(projectContinuationOwner([r], owner, false));
  expect(html).toContain('<button type="button"');
  expect(html).toContain('aria-haspopup="dialog"');
  expect(html).toContain('data-continuation-records=');
  expect(html).toContain(">1 decision<");
  expect(html).toContain('aria-label="View plan: 1 decision"');
  expect(html).toContain('title="View plan: 1 decision"');
  expect(html).not.toContain("onclick=");
  expect(continuationBadgeHtml(projectContinuationOwner([], owner, false))).toBe("");
});

test("badge tooltip names what clicking opens for every state, without CLI noise", () => {
  const summary = (state: "active" | "paused" | "unavailable", unavailable = false) =>
    ({ state, records: [], active: 0, paused: 0, openDecisions: 0, unavailable });
  for (const [state, unavailable, expected] of [
    ["active", false, "View plan"],
    ["paused", false, "Plan paused. View details"],
    ["unavailable", true, "Plan unavailable. View details"],
    ["active", true, "View plan. Some plans could not be read."],
  ] as const) {
    const html = continuationBadgeHtml(summary(state, unavailable));
    expect(/aria-label="([^"]*)"/.exec(html)?.[1], state).toBe(expected);
    expect(/title="([^"]*)"/.exec(html)?.[1], state).toBe(expected);
    expect(html).not.toContain("--json");
  }
});

test("the owner summary carries the exact open request, never a reminder or a reworded prompt", () => {
  const r = record();
  mutateContinuation(r, { verb: "add", opId: Bun.randomUUIDv7(), steps: [{ id: "publish", title: "Publish 2.8.4", gate: "human", rerun: "never" }] }, owner, now);
  const project = () => projectContinuationOwner([r], owner, false).request;
  expect(project()).toBeUndefined();
  openDecision(r, "no_progress_after_wake", { kind: "step", id: "check" }, now, Bun.randomUUIDv7());
  expect(project()).toBeUndefined();
  const gate = openDecision(r, "human_gate", { kind: "step", id: "publish" }, now, Bun.randomUUIDv7());
  expect(project()).toEqual({ decisionId: gate.id, reason: "human_gate", text: "Publish 2.8.4", openedAt: now });
  gate.resolution = { action: "approve", by: "human", at: now, opId: "o" };
  const question = openDecision(r, "owner_request", { kind: "record" }, now, Bun.randomUUIDv7(), "Which release track should I use?");
  expect(project()).toEqual({ decisionId: question.id, reason: "owner_request", text: "Which release track should I use?", openedAt: now });
  r.state = "complete";
  expect(project()).toBeUndefined();
  // Another owner's question is not this session's request.
  expect(projectContinuationOwner([r], Bun.randomUUIDv7(), false).request).toBeUndefined();
});
