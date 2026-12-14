import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { assertNotificationFixtureHome } from "./run-notification-test.ts";
assertNotificationFixtureHome();
const { MockBackend } = await import("../../../src/server/mock-backend.ts");
const { EventBus } = await import("../../../src/event-bus.ts");
const { createServerContext } = await import("../../../src/server/context.ts");
const { createSessionControlRoutes } = await import("../../../src/server/session-control-routes.ts");


type Handler = (req: IncomingMessage, res: ServerResponse) => unknown;

interface Reply {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** In-process GET: the sandbox that runs these checks cannot bind ports. */
function get(handler: Handler, url: string): { reply: Promise<Reply>; close: () => void } {
  const req = Object.assign(new EventEmitter(), { headers: {}, method: "GET", url }) as unknown as IncomingMessage;
  const emitter = new EventEmitter();
  const headers: Record<string, string> = {};
  let status = 200;
  const reply = new Promise<Reply>(resolve => {
    const res = Object.assign(emitter, {
      writeHead(code: number) { status = code; return res; },
      setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; return res; },
      end(chunk?: string) { resolve({ status, headers, body: JSON.parse(chunk ?? "{}") as Record<string, unknown> }); return res; },
    });
    void handler(req, res as unknown as ServerResponse);
  });
  return { reply, close: () => emitter.emit("close") };
}

const backend = new MockBackend();
let ctx = createServerContext({ backend, events: new EventBus() });
let routes = createSessionControlRoutes(ctx);
let children = routes["GET /api/session-control/children"] as Handler;
let wait = routes["GET /api/session-control/children/wait"] as Handler;
let inbox = routes["GET /api/session-control/inbox"] as Handler;
afterEach(async () => { await ctx.close(); });

const loadSettings = () => ({ agentCmd: "claude" });
const parent = await backend.createSession("lead", "/tmp", "claude", loadSettings);
const parentSession = { wolfpackSessionId: parent.wolfpackSessionId, wolfpackSessionName: "lead" };
const worker = await backend.createSession("worker", "/tmp", "claude", loadSettings, { parentSession });
const gone = await backend.createSession("gone", "/tmp", "claude", loadSettings, { parentSession });
await backend.createSession("stranger", "/tmp", "claude", loadSettings);
backend.setSessionAlive("gone", false);

const publish = () => {};
function observe(state: "working" | "idle") {
  ctx.childEvents.observeChildSession({
    sessionId: worker.wolfpackSessionId,
    name: "worker",
    parentSession,
    alive: true,
    runtimeState: { state, authority: "fallback", freshness: "fresh", source: "screen-fallback", label: state, stale: false, observedAt: "t", changedAt: "t", transitionSequence: 1, unseen: false },
  }, publish);
}

beforeEach(async () => {
  await ctx.close();
  ctx = createServerContext({ backend, events: new EventBus() });
  routes = createSessionControlRoutes(ctx);
  children = routes["GET /api/session-control/children"] as Handler;
  wait = routes["GET /api/session-control/children/wait"] as Handler;
  inbox = routes["GET /api/session-control/inbox"] as Handler;
  ctx.childEvents.inbox.clear(parent.wolfpackSessionId);
});

test("children lists only the parent's live children with settled state and the last event", async () => {
  observe("working");
  observe("idle");
  ctx.childEvents.childMessageEvent(parent.wolfpackSessionId, "worker", "phase 1 done", publish);
  const { reply } = get(children, "/api/session-control/children?session=lead");
  const response = await reply;
  expect(response.status).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body).toMatchObject({ ok: true, session: "lead", sessionId: parent.wolfpackSessionId, bootId: ctx.childEvents.inbox.storeId });
  const list = response.body.children as Record<string, unknown>[];
  expect(list.map(child => child.session)).toEqual(["worker"]);
  expect(list[0]).toMatchObject({ sessionId: worker.wolfpackSessionId, settled: true, lastEvent: { event: "message", message: "phase 1 done" } });
  expect(typeof list[0]!.state).toBe("string");
});

