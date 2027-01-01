import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDecision } from "../../src/continuation/domain.js";
import { ContinuationGateway } from "../../src/continuation/gateway.js";
import { ContinuationStore } from "../../src/continuation/store.js";
import { createContinuationRoutes } from "../../src/server/continuation-routes.js";
const roots: string[] = [], servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("production route registry includes continuation routes on an isolated context", async () => {
  process.env.WOLFPACK_TEST = "1";
  const { createServerContext } = await import("../../src/server/context.js");
  const { createRoutes } = await import("../../src/server/routes.js");
  const root = mkdtempSync(join(tmpdir(), "continuation-context-")); roots.push(root);
  const context = createServerContext({ startSupervisor: false, continuationRoot: root });
  try {
    expect(createRoutes(context)["POST /api/continuations/v1/create"]).toBeFunction();
    expect(context.continuationRuntime).toBeDefined();
  }
  finally { await context.close(); }
});

test("dashboard and session status expose decision summaries without evaluating work", async () => {
  process.env.WOLFPACK_TEST = "1";
  const { createServerContext } = await import("../../src/server/context.js");
  const { createRoutes } = await import("../../src/server/routes.js");
  const { MockBackend } = await import("../../src/server/mock-backend.js");
  const root = mkdtempSync(join(tmpdir(), "continuation-projection-")); roots.push(root);
  const backend = new MockBackend();
  const owner = Bun.randomUUIDv7();
  Object.assign(await backend.createSession("owner", root, undefined, () => ({ agentCmd: "shell" })), { wolfpackSessionId: owner });
  const context = createServerContext({ backend, startSupervisor: false, continuationRoot: join(root, "records"), taskRoot: join(root, "tasks"), taskRelayRoot: join(root, "relay") });
  try {
    context.continuationSessions.set(owner, { sessionId: owner, projectPath: root, alive: true });
    const created = await context.continuationGateway.execute("create", { callerSession: owner, goal: "goal", opId: Bun.randomUUIDv7() });
    await context.continuationGateway.execute("escalate", { id: created.record.id, callerSession: owner, reason: "owner_request", question: "Proceed?", scope: { kind: "record" }, opId: Bun.randomUUIDv7() });
    await context.continuationRuntime.idle();
    const evaluations = context.continuationRuntime.testHooks!.snapshot().evaluations;
    const routes = createRoutes(context);
    const server = createServer((req, res) => { void routes[`${req.method} ${new URL(req.url!, "http://localhost").pathname}`]!(req, res); });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
    const get = async (path: string) => { const response = await fetch(`http://127.0.0.1:${address.port}${path}`); expect(response.status).toBe(200); return response.json(); };
    expect((await get(`/api/session-control/status?session=${owner}`)).continuation.state).toBe("needs_decision");
    expect((await get("/api/session-control/list")).sessions[0].continuation.openDecisions).toBe(1);
    expect((await get("/api/sessions")).sessions[0].continuation).toMatchObject({ state: "needs_decision", headline: created.record.goal });
    expect(context.continuationRuntime.testHooks!.snapshot().evaluations).toBe(evaluations);
  } finally { await context.close(); }
});

