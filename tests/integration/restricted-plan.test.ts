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

async function fixture(reply?: (init: RequestInit) => Response, expectedLogin?: string, limits?: { reasoningLevels: string[] }) {
  const directory = mkdtempSync("/tmp/wp-trial-");
  const calls: { url: string; init: RequestInit }[] = [];
  writeFileSync(`${directory}/host.json`, JSON.stringify(`urn:uuid:${crypto.randomUUID()}`));
  let login = "verified";
  const signal = new AbortController();
  const trial = await openRestrictedPlanTrial({
    projectDir: "/tmp/projects/fixture", model, profile: "test", signal: signal.signal, expectedLogin, ...(limits && { limits }),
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
  const early = await send();
  expect(early.status).toBe(403);
  // Pi shows this message: what happened and how to get model access back.
  expect((await early.json()).error.message).toMatch(/not active or has ended\. Start Pi again/);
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
  ]) {
    const refused = await send({ ...body, ...change });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.message).toMatch(/not supported by the restricted bridge/);
  }
  expect(calls).toEqual([]);
});

test("history limits: a long tool session passes; past either limit Pi gets a specific 413 it can compact on", async () => {
  const history = (calls: number, output = "ok") => [tools, user, ...Array.from({ length: calls }, (_, i) => [
    { type: "function_call", id: `fc_${i}`, call_id: `call_${i}`, name: "read", arguments: "{}", status: "completed" },
    { type: "function_call_output", call_id: `call_${i}`, output },
  ]).flat()];
  const { trial, send, calls } = await fixture();
  trial.activate(id, async () => true);
  // 200 tool calls with small outputs: far below the context window, so the bridge must not end the session.
  const long = await send({ ...body, input: history(200) });
  expect(long.status).toBe(200);
  await long.text();
  for (const input of [history(10_000), history(1, "a".repeat(5 * 1024 * 1024))]) {
    const refused = await send({ ...body, input });
    // Pi treats any 413 as a context overflow and compacts; the message says what to do when compaction cannot help.
    expect(refused.status).toBe(413);
    expect((await refused.json()).error.message).toContain("/new");
  }
  expect(calls.filter(c => c.url.endsWith("/responses"))).toHaveLength(1);
});

test("a changed login or a missing broker UUID cannot inherit the trial; Pi is told access ended and the trial retires", async () => {
  for (const live of [false, true]) {
    const { trial, send, calls, changeLogin } = await fixture();
    trial.activate(id, async () => live);
    if (live) changeLogin();
    const result = await send().then(r => r.text(), () => "closed");
    expect(result).not.toContain("response.completed");
    // The refusal is delivered, not cut off by closing the socket under it.
    expect(result).toMatch(/model access for this session is not active or has ended/i);
    expect(calls).toEqual([]);
    // A lost login is not transient: the trial must not keep reporting access or block a new launch.
    expect(trial.closed).toBe(true);
  }
});

test("refusals are logged once per reason per minute with a suppressed count, never the model or content", async () => {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = String(chunk);
    if (text.includes("restricted inference refused")) { lines.push(text); return true; }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    const { trial, send } = await fixture();
    trial.activate(id, async () => true);
    for (let i = 0; i < 20; i++) await (await send(body, "/v1/models", "GET")).text();
    for (let i = 0; i < 3; i++) await (await send({ ...body, input: [] })).text();
    await (await send({ ...body, input: Array.from({ length: 20_000 }, () => user) })).text();
    expect(lines.map(line => JSON.parse(line)).map(({ reason, suppressed, model }) => ({ reason, suppressed, model }))).toEqual([
      { reason: "route", suppressed: undefined, model: undefined },
      { reason: "format", suppressed: undefined, model: undefined },
      { reason: "history", suppressed: undefined, model: undefined },
    ]);
    setSystemTime(Date.now() + 61_000);
    await (await send(body, "/v1/models", "GET")).text();
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ reason: "route", suppressed: 19 });
  } finally {
    process.stdout.write = write;
    setSystemTime();
  }
});

