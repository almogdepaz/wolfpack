import { afterEach, expect, test } from "bun:test";
import { ModelError, runPlanResponse } from "../../src/chatgpt/models";

const TOKEN = "synthetic-token-value";
const catalog = () => Response.json({ models: [
  { slug: "gpt-lab", display_name: "Lab", visibility: "list" }, { slug: "hidden", visibility: "hide" },
] });
const sse = (...events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const stream = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "req_synthetic" } });
const input = [{ role: "user", content: "hello" }];
const message = { type: "message", id: "msg_1", role: "assistant", phase: "final_answer" };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file" };
const completed = { type: "response.completed", response: {
  id: "resp_1", status: "completed", instructions: "private", output: [{ type: "message", content: [{ text: "private" }] }],
  usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 4 },
    output_tokens_details: { reasoning_tokens: 1 }, extra: "private" },
} };
const textTurn = [
  { type: "response.created", response: { id: "resp_1", status: "in_progress", instructions: "private" } },
  { type: "response.in_progress", response: { status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, sequence_number: 2, item: { type: "reasoning", id: "rs_1", summary: [] } },
  { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "private" },
  { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "private" } },
  { type: "response.output_item.added", output_index: 1, item: { ...message, status: "in_progress", content: [], extra: "private" } },
  { type: "response.content_part.added", output_index: 1, content_index: 0, part: { type: "output_text", text: "" } },
  { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Hi", obfuscation: "private", logprobs: [] },
  { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: " there" },
  { type: "response.output_item.done", output_index: 1, item: { ...message, status: "completed", content: [
    { type: "output_text", text: "Hi there", annotations: [{ type: "url_citation", url: "private" }], logprobs: [] },
  ] } },
  completed,
];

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

async function run(api: ReturnType<typeof provider>, signal = new AbortController().signal, model = "gpt-lab") {
  const events: Record<string, unknown>[] = [];
  const error = await runPlanResponse(TOKEN, model, input, { request: api.request, signal }, event => { events.push(event); })
    .then(() => undefined, (error: unknown) => error);
  return { events, error };
}

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("rechecks the catalog, sends one fixed request and forwards only sanitized text events", async () => {
  let cancelled = false;
  const wire = (": ping\n\nevent: response.created\n" + sse(...textTurn) + "data: garbage after completion\n\n").replaceAll("\n", "\r\n");
  const api = provider(catalog(), stream(new ReadableStream({
    start(controller) { for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte)); },
    cancel() { cancelled = true; },
  })));
  const { events, error } = await run(api);
  expect(error).toBeUndefined();
  expect(cancelled).toBe(true);
  expect(api.calls.map(c => [c.url, c.init.method])).toEqual([
    ["https://api.openai.com/v1/models", "GET"], ["https://api.openai.com/v1/responses", "POST"],
  ]);
  for (const { init } of api.calls) {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  }
  const body = JSON.parse(String(api.calls[1].init.body));
  expect(Object.keys(body)).toEqual(["model", "input", "store", "stream"]);
  expect(body).toEqual({ model: "gpt-lab", input, store: false, stream: true });
  expect(events).toEqual([
    { type: "response.output_item.added", output_index: 1, item: {
      type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [], phase: "final_answer" } },
    { type: "response.output_text.delta", output_index: 1, delta: "Hi" },
    { type: "response.output_text.delta", output_index: 1, delta: " there" },
    { type: "response.output_item.done", output_index: 1, item: {
      type: "message", id: "msg_1", role: "assistant", status: "completed", phase: "final_answer",
      content: [{ type: "output_text", text: "Hi there", annotations: [] }] } },
    { type: "response.completed", response: { status: "completed", usage: {
      input_tokens: 10, output_tokens: 2, total_tokens: 12,
      input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } } } },
  ]);
  expect(JSON.stringify(events)).not.toContain("private");
  expect(JSON.stringify(events)).not.toContain(TOKEN);
});