test("Keep for later only edits an already reviewed transition on its owning server", async () => {
  process.env.WOLFPACK_TEST = "1";
  const { createServerContext } = await import("../../src/server/context.js");
  const { createRoutes } = await import("../../src/server/routes.js");
  const { MockBackend } = await import("../../src/server/mock-backend.js");
  const root = mkdtempSync(join(tmpdir(), "later-")); roots.push(root);
  const backend = new MockBackend();
  const sessionId = Bun.randomUUIDv7();
  Object.assign(await backend.createSession("reader", root, undefined, () => ({ agentCmd: "shell" })), { wolfpackSessionId: sessionId });
  const context = createServerContext({ backend, observationCacheTtlMs: 60_000, startSupervisor: false, continuationRoot: join(root, "records"),
    taskRoot: join(root, "tasks"), taskRelayRoot: join(root, "relay") });
  try {
    const routes = createRoutes(context);
    const server = createServer((req, res) => { void routes[`${req.method} ${req.url}`]!(req, res); });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}/api`;
    const read = async () => (await (await fetch(base + "/sessions")).json()).sessions[0];
    const first = await read();
    expect(first.identity.wolfpackSessionId).toBe(sessionId);
    const transitionSequence = first.runtimeState.transitionSequence;
    const post = (fields: object) => fetch(base + "/agent-runtime-state/ack", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, transitionSequence, ...fields }) });
    expect((await post({ keep: true })).ok).toBe(false);
    expect((await read()).runtimeState.unseen).toBe(true);
    expect((await post({})).ok).toBe(true);
    expect((await read()).runtimeState.unseen).toBe(false);
    expect((await post({ keep: true })).status).toBe(200);
    expect((await read()).runtimeState.laterSequence).toBe(transitionSequence);
    for (const body of [{ sessionId: "reader" }, { sessionId: Bun.randomUUIDv7() }, { transitionSequence: transitionSequence + 1 },
      { keep: null }, { extra: 1 }]) expect((await post({ keep: false, ...body })).ok).toBe(false);
    expect((await read()).runtimeState.laterSequence).toBe(transitionSequence);
    expect((await post({ keep: false })).status).toBe(200);
    expect((await read()).runtimeState.laterSequence).toBeUndefined();
  } finally { await context.close(); }
});

test("View report serves only the exact recorded text under current roots without changing the Plan", async () => {
  const root = mkdtempSync(join(tmpdir(), "report-owner-")), childRoot = mkdtempSync(join(tmpdir(), "report-child-"));
  roots.push(root, childRoot);
  const owner = Bun.randomUUIDv7(), child = Bun.randomUUIDv7();
  const sessions = new Map([[owner, root], [child, childRoot]]);
  const gateway = new ContinuationGateway({ store: new ContinuationStore(join(root, "records")),
    session: id => sessions.has(id) ? { sessionId: id, projectPath: sessions.get(id)!, alive: true } : undefined });
  const routes = createContinuationRoutes({ continuationGateway: gateway });
  const server = createServer((req, res) => {
    const route = routes["GET /api/continuations/v1/artifact"];
    if (route) void route(req, res);
    else { res.writeHead(404); res.end(); }
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}/api/continuations/v1/artifact?`;
  const contents = "\uFEFF# 🐺\r\n<script>alert(1)</script>  \n";
  const resultRef = join(childRoot, "private.md");
  writeFileSync(resultRef, contents);
  const { record: { id } } = await gateway.execute("create", { callerSession: owner, goal: "review", opId: Bun.randomUUIDv7(),
    items: [{ id: "review", childSessionId: child }, { id: "empty" }] });
  const report = { id, itemId: "review", status: "completed", callerSession: child, resultRef };
  const { record } = await gateway.execute("report", { ...report, opId: Bun.randomUUIDv7() });
  const digest = record.items[0]!.outcome!.digest!;
  const params = { id, owner, itemId: "review", revision: String(record.revision), status: "completed", digest };
  const get = (override = {}, extra = "") => fetch(base + new URLSearchParams({ ...params, ...override }) + extra);
  const success = await get();
  expect(success.status).toBe(200);
  expect(success.headers.get("content-type")).toMatch(/^text\/plain/i);
  expect(success.headers.get("cache-control")).toBe("no-store");
  expect(success.headers.get("x-content-type-options")).toBe("nosniff");
  expect(Buffer.from(await success.arrayBuffer())).toEqual(Buffer.from(contents));
  async function denied(override = {}, extra = "") {
    const response = await get(override, extra);
    expect(response.ok).toBe(false);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.text();
    expect(body).not.toContain("private.md");
    expect(body).not.toContain("script>");
  }
  for (const change of [{ id: Bun.randomUUIDv7() }, { owner: child }, { itemId: "empty" }, { digest: "0".repeat(64) },
    { status: "failed" }, { revision: "0" }, { resultRef }, { reportIndex: "0" }]) await denied(change);
  await denied({}, "&itemId=review");
  sessions.set(child, root);
  await denied();
  sessions.set(child, childRoot);
  writeFileSync(resultRef, contents.replace("1", "2"));
  await denied();
  unlinkSync(resultRef);
  await denied();
  const copy = join(childRoot, "copy");
  writeFileSync(copy, contents);
  symlinkSync(copy, resultRef);
  await denied();
  expect((await gateway.get(id)).record).toEqual(record);
  await expect(gateway.execute("report", { ...report, status: "failed", resultRef: copy, opId: Bun.randomUUIDv7() }))
    .rejects.toMatchObject({ code: "CONTINUATION_CONFLICTING_OUTCOME" });
  const conflict = (await gateway.get(id)).record;
  const selected = { revision: String(conflict.revision), decisionId: conflict.decisions[0]!.id, reportIndex: "1", status: "failed" };
  expect((await get(selected)).status).toBe(200);
  await denied({ ...selected, reportIndex: "0" });
  await denied({ ...selected, decisionId: Bun.randomUUIDv7() });
  await gateway.execute("decide", { id, opId: Bun.randomUUIDv7(), decisionId: selected.decisionId, action: "clear" });
  await denied({ ...selected, revision: String((await gateway.get(id)).record.revision) });
});