test("Pi counts as working through its tool calls, and as waiting once a reply calls none", async () => {
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}", status: "completed" };
  let events: object[] = [];
  const { trial, send } = await fixture(() => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }));
  const waits: number[] = [];
  trial.activate(id, async () => true, { onWaiting: turnMs => waits.push(turnMs) });
  const completed = { type: "response.completed", response: { status: "completed" } };
  expect(trial.working).toBe(false);
  events = [{ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } }, { type: "response.output_item.done", output_index: 0, item: call }, completed];
  await (await send({ ...body, input: [tools, user] })).text();
  expect([trial.working, waits.length]).toEqual([true, 0]);
  await Bun.sleep(30);
  events = [completed];
  await (await send({ ...body, input: [tools, user, call, { type: "function_call_output", call_id: "call_1", output: "ok" }] })).text();
  expect([trial.working, waits.length]).toEqual([false, 1]);
  // Measured from the owner's message, not from the last request.
  expect(waits[0]).toBeGreaterThanOrEqual(30);
  events = [];
  await (await send({ ...body, input: [tools, user] })).text();
  expect([trial.working, waits.length]).toEqual([false, 1]);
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
  const busy = await send();
  expect(busy.status).toBe(409);
  expect((await busy.json()).error.message).toMatch(/still running/);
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
    const limited = await send();
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.message).toMatch(new RegExp(`${PLAN_MAX_REQUESTS} model requests in ${PLAN_MINUTES} minutes\\. Try again in about ${PLAN_MINUTES} minutes\\. This is Wolfpack's guard, not a limit of your account\\.`));
    expect(calls).toHaveLength(2 * PLAN_MAX_REQUESTS);
    // A long-running session keeps model access; only the window moves.
    setSystemTime(Date.now() + PLAN_MINUTES * 60_000 + 1000);
    expect(await (await send()).text()).toContain('"code":"restricted_inference_failed"');
    expect(calls).toHaveLength(2 * PLAN_MAX_REQUESTS + 2);
  } finally { setSystemTime(); }
});

test("forwards only a reasoning effort the catalog lists for the model, and drops Pi's include and summary", async () => {
  const { trial, send, calls } = await fixture(undefined, undefined, { reasoningLevels: ["low", "medium", "high"] });
  trial.activate(id, async () => true);
  const pi = { ...body, reasoning: { effort: "high", summary: "auto" }, include: ["reasoning.encrypted_content"] };
  expect(await (await send(pi)).text()).toContain("response.completed");
  expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ model, input: [user], store: false, stream: true, reasoning: { effort: "high" } });
  for (const refused of [
    { ...pi, reasoning: { effort: "xhigh" } },
    { ...pi, reasoning: { effort: "high", extra: 1 } },
    { ...pi, include: ["file_search_call.results"] },
    { ...body, temperature: 0 },
  ]) expect((await send(refused)).status).toBe(400);
  expect(calls).toHaveLength(2);
});

test("a model without listed reasoning levels never forwards a reasoning setting", async () => {
  const { trial, send, calls } = await fixture();
  trial.activate(id, async () => true);
  expect((await send({ ...body, reasoning: { effort: "medium" } })).status).toBe(400);
  expect(calls).toHaveLength(0);
});

