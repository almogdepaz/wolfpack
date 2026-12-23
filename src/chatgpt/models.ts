import { splitSseData } from "../sse";
import type { HostOptions } from "./host";

// Trusted host only. Never accept a base URL, headers, arbitrary input or tools from a caller.
type Options = Pick<HostOptions, "request" | "signal">;
/** What the catalog says about a model. Absent fields mean the catalog gave nothing usable. */
export type ModelLimits = { contextWindow?: number; reasoningLevels?: string[]; defaultReasoning?: string };
type Model = { slug: string; displayName: string } & ModelLimits;
/** Reasoning efforts Pi can map; anything else in the catalog is ignored. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const MIN_CONTEXT = 1024;
const MAX_CONTEXT = 10_000_000;

function modelLimits(model: Record<string, unknown>): ModelLimits {
  const { context_window: window, supported_reasoning_levels: supported, default_reasoning_level: fallback } = model;
  const levels = Array.isArray(supported) ? [...new Set(supported.flatMap(level => {
    const effort = level && typeof level === "object" ? (level as Record<string, unknown>).effort : undefined;
    return typeof effort === "string" && (REASONING_EFFORTS as readonly string[]).includes(effort) ? [effort] : [];
  }))] : [];
  return {
    ...(Number.isSafeInteger(window) && (window as number) >= MIN_CONTEXT && (window as number) <= MAX_CONTEXT && { contextWindow: window as number }),
    ...(levels.length && { reasoningLevels: levels }),
    ...(typeof fallback === "string" && levels.includes(fallback) && { defaultReasoning: fallback }),
  };
}
// One bounded plan request. A missing body means the catalog GET; otherwise one streamed POST /v1/responses.
type Exchange = { label: string; timeoutMs: number; maxBytes: number; body?: string };
export const MODEL_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_BYTES = 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const CATALOG: Exchange = { label: "catalog", timeoutMs: 15_000, maxBytes: MAX_BYTES };
// ASSUMPTION: an agent turn needs more time and bytes than the fixed probe; deltas, done items and the
// completed response repeat the output, so ~128k output tokens can take ~20 MiB of SSE.
const TURN_TIMEOUT_MS = 10 * 60_000;
const TURN_MAX_BYTES = 32 * 1024 * 1024;
const USAGE = "https://chatgpt.com/settings/usage";
export class ModelError extends Error {}

// Never echo a provider message, unrecognized free-form code or request parameter.
function diagnosticIds(requestId: string | null, error: unknown): string {
  const ids: string[] = [];
  if (requestId && /^req_[A-Za-z0-9_-]{1,100}$/.test(requestId)) ids.push(requestId);
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (typeof code === "string" && /^(subscription_sharing|chatpass_v2)_[a-z_]{1,64}$/.test(code)) ids.push(code);
  return ids.length ? ` (${ids.join(", ")})` : "";
}

function httpError(response: Response, body: string): ModelError {
  const { status } = response;
  let json;
  try { json = JSON.parse(body); } catch { /* HTTP status is still useful on non-JSON refusals. */ }
  const suffix = diagnosticIds(response.headers.get("x-request-id"), json?.error);
  const stage = typeof json?.detail === "string" ? " at direct admission" : "";
  const detail = status === 401 ? "Check the selected account and grant."
    : status === 403 ? "Plan or workspace policy denied access."
    : status === 429 ? `Rate or usage limit reached. Check ${USAGE}`
    : status >= 500 ? "Service unavailable. Try later." : "Request refused.";
  return new ModelError(`ChatGPT HTTP ${status}${stage}${suffix}. ${detail}`);
}

