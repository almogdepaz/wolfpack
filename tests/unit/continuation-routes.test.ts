import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("HTTP continuation routes preserve errors, caller identity and owner listing", async () => {
  const root = mkdtempSync(join(tmpdir(), "continuation-routes-")); roots.push(root);
  const owner = Bun.randomUUIDv7();
  const gateway = new ContinuationGateway({ store: new ContinuationStore(root), session: id => id === owner ? { sessionId: id, projectPath: root, alive: true } : undefined });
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
  const denied = await post("set-state", { id: created.record.id, callerSession: owner, opId: Bun.randomUUIDv7(), state: "paused" });
  expect(denied.status).toBe(403);
  expect((await denied.json()).error.code).toBe("CONTINUATION_CALLER_NOT_ALLOWED");
});