test("a provider that stays quiet longer than Bun's default idle limit still completes the turn", async () => {
  const completed = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
  const { trial, send } = await fixture(() => new Response(new ReadableStream({
    async start(controller) {
      await Bun.sleep(12_000); // past Bun's default 10 s idle timeout
      controller.enqueue(new TextEncoder().encode(completed));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  trial.activate(id, async () => true);
  expect(await (await send()).text()).toContain("response.completed");
}, 30_000);

test("after a forwarded event, a quiet turn still gets a keepalive well inside Bun's idle limit", async () => {
  const item = { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [{ type: "output_text", text: "x", annotations: [] }] };
  const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
  const delta = event({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } })
    + event({ type: "response.output_text.delta", output_index: 0, delta: "x" });
  const completed = event({ type: "response.output_item.done", output_index: 0, item })
    + event({ type: "response.completed", response: { status: "completed" } });
  const { trial, send } = await fixture(() => new Response(new ReadableStream({
    async start(controller) {
      // An event lands just after the bridge's first tick would have fired, then the model goes quiet.
      await Bun.sleep(100);
      controller.enqueue(new TextEncoder().encode(delta));
      await Bun.sleep(11_000);
      controller.enqueue(new TextEncoder().encode(completed));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  trial.activate(id, async () => true);
  const reader = (await send()).body!.getReader();
  let last = Date.now(), longest = 0, text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    longest = Math.max(longest, Date.now() - last);
    last = Date.now();
    text += new TextDecoder().decode(value);
  }
  expect(text).toContain("response.completed");
  // Bun cuts an idle connection from ~8.6 s; a gap must stay near one keepalive interval.
  expect(longest).toBeLessThan(7_000);
}, 30_000);

test("a request body that never finishes is dropped by the idle limit, not held forever", async () => {
  const { trial, socket, calls } = await fixture();
  trial.activate(id, async () => true);
  const started = Date.now();
  // Headers promise a body that never arrives.
  const raw = await new Promise<string>((resolve, reject) => {
    const conn = require("node:net").connect(socket, () => {
      conn.write("POST /v1/responses HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{");
    });
    let data = "";
    conn.on("data", (chunk: Buffer) => { data += chunk.toString(); });
    conn.on("close", () => resolve(data));
    conn.on("error", reject);
  });
  expect(raw).not.toContain("200 OK");
  expect(Date.now() - started).toBeLessThan(20_000);
  expect(calls).toHaveLength(0);
}, 30_000);

test("the model catalog is checked at most every 10 minutes, measured from the last real check", async () => {
  const { trial, send, calls } = await fixture();
  trial.activate(id, async () => true);
  const catalog = () => calls.filter(call => call.url.endsWith("/models")).length;
  const start = Date.now();
  try {
    for (let i = 0; i < 3; i++) expect(await (await send()).text()).toContain("response.completed");
    expect([catalog(), calls.length]).toEqual([1, 4]);
    // Busy use must not postpone the recheck forever: turns at 9 and 18 minutes.
    setSystemTime(start + 9 * 60_000);
    await (await send()).text();
    expect(catalog()).toBe(1);
    setSystemTime(start + 18 * 60_000);
    await (await send()).text();
    expect(catalog()).toBe(2);
  } finally { setSystemTime(); }
});

test("an unsupported request names the condition that failed, to Pi and in the host log, never its content", async () => {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (String(chunk).includes("restricted inference refused")) { lines.push(String(chunk)); return true; }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    const { trial, send, calls } = await fixture();
    trial.activate(id, async () => true);
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}", status: "completed" };
    const cases: [object, string][] = [
      [{ text_verbosity: "low" }, 'request has unknown field "text_verbosity"'],
      [{ ["x".repeat(500)]: 1 }, "request has unknown field"],
      [{ model: "other" }, "request.model is not the approved model"],
      [{ reasoning: { effort: "max" } }, "request.reasoning.effort is not listed for this model"],
      [{ include: ["secret-content"] }, "request.include"],
      [{ input: [{ ...tools, tools: [{ ...tool, strict: true }] }, user] }, 'input[0].tools[0] has unknown field "strict"'],
      [{ input: [{ ...tools, tools: [{ ...tool, name: "grep" }] }, user] }, "input[0].tools[0].name"],
      [{ input: [user, { type: "reasoning", id: "rs_1", encrypted_content: "secret-content" }] }, "input[1] has an unsupported type or role"],
      [{ input: [tools, user, { ...call, status: "in_progress" }] }, "input[2].status"],
      [{ input: [tools, user, call] }, "a tool call has no result"],
      [{ input: [tools] }, "there is no user message"],
      [{ input: [{ role: "user", content: [{ type: "input_image", image_url: "secret-content" }] }] }, "input[0].content[0]"],
    ];
    for (const [change, reason] of cases) {
      const refused = await send({ ...body, ...change });
      const { message } = (await refused.json()).error;
      expect([refused.status, message]).toEqual([400, expect.stringContaining(reason)]);
      expect(message).not.toContain("secret-content");
      expect(message.length).toBeLessThan(400);
    }
    expect(calls).toHaveLength(0);
    expect(JSON.parse(lines[0])).toMatchObject({ reason: "format", detail: 'request has unknown field "text_verbosity"' });
  } finally { process.stdout.write = write; }
});