test("forwards local function calls with their arguments", async () => {
  const api = provider(catalog(), stream(sse(
    { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '{"path":' },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: '"a"}' },
    { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"path":"a"}' },
    { type: "response.output_item.done", output_index: 0, item: { ...call, arguments: '{"path":"a"}', status: "completed" } },
    { type: "response.completed", response: { status: "completed" } },
  )));
  const { events, error } = await run(api);
  expect(error).toBeUndefined();
  expect(events).toEqual([
    { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path":' },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: '"a"}' },
    { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"path":"a"}' },
    { type: "response.output_item.done", output_index: 0, item: { ...call, arguments: '{"path":"a"}', status: "completed" } },
    { type: "response.completed", response: { status: "completed" } },
  ]);
});

test("requires an explicit provider and a listed model before any inference", async () => {
  let fetched = 0;
  globalThis.fetch = Object.assign(async () => { fetched++; throw Error("network"); }, { preconnect() {} }) as typeof fetch;
  const missing = await runPlanResponse(TOKEN, "gpt-lab", input,
    { signal: new AbortController().signal } as unknown as Parameters<typeof runPlanResponse>[3], () => {})
    .then(() => undefined, (error: unknown) => error);
  expect(missing).toBeInstanceOf(ModelError);
  expect(fetched).toBe(0);
  for (const model of ["hidden", "missing"]) {
    const api = provider(catalog());
    const { events, error } = await run(api, undefined, model);
    expect(String(error)).toContain("not listed");
    expect(api.calls).toHaveLength(1);
    expect(events).toEqual([]);
  }
});

test("failed, incomplete, malformed or unterminated streams reject without provider detail", async () => {
  const added = { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } };
  const done = { type: "response.output_item.done", output_index: 0, item: { ...message, status: "completed", content: [] } };
  const failures: unknown[][] = [
    [],
    [added, done],
    [added, done, { type: "error", code: "private", message: "private" }],
    [added, { type: "response.failed", response: { status: "failed", error: { code: "private", message: "private" } } }],
    [added, { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "private" } } }],
    [added, done, { type: "response.completed", response: { status: "incomplete" } }],
    [added, done, { type: "response.completed" }],
    [added, { type: "response.completed", response: { status: "completed" } }],
    [{ type: "response.output_text.delta", output_index: 0, delta: "private" }, completed],
    [added, { type: "response.output_text.delta", output_index: 0, delta: 7 }, done, completed],
    [added, added, done, completed],
    [{ ...added, item: { ...message, role: "user" } }, done, completed],
    [{ ...added, output_index: -1 }, completed],
    [{ ...added, item: { ...call, name: "bad name\n" } }, completed],
    [added, { ...done, item: { ...call, arguments: "{}", status: "completed" } }, completed],
    [added, { ...done, item: { ...message, status: "incomplete", content: [] } }, completed],
    [added, { ...done, item: { ...message, status: "completed", content: [{ type: "private" }] } }, completed],
  ];
  for (const wire of failures) {
    const api = provider(catalog(), stream(sse(...wire)));
    const { events, error } = await run(api);
    expect(error).toBeInstanceOf(ModelError);
    expect(String(error)).not.toContain("private");
    expect(JSON.stringify(events)).not.toContain("private");
    expect(events.some(event => event.type === "response.completed")).toBe(false);
    expect(api.calls).toHaveLength(2);
  }
  const garbage = provider(catalog(), stream("data: garbage\n\n" + sse(completed)));
  expect((await run(garbage)).error).toBeInstanceOf(ModelError);
  const truncated = provider(catalog(), stream(sse(completed).trimEnd()));
  expect((await run(truncated)).error).toBeInstanceOf(ModelError);
});

test("HTTP refusals reject with a fixed error and emit nothing", async () => {
  const refusal = Response.json({ error: { code: "private", message: `private ${TOKEN}` } }, { status: 429 });
  const api = provider(catalog(), refusal);
  const { events, error } = await run(api);
  expect(error).toBeInstanceOf(ModelError);
  expect(String(error)).toContain("HTTP 429");
  expect(String(error)).not.toContain("private");
  expect(String(error)).not.toContain(TOKEN);
  expect(events).toEqual([]);
  const wrongType = provider(catalog(), Response.json({ ok: true }));
  expect((await run(wrongType)).error).toBeInstanceOf(ModelError);
});