async function* readPlanResponse(token: string, { request = fetch, signal }: Options, exchange: Exchange) {
  const catalog = exchange.body === undefined;
  const timeout = AbortSignal.timeout(exchange.timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const type = catalog ? "application/json" : "text/event-stream";
  const headers = new Headers({ authorization: `Bearer ${token}`, accept: type });
  if (!catalog) headers.set("content-type", "application/json");
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // Don't let a stalled stream outlive cancellation or completion.
  const close = () => { void reader?.cancel().catch(() => {}); };
  try {
    deadline.throwIfAborted();
    const init: BunFetchRequestInit = {
      method: catalog ? "GET" : "POST", headers, redirect: "error", signal: deadline, verbose: false, body: exchange.body,
    };
    const response = await request(catalog ? "https://api.openai.com/v1/models" : "https://api.openai.com/v1/responses", init);
    reader = response.body?.getReader();
    deadline.throwIfAborted();
    deadline.addEventListener("abort", close, { once: true });
    const requestId = response.headers.get("x-request-id");
    const refused = response.status !== 200;
    const declared = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    // The live Responses stream omits Content-Type; events are still parsed strictly. Another declared type is refused.
    if (!refused && (!reader || (declared !== type && (catalog || declared !== undefined)))) throw Error();
    let size = 0;
    let diagnostic = "";
    const decoder = new TextDecoder("utf-8", { fatal: !refused });
    while (reader) {
      const { done, value } = await reader.read();
      deadline.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (refused && size > MAX_ERROR_BYTES) throw httpError(response, "");
      if (size > exchange.maxBytes) throw Error();
      const chunk = decoder.decode(value, { stream: true });
      if (refused) diagnostic += chunk;
      else yield { chunk, requestId };
    }
    if (refused) throw httpError(response, diagnostic + decoder.decode());
    decoder.decode();
  } catch (error) {
    if (error instanceof ModelError) throw error;
    const reason = signal?.aborted ? "cancelled" : timeout.aborted ? "timed out" : "failed";
    throw new ModelError(`ChatGPT ${exchange.label} ${reason}.`);
  } finally {
    deadline.removeEventListener("abort", close);
    close();
  }
}

function parseObject(text: string, failure: ModelError): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw failure; }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure;
  return value as Record<string, unknown>;
}

export async function listPlanModels(token: string, options: Options): Promise<Model[]> {
  let body = "";
  for await (const { chunk } of readPlanResponse(token, options, CATALOG)) body += chunk;
  const failure = new ModelError("Invalid ChatGPT model catalog.");
  const { models } = parseObject(body, failure);
  if (!Array.isArray(models)) throw failure;
  const listed: Model[] = [];
  for (const model of models) {
    if (model?.visibility !== "list") continue;
    const { slug, display_name: displayName } = model;
    if (typeof slug !== "string" || !MODEL_SLUG.test(slug)) continue;
    const safeName = typeof displayName === "string" && displayName.length <= 128 && displayName.trim()
      && !/[\p{C}\p{Zl}\p{Zp}]/u.test(displayName);
    listed.push({ slug, displayName: safeName ? displayName : slug, ...modelLimits(model) });
  }
  return listed;
}

// Shared SSE framing for the probe and agent turns.
async function* readPlanEvents(token: string, options: Options, exchange: Exchange, failure: ModelError) {
  let pending = "";
  for await (const { chunk, requestId } of readPlanResponse(token, options, exchange)) {
    pending += chunk;
    if (!chunk.includes("\n")) continue;
    const { messages, rest } = splitSseData(pending);
    pending = rest;
    for (const message of messages) yield { event: parseObject(message, failure), requestId };
  }
}

async function requireListed(token: string, model: string, options: Options): Promise<void> {
  const listed = await listPlanModels(token, options);
  if (!listed.some(entry => entry.slug === model)) throw new ModelError("Model not listed for this ChatGPT account.");
}

/** Provider failure events end the request. Only validated identifiers reach the message. */
function failedEvent(event: Record<string, unknown>, requestId: string | null, label: string): ModelError | undefined {
  if (event.type !== "error" && event.type !== "response.failed" && event.type !== "response.incomplete") return undefined;
  const response = event.response;
  const error = response && typeof response === "object" && "error" in response ? response.error : event;
  return new ModelError(`ChatGPT ${label} failed${diagnosticIds(requestId, error)}. Check usage before retrying.`);
}