test("the real server context keeps a restricted session out of Plans over HTTP", async () => {
  process.env.WOLFPACK_TEST = "1";
  const { createServerContext } = await import("../../src/server/context.js");
  const { createRoutes } = await import("../../src/server/routes.js");
  const { MockBackend } = await import("../../src/server/mock-backend.js");
  const { nextSessionFactMark, notifySessionTable } = await import("../../src/server/program-status-signal.js");
  const root = mkdtempSync(join(tmpdir(), "continuation-restricted-http-")); roots.push(root);
  const backend = new MockBackend();
  const owner = Bun.randomUUIDv7(), pi = Bun.randomUUIDv7();
  Object.assign(await backend.createSession("owner", root, undefined, () => ({ agentCmd: "shell" })), { wolfpackSessionId: owner });
  Object.assign(await backend.createSession("pi", root, "pi", () => ({ agentCmd: "shell" }), { restricted: true }), { wolfpackSessionId: pi });
  const context = createServerContext({ backend, startSupervisor: false, continuationRoot: join(root, "records"), taskRoot: join(root, "tasks"), taskRelayRoot: join(root, "relay") });
  try {
    await context.continuationRuntime.idle();
    const identities = await backend.listIdentities();
    expect(identities.pi).toMatchObject({ wolfpackSessionId: pi, restricted: true });
    // Only what the server reads from the broker says who is restricted; the request does not.
    notifySessionTable(["owner", "pi"].map(name => ({ name, alive: true, identity: identities[name]! })), nextSessionFactMark(), context.sessionDeath);
    const routes = createRoutes(context);
    const server = createServer((req, res) => { void routes[`${req.method} ${new URL(req.url!, "http://localhost").pathname}`]!(req, res); });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}/api`;
    const create = (body: object) => fetch(`${base}/continuations/v1/create`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goal: "g", opId: Bun.randomUUIDv7(), ...body }) });
    for (const body of [{ callerSession: pi }, { ownerSessionId: pi }, { ownerSessionId: owner, items: [{ id: "x", childSessionId: pi }] }]) {
      const refused = await create(body);
      expect(refused.status).toBe(403);
      expect((await refused.json()).error.code).toBe("CONTINUATION_RESTRICTED_SESSION");
    }
    expect((await create({ callerSession: owner })).status).toBe(200);
    const get = async (path: string) => (await fetch(base + path)).json();
    for (const [id, state] of [[owner, "needs_decision"], [pi, undefined]] as const) {
      expect((await get(`/session-control/status?session=${id}`)).continuation?.state).toBe(state);
      expect((await get("/session-control/list")).sessions.find((session: { sessionId: string }) => session.sessionId === id).continuation?.state).toBe(state);
      expect((await get("/sessions")).sessions.find((session: { identity: { wolfpackSessionId: string } }) => session.identity.wolfpackSessionId === id).continuation?.state).toBe(state);
    }
  } finally { await context.close(); }
});

test("HTTP continuation routes preserve errors, caller identity and owner listing", async () => {
  const root = mkdtempSync(join(tmpdir(), "continuation-routes-")); roots.push(root);
  const owner = Bun.randomUUIDv7();
  const store = new ContinuationStore(root);
  const gateway = new ContinuationGateway({ store, session: id => id === owner ? { sessionId: id, projectPath: root, alive: true } : undefined });
  const routes = createContinuationRoutes({ continuationGateway: gateway });
  const server = createServer((req, res) => { const route = routes[`${req.method} ${new URL(req.url!, "http://localhost").pathname}`]; if (route) void route(req, res); else { res.statusCode = 404; res.end(); } });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}/api/continuations/v1`;
  const post = (verb: string, body: unknown) => fetch(`${base}/${verb}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const response = await post("create", { callerSession: owner, ownerSessionId: owner, goal: "goal", opId: Bun.randomUUIDv7() });
  expect(response.status).toBe(200);
  const created = await response.json();
  const listed = await (await fetch(`${base}/list?owner=${owner}`)).json();
  expect(listed.records[0].record.id).toBe(created.record.id);
  const stale = await post("add", { id: created.record.id, callerSession: owner, opId: Bun.randomUUIDv7(), expectRevision: 0, items: [] });
  expect(stale.status).toBe(409);
  expect((await stale.json()).record.revision).toBe(created.record.revision);
  for (const [callerSession, state] of [[owner, "paused"], [owner, "active"], [Bun.randomUUIDv7(), "abandoned"]]) {
    const denied = await post("set-state", { id: created.record.id, callerSession, opId: Bun.randomUUIDv7(), state });
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe("CONTINUATION_CALLER_NOT_ALLOWED");
  }
  const reminder = await store.transact(created.record.id, record =>
    openDecision(record, "no_progress_after_wake", { kind: "record" }, new Date().toISOString(), Bun.randomUUIDv7()));
  const ack = { id: created.record.id, decisionId: reminder.id, action: "acknowledge", opId: Bun.randomUUIDv7(), expectRevision: reminder.openedRevision };
  expect((await post("decide", { ...ack, callerSession: owner })).status).toBe(403);
  expect((await post("decide", { ...ack, expectRevision: created.record.revision })).status).toBe(409);
  expect((await post("decide", ack)).status).toBe(200);
  const saved = await new ContinuationStore(root).get(ack.id);
  expect(saved.decisions[0]?.acknowledgedAt).toBeTruthy();
  expect(saved.decisions[0]?.resolution).toBeUndefined();
  expect((await (await post("decide", ack)).json()).record.revision).toBe(saved.revision);

  const abandoned = await post("set-state", { id: created.record.id, callerSession: owner, opId: Bun.randomUUIDv7(), state: "abandoned" });
  expect(abandoned.status).toBe(200);
  const id = Bun.randomUUIDv7(), scope = { id, gateId: "speed", approachId: "local" };
  const create = await post("create", { ownerSessionId: owner, opId: Bun.randomUUIDv7(), goal: "improve", autonomy: {
    objectiveId: id, criteria: "fast", authority: "tests", source: "request", constraints: "local", leads: "cache", gates: [{ id: "speed", criterion: "fast", limit: 1 }],
  } });
  expect(create.status).toBe(200);
  expect((await post("create", { id, ownerSessionId: owner, opId: Bun.randomUUIDv7(), goal: "reuse ID" })).status).toBe(400);
  const begin = await post("approach", { ...scope, callerSession: owner, opId: Bun.randomUUIDv7(), hypothesis: "cache", difference: "local",
    test: "measure", evidence: "trace", expectRevision: 1 });
  expect(begin.status).toBe(200);
  const failure = await post("assess", { ...scope, callerSession: owner, opId: Bun.randomUUIDv7(), status: "failed", lessons: "slow", evidence: "benchmark",
    direction: "batch", cost: "1h", risks: "memory", expectRevision: 2 });
  expect(failure.status).toBe(200);
  const record = (await failure.json()).record;
  const grant = { id, opId: Bun.randomUUIDv7(), decisionId: record.decisions[0].id, action: "extend", additional: 2, ref: "approved", expectRevision: record.revision };
  expect((await post("decide", { ...grant, callerSession: owner })).status).toBe(403);
  expect((await post("decide", { ...grant, expectRevision: 2 })).status).toBe(409);
  expect((await (await post("decide", grant)).json()).record.autonomy.gates[0]).toMatchObject({ limit: 3, failed: 1, status: "open" });
  expect((await abandoned.json()).record.state).toBe("abandoned");
});
