import { mkdtempSync, rmSync } from "node:fs";
import { consumePlanApproval } from "../chatgpt/approval";
import { AccountError, PROFILE_NAME, withPlanAccess, type HostOptions } from "../chatgpt/host";
import { PLAN_MAX_REQUESTS, PLAN_MINUTES } from "../session-create-contract";
import { MODEL_SLUG, ModelError, runPlanResponse } from "../chatgpt/models";
import { AuthorizationError } from "../chatgpt/authorization";
import { createLogger } from "../log";
import { RestrictedPiError, type RestrictedPlanBinding } from "./restricted-pi";

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_INPUT_ITEMS = 128;
const WINDOW_MS = PLAN_MINUTES * 60_000;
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

/** Pi's text-only Responses dialect. Never forward the HTTP envelope or provider options. */
function inputForPlan(body: unknown, model: string) {
  if (!object(body) || !only(body, "model", "input", "stream", "store") || body.model !== model
    || body.stream !== true || body.store !== false || !Array.isArray(body.input)
    || !body.input.length || body.input.length > MAX_INPUT_ITEMS) return;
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
  return user && !pending.size ? { input, tools } : undefined;
}

const denied = (status: number) => Response.json({ error: { message: "Restricted inference unavailable." } }, { status });

/** One short-lived launch. Only the trusted host supplies the provider and login binding. */
export async function openRestrictedPlanTrial({ projectDir, model, profile, signal, host, expectedLogin: approvedLogin }: TrialOptions) {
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

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (!active || lifetime.signal.aborted || req.method !== "POST" || url.pathname !== "/v1/responses"
      || url.search || req.headers.get("content-type")?.split(";")[0] !== "application/json") return denied(403);
    if (busy) return denied(409);
    const now = Date.now();
    dispatched = dispatched.filter(at => at > now - WINDOW_MS);
    if (dispatched.length >= PLAN_MAX_REQUESTS) return denied(429);
    busy = true;
    let streaming = false;
    try {
      const bytes = await req.arrayBuffer();
      if (bytes.byteLength > MAX_REQUEST_BYTES) return denied(413);
      const turn = inputForPlan(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), model);
      if (!turn) return denied(400);
      if (!await active.live().catch(() => false) || lifetime.signal.aborted) {
        close();
        return denied(403);
      }
      const cancel = new AbortController();
      const turnSignal = AbortSignal.any([lifetime.signal, req.signal, cancel.signal]);
      if (turnSignal.aborted) return denied(403);
      dispatched.push(Date.now());
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const emit = (event: Record<string, unknown>) => {
            if (object(event.item) && event.item.type === "function_call"
              && (typeof event.item.name !== "string" || !turn.tools.has(event.item.name))) throw Error("Undeclared tool");
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          };
          const options = { ...account, expectedLogin, signal: turnSignal };
          void withPlanAccess(profile, options, token => runPlanResponse(token, model, turn.input, options, emit))
            .catch((error: unknown) => {
              // Never give the workload provider, credential-store or broker diagnostics. The host log
              // keeps only curated messages (status, stage, request IDs), never provider bodies or tokens.
              if (cancel.signal.aborted) return;
              const curated = error instanceof ModelError || error instanceof AccountError || error instanceof AuthorizationError;
              log.warn("restricted inference failed", { model, reason: curated ? error.message : "unclassified" });
              emit({ type: "error", code: "restricted_inference_failed", message: "Restricted inference failed." });
            }).finally(() => {
              busy = false;
              if (!cancel.signal.aborted) controller.close();
            });
        },
        cancel() { cancel.abort(); },
      });
      streaming = true;
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    } catch {
      return denied(400);
    } finally {
      if (!streaming) busy = false;
    }
  }

  function listen() {
    try {
      return Bun.serve({ unix: modelSocket, maxRequestBodySize: MAX_REQUEST_BYTES,
        fetch(req, server) {
          server.timeout(req, 30);
          return handle(req);
        },
        error: () => denied(500),
      });
    } catch {
      rmSync(root, { recursive: true, force: true });
      throw new RestrictedPiError("Restricted inference socket unavailable.");
    }
  }
  const server = listen();
  signal.addEventListener("abort", close, { once: true });
  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener("abort", close);
    void server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
  return {
    claim(): RestrictedPlanBinding {
      if (claimed || lifetime.signal.aborted) throw new RestrictedPiError("Model trial already claimed or closed.");
      claimed = true;
      return { projectDir, modelSocket, profile, model };
    },
    activate(id: string, live: () => Promise<boolean>) {
      if (!claimed || active || !id || lifetime.signal.aborted) throw new RestrictedPiError("Model trial unavailable.");
      active = { id, live };
    },
    get sessionId() { return active?.id; },
    get closed() { return lifetime.signal.aborted; },
    close,
  };
}

export type RestrictedPlanTrial = Awaited<ReturnType<typeof openRestrictedPlanTrial>>;

/** Burn the approval before keyring access. Never retry it or substitute the configured socket. */
export async function openApprovedPlan(projectDir: string, id: string, host: RestrictedPlanHost, signal: AbortSignal) {
  try {
    const approval = await consumePlanApproval(host.directory, projectDir, id);
    const { profile, model, expectedLogin, piPackageDir, projectIdentity, packageIdentity } = approval;
    const trial = await openRestrictedPlanTrial({ projectDir, model, profile, expectedLogin, signal, host });
    const binding = { ...trial.claim(), piPackageDir, projectIdentity, packageIdentity };
    return { trial, binding };
  } catch {
    throw new RestrictedPiError("ChatGPT approval unavailable. Check the local login and approve this project again.");
  }
}
