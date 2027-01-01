import { describe, expect, test } from "bun:test";
import type { InboxGroup, InboxSession } from "../../public/inbox-model.ts";
import { activityFeed, inboxFeed, landingProject, planOwner, projectOf, projects, workSection } from "../../public/workspace-model.ts";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 2, 12) - minutes * 60_000).toISOString();
interface Options { path?: string | null; parent?: string; runtime?: object; more?: object; createdAt?: string }
function session(id: string, state: string, { path = "/home/me/app", parent, runtime, more, createdAt }: Options = {}): InboxSession {
  return { name: id, identity: { wolfpackSessionId: id, ...(path !== null && { projectPath: path }), createdAt,
    ...(parent && { parentSession: { wolfpackSessionId: parent, wolfpackSessionName: parent } }) },
  runtimeState: { state, authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false, ...runtime }, ...more } as InboxSession;
}
const group = (url: string, sessions: InboxSession[], online = true): InboxGroup => ({ machine: { url, name: url || "This Mac" }, sessions, online });
const plan = (openDecisions: number, state = "active", more: object = {}) =>
  ({ continuation: { state, openDecisions, active: 1, paused: 0, unavailable: false, records: [{ id: `plan-${state}`, summary: state, openDecisions }], ...more } });

test("Inbox ranks human decisions first and keeps reviewed requests separate from results", () => {
  const all = projects([group("", [
    session("error", "failed", { more: plan(1, "needs_decision", { headline: "Deploy?" }) }),
    session("input", "needs-input", { runtime: { transitionSequence: 2, acknowledgedSequence: 2 } }),
    session("idle", "idle", { more: { lastLine: "Approve?" } }),
    session("stale", "failed", { runtime: { stale: true } }),
    session("ended", "stopped"), session("unknown", "done", { runtime: { authority: "fallback" } }),
    session("", "failed"),
  ]), group("offline", [session("peer", "done")], false)]);
  const feed = inboxFeed(all);
  expect(feed.questions.map(q => q.id)).toEqual(["error", "input"]);
  expect(feed.questions[1]!.text).toContain("Seen, still waiting");
  expect(feed.questions[0]!.at).toBeNull();
  expect(feed.completed).toEqual([]);
  expect(feed.problems).toEqual([]);
});

test("Inbox keeps Plan reminders distinct from runtime status times and sorts results across machines", () => {
  const more = plan(0, "none", { activity: { kind: "complete", text: "Ship", at: at(10) } });
  const all = projects([group("", [
    session("legacy", "done", { runtime: { changedAt: at(2) }, more: plan(0, "stalled", { headline: "Tests" }) }),
    session("same", "done", { runtime: { changedAt: at(1), message: "Checked" }, more }),
    session("failure", "failed", { more }),
    session("ended", "idle", { more: plan(0, "none", { activity: { kind: "exhausted", text: "Build", at: at(4) } }) }),
  ]), group("peer", [session("same", "working", { more })])]);
  const feed = inboxFeed(all);
  expect(feed.problems.map(p => p.text)).toEqual(["Plan exhausted: Build", "Plan stalled: Tests", "Session failed"]);
  expect(feed.problems.find(p => p.id === "legacy")!.at).toBeNull();
  expect(feed.completed.map(r => [r.project.machine, r.text])).toEqual([["", "Session done: Checked"], ["peer", "Plan completed: Ship"]]);
});

describe("projects", () => {
  test("one project is one exact folder on one machine, never a shared name", () => {
    const all = projects([
      group("", [session("a", "working"), session("b", "idle", { path: "/home/me/app/" }), session("c", "idle", { path: "/home/me/old/app" })]),
      group("peer", [session("a", "working")]),
    ]);
    expect(all.map(project => [project.machine, project.path, project.name, project.rows.length])).toEqual([
      ["", "/home/me/app", "app", 2], ["", "/home/me/old/app", "app", 1], ["peer", "/home/me/app", "app", 1],
    ]);
    expect(new Set(all.map(project => project.key)).size).toBe(3);
    // Only names that repeat on one machine need their parent folder.
    expect(all.map(project => project.hint)).toEqual(["me", "old", ""]);
  });

  test("a family stays in the project of its top session, wherever its children run", () => {
    const [main, other] = projects([group("", [
      session("child", "working", { parent: "lead", path: "/home/me/.worktrees/app/one" }),
      session("lead", "idle"), session("solo", "idle", { path: "/home/me/zoo" }),
      session("grandchild", "done", { parent: "child", path: "/elsewhere" }),
    ])]);
    expect(main!.rows.map(row => row.session.name)).toEqual(["lead", "child", "grandchild"]);
    expect(other!.rows.map(row => row.session.name)).toEqual(["solo"]);
  });

  test("a child whose parent is gone, and a parent cycle, use their own folder", () => {
    const all = projects([group("", [
      session("orphan", "idle", { parent: "missing", path: "/one" }),
      session("x", "idle", { parent: "y", path: "/two" }), session("y", "idle", { parent: "x", path: "/two" }),
    ])]);
    expect(all.map(project => [project.name, project.rows.length])).toEqual([["one", 1], ["two", 2]]);
  });

  test("sessions without a recorded folder stay listed, last on their machine", () => {
    const all = projects([group("", [session("bare", "working", { path: null }), session("a", "idle")]), group("peer", [], false)]);
    expect(all.map(project => project.name)).toEqual(["app", "No project folder"]);
    expect(projectOf(all, { machine: "", sessionId: "bare" })?.path).toBe("");
    expect(projectOf(all, { machine: "peer", sessionId: "bare" })).toBeUndefined();
  });

  test("a summary counts every session once with the shared status words", () => {
    const read = { transitionSequence: 2, acknowledgedSequence: 2 };
    const [project] = projects([group("", [
      session("ask", "needs-input"), session("seen", "needs-input", { runtime: read }), session("decides", "working", { more: plan(1, "needs_decision") }),
      session("work", "working", { parent: "ask" }), session("done", "done"), session("old", "done", { runtime: { stale: true } }),
    ])]);
    expect(project!.summary).toBe("2 need you · 1 still waiting · 1 working · 1 done · 1 unavailable");
    expect(project!.requests).toBe(2);
  });
});