/** One explicit plan request. A transport error or missing terminal event is never retried. */
export async function probePlanModel(token: string, model: string, options: Options): Promise<void> {
  await requireListed(token, model, options);
  const failure = new ModelError("ChatGPT probe did not complete with the expected reply. Check usage before retrying.");
  const body = JSON.stringify({ model, input: [{ role: "user", content: "Reply with exactly OK." }], stream: true, store: false });
  const exchange = { label: "probe", timeoutMs: 60_000, maxBytes: MAX_BYTES, body };
  let reply = "";
  for await (const { event, requestId } of readPlanEvents(token, options, exchange, failure)) {
    const failed = failedEvent(event, requestId, "probe");
    if (failed) throw failed;
    switch (event.type) {
      case "response.output_text.delta":
        if (typeof event.delta !== "string") throw failure;
        reply += event.delta;
        break;
      case "response.completed":
        if (!event.response || typeof event.response !== "object" || !("status" in event.response)
          || event.response.status !== "completed") throw failure;
        if (reply.trim() !== "OK") throw new ModelError("ChatGPT probe completed with unexpected text. Check usage before retrying.");
        return;
    }
  }
  throw failure;
}

type TurnOptions = {
  request: NonNullable<HostOptions["request"]>; signal: AbortSignal;
  /** Skip the catalog check: a turn with this model succeeded recently. */
  catalogChecked?: boolean;
};
const ITEM_ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const PHASES: readonly unknown[] = ["commentary", "final_answer"];

const property = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && key in value ? (value as Record<string, unknown>)[key] : undefined;
const count = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/** Token counts only; the completed response otherwise repeats output and request settings. */
function usage(value: unknown) {
  if (!value || typeof value !== "object") return {};
  return { usage: {
    input_tokens: count(property(value, "input_tokens")), output_tokens: count(property(value, "output_tokens")),
    total_tokens: count(property(value, "total_tokens")),
    input_tokens_details: { cached_tokens: count(property(property(value, "input_tokens_details"), "cached_tokens")) },
    output_tokens_details: { reasoning_tokens: count(property(property(value, "output_tokens_details"), "reasoning_tokens")) },
  } };
}

/**
 * One agent turn for the trusted host, outside the account lock. The caller already validated `input`.
 * Emits rebuilt Responses events for assistant text and local function calls only; everything else is
 * dropped. Resolves at the first completed response and never retries.
 */
