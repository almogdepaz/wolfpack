import { IsolatedCopyError } from "./copy-package.js";
import { mkdtempSync, rmSync } from "node:fs";
import { consumePlanApproval } from "../chatgpt/approval";
import { AccessEndedError, AccountError, PROFILE_NAME, withPlanAccess, type HostOptions } from "../chatgpt/host";
import { PLAN_MAX_REQUESTS, PLAN_MINUTES } from "../session-create-contract";
import { MODEL_SLUG, ModelError, runPlanResponse } from "../chatgpt/models";
import { AuthorizationError } from "../chatgpt/authorization";
import { createLogger } from "../log";
import { RestrictedPiError, type RestrictedPlanBinding } from "./restricted-pi";

// Far beyond a 272k-token context window, so Pi's own compaction normally comes first. They only
// bound host parsing and memory. Bun refuses bodies past twice the byte limit without a message.
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_ITEMS = 16_384;
/** Refusals are workload-triggered and unmetered; log each reason at most this often. */
const REFUSAL_LOG_MS = 60_000;
const HISTORY_FULL = `History exceeds the restricted bridge limit (${MAX_REQUEST_BYTES / 1024 / 1024} MiB or ${MAX_INPUT_ITEMS} items). Run /compact, or /new to start over.`;
const WINDOW_MS = PLAN_MINUTES * 60_000;
/** A catalog check before every turn doubled requests; a removed model also fails at the provider. */
const CATALOG_RECHECK_MS = 10 * 60_000;
export const LOCAL_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "bash"]);
const ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const encoder = new TextEncoder();
const log = createLogger("auth");

type TrialOptions = Omit<RestrictedPlanBinding, "modelSocket" | "api"> & {
  signal: AbortSignal;
  expectedLogin?: string;
  host: RestrictedPlanHost;
};

const MAX_ASK_BYTES = 8 * 1024;
export interface TrialEvents {
  /** Pi answered without calling a tool; how long since its owner's message. */
  readonly onWaiting?: (turnMs: number) => void;
  /** A message from the sandbox's `ask-owner`. Throws `IsolatedCopyError` with a message for Pi. */
  readonly onAsk?: (body: Record<string, unknown>) => object;
}

export type RestrictedPlanHost = Pick<HostOptions, "secrets" | "directory"> & {
  request: NonNullable<HostOptions["request"]>;
};

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

const ENCRYPTED_REASONING = "reasoning.encrypted_content";
const SUMMARIES = ["auto", "concise", "detailed"];

/** Why a request is outside Pi's dialect. Names positions and field names, never values. */
class UnsupportedRequest extends Error {}

export function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new UnsupportedRequest(reason);
}

/** An object with only these fields. A new Pi version most likely fails here, so the field is named. */
function fields(value: unknown, at: string, ...allowed: string[]): Record<string, unknown> {
  need(object(value), `${at} is not an object`);
  const unknown = Object.keys(value).find(key => !allowed.includes(key));
  need(unknown === undefined, `${at} has unknown field "${unknown?.replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 40)}"`);
  return value;
}

/**
 * Pi's text-only Responses dialect. Never forward the HTTP envelope or provider options. The one setting
 * kept is `reasoning.effort`, only for a level the catalog lists for this model. Pi's `include` and
 * summary request reasoning output this bridge never returns, so they are accepted and dropped.
 */