test("cancellation closes a stalled stream and stops all calls", async () => {
  const controller = new AbortController();
  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(new TextEncoder().encode(sse(textTurn[5]))); },
    pull() { setTimeout(() => controller.abort(), 10); return new Promise(() => {}); },
    cancel() { closed = true; },
  });
  const api = provider(catalog(), stream(body));
  const { events, error } = await run(api, controller.signal);
  expect(String(error)).toContain("cancelled");
  expect(error).toBeInstanceOf(ModelError);
  expect(closed).toBe(true);
  expect(events).toHaveLength(1);
  expect(api.calls).toHaveLength(2);

  const before = provider(catalog());
  expect(String((await run(before, AbortSignal.abort())).error)).toContain("cancelled");
  expect(before.calls).toHaveLength(0);
}, 2000);

test("no event is emitted after the caller aborts from inside emit", async () => {
  const controller = new AbortController();
  const events: unknown[] = [];
  const api = provider(catalog(), stream(sse(...textTurn)));
  const error = await runPlanResponse(TOKEN, "gpt-lab", input, { request: api.request, signal: controller.signal }, event => {
    events.push(event);
    controller.abort();
  }).then(() => undefined, (error: unknown) => error);
  expect(error).toBeInstanceOf(ModelError);
  expect(String(error)).toContain("cancelled");
  expect(events).toHaveLength(1);
});

test("never forwards the access token, even split across deltas of one item", async () => {
  const head = TOKEN.slice(0, 9);
  const tail = TOKEN.slice(9);
  const textAdded = { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } };
  const textDone = (...texts: string[]) => ({ type: "response.output_item.done", output_index: 0,
    item: { ...message, status: "completed", content: texts.map(text => ({ type: "output_text", text })) } });
  const delta = (value: string, type = "response.output_text.delta") => ({ type, output_index: 0, delta: value });
  const callAdded = (fields: Record<string, unknown> = {}) =>
    ({ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", ...fields } });
  const callDone = (fields: Record<string, unknown> = {}) =>
    ({ type: "response.output_item.done", output_index: 0, item: { ...call, arguments: "{}", status: "completed", ...fields } });
  const argument = (value: string) => ({ type: "response.function_call_arguments.delta", output_index: 0, delta: value });
  const echoes: unknown[][] = [
    [textAdded, delta(`say ${TOKEN}`), textDone(TOKEN), completed],
    [textAdded, delta(`say ${head}`), delta(""), delta(tail.slice(0, 3)), delta(tail.slice(3)), textDone("x"), completed],
    [textAdded, delta(head), delta(tail, "response.refusal.delta"), textDone("x"), completed],
    [textAdded, delta(`x ${TOKEN.slice(0, -1)}`), delta(TOKEN.slice(-1)), textDone("x"), completed],
    [textAdded, textDone(head, tail), completed],
    [textAdded, delta("safe"), textDone(`safe ${TOKEN}`), completed],
    [callAdded(), argument(`{"a":"${head}`), argument(`${tail}"}`), callDone(), completed],
    [callAdded({ arguments: `{"a":"${head}` }), argument(`${tail}"}`), callDone(), completed],
    [callAdded(), { type: "response.function_call_arguments.done", output_index: 0, arguments: TOKEN }, callDone(), completed],
    [callAdded(), callDone({ arguments: `{"a":"${TOKEN}"}` }), completed],
    [callAdded({ call_id: TOKEN }), callDone({ call_id: TOKEN }), completed],
    [callAdded({ name: TOKEN }), callDone({ name: TOKEN }), completed],
    [{ ...textAdded, item: { ...message, id: TOKEN } }, textDone("x"), completed],
  ];
  for (const wire of echoes) {
    const api = provider(catalog(), stream(sse(...wire)));
    const { events, error } = await run(api);
    expect(error).toBeInstanceOf(ModelError);
    expect(String(error)).not.toContain(TOKEN);
    const forwarded = JSON.stringify(events);
    const joined = events.map(event => String(event.delta ?? "")).join("");
    expect(forwarded).not.toContain(TOKEN);
    expect(joined).not.toContain(TOKEN);
    expect(events.some(event => event.type === "response.completed")).toBe(false);
  }
  const safe = provider(catalog(), stream(sse(textAdded, delta(head), delta(" and "), delta(tail), textDone(`${head} and ${tail}`), completed)));
  expect((await run(safe)).error).toBeUndefined();
});

test("done items must keep the identity of the added item", async () => {
  const added = { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } };
  const done = { type: "response.output_item.done", output_index: 0, item: { ...call, arguments: "{}", status: "completed" } };
  const textAdded = { type: "response.output_item.added", output_index: 1, item: { ...message, content: [] } };
  const textDone = { type: "response.output_item.done", output_index: 1, item: { ...message, status: "completed", content: [] } };
  for (const wire of [
    [added, { ...done, item: { ...done.item, name: "write_file" } }, completed],
    [added, { ...done, item: { ...done.item, call_id: "call_2" } }, completed],
    [added, { ...done, item: { ...done.item, id: "fc_2" } }, completed],
    [textAdded, { ...textDone, item: { ...textDone.item, id: "msg_2" } }, completed],
  ]) {
    const api = provider(catalog(), stream(sse(...wire)));
    const { events, error } = await run(api);
    expect(error).toBeInstanceOf(ModelError);
    expect(events.filter(event => event.type === "response.output_item.done")).toEqual([]);
  }
  const same = provider(catalog(), stream(sse(added, done, textAdded, textDone, completed)));
  expect((await run(same)).error).toBeUndefined();
});

