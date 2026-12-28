import { describe, expect, test } from "bun:test";
import { attentionItems, createNextRequest, observedChanges, resolveTarget, type InboxGroup, type InboxSession } from "../../public/inbox-model.ts";
import { sessionAttention } from "../../public/session-triage.ts";

const runtime = (state: string, extra: object = {}) => ({ state, authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false, ...extra });
const session = (id: string, state: string, extra: object = {}, more: object = {}): InboxSession =>
  ({ name: id, identity: { wolfpackSessionId: id }, runtimeState: runtime(state, extra), ...more }) as InboxSession;
const group = (url: string, sessions: InboxSession[], online = true): InboxGroup => ({ machine: { url, name: url || "local" }, sessions, online });
const plan = { continuation: { openDecisions: 1, records: [{ id: "r", summary: "needs_decision", openDecisions: 1 }] } };

describe("attention", () => {
  test("completions are status, never a request for human review", () => {
    expect(sessionAttention(session("a", "done", { unseen: true }))).toBeNull();
    expect(sessionAttention(session("a", "done"))).toBeNull();
    expect(sessionAttention(session("a", "done", { unseen: true, freshness: "stale", stale: true }))).toBeNull();
    expect(sessionAttention(session("a", "idle", { unseen: true }))).toBeNull();
    expect(sessionAttention(session("a", "stopped", { unseen: true }))).toBeNull();
  });
  test("neither a reminder nor an agent result asks a human; a separate request still counts", () => {
    for (const state of ["blocked", "stalled"]) {
      const reminder = { continuation: { state, openDecisions: 0 } };
      const items = attentionItems([group("", [
        session("owner", "failed", { unseen: true }, reminder),
        session("child", "done", { unseen: true }, reminder),
        session("question", "needs-input", {}, reminder),
        session("permission", "needs-input", { source: "program-status", authority: "program" }),
        session("stale", "needs-input", { stale: true }),
        session("fallback", "needs-input", { authority: "fallback", source: "screen-fallback" }),
        session("decision", "done", { unseen: true }, plan),
      ])]);
      expect(items.map(i => [i.sessionId, i.kind])).toEqual([["decision", "decision"], ["question", "input"], ["permission", "input"]]);
    }
  });
  test("a viewed transition leaves the queue without resolving a decision or a new request", () => {
    const read = { transitionSequence: 4, acknowledgedSequence: 4, unseen: false };
    const items = attentionItems([group("", [
      session("answer", "needs-input", read), session("error", "failed", read),
      session("review", "done", read), session("decision", "needs-input", read, plan),
      session("again", "needs-input", { ...read, transitionSequence: 5, unseen: true }),
    ])]);
    expect(items.map(item => item.session.name)).toEqual(["decision", "again"]);
  });
  test("only open decisions and fresh explicit input requests enter Next across online machines", () => {
    const items = attentionItems([
      group("", [session("done", "done", { unseen: true }), session("fail", "failed"), session("ask", "needs-input"), session("work", "working")]),
      group("peer", [session("plan", "working", {}, plan)]),
      group("off", [session("hidden", "needs-input")], false),
    ]);
    expect(items.map(item => [item.kind, item.session.name])).toEqual([["decision", "plan"], ["input", "ask"]]);
  });
});

test("targets resolve by machine and UUID, never by name", () => {
  const groups = [group("", [session("one", "working")]), group("peer", [{ ...session("two", "working"), name: "one" }])];
  expect(resolveTarget(groups, { machine: "", sessionId: "one" }).session?.name).toBe("one");
  expect(resolveTarget(groups, { machine: "", sessionId: "two" })).toMatchObject({ status: "gone" });
  expect(resolveTarget([group("", [], false)], { machine: "", sessionId: "one" })).toMatchObject({ status: "offline" });
  expect(resolveTarget([], { machine: "peer", sessionId: "two" })).toMatchObject({ status: "offline" });
});

test("next visits every request, then starts again, and sees a new request on a visited session", () => {
  const next = createNextRequest();
  let items = attentionItems([group("", ["a", "b", "c"].map(id => session(id, "needs-input", { transitionSequence: 1 })))]);
  const visit = (from: string | null) => {
    const item = next.peek(items, from === null ? null : { machine: "", sessionId: from });
    if (item) next.visit(items, item);
    return item?.sessionId ?? null;
  };
  expect([visit(null), visit("a"), visit("b"), visit("c"), visit("a")]).toEqual(["a", "b", "c", "a", "b"]);
  items = attentionItems([group("", [session("a", "needs-input", { transitionSequence: 2 })])]);
  expect(visit("a")).toBeNull();
  expect(visit(null)).toBe("a");
});

test("a terminal staying open forgets requests that leave the queue", () => {
  const next = createNextRequest();
  const items = attentionItems([group("", ["a", "b", "c"].map(id => session(id, "needs-input")))]);
  next.seen(items[0]!, items);
  next.seen(items[1]!, items.slice(1));
  // No explicit Next click occurred. A returning request is still eligible before c.
  expect(next.peek(items, items[1]!)?.sessionId).toBe("a");
});

test("observed changes use only recorded, fresh timestamps", () => {
  const at = "2026-12-27T10:00:00.000Z", later = "2026-12-27T11:00:00.000Z";
  const changes = observedChanges([
    group("", [
      session("status", "working", { changedAt: at }),
      session("output", "working", { changedAt: at }, { activity: { lastRenderedActivityAt: later } }),
      session("none", "idle", { changedAt: "not a date" }),
      session("stale", "done", { changedAt: later, freshness: "stale", stale: true }),
    ]),
    group("peer", [session("remote", "working", { changedAt: at })]),
    group("off", [session("hidden", "working", { changedAt: later })], false),
  ]);
  expect(changes.map(change => change.session.name)).toEqual(["output", "status", "remote", "none", "stale"]);
  expect(changes.map(change => change.latest === null)).toEqual([false, false, false, true, true]);
  expect(changes.find(change => change.session.name === "remote")).toMatchObject({ output: null, outputAvailable: false });
  expect(changes.find(change => change.session.name === "status")).toMatchObject({ output: null, outputAvailable: true });
});