function inputForPlan(raw: unknown, model: string, levels: readonly string[]) {
  const body = fields(raw, "request", "model", "input", "stream", "store", "reasoning", "include");
  need(body.model === model, "request.model is not the approved model");
  need(body.stream === true, "request.stream must be true");
  need(body.store === false, "request.store must be false");
  need(Array.isArray(body.input) && body.input.length, "request.input is not a non-empty list");
  const { include } = body;
  need(include === undefined || (Array.isArray(include) && include.length === 1 && include[0] === ENCRYPTED_REASONING),
    `request.include is not exactly ${ENCRYPTED_REASONING}`);
  const effort = body.reasoning === undefined ? undefined : reasoningEffort(body.reasoning, levels);

  const input: unknown[] = [];
  const tools = new Set<string>();
  const pending = new Set<string>();
  let user = false;
  for (const [index, item] of body.input.entries()) {
    const at = `input[${index}]`;
    need(object(item), `${at} is not an object`);
    if (item.type === "additional_tools") {
      need(!input.length, `${at}: tools must come first`);
      declaredTools(item, at, tools);
    } else if (item.type === "function_call") {
      need(user, `${at}: a tool call before any user message`);
      pending.add(toolCall(item, at, tools, pending));
    } else if (item.type === "function_call_output") {
      fields(item, at, "type", "call_id", "output");
      need(typeof item.output === "string", `${at}.output is not text`);
      need(identifier(item.call_id) && pending.delete(item.call_id), `${at}.call_id matches no open tool call`);
    } else if (item.type === "message" && item.role === "assistant") {
      need(user, `${at}: an assistant message before any user message`);
      assistantMessage(item, at);
    } else if (item.type === undefined && item.role === "user") {
      userMessage(item, at);
      user = true;
    } else if (item.type === undefined && (item.role === "system" || item.role === "developer")) {
      // Pi 1.10 emits a leading system instruction even with developer-role support enabled.
      fields(item, at, "role", "content");
      need(typeof item.content === "string", `${at}.content is not text`);
      need(input.length === Number(tools.size > 0), `${at}: instructions may only follow the tools at the start`);
      input.push({ role: "developer", content: item.content });
      continue;
    } else need(false, `${at} has an unsupported type or role`);
    input.push(item);
  }
  need(user, "there is no user message");
  need(!pending.size, "a tool call has no result");
  const last = body.input.at(-1);
  return { input, tools, effort, fromOwner: object(last) && last.role === "user" };
}

function reasoningEffort(value: unknown, levels: readonly string[]): string {
  const { effort, summary } = fields(value, "request.reasoning", "effort", "summary");
  need(typeof effort === "string" && levels.includes(effort), "request.reasoning.effort is not listed for this model");
  need(summary === undefined || SUMMARIES.includes(summary as string), "request.reasoning.summary is not supported");
  return effort;
}

function declaredTools(item: Record<string, unknown>, at: string, tools: Set<string>): void {
  fields(item, at, "type", "role", "tools");
  need(item.role === "developer", `${at}.role is not developer`);
  need(Array.isArray(item.tools) && item.tools.length && item.tools.length <= LOCAL_TOOLS.size, `${at}.tools is not a list of 1-${LOCAL_TOOLS.size} tools`);
  for (const [index, raw] of item.tools.entries()) {
    const where = `${at}.tools[${index}]`;
    const tool = fields(raw, where, "type", "name", "description", "parameters");
    need(tool.type === "function", `${where}.type is not function`);
    need(typeof tool.name === "string" && LOCAL_TOOLS.has(tool.name), `${where}.name is not one of ${[...LOCAL_TOOLS].join(", ")}`);
    need(!tools.has(tool.name), `${where}.name is declared twice`);
    need(typeof tool.description === "string", `${where}.description is not text`);
    need(object(tool.parameters) && tool.parameters.type === "object", `${where}.parameters is not an object schema`);
    tools.add(tool.name);
  }
}

/** Returns the call ID, which must get exactly one result. */
function toolCall(item: Record<string, unknown>, at: string, tools: ReadonlySet<string>, pending: ReadonlySet<string>): string {
  fields(item, at, "type", "name", "id", "call_id", "arguments", "status");
  need(item.status === "completed", `${at}.status is not completed`);
  need(identifier(item.id), `${at}.id is not an identifier`);
  need(identifier(item.call_id), `${at}.call_id is not an identifier`);
  need(!pending.has(item.call_id), `${at}.call_id is already open`);
  need(typeof item.arguments === "string", `${at}.arguments is not text`);
  need(typeof item.name === "string" && tools.has(item.name), `${at}.name is not a declared tool`);
  return item.call_id;
}

function assistantMessage(item: Record<string, unknown>, at: string): void {
  fields(item, at, "type", "role", "id", "status", "content", "phase");
  need(item.status === "completed", `${at}.status is not completed`);
  need(identifier(item.id), `${at}.id is not an identifier`);
  need(item.phase === undefined || item.phase === "commentary" || item.phase === "final_answer", `${at}.phase is not supported`);
  need(Array.isArray(item.content), `${at}.content is not a list`);
  for (const [index, raw] of item.content.entries()) {
    const where = `${at}.content[${index}]`;
    const part = fields(raw, where, "type", "text", "annotations");
    need(part.type === "output_text" && typeof part.text === "string", `${where} is not output text`);
    need(Array.isArray(part.annotations) && !part.annotations.length, `${where}.annotations is not empty`);
  }
}

