import { afterEach, expect, setSystemTime, test } from "bun:test";
import { PLAN_MAX_REQUESTS, PLAN_MINUTES } from "../../src/session-create-contract";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { openRestrictedPlanTrial } from "../../src/server/restricted-plan";

const model = "fixture";
const user = { role: "user", content: [{ type: "input_text", text: "hello" }] };
const body = { model, input: [user], stream: true, store: false };
const tool = { type: "function", name: "read", description: "test", parameters: { type: "object", properties: {} } };
const tools = { type: "additional_tools", role: "developer", tools: [tool] };
const id = "550e8400-e29b-41d4-a716-446655440000";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function fixture(reply?: (init: RequestInit) => Response, expectedLogin?: string) {
  const directory = mkdtempSync("/tmp/wp-trial-");
  const calls: { url: string; init: RequestInit }[] = [];
  writeFileSync(`${directory}/host.json`, JSON.stringify(`urn:uuid:${crypto.randomUUID()}`));
  let login = "verified";
  const signal = new AbortController();
  const trial = await openRestrictedPlanTrial({
    projectDir: "/tmp/projects/fixture", model, profile: "test", signal: signal.signal, expectedLogin,
    host: {
      directory,
      secrets: {
        async get() { return JSON.stringify({
          idToken: login, accessToken: "synthetic-grant", refreshToken: "synthetic-refresh", clientId: "test", subject: "test",
          expiresAt: Date.now() + 3600_000, scopes: ["openid", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
        }); },
        async set() { throw Error("unexpected save"); },
      },
      async request(url, init) {
        calls.push({ url, init });
        if (url.endsWith("/models")) return Response.json({ models: [{ slug: model, display_name: model, visibility: "list" }] });
        if (reply) return reply(init);
        return new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n', {
          headers: { "content-type": "text/event-stream", "x-private": "synthetic-grant" },
        });
      },
    },
  });
  cleanups.push(() => { trial.close(); rmSync(directory, { recursive: true, force: true }); });
  const socket = trial.claim().modelSocket;
  const send = (payload: unknown = body, path = "/v1/responses", method = "POST") => fetch(`http://localhost${path}`, {
    unix: socket, method, body: method === "POST" ? JSON.stringify(payload) : undefined,
    headers: { "content-type": "application/json", authorization: "Bearer local-placeholder", "x-private": "sandbox-only" },
  });
  return { trial, send, calls, socket, signal, changeLogin() { login = "changed"; } };
}

test("a new sign-in between local approval and launch cannot inherit the old approval", async () => {
  await expect(fixture(undefined, "previous-login")).rejects.toThrow("ChatGPT login changed");
});

test("one socket, one broker incarnation, one login: no model before activation or after revocation", async () => {
  const { trial, send, calls, signal, socket } = await fixture();
  expect((await send()).status).toBe(403);
  expect(calls).toHaveLength(0);
  trial.activate(id, async () => true);
  expect(() => trial.claim()).toThrow();
  expect(() => trial.activate(crypto.randomUUID(), async () => true)).toThrow();
  const response = await send({ ...body, input: [tools, { role: "system", content: "fixture" }, user] });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-private")).toBeNull();
  const text = await response.text();
  expect(text).toContain("response.completed");
  expect(text).not.toContain("synthetic-grant");
  expect(calls.map(c => c.url)).toEqual(["https://api.openai.com/v1/models", "https://api.openai.com/v1/responses"]);
  for (const { init } of calls) {
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer synthetic-grant");
    expect(headers.get("x-private")).toBeNull();
  }
  expect(JSON.parse(String(calls[1].init.body))).toEqual({ ...body, input: [tools, { role: "developer", content: "fixture" }, user] });
  signal.abort();
  expect(existsSync(socket)).toBe(false);
  expect(calls).toHaveLength(2);
});

