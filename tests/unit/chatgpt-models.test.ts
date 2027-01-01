import { expect, test } from "bun:test";
import { listPlanModels, probePlanModel } from "../../src/chatgpt/models";

const visible = { slug: "gpt-lab", display_name: "Lab", visibility: "list" };
const catalog = () => Response.json({ models: [
  visible, { slug: "hidden", visibility: "hide" }, { ...visible, slug: "another", display_name: "Another" },
] });
const delta = 'data: {"type":"response.output_text.delta","delta":"OK"}\n\n';
const complete = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
const stream = (body: string | ReadableStream<Uint8Array>) => new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });

function provider(...responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    async request(url: string, init: RequestInit) {
      calls.push({ url, init });
      const response = responses.shift();
      if (!response) throw Error("unexpected request");
      return response;
    },
  };
}

test("lists only visible models in account order, without inference", async () => {
  const api = provider(catalog());
  expect(await listPlanModels("synthetic", api)).toEqual([
    { slug: "gpt-lab", displayName: "Lab" }, { slug: "another", displayName: "Another" },
  ]);
  expect(api.calls.map(c => c.url)).toEqual(["https://api.openai.com/v1/models"]);
  expect(api.calls[0].init.method).toBe("GET");
});

test("probe checks the current catalog, sends one fixed input, reads fragmented SSE and closes on completion", async () => {
  let cancelled = false;
  const wire = (": ping\n\nevent: response.output_text.delta\n" + delta + complete).replaceAll("\n", "\r\n");
  const api = provider(catalog(), stream(new ReadableStream({
    start(controller) { for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte)); },
    cancel() { cancelled = true; },
  })));
  await probePlanModel("synthetic", "gpt-lab", api);
  expect(cancelled).toBe(true);
  expect(api.calls.map(c => c.url)).toEqual(["https://api.openai.com/v1/models", "https://api.openai.com/v1/responses"]);
  for (const { init } of api.calls) {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic");
  }
  expect(api.calls[1].init.method).toBe("POST");
  expect(JSON.parse(String(api.calls[1].init.body))).toEqual({
    model: "gpt-lab", input: [{ role: "user", content: "Reply with exactly OK." }], stream: true, store: false,
  });
});

test("hidden, missing and malformed models cannot initiate inference or inject terminal output", async () => {
  for (const model of ["hidden", "missing"]) {
    const api = provider(catalog());
    await expect(probePlanModel("synthetic", model, api)).rejects.toThrow("not listed");
    expect(api.calls).toHaveLength(1);
  }
  await expect(listPlanModels("synthetic", provider(Response.json({ data: [] })))).rejects.toThrow("catalog");
  const mixed = provider(Response.json({ models: [visible, { ...visible, slug: "bad\n" },
    { ...visible, slug: "second", display_name: "\x1b]bad" }] }));
  expect(await listPlanModels("synthetic", mixed)).toEqual([
    { slug: "gpt-lab", displayName: "Lab" }, { slug: "second", displayName: "second" },
  ]);
});

test("failed, incomplete, malformed or truncated streams never report success or replay", async () => {
  for (const wire of [delta, complete, delta + complete.trimEnd(), delta + 'data: {"type":"response.incomplete"}\n\n' + complete,
    delta + 'data: {"type":"error"}\n\n' + complete, delta + 'data: {"type":"response.failed"}\n\n' + complete,
    delta + 'data: garbage\n\n' + complete, delta.replace("OK", "unexpected") + complete,
    delta + 'data: {"type":"response.completed"}\n\n', delta + complete.replace('"status":"completed"', '"status":"failed"')]) {
    const api = provider(catalog(), stream(wire));
    await expect(probePlanModel("synthetic", "gpt-lab", api)).rejects.toThrow("probe");
    expect(api.calls).toHaveLength(2);
  }
});

test("cancellation during a stream closes the reader without replay", async () => {
  const controller = new AbortController();
  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    pull() { controller.abort(); },
    cancel() { closed = true; },
  }, { highWaterMark: 0 });
  const api = provider(catalog(), stream(body));
  await expect(probePlanModel("synthetic", "gpt-lab", { ...api, signal: controller.signal })).rejects.toThrow("cancelled");
  expect(closed).toBe(true);
  expect(api.calls).toHaveLength(2);
}, 1000);