function userMessage(item: Record<string, unknown>, at: string): void {
  fields(item, at, "role", "content");
  need(Array.isArray(item.content) && item.content.length, `${at}.content is not a non-empty list`);
  for (const [index, raw] of item.content.entries()) {
    const where = `${at}.content[${index}]`;
    need(object(raw) && raw.type === "input_text", `${where} is not input text`);
    fields(raw, where, "type", "text");
    need(typeof raw.text === "string", `${where}.text is not text`);
  }
}

/** A model can think for minutes without a forwardable event; an SSE comment keeps the stream inside Bun's idle limit. */
const KEEPALIVE_MS = 5_000;
const KEEPALIVE = new TextEncoder().encode(": keepalive\n\n");

const denied = (status: number) => Response.json({ error: { message: "Restricted inference unavailable." } }, { status });
/** Messages Pi shows for a local refusal: what happened and what to do. Never provider or host details. */
const REFUSAL = {
  ended: "Model access for this session is not active or has ended. Start Pi again; this conversation does not carry over.",
  busy: "Another model request from this session is still running. Wait for it, or press Escape to cancel it.",
  format: "This request is not supported by the restricted bridge: only text and Pi's read, write, edit and bash tools are.",
  route: "Only the model endpoint, by POST with JSON, is supported by the restricted bridge.",
} as const;

/** One checked model request, in the terms the bridge needs. */
export interface ModelTurn {
  readonly tools: ReadonlySet<string>;
  /** The newest entry is a message of the owner, not a tool result. */
  readonly fromOwner: boolean;
}
/** How the sandbox's Pi and one kind of model service speak. Everything else about a session's model access is shared. */
export interface ModelDialect<Turn extends ModelTurn> {
  readonly path: string;
  /** Rebuilds the request from known fields; throws through `need`. */
  parse(raw: Record<string, unknown>): Turn;
  /** Entries of the history in a raw request, to refuse a huge one before parsing. */
  history(raw: Record<string, unknown>): unknown;
  run(turn: Turn, signal: AbortSignal, emit: (event: Record<string, unknown>) => void): Promise<void>;
  /** What an event for Pi means: the name of a called tool, or that the answer is complete. */
  calledTool(event: Record<string, unknown>): unknown;
  completed(event: Record<string, unknown>): boolean;
  /** Tells Pi why a turn failed; `ended` when this session can never use its model again. */
  failure(error: unknown): { log: string; message: string; ended?: boolean };
  failed(message: string, ended: boolean): Record<string, unknown>;
  dispose?(): void;
}

/** One short-lived launch. Only the trusted host supplies the provider and login binding. */
export async function openRestrictedPlanTrial({ projectDir, model, profile, signal, host, expectedLogin: approvedLogin, limits = {} }: TrialOptions) {
  const { request, directory, secrets } = host;
  if (!PROFILE_NAME.test(profile) || !MODEL_SLUG.test(model) || typeof request !== "function" || signal.aborted) {
    throw new RestrictedPiError("Invalid restricted model trial.");
  }
  const account = { request, directory, secrets, async open() { throw new RestrictedPiError("Interactive sign-in is unavailable."); } };
  const expectedLogin = await withPlanAccess(profile, { ...account, signal, expectedLogin: approvedLogin }, async (_, login) => login);
  /** Until then, turns skip the model catalog check; only a successful turn extends it. */
  let catalogValidUntil = 0;
  const dialect: ModelDialect<ReturnType<typeof inputForPlan>> = {
    path: "/v1/responses",
    history: raw => raw.input,
    parse: raw => inputForPlan(raw, model, limits.reasoningLevels ?? []),
    async run(turn, turnSignal, emit) {
      const options = { ...account, expectedLogin, signal: turnSignal };
      const catalogChecked = Date.now() < catalogValidUntil;
      let useSignal: AbortSignal | undefined;
      try {
        // The signal also ends the turn when this profile signs out.
        await withPlanAccess(profile, options, (token, _, use) => {
          useSignal = use;
          return runPlanResponse(token, model, turn.input, { ...options, signal: use, catalogChecked }, emit, turn.effort);
        });
      } catch (error) {
        throw useSignal?.reason instanceof AccessEndedError ? useSignal.reason : error;
      }
      // Only a real check restarts the window, so busy use still rechecks every 10 minutes.
      if (!catalogChecked) catalogValidUntil = Date.now() + CATALOG_RECHECK_MS;
    },
    calledTool: event => object(event.item) && event.item.type === "function_call" ? event.item.name : undefined,
    completed: event => event.type === "response.completed",
    failure(error) {
      // Signed out, plan disabled or login replaced: this trial can never work again. Retire it,
      // so Settings stops reporting access and a new launch is not blocked.
      if (error instanceof AccessEndedError) return { log: "access ended", message: REFUSAL.ended, ended: true };
      const curated = error instanceof ModelError || error instanceof AccountError || error instanceof AuthorizationError;
      return { log: curated ? error.message : "unclassified", message: "Restricted inference failed." };
    },
    failed: (message, ended) => ({ type: "error", code: ended ? "restricted_access_ended" : "restricted_inference_failed", message }),
  };
  return openModelTrial({ projectDir, model, profile, limits, signal, api: "openai-responses" }, dialect);
}

