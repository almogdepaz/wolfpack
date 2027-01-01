import type { IncomingMessage, ServerResponse } from "node:http";
import { ContinuationError } from "../continuation/domain.js";
import { CONTINUATION_MUTATION_FIELDS, type ContinuationGateway } from "../continuation/gateway.js";
import { json, parseBody } from "./http.js";
import { createLogger, errMsg } from "../log.js";
import { projectContinuationOwner } from "../continuation/projection.js";

const log = createLogger("continuation");

/** Restricted sessions take no part in continuations, so they get no summary, not even an empty one. */
export async function projectSessionContinuations(context: { readonly continuationGateway: ContinuationGateway }, sessions: readonly { readonly wolfpackSessionId: string; readonly restricted?: true }[]) {
  const owners = sessions.filter(session => !session.restricted).map(session => session.wolfpackSessionId);
  try { return await context.continuationGateway.projectOwners(owners); }
  catch (error) {
    log.warn("session continuation projection unavailable", { error: errMsg(error) });
    return new Map(owners.map(owner => [owner, projectContinuationOwner([], owner, true)]));
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
export function createContinuationRoutes(context: { readonly continuationGateway: ContinuationGateway }): Record<string, Handler> {
  const routes: Record<string, Handler> = {};
  const failure = async (res: ServerResponse, error: unknown, id?: string) => {
    let record: unknown;
    if (error instanceof ContinuationError && error.status === 409 && id) {
      try { record = (await context.continuationGateway.get(id)).record; }
      catch (readError) { if (readError instanceof ContinuationError && readError.status === 503) error = readError; }
    }
    const classified = error instanceof ContinuationError ? error : new ContinuationError(500, "CONTINUATION_INTERNAL", "continuation request failed");
    json(res, { ok: false, error: { code: classified.code, message: classified.message, retryable: classified.status === 503 }, ...(record !== undefined ? { record } : {}) }, classified.status);
  };
  for (const verb of Object.keys(CONTINUATION_MUTATION_FIELDS)) {
    routes[`POST /api/continuations/v1/${verb}`] = async (req, res) => {
      let id: string | undefined;
      try {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw new ContinuationError(400, "CONTINUATION_INVALID", "continuation routes require application/json");
        const invalidResponse = { envelope: { ok: false, error: { code: "CONTINUATION_INVALID", message: "invalid continuation JSON", retryable: false } }, status: 400 };
        const body = await parseBody(req, res, { maxBytes: 64 * 1024, respondOnTooLarge: true, invalidResponse,
          tooLargeResponse: { envelope: { ok: false, error: { code: "CONTINUATION_LIMIT", message: "request exceeds 64 KiB", retryable: false } }, status: 413 } });
        if (body === undefined) return;
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new ContinuationError(400, "CONTINUATION_INVALID", "expected object");
        const request = body as Record<string, unknown>;
        id = typeof request.id === "string" ? request.id : undefined;
        json(res, { ok: true, ...await context.continuationGateway.execute(verb, request) });
      } catch (error) { await failure(res, error, id); }
    };
  }
  routes["GET /api/continuations/v1/artifact"] = async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    try {
      const bytes = await context.continuationGateway.readReport(new URL(req.url!, "http://localhost").searchParams);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(bytes);
    } catch (error) {
      // Do not leak paths, store diagnostics, or a replacement record.
      const status = error instanceof ContinuationError ? error.status : 404;
      await failure(res, new ContinuationError(status, "CONTINUATION_REPORT_UNAVAILABLE", "report unavailable"));
    }
  };
  routes["GET /api/continuations/v1/get"] = async (req, res) => {
    try {
      const id = new URL(req.url!, "http://localhost").searchParams.get("id");
      if (!id) throw new ContinuationError(400, "CONTINUATION_INVALID", "record id required");
      json(res, { ok: true, ...await context.continuationGateway.get(id) });
    } catch (error) { await failure(res, error); }
  };
  routes["GET /api/continuations/v1/list"] = async (req, res) => {
    try { json(res, { ok: true, ...await context.continuationGateway.list(new URL(req.url!, "http://localhost").searchParams.get("owner") ?? undefined) }); }
    catch (error) { await failure(res, error); }
  };
  return routes;
}