test("a different reply is distinguished from a broken stream without printing model text", async () => {
  const api = provider(catalog(), stream(delta.replace("OK", "private") + complete));
  const error = await probePlanModel("synthetic", "gpt-lab", api).catch(String);
  expect(error).toContain("completed with unexpected text");
  expect(error).not.toContain("private");
});

test("structured refusals retain safe diagnostic identifiers but not provider messages", async () => {
  const code = "subscription_sharing_usage_limit_exceeded";
  const failure = Response.json({ error: { code, message: "private", param: "private" } }, {
    status: 429, headers: { "x-request-id": "req_synthetic" },
  });
  const error = await probePlanModel("synthetic", "gpt-lab", provider(catalog(), failure)).catch(String);
  expect(error).toContain("HTTP 429");
  expect(error).toContain("req_synthetic");
  expect(error).toContain(code);
  expect(error).not.toContain("private");
  const tooLarge = new Response(new ReadableStream({ start(controller) {
    const encoder = new TextEncoder();
    controller.enqueue(encoder.encode('{"message":"' + "π".repeat(8180)));
    controller.enqueue(encoder.encode(`","error":{"code":"${code}"}}`));
    controller.close();
  } }), { status: 429 });
  const limited = await listPlanModels("synthetic", provider(tooLarge)).catch(String);
  expect(limited).toContain("HTTP 429");
  expect(limited).not.toContain(code);
  const unsafe = Response.json({ error: { code: "private" } }, { status: 403, headers: { "x-request-id": "private" } });
  expect(await listPlanModels("synthetic", provider(unsafe)).catch(String)).not.toContain("private");
});

test("streamed failures retain request and plan error identifiers without exposing text", async () => {
  const code = "subscription_sharing_route_not_supported";
  const error = { code, message: "private" };
  for (const event of [{ type: "error", ...error }, { type: "response.failed", response: { error } }]) {
    const failure = stream(`data: ${JSON.stringify(event)}\n\n`);
    failure.headers.set("x-request-id", "req_stream");
    const result = await probePlanModel("synthetic", "gpt-lab", provider(catalog(), failure)).catch(String);
    expect(result).toContain("req_stream");
    expect(result).toContain(code);
    expect(result).not.toContain("private");
  }
});

test("provider failures preserve HTTP status without raw diagnostics or fallbacks", async () => {
  for (const status of [401, 403, 429, 503]) {
    const api = provider(catalog(), Response.json({ detail: "private" }, { status }));
    const error = await probePlanModel("synthetic", "gpt-lab", api).catch(String);
    expect(error).toContain(`HTTP ${status}`);
    expect(error).not.toContain("private");
    expect(api.calls).toHaveLength(2);
  }
  const failure = listPlanModels("synthetic", { request: async () => { throw Error("private"); } });
  await expect(failure).rejects.toThrow("catalog");
});

test("limits catalog and stream data, and stops before sending when cancelled", async () => {
  const large = "x".repeat(2 * 1024 * 1024);
  await expect(listPlanModels("synthetic", provider(Response.json({ models: [], extra: large })))).rejects.toThrow("catalog");
  await expect(probePlanModel("synthetic", "gpt-lab", provider(catalog(), stream(`: ${large}\n\n${delta}${complete}`)))).rejects.toThrow("probe");
  const api = provider(catalog());
  await expect(probePlanModel("synthetic", "gpt-lab", { ...api, signal: AbortSignal.abort() })).rejects.toThrow("cancelled");
  expect(api.calls).toHaveLength(0);
});

test("keeps each model's context window and reasoning levels from the catalog, and drops malformed values", async () => {
  const levels = (...efforts: unknown[]) => efforts.map(effort => ({ effort, description: "x" }));
  const api = provider(Response.json({ models: [
    { ...visible, context_window: 272000, supported_reasoning_levels: levels("low", "medium", "high", "xhigh"), default_reasoning_level: "medium" },
    { ...visible, slug: "odd", context_window: "big", supported_reasoning_levels: levels("medium", "turbo", "medium", 7), default_reasoning_level: "turbo" },
    { ...visible, slug: "tiny", context_window: 12 },
  ] }));
  expect(await listPlanModels("synthetic", api)).toEqual([
    { slug: "gpt-lab", displayName: "Lab", contextWindow: 272000, reasoningLevels: ["low", "medium", "high", "xhigh"], defaultReasoning: "medium" },
    { slug: "odd", displayName: "Lab", reasoningLevels: ["medium"] },
    { slug: "tiny", displayName: "Lab" },
  ]);
});