/** The private socket of one session: who may use it, how often, and for how long. */
export function openModelTrial<Turn extends ModelTurn>(
  { projectDir, model, profile, limits, signal, api }: Omit<RestrictedPlanBinding, "modelSocket"> & { signal: AbortSignal }, dialect: ModelDialect<Turn>,
) {
  signal.throwIfAborted();
  const root = mkdtempSync("/tmp/wp-plan-socket-");
  const modelSocket = `${root}/inference.sock`;
  const lifetime = new AbortController();
  let claimed = false;
  let active: { id: string; live: () => Promise<boolean> } & TrialEvents | undefined;
  let working = false;
  let turnStarted = 0;
  let busy = false;
  /** Dispatch times inside the rolling window. Model access otherwise lasts as long as the session. */
  let dispatched: number[] = [];

  const refusalLog = new Map<string, { at: number; suppressed: number }>();
  /**
   * A local refusal: a specific message for Pi. The host log gets the reason code, and for "format" which check
   * failed (positions and sanitized field names, never values), at most once per reason per minute with the
   * count suppressed meanwhile, so the workload cannot flood it.
   */
  function refuse(status: number, reason: keyof typeof REFUSAL | "rate" | "history", message: string = REFUSAL[reason as keyof typeof REFUSAL], detail?: string) {
    const now = Date.now();
    const last = refusalLog.get(reason);
    if (last && now - last.at < REFUSAL_LOG_MS) last.suppressed++;
    else {
      log.info("restricted inference refused", { reason, ...(detail && { detail }), ...(last?.suppressed && { suppressed: last.suppressed }) });
      refusalLog.set(reason, { at: now, suppressed: 0 });
    }
    return Response.json({ error: { message } }, { status });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (!active || lifetime.signal.aborted) return refuse(403, "ended");
    if (active.onAsk && req.method === "POST" && url.pathname === "/v1/asks") {
      const bytes = await req.arrayBuffer();
      if (bytes.byteLength > MAX_ASK_BYTES || !await active.live().catch(() => false)) return denied(403);
      try {
        const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
        return Response.json(active.onAsk(object(body) ? body : {}));
      } catch (error) {
        return Response.json({ error: { message: error instanceof IsolatedCopyError ? error.message : "Invalid request." } }, { status: 400 });
      }
    }
    if (req.method !== "POST" || url.pathname !== dialect.path || url.search
      || req.headers.get("content-type")?.split(";")[0] !== "application/json") return refuse(403, "route");
    if (busy) return refuse(409, "busy");
    const now = Date.now();
    dispatched = dispatched.filter(at => at > now - WINDOW_MS);
    if (dispatched.length >= PLAN_MAX_REQUESTS) {
      const minutes = Math.max(1, Math.ceil((dispatched[0] + WINDOW_MS - now) / 60_000));
      return refuse(429, "rate", `${PLAN_MAX_REQUESTS} model requests in ${PLAN_MINUTES} minutes. Try again in about ${minutes} minutes. This is Wolfpack's guard, not a limit of your account.`);
    }
    busy = true;
    let streaming = false;
    try {
      const bytes = await req.arrayBuffer();
      // Pi treats any 413 as a context overflow and compacts before retrying.
      if (bytes.byteLength > MAX_REQUEST_BYTES) return refuse(413, "history", HISTORY_FULL);
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      need(object(parsed), "request is not an object");
      const history = dialect.history(parsed);
      if (Array.isArray(history) && history.length > MAX_INPUT_ITEMS) return refuse(413, "history", HISTORY_FULL);
      const turn = dialect.parse(parsed);
      if (!await active.live().catch(() => false) || lifetime.signal.aborted) {
        // Revoke now, but let this refusal reach Pi before the socket closes.
        close(true);
        return refuse(403, "ended");
      }
      const cancel = new AbortController();
      const turnSignal = AbortSignal.any([lifetime.signal, req.signal, cancel.signal]);
      if (turnSignal.aborted) return refuse(403, "ended");
      dispatched.push(Date.now());
      if (!turnStarted || turn.fromOwner) turnStarted = Date.now();
      working = true;
      let calledTool = false;
      let completed = false;
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Every tick, even after recent events: skipping one leaves a gap near Bun's idle limit.
          keepalive = setInterval(() => controller.enqueue(KEEPALIVE), KEEPALIVE_MS);
          const emit = (event: Record<string, unknown>) => {
            const tool = dialect.calledTool(event);
            if (tool !== undefined) {
              if (typeof tool !== "string" || !turn.tools.has(tool)) throw Error("Undeclared tool");
              calledTool = true;
            }
            if (dialect.completed(event)) completed = true;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          };
          void dialect.run(turn, turnSignal, emit).catch((error: unknown) => {
              // Never give the workload provider, credential-store or broker diagnostics. The host log
              // keeps only curated messages (status, stage, request IDs), never provider bodies or tokens.
              if (cancel.signal.aborted) return;
              const { log: reason, message, ended = false } = dialect.failure(error);
              log.warn("restricted inference failed", { model, reason });
              emit(dialect.failed(message, ended));
              if (ended) close(true);
            }).finally(() => {
              clearInterval(keepalive);
              busy = false;
              // After a tool call Pi runs the tool and asks again; otherwise it waits for its owner.
              if (!completed || !calledTool) working = false;
              if (completed && !calledTool && active) active.onWaiting?.(Date.now() - turnStarted);
              if (!cancel.signal.aborted) controller.close();
            });
        },
        cancel() { clearInterval(keepalive); cancel.abort(); },
      });
      streaming = true;
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    } catch (error) {
      const detail = error instanceof UnsupportedRequest ? error.message : "request is not valid JSON";
      return refuse(400, "format", `${REFUSAL.format} Failed check: ${detail}. If Pi was just updated, this version may not be supported yet.`, detail);
    } finally {
      if (!streaming) busy = false;
    }
  }

  function listen() {
    try {
      // Bun's idle limit (10 s) stays: it also drops clients that stall while sending a body. A quiet
      // turn stays open through KEEPALIVE_MS comments instead. server.timeout() had no effect here.
      return Bun.serve({ unix: modelSocket, maxRequestBodySize: 2 * MAX_REQUEST_BYTES,
        fetch: req => handle(req),
        error: () => denied(500),
      });
    } catch {
      dialect.dispose?.();
      rmSync(root, { recursive: true, force: true });
      throw new RestrictedPiError("Restricted inference socket unavailable.");
    }
  }
  const server = listen();
  const onAbort = () => close();
  signal.addEventListener("abort", onAbort, { once: true });
  /** Ends model access. Graceful lets the response being written finish; the default also cuts it. */
  function close(graceful = false) {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener("abort", onAbort);
    void server.stop(!graceful);
    dialect.dispose?.();
    rmSync(root, { recursive: true, force: true });
  }
  return {
    claim(): RestrictedPlanBinding {
      if (claimed || lifetime.signal.aborted) throw new RestrictedPiError("Model trial already claimed or closed.");
      claimed = true;
      return { projectDir, modelSocket, profile, model, limits, api };
    },
    activate(id: string, live: () => Promise<boolean>, { onWaiting, onAsk }: TrialEvents = {}) {
      if (!claimed || active || !id || lifetime.signal.aborted) throw new RestrictedPiError("Model trial unavailable.");
      active = { id, live, onWaiting, onAsk };
    },
    get sessionId() { return active?.id; },
    /** Whether Pi is in the middle of a turn, including while it runs tools. */
    get working() { return working; },
    model,
    profile,
    get closed() { return lifetime.signal.aborted; },
    close,
  };
}

export type RestrictedPlanTrial = ReturnType<typeof openModelTrial>;

/** Burn the approval before keyring access. Never retry it or substitute the configured socket. */
export async function openApprovedPlan(projectDir: string, id: string, host: RestrictedPlanHost, signal: AbortSignal) {
  try {
    const approval = await consumePlanApproval(host.directory, projectDir, id);
    const { profile, model, expectedLogin, piPackageDir, projectIdentity, packageIdentity, limits } = approval;
    const trial = await openRestrictedPlanTrial({ projectDir, model, profile, expectedLogin, signal, host, limits });
    const binding = { ...trial.claim(), piPackageDir, projectIdentity, packageIdentity };
    return { trial, binding };
  } catch {
    throw new RestrictedPiError("ChatGPT approval unavailable. Check the local login and approve this project again.");
  }
}