test("corrupt parent storage fails closed for inbox, children and wait", async () => {
  const root = mkdtempSync(join(tmpdir(), "bad-inbox-"));
  try {
    writeFileSync(join(root, "parent-inbox-v1.sqlite"), "invalid", { mode: 0o600 });
    expect(() => ctx.childEvents.inbox.open({ root, storage: "sqlite" })).toThrow("PARENT_INBOX_STORAGE_INVALID");
    for (const handler of [inbox, children, wait]) {
      const response = await get(handler, "/?session=lead&children=any&timeoutMs=50").reply;
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ code: "PARENT_INBOX_STORAGE_INVALID", error: "parent inbox unavailable" });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("children and wait reject a missing selector and an unknown session", async () => {
  expect((await get(children, "/api/session-control/children").reply).status).toBe(400);
  expect((await get(children, "/api/session-control/children?session=nobody").reply).status).toBe(404);
  expect((await get(wait, "/api/session-control/children/wait?children=any").reply).status).toBe(400);
  expect((await get(wait, "/api/session-control/children/wait?session=nobody&children=any&timeoutMs=50").reply).status).toBe(404);
});

test("wait rejects an invalid query with an INVALID_REQUEST envelope", async () => {
  for (const query of ["children=some", "children=any&timeoutMs=0", "children=any&timeoutMs=600001", "children=any&since=-1", "children=any&since=1.5", `children=any&bootId=${"x".repeat(101)}`]) {
    const response = await get(wait, `/api/session-control/children/wait?session=lead&${query}`).reply;
    expect(response.status).toBe(400);
    expect(response.body.code).toBe("INVALID_REQUEST");
  }
});

test("wait any returns a child event after since and a timeout is a 200 check-in", async () => {
  observe("working");
  const pending = get(wait, "/api/session-control/children/wait?session=lead&children=any&timeoutMs=5000");
  await new Promise(resolve => setTimeout(resolve, 10));
  ctx.childEvents.childMessageEvent(parent.wolfpackSessionId, "worker", "ready", publish);
  const events = await pending.reply;
  expect(events.status).toBe(200);
  expect(events.body).toMatchObject({ ok: true, children: "any", outcome: "events", bootId: ctx.childEvents.inbox.storeId, since: 0, cursor: 1 });
  const cursor = events.body.cursor as number;
  const timeout = await get(wait, `/api/session-control/children/wait?session=lead&children=any&timeoutMs=30&since=${cursor}&bootId=${ctx.childEvents.inbox.storeId}`).reply;
  expect(timeout.status).toBe(200);
  expect(timeout.body).toMatchObject({ outcome: "timeout", events: [], since: cursor, cursor });
});

test("wait all reports the pending child on timeout and settled once it is idle", async () => {
  observe("working");
  const timeout = await get(wait, "/api/session-control/children/wait?session=lead&children=all&timeoutMs=30").reply;
  expect(timeout.body).toMatchObject({ outcome: "timeout", pending: [{ session: "worker", sessionId: worker.wolfpackSessionId }] });
  observe("idle");
  const settled = await get(wait, "/api/session-control/children/wait?session=lead&children=all&timeoutMs=5000").reply;
  expect(settled.body).toMatchObject({ outcome: "settled" });
  expect(settled.body.pending).toBeUndefined();
});

test("a client that goes away ends the wait without a reply", async () => {
  observe("working");
  const pending = get(wait, "/api/session-control/children/wait?session=lead&children=any&timeoutMs=100");
  await new Promise(resolve => setTimeout(resolve, 10));
  pending.close();
  const raced = await Promise.race([pending.reply.then(() => "replied"), new Promise(resolve => setTimeout(() => resolve("silent"), 250))]);
  expect(raced).toBe("silent");
});

test("wait all rereads a settled children snapshot that a child event invalidated", async () => {
  observe("idle");
  const list = backend.list.bind(backend);
  let held = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  backend.list = async () => {
    const names = await list();
    if (held) return names;
    held = true;
    await gate;
    return names;
  };
  const pending = get(wait, "/api/session-control/children/wait?session=lead&children=all&timeoutMs=50");
  try {
    while (!held) await new Promise(resolve => setTimeout(resolve, 0));
    const late = await backend.createSession("late", "/tmp", "claude", loadSettings, { parentSession });
    ctx.childEvents.observeChildSession({
      sessionId: late.wolfpackSessionId,
      name: "late",
      parentSession,
      alive: true,
      runtimeState: { state: "working", authority: "fallback", freshness: "fresh", source: "screen-fallback", label: "working", stale: false, observedAt: "t", changedAt: "t", transitionSequence: 1, unseen: false },
    }, publish);
    ctx.childEvents.childMessageEvent(parent.wolfpackSessionId, "late", "started", publish);
    release();
    const response = await pending.reply;
    expect(response.body).toMatchObject({ outcome: "timeout", pending: [{ session: "late", sessionId: late.wolfpackSessionId }] });
  } finally {
    release();
    backend.list = list;
    backend.setSessionAlive("late", false);
  }
});

test("a child event that wait returned to the parent is not typed into the parent again", async () => {
  const sends: string[] = [];
  const stopDelivery = ctx.childEventDelivery.startChildEventDelivery({
    hostEnvelope: async () => ({ kind: "unsupported" }),
    send: async (_sessionId, _sessionName, text) => {
      sends.push(text);
      return { delivery: "delivered", outcome: "submitted", observedMs: 1 };
    },
    typedNotesEnabled: () => true,
    lastViewerInputAt: () => undefined,
    childEventConsumed: event => ctx.childEvents.inbox.isConsumed(event),
    now: Date.now,
  });
  const observeParent = (state: "working" | "idle") => ctx.childEventDelivery.observeChildEventParent({
    sessionId: parent.wolfpackSessionId,
    name: "lead",
    alive: true,
    runtimeState: { state, authority: "program", freshness: "fresh", stale: false },
  });
  try {
    observe("working");
    observeParent("working");
    ctx.childEvents.childMessageEvent(parent.wolfpackSessionId, "worker", "report ready", publish);
    await new Promise(resolve => setTimeout(resolve, 0));
    const [entry] = ctx.childEvents.inbox.list(parent.wolfpackSessionId);
    // Another reader of the parent inbox does not consume the event.
    expect((await get(inbox, "/api/session-control/inbox?session=lead").reply).status).toBe(200);
    expect(ctx.childEvents.inbox.isConsumed(entry!.childEvent!)).toBe(false);

    const response = await get(wait, "/api/session-control/children/wait?session=lead&children=any&timeoutMs=1000").reply;
    expect(response.body).toMatchObject({ outcome: "events", events: [{ event: "message", message: "report ready" }] });
    expect(ctx.childEvents.inbox.isConsumed(entry!.childEvent!)).toBe(true);

    // The parent ends its turn: the event it already read is not typed.
    observeParent("idle");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sends).toEqual([]);
    expect(ctx.childEventDelivery.hasPendingChildEventNotes()).toBe(false);

    // A later event that no wait returned is still typed.
    ctx.childEvents.childMessageEvent(parent.wolfpackSessionId, "worker", "second report", publish);
    await new Promise(resolve => setTimeout(resolve, 0));
    observeParent("idle");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain("worker message");
  } finally {
    stopDelivery();
  }
});

test("a wait whose client went away after it resolved consumes nothing", async () => {
  observe("working");
  const pending = get(wait, "/api/session-control/children/wait?session=lead&children=any&timeoutMs=1000");
  await new Promise(resolve => setTimeout(resolve, 10));
  // The event resolves the wait; the client closes before the route continues.
  ctx.childEvents.childMessageEvent(parent.wolfpackSessionId, "worker", "report ready", publish);
  pending.close();
  const raced = await Promise.race([pending.reply.then(() => "replied"), new Promise(resolve => setTimeout(() => resolve("silent"), 100))]);
  expect(raced).toBe("silent");
  const [entry] = ctx.childEvents.inbox.list(parent.wolfpackSessionId);
  expect(ctx.childEvents.inbox.isConsumed(entry!.childEvent!)).toBe(false);
});