export async function runPlanResponse(token: string, model: string, input: readonly unknown[], options: TurnOptions,
  emit: (event: Record<string, unknown>) => void, effort?: string): Promise<void> {
  const { request, signal } = options;
  // Never fall back to the global fetch: only the trusted host or a test fixture supplies the provider.
  if (typeof request !== "function" || !(signal instanceof AbortSignal)) {
    throw new ModelError("ChatGPT response requires an explicit provider.");
  }
  if (!token) throw new ModelError("ChatGPT response requires an access token.");
  const scoped = { request, signal };
  // The caller may vouch for a recent successful turn with this model (see the restricted bridge).
  if (!options.catalogChecked) await requireListed(token, model, scoped);
  const failure = new ModelError("ChatGPT response did not complete. Check usage before retrying.");
  const object = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw failure;
    return value as Record<string, unknown>;
  };
  // The workload must never receive the bearer token, even when the provider or model repeats it.
  const echo = new ModelError("ChatGPT response repeated the access credential and was discarded.");
  const clean = (value: string) => {
    if (value.includes(token)) throw echo;
    return value;
  };
  const text = (value: unknown) => {
    if (typeof value !== "string") throw failure;
    return clean(value);
  };
  const id = (value: unknown, pattern = ITEM_ID) => {
    if (typeof value !== "string" || !pattern.test(value)) throw failure;
    return clean(value);
  };
  // Pi concatenates all deltas of one output item, so a split token must end in the newest delta.
  // Each item keeps only the last token.length - 1 characters already forwarded; nothing is buffered.
  const keep = (value: string) => value.slice(Math.max(0, value.length - token.length + 1));
  type Entry = { type: "message" | "function_call"; id: string; callId?: string; name?: string; tail: string };
  // Forwarded items by output_index. Every added item must be done, with the same identity, before completion.
  const open = new Map<number, Entry>();
  const at = (event: Record<string, unknown>) => {
    const index = event.output_index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) throw failure;
    return index;
  };
  const streamed = (event: Record<string, unknown>, type: Entry["type"]) => {
    const index = at(event);
    const entry = open.get(index);
    if (entry?.type !== type) throw failure;
    return { index, entry };
  };
  const append = (entry: Entry, delta: unknown) => {
    const value = text(delta);
    entry.tail = keep(clean(entry.tail + value));
    return value;
  };
  // `previous` is the added item when this is its done event.
  const outputItem = (item: Record<string, unknown>, previous: Entry | undefined) => {
    const added = previous === undefined;
    if (!added && item.status !== "completed") throw failure;
    const status = added ? "in_progress" : "completed";
    const same = (value: string, expected: string | undefined) => {
      if (!added && value !== expected) throw failure;
      return value;
    };
    if (item.type === "function_call") {
      const args = added && item.arguments === undefined ? "" : text(item.arguments);
      const entry: Entry = { type: item.type, id: same(id(item.id), previous?.id), callId: same(id(item.call_id), previous?.callId),
        name: same(id(item.name, TOOL_NAME), previous?.name), tail: keep(args) };
      const forwarded = { type: item.type, id: entry.id, call_id: entry.callId, name: entry.name, arguments: args, status };
      return { entry, forwarded };
    }
    if (item.role !== "assistant") throw failure;
    const parts = added ? [] : item.content;
    if (!Array.isArray(parts)) throw failure;
    let joined = "";
    const content = parts.map((value: unknown) => {
      const part = object(value);
      if (part.type === "output_text") {
        joined += text(part.text);
        return { type: part.type, text: part.text, annotations: [] };
      }
      if (part.type === "refusal") {
        joined += text(part.refusal);
        return { type: part.type, refusal: part.refusal };
      }
      throw failure;
    });
    clean(joined);
    const entry: Entry = { type: "message", id: same(id(item.id), previous?.id), tail: "" };
    const phase = PHASES.includes(item.phase) ? { phase: item.phase } : {};
    return { entry, forwarded: { type: item.type, id: entry.id, role: item.role, status, content, ...phase } };
  };
  const send = (event: Record<string, unknown>) => {
    if (signal.aborted) throw new ModelError("ChatGPT response cancelled.");
    emit(event);
  };
  // The caller validated `effort` against the catalog; only the effort itself is forwarded.
  const body = JSON.stringify({ model, input, store: false, stream: true, ...(effort && { reasoning: { effort } }) });
  const exchange = { label: "response", timeoutMs: TURN_TIMEOUT_MS, maxBytes: TURN_MAX_BYTES, body };
  for await (const { event, requestId } of readPlanEvents(token, scoped, exchange, failure)) {
    const failed = failedEvent(event, requestId, "response");
    if (failed) throw failed;
    switch (event.type) {
      case "response.output_item.added": case "response.output_item.done": {
        const index = at(event);
        const item = object(event.item);
        // Reasoning, hosted tools and other items stay with the provider.
        if (item.type !== "message" && item.type !== "function_call") break;
        const added = event.type === "response.output_item.added";
        const previous = open.get(index);
        if (added ? previous !== undefined : previous?.type !== item.type) throw failure;
        const { entry, forwarded } = outputItem(item, previous);
        if (added) open.set(index, entry);
        else open.delete(index);
        send({ type: event.type, output_index: index, item: forwarded });
        break;
      }
      case "response.output_text.delta": case "response.refusal.delta": {
        const { index, entry } = streamed(event, "message");
        send({ type: event.type, output_index: index, delta: append(entry, event.delta) });
        break;
      }
      case "response.function_call_arguments.delta": {
        const { index, entry } = streamed(event, "function_call");
        send({ type: event.type, output_index: index, delta: append(entry, event.delta) });
        break;
      }
      case "response.function_call_arguments.done": {
        const { index, entry } = streamed(event, "function_call");
        const args = text(event.arguments);
        entry.tail = keep(args);
        send({ type: event.type, output_index: index, arguments: args });
        break;
      }
      case "response.completed": {
        const response = object(event.response);
        if (response.status !== "completed" || open.size) throw failure;
        send({ type: event.type, response: { status: response.status, ...usage(response.usage) } });
        return;
      }
    }
  }
  throw failure;
}
