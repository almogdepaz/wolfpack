import { describe, expect, test } from "bun:test";
import { createInboxModel, createNextRequest, observedChanges, resolveTarget, type InboxGroup, type InboxSession } from "../../public/inbox-model.ts";
import { sessionRuntimeState } from "../../src/agent-runtime-ui.ts";
import { compareSessionAttention, inboxSectionRoots, sessionAttention, sessionRequest, sessionSection } from "../../public/session-triage.ts";
import { projectDelegationSessions } from "../../public/delegation-sessions.ts";

// The same functions that the app passes to the lazy Inbox.
const { attentionItems } = createInboxModel({ compareSessionAttention, sessionAttention, sessionRuntimeState });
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

const seen = { transitionSequence: 4, acknowledgedSequence: 4, unseen: false };
test("a reviewed request waits quietly until its next transition; Later is explicit and never hides a decision", () => {
  const section = (state: string, extra: object = {}, more: object = {}) => sessionSection(session("a", state, extra, more));
  expect(section("needs-input", { transitionSequence: 4, unseen: true })).toBe("need");
  expect(section("needs-input", seen)).toBe("seen");
  expect(section("needs-input", { ...seen, transitionSequence: 5, unseen: true })).toBe("need");
  // Only a current runtime request waits. Results, failures and stale reports are not requests.
  for (const state of ["done", "failed", "working", "idle"]) expect(section(state, seen)).toBeNull();
  expect(section("needs-input", { ...seen, freshness: "stale", stale: true })).toBeNull();
  expect(section("needs-input", { ...seen, laterSequence: 4 })).toBe("later");
  expect(section("done", { ...seen, laterSequence: 4 })).toBe("later");
  // A saved mark is void without its exact, reviewed transition.
  expect(section("done", { ...seen, laterSequence: 3 })).toBeNull();
  expect(section("needs-input", { ...seen, laterSequence: 4, transitionSequence: 5 })).toBe("need");
  expect(section("done", { laterSequence: 4, transitionSequence: 4 })).toBeNull();
  expect(section("needs-input", { ...seen, laterSequence: 4 }, plan)).toBe("need");
  const queued = attentionItems([group("", [session("s", "needs-input", seen), session("l", "needs-input", { ...seen, laterSequence: 4 })])]);
  expect(queued).toEqual([]);
});

test("a request quotes the Plan or the program, and never the screen", () => {
  const request = (state: string, extra: object = {}, more: object = {}) => sessionRequest(session("a", state, extra, { lastLine: "Proceed? (y/n)", ...more }));
  const program = { source: "program-status", authority: "program" };
  expect(request("needs-input", { ...program, inputKind: "permission", message: "Allow bun run migrate?" })).toEqual({ label: "Permission", text: "Allow bun run migrate?" });
  expect(request("needs-input", { ...program, inputKind: "auth" })).toEqual({ label: "Sign-in", text: "" });
  expect(request("needs-input", { ...program, inputKind: "question", message: " Which\ntrack\u202e? " })).toEqual({ label: "Question", text: "Which track ?" });
  expect(request("needs-input")).toEqual({ label: "Needs input", text: "" });
  for (const state of ["done", "failed", "working"]) expect(request(state, { ...program, message: "Should I go on?" })).toBeNull();
  expect(request("needs-input", { ...program, stale: true, message: "Old?" })).toBeNull();
  const decided = (summary: object) => ({ continuation: { openDecisions: 1, headline: "Release 2.8.4", records: [], ...summary } });
  // The decision outranks a prompt on the same session, and older servers fall back to the goal.
  expect(request("needs-input", { ...program, message: "Prompt" }, decided({ request: { reason: "owner_request", text: "Which track?", openedAt: "" } }))).toEqual({ label: "Question", text: "Which track?" });
  expect(request("idle", {}, decided({ request: { reason: "human_gate", text: "Deploy checkout", openedAt: "" } }))).toEqual({ label: "Approval", text: "Deploy checkout" });
  expect(request("idle", {}, decided({}))).toEqual({ label: "Plan decision", text: "Release 2.8.4" });
  expect(request("idle", {}, { continuation: { openDecisions: 0, state: "stalled", headline: "Release" } })).toBeNull();
});

test("sections never list a session twice or fold working children away", () => {
  const child = (id: string, state: string, parent: string, extra: object = {}) => session(id, state, extra,
    { identity: { wolfpackSessionId: id, parentSession: { wolfpackSessionId: parent, wolfpackSessionName: parent } } });
  const rows = projectDelegationSessions([session("lead", "needs-input", seen), child("works", "working", "lead"), child("asks", "needs-input", "lead", { unseen: true }),
    child("helper", "working", "asks"), child("kept", "done", "asks", { ...seen, laterSequence: 4 }), session("quiet", "idle")]);
  const roots = inboxSectionRoots(rows, sessionSection);
  expect([...roots].map(([row, claim]) => [row.session.name, claim.section, claim.root.session.name])).toEqual([
    ["lead", "seen", "lead"], ["asks", "need", "asks"], ["helper", "need", "asks"], ["kept", "later", "kept"]]);
  expect(rows.filter(row => !roots.has(row)).map(row => row.session.name)).toEqual(["works", "quiet"]);
  expect(rows[0]!.childSummary?.text).toBe("1 needs you · 2 working · 1 done");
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