test("streams each delta before the response ends", async () => {
  const controller = new AbortController();
  const events: Record<string, unknown>[] = [];
  const body = new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(new TextEncoder().encode(sse(textTurn[5], textTurn[7]))); },
    pull() { return new Promise(() => {}); },
  });
  const api = provider(catalog(), stream(body));
  const error = await runPlanResponse(TOKEN, "gpt-lab", input, { request: api.request, signal: controller.signal }, event => {
    events.push(event);
    if (event.type === "response.output_text.delta") controller.abort();
  }).then(() => undefined, (error: unknown) => error);
  expect(String(error)).toContain("cancelled");
  expect(events.map(event => event.type)).toEqual(["response.output_item.added", "response.output_text.delta"]);
}, 2000);

test("allows larger agent turns than the fixed probe", async () => {
  const large = "x".repeat(2 * 1024 * 1024);
  const api = provider(catalog(), stream(`: ${large}\n\n` + sse(...textTurn)));
  const { events, error } = await run(api);
  expect(error).toBeUndefined();
  expect(events.at(-1)?.type).toBe("response.completed");
});

test("accepts the live service's event stream without a Content-Type, but refuses another declared type", async () => {
  // Observed from the real Responses endpoint: 200, valid SSE body, no Content-Type header.
  const bare = (body: string) => new Response(new Blob([body]).stream());
  expect(bare("x").headers.get("content-type")).toBeNull();
  const ok = await run(provider(catalog(), bare(sse(...textTurn))));
  expect(ok.error).toBeUndefined();
  expect(ok.events.at(-1)?.type).toBe("response.completed");
  const html = new Response(sse(...textTurn), { headers: { "content-type": "text/html" } });
  const refused = await run(provider(catalog(), html));
  expect(refused.error).toBeInstanceOf(ModelError);
  expect(refused.events).toEqual([]);
});

test("forwards only an explicit reasoning effort, and nothing when none is given", async () => {
  const withEffort = provider(catalog(), stream(sse(...textTurn)));
  const events: Record<string, unknown>[] = [];
  await runPlanResponse(TOKEN, "gpt-lab", input, { request: withEffort.request, signal: new AbortController().signal }, e => { events.push(e); }, "high");
  expect(JSON.parse(String(withEffort.calls[1]!.init.body))).toEqual({ model: "gpt-lab", input, store: false, stream: true, reasoning: { effort: "high" } });
  const plain = provider(catalog(), stream(sse(...textTurn)));
  await run(plain);
  expect(JSON.parse(String(plain.calls[1]!.init.body))).toEqual({ model: "gpt-lab", input, store: false, stream: true });
});
