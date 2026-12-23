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
const LOCAL_TOOLS = new Set(["read", "write", "edit", "bash"]);
const ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const encoder = new TextEncoder();
const log = createLogger("auth");

type TrialOptions = Omit<RestrictedPlanBinding, "modelSocket"> & {
  signal: AbortSignal;
  expectedLogin?: string;
  host: RestrictedPlanHost;
};

export type RestrictedPlanHost = Pick<HostOptions, "secrets" | "directory"> & {
  request: NonNullable<HostOptions["request"]>;
};

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function only(value: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key));
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

const ENCRYPTED_REASONING = "reasoning.encrypted_content";
const SUMMARIES = ["auto", "concise", "detailed"];

/**
 * Pi's text-only Responses dialect. Never forward the HTTP envelope or provider options. The one setting
 * kept is `reasoning.effort`, only for a level the catalog lists for this model. Pi's `include` and
 * summary request reasoning output this bridge never returns, so they are accepted and dropped.
 */
function inputForPlan(body: unknown, model: string, levels: readonly string[]) {
  if (!object(body) || !only(body, "model", "input", "stream", "store", "reasoning", "include") || body.model !== model
    || body.stream !== true || body.store !== false || !Array.isArray(body.input)
    || !body.input.length) return;
  const { reasoning, include } = body;
  if (include !== undefined && !(Array.isArray(include) && include.length === 1 && include[0] === ENCRYPTED_REASONING)) return;
  if (reasoning !== undefined && !(object(reasoning) && only(reasoning, "effort", "summary")
    && typeof reasoning.effort === "string" && levels.includes(reasoning.effort)
    && (reasoning.summary === undefined || SUMMARIES.includes(reasoning.summary as string)))) return;
  const effort = object(reasoning) ? reasoning.effort as string : undefined;
  const input: unknown[] = [];
  const tools = new Set<string>();
  const pending = new Set<string>();
  let user = false;
  for (const item of body.input) {
    if (!object(item)) return;
    if (item.type === "additional_tools") {
      if (input.length || !only(item, "type", "role", "tools") || item.role !== "developer" || !Array.isArray(item.tools)
        || !item.tools.length || item.tools.length > LOCAL_TOOLS.size) return;
      for (const tool of item.tools) {
        if (!object(tool) || !only(tool, "type", "name", "description", "parameters") || tool.type !== "function"
          || typeof tool.name !== "string" || !LOCAL_TOOLS.has(tool.name) || tools.has(tool.name)
          || typeof tool.description !== "string" || !object(tool.parameters) || tool.parameters.type !== "object") return;
        tools.add(tool.name);
      }
    } else if (item.type === "function_call") {
      if (!user || !only(item, "type", "name", "id", "call_id", "arguments", "status") || item.status !== "completed"
        || !identifier(item.id) || !identifier(item.call_id) || pending.has(item.call_id) || typeof item.arguments !== "string"
        || typeof item.name !== "string" || !tools.has(item.name)) return;
      pending.add(item.call_id);
    } else if (item.type === "function_call_output") {
      if (!only(item, "type", "call_id", "output") || !identifier(item.call_id) || !pending.delete(item.call_id)
        || typeof item.output !== "string") return;
    } else if (item.type === "message" && item.role === "assistant") {
      if (!user || !only(item, "type", "role", "id", "status", "content", "phase") || item.status !== "completed" || !identifier(item.id)
        || (item.phase !== undefined && item.phase !== "commentary" && item.phase !== "final_answer")
        || !Array.isArray(item.content) || !item.content.every(part => object(part) && only(part, "type", "text", "annotations")
          && part.type === "output_text" && typeof part.text === "string" && Array.isArray(part.annotations) && !part.annotations.length)) return;
    } else if (item.role === "user" && only(item, "role", "content")) {
      if (!Array.isArray(item.content) || !item.content.length || !item.content.every(part => object(part)
        && only(part, "type", "text") && part.type === "input_text" && typeof part.text === "string")) return;
      user = true;
    } else if ((item.role === "system" || item.role === "developer") && only(item, "role", "content")
      && typeof item.content === "string" && input.length === Number(tools.size > 0)) {
      // Pi 1.10 emits a leading system instruction even with developer-role support enabled.
      input.push({ role: "developer", content: item.content });
      continue;
    } else return;
    input.push(item);
  }
  return user && !pending.size ? { input, tools, effort } : undefined;
}