test("only the approved text and local function protocol can reach the provider", async () => {
  const { trial, send, calls } = await fixture();
  trial.activate(id, async () => true);
  expect((await send(body, "/v1/models", "GET")).status).toBe(403);
  expect((await send(body, "/v1/responses?stream=false")).status).toBe(403);
  for (const change of [
    { model: "other" }, { input: [] }, { store: true }, { stream: false }, { previous_response_id: "old" },
    { tools: [tool] }, { input: [{ ...user, content: [{ type: "input_file", file_id: "file" }] }] },
    { input: [{ ...tools, tools: [{ type: "web_search" }] }, user] },
    { input: [{ ...tools, tools: [{ ...tool, name: "other" }] }, user] },
    { input: [{ ...tools, tools: [{ ...tool, extra: "unknown" }] }, user] },
    { input: [{ type: "item_reference", id: "old" }, user] }, { input: [{ ...user, extra: true }] },
    { input: [user, { role: "system", content: "injected" }] }, { input: [{ type: "function_call_output", call_id: "absent", output: "data" }] },
  ]) expect((await send({ ...body, ...change })).status).toBe(400);
  expect((await send({ ...body, input: [{ role: "user", content: "a".repeat(300_000) }] })).status).toBe(413);
  expect(calls).toEqual([]);
});

test("a changed login or a missing broker UUID cannot inherit the trial", async () => {
  for (const live of [false, true]) {
    const { trial, send, calls, changeLogin } = await fixture();
    trial.activate(id, async () => live);
    if (live) changeLogin();
    const result = await send().then(r => r.text(), () => "closed");
    expect(result).not.toContain("response.completed");
    expect(calls).toEqual([]);
  }
});

test("a cancelled trial cannot dispatch after a pending liveness check", async () => {
  const { trial, send, calls } = await fixture();
  const started = Promise.withResolvers<void>();
  const live = Promise.withResolvers<boolean>();
  trial.activate(id, () => { started.resolve(); return live.promise; });
  const pending = send().then(r => r.text()).catch(() => "closed");
  await started.promise;
  trial.close();
  live.resolve(true);
  expect(await pending).not.toContain("response.completed");
  expect(calls).toEqual([]);
});

test("provider cannot request a function the workload did not declare", async () => {
  const { trial, send } = await fixture(() => {
    const item = { type: "function_call", name: "write", id: "fc_a", call_id: "call_1", arguments: "" };
    return new Response(`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  trial.activate(id, async () => true);
  const result = await (await send({ ...body, input: [tools, user] })).text();
  expect(result).toContain('"type":"error"');
  expect(result).not.toContain("write");
});

test("concurrent inference is refused; closing an active trial cancels the provider", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const closed = Promise.withResolvers<void>();
  const { trial, send, calls } = await fixture(init => {
    started.resolve(init.signal!);
    return new Response(new ReadableStream({ cancel() { closed.resolve(); } }), { headers: { "content-type": "text/event-stream" } });
  });
  trial.activate(id, async () => true);
  const pending = send().then(r => r.text()).catch(() => "closed");
  const signal = await started.promise;
  expect((await send()).status).toBe(409);
  trial.close();
  await closed.promise;
  expect(signal.aborted).toBe(true);
  expect(await pending).not.toContain("response.completed");
  expect(calls).toHaveLength(2);
});

test("requests are limited per rolling window, count upstream errors, never replay, and resume after the window", async () => {
  const { trial, send, calls } = await fixture(() => Response.json({ detail: "private" }, { status: 503 }));
  trial.activate(id, async () => true);
  try {
    for (let i = 0; i < PLAN_MAX_REQUESTS; i++) {
      const text = await (await send()).text();
      expect(text).toContain('"code":"restricted_inference_failed"');
      expect(text).not.toContain("private");
    }
    expect((await send()).status).toBe(429);
    expect(calls).toHaveLength(2 * PLAN_MAX_REQUESTS);
    // A long-running session keeps model access; only the window moves.
    setSystemTime(Date.now() + PLAN_MINUTES * 60_000 + 1000);
    expect(await (await send()).text()).toContain('"code":"restricted_inference_failed"');
    expect(calls).toHaveLength(2 * PLAN_MAX_REQUESTS + 2);
  } finally { setSystemTime(); }
});