describe("work sections", () => {
  test("each session belongs to one section, and a decision outranks a saved or finished state", () => {
    const read = { transitionSequence: 2, acknowledgedSequence: 2 };
    expect(workSection(session("a", "needs-input"))).toBe("need");
    expect(workSection(session("a", "done", { runtime: { ...read, laterSequence: 2 }, more: plan(1) }))).toBe("need");
    expect(workSection(session("a", "needs-input", { runtime: read }))).toBe("held");
    expect(workSection(session("a", "done", { runtime: { ...read, laterSequence: 2 } }))).toBe("held");
    expect(workSection(session("a", "working"))).toBe("work");
    expect(workSection(session("a", "failed"))).toBe("fail");
    expect(workSection(session("a", "done"))).toBe("result");
    expect(workSection(session("a", "done", { runtime: { stale: true } }))).toBe("quiet");
    expect(workSection(session("a", "idle"))).toBe("quiet");
  });
});

describe("landing", () => {
  const groups = [group("", [session("quiet", "idle", { path: "/a" }), session("busy", "working", { path: "/b" })]), group("peer", [session("asks", "needs-input", { path: "/c" })])];
  test("starts at the first request, then where the user was, then at live work", () => {
    const all = projects(groups);
    expect(landingProject(all, [{ machine: "peer", sessionId: "asks" }], all[0]!.key)?.path).toBe("/c");
    expect(landingProject(all, [], all[0]!.key)?.path).toBe("/a");
    expect(landingProject(all, [], "gone")?.path).toBe("/b");
    expect(landingProject([], [], null)).toBeUndefined();
  });
});

describe("Plan context", () => {
  const [project] = projects([group("", [
    session("lead", "working", { more: plan(0) }), session("child", "working", { parent: "lead" }),
    session("asks", "idle", { more: plan(1, "needs_decision") }), session("solo", "idle"),
    session("empty", "idle", { more: { continuation: { state: "none", openDecisions: 0, records: [], active: 0, paused: 0, unavailable: false } } }),
  ])]);
  test("follows the selected session, then its family, and never borrows another session's Plan", () => {
    expect(planOwner(project!, "lead")?.name).toBe("lead");
    expect(planOwner(project!, "child")?.name).toBe("lead");
    expect(planOwner(project!, "asks")?.name).toBe("asks");
    expect(planOwner(project!, "solo")).toBeUndefined();
    expect(planOwner(project!, "empty")).toBeUndefined();
  });
  test("without a selection it shows the Plan that needs a decision first", () => {
    expect(planOwner(project!, null)?.name).toBe("asks");
  });
});

describe("activity", () => {
  test("lists only recorded times, newest first, and names the request instead of its status", () => {
    const [project] = projects([group("", [
      session("lead", "needs-input", { createdAt: at(90), runtime: { source: "program-status", authority: "program", inputKind: "permission", message: "Run it?", changedAt: at(5) } }),
      session("decides", "working", { createdAt: at(300), runtime: { changedAt: at(30) }, more: plan(1, "needs_decision", { request: { decisionId: "d", reason: "human_gate", text: "Publish", openedAt: at(12) } }) }),
      session("stale", "done", { runtime: { stale: true, changedAt: at(1) } }),
    ])]);
    expect(activityFeed(project!).map(event => [event.text, event.session.name, (Date.UTC(2026, 0, 2, 12) - event.at) / 60_000])).toEqual([
      ["Permission: Run it?", "lead", 5], ["Approval: Publish", "decides", 12], ["Working", "decides", 30],
      ["Started", "lead", 90], ["Started", "decides", 300],
    ]);
  });
});