/** A model can think for minutes without a forwardable event; an SSE comment keeps the stream inside Bun's idle limit. */
const KEEPALIVE_MS = 5_000;
const KEEPALIVE = new TextEncoder().encode(": keepalive\n\n");

const denied = (status: number) => Response.json({ error: { message: "Restricted inference unavailable." } }, { status });
/** Messages Pi shows for a local refusal: what happened and what to do. Never provider or host details. */
const REFUSAL = {
  ended: "ChatGPT model access for this session is not active or has ended. Start a new session from the project picker; this conversation does not carry over.",
  busy: "Another model request from this session is still running. Wait for it, or press Escape to cancel it.",
  format: "This request is not supported by the restricted bridge: only text and Pi's read, write, edit and bash tools are.",
  route: "Only POST /v1/responses with JSON is supported by the restricted bridge.",
} as const;

/** One short-lived launch. Only the trusted host supplies the provider and login binding. */
export async function openRestrictedPlanTrial({ projectDir, model, profile, signal, host, expectedLogin: approvedLogin, limits = {} }: TrialOptions) {
  const { request, directory, secrets } = host;
  if (!PROFILE_NAME.test(profile) || !MODEL_SLUG.test(model) || typeof request !== "function" || signal.aborted) {
    throw new RestrictedPiError("Invalid restricted model trial.");
  }
  const account = { request, directory, secrets, async open() { throw new RestrictedPiError("Interactive sign-in is unavailable."); } };
  const expectedLogin = await withPlanAccess(profile, { ...account, signal, expectedLogin: approvedLogin }, async (_, login) => login);
  signal.throwIfAborted();
  const root = mkdtempSync("/tmp/wp-plan-socket-");
  const modelSocket = `${root}/inference.sock`;
  const lifetime = new AbortController();
  let claimed = false;
  let active: { id: string; live: () => Promise<boolean> } | undefined;
  let busy = false;
  /** Dispatch times inside the rolling window. Model access otherwise lasts as long as the session. */
  let dispatched: number[] = [];
  /** Until then, turns skip the model catalog check; only a successful turn extends it. */
  let catalogValidUntil = 0;

  const refusalLog = new Map<string, { at: number; suppressed: number }>();
  /**
   * A local refusal: a specific message for Pi. The host log gets only the reason code, at most once per
   * reason per minute with the count suppressed meanwhile, so the workload cannot flood it.
   */
  function refuse(status: number, reason: keyof typeof REFUSAL | "rate" | "history", message: string = REFUSAL[reason as keyof typeof REFUSAL]) {
    const now = Date.now();
    const last = refusalLog.get(reason);
    if (last && now - last.at < REFUSAL_LOG_MS) last.suppressed++;
    else {
      log.info("restricted inference refused", { reason, ...(last?.suppressed && { suppressed: last.suppressed }) });
      refusalLog.set(reason, { at: now, suppressed: 0 });
    }
    return Response.json({ error: { message } }, { status });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (!active || lifetime.signal.aborted) return refuse(403, "ended");
    if (req.method !== "POST" || url.pathname !== "/v1/responses" || url.search
      || req.headers.get("content-type")?.split(";")[0] !== "application/json") return refuse(403, "route");
    if (busy) return refuse(409, "busy");
    const now = Date.now();
    dispatched = dispatched.filter(at => at > now - WINDOW_MS);
    if (dispatched.length >= PLAN_MAX_REQUESTS) {
      const minutes = Math.max(1, Math.ceil((dispatched[0] + WINDOW_MS - now) / 60_000));
      return refuse(429, "rate", `${PLAN_MAX_REQUESTS} model requests in ${PLAN_MINUTES} minutes. Try again in about ${minutes} minutes. This is Wolfpack's guard, not your ChatGPT plan limit.`);
    }
    busy = true;
    let streaming = false;
    try {
      const bytes = await req.arrayBuffer();
      // Pi treats any 413 as a context overflow and compacts before retrying.
      if (bytes.byteLength > MAX_REQUEST_BYTES) return refuse(413, "history", HISTORY_FULL);
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (object(parsed) && Array.isArray(parsed.input) && parsed.input.length > MAX_INPUT_ITEMS) return refuse(413, "history", HISTORY_FULL);
      const turn = inputForPlan(parsed, model, limits.reasoningLevels ?? []);
      if (!turn) return refuse(400, "format");
      if (!await active.live().catch(() => false) || lifetime.signal.aborted) {
        // Revoke now, but let this refusal reach Pi before the socket closes.
        close(true);
        return refuse(403, "ended");
      }
      const cancel = new AbortController();
      const turnSignal = AbortSignal.any([lifetime.signal, req.signal, cancel.signal]);
      if (turnSignal.aborted) return refuse(403, "ended");
      dispatched.push(Date.now());
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Every tick, even after recent events: skipping one leaves a gap near Bun's idle limit.
          keepalive = setInterval(() => controller.enqueue(KEEPALIVE), KEEPALIVE_MS);
          const emit = (event: Record<string, unknown>) => {
            if (object(event.item) && event.item.type === "function_call"
              && (typeof event.item.name !== "string" || !turn.tools.has(event.item.name))) throw Error("Undeclared tool");
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          };
          const options = { ...account, expectedLogin, signal: turnSignal };
          // The signal also ends the turn when this profile signs out.
          const catalogChecked = Date.now() < catalogValidUntil;
          let useSignal: AbortSignal | undefined;
          void withPlanAccess(profile, options, (token, _, signal) => {
            useSignal = signal;
            return runPlanResponse(token, model, turn.input, { ...options, signal, catalogChecked }, emit, turn.effort);
          })
            // Only a real check restarts the window, so busy use still rechecks every 10 minutes.
            .then(() => { if (!catalogChecked) catalogValidUntil = Date.now() + CATALOG_RECHECK_MS; })
            .catch((error: unknown) => {
              // Never give the workload provider, credential-store or broker diagnostics. The host log
              // keeps only curated messages (status, stage, request IDs), never provider bodies or tokens.
              if (cancel.signal.aborted) return;
              if (error instanceof AccessEndedError || useSignal?.reason instanceof AccessEndedError) {
                // Signed out, plan disabled or login replaced: this trial can never work again. Retire it,
                // so Settings stops reporting access and a new launch is not blocked.
                log.warn("restricted inference failed", { model, reason: "access ended" });
                emit({ type: "error", code: "restricted_access_ended", message: REFUSAL.ended });
                close(true);
                return;
              }
              const curated = error instanceof ModelError || error instanceof AccountError || error instanceof AuthorizationError;
              log.warn("restricted inference failed", { model, reason: curated ? error.message : "unclassified" });
              emit({ type: "error", code: "restricted_inference_failed", message: "Restricted inference failed." });
            }).finally(() => {
              clearInterval(keepalive);
              busy = false;
              if (!cancel.signal.aborted) controller.close();
            });
        },
        cancel() { clearInterval(keepalive); cancel.abort(); },
      });
      streaming = true;
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    } catch {
      return refuse(400, "format");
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
    rmSync(root, { recursive: true, force: true });
  }
  return {
    claim(): RestrictedPlanBinding {
      if (claimed || lifetime.signal.aborted) throw new RestrictedPiError("Model trial already claimed or closed.");
      claimed = true;
      return { projectDir, modelSocket, profile, model, limits };
    },
    activate(id: string, live: () => Promise<boolean>) {
      if (!claimed || active || !id || lifetime.signal.aborted) throw new RestrictedPiError("Model trial unavailable.");
      active = { id, live };
    },
    get sessionId() { return active?.id; },
    model,
    profile,
    get closed() { return lifetime.signal.aborted; },
    close,
  };
}

export type RestrictedPlanTrial = Awaited<ReturnType<typeof openRestrictedPlanTrial>>;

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
