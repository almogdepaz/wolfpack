/**
 * HTTP route handlers.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { getMachineDisplayName } from "../machine-display-name.js";
import { openProjectGit } from "./project-git.js";
import { createLogger, errMsg } from "../log.js";
import { clampCols, clampRows } from "../validation.js";

import { assets } from "../public-assets.js";
import pkg from "../../package.json";
import {
  boundedMetrics,
  classifyRequestClient,
  operationalHealth,
  prometheusMetrics,
} from "./operability.js";
import { defaultServerContext, type ServerContext } from "./context.js";

import {
  hasOnlyKeys,
  isAllowedSession,
  json,
  parseObjectBody,
  serveFile,
  enumerateLocalTailnetCandidates,
  getLocalMachineHandshake,
  validateProjectParam,
} from "./http.js";
import type { CascadedChild } from "../session-cascade-contract.js";
import { createTaskRoutes } from "./task-routes.ts";
import { createContinuationRoutes, projectSessionContinuations } from "./continuation-routes.js";
import { createVolatileRelayRoutes } from "./volatile-relay-routes.ts";
import { createProjectSettingsRoutes } from "./project-settings-routes.js";
import { createChatGPTSettings } from "./chatgpt-settings.js";
import { resolveActiveSession, createSessionControlRoutes } from "./session-control-routes.js";
import { createPushNotifyRoutes, createPushSubscriptionRoutes } from "./push-routes.js";
import { createEventRoutes } from "./event-routes.js";
import { createRemoteOpsRoutes } from "./remote-ops-routes.js";
import { createCopyRoutes } from "./copy-routes.js";

const log = createLogger("routes");
const RESIZE_BODY_KEYS = new Set(["session", "cols", "rows"]);
const GIT_STATUS_MAX_OUTPUT = 1024 * 1024;

interface AgentRuntimeAckBody extends Record<string, unknown> {
  sessionId: string;
  transitionSequence: number;
  keep?: boolean;
}

function isAgentRuntimeAckBody(body: Record<string, unknown>): body is AgentRuntimeAckBody {
  const allowedKeys = new Set(["sessionId", "transitionSequence", "keep"]);
  return Object.keys(body).every(key => allowedKeys.has(key))
    && typeof body.sessionId === "string"
    && body.sessionId.length > 0
    && (body.keep === undefined || (typeof body.keep === "boolean"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.sessionId)))
    && typeof body.transitionSequence === "number"
    && Number.isInteger(body.transitionSequence)
    && body.transitionSequence > 0;
}

const VERSION: string = pkg.version;
type Routes = Record<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>;
export function createRoutes(ctx: ServerContext, shutdown?: AbortSignal): Routes {
return {
  "GET /": (req, res) => serveFile(res, "index.html", req),
  "GET /manifest.json": (req, res) => {
    const asset = assets.get("manifest.json");
    if (!asset) { res.writeHead(404); res.end("Not Found"); return; }
    const url = new URL(req.url ?? "/", "http://localhost");
    const customName = url.searchParams.get("name");
    const host = (req.headers.host ?? "localhost").replace(/[:.]/g, "-");
    const manifest = JSON.parse(asset.content as string);
    manifest.id = `/?host=${host}`;
    if (customName) {
      const safeName = customName.replace(/[^\w\s\-().]/g, "").slice(0, 50);
      manifest.name = safeName;
      manifest.short_name = safeName;
    } else {
      const label = host.split("-").slice(0, -1).join("-") || host;
      manifest.name = `Wolfpack (${label})`;
      manifest.short_name = label;
    }
    res.writeHead(200, { "Content-Type": "application/manifest+json" });
    res.end(JSON.stringify(manifest, null, 2));
  },

  "GET /api/info": (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const name = getMachineDisplayName();
    json(res, { name, version: VERSION, machineId: ctx.taskGateway.machineId });
  },

  "GET /api/machine": async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const handshake = await getLocalMachineHandshake(VERSION, ctx.readTailscaleStatus);
    if (!handshake) return json(res, { error: "tailnet machine identity unavailable" }, 503);
    json(res, handshake);
  },

  "GET /api/sessions": async (_req, res) => {
    const sessions = await ctx.sessionObservation.observeDashboardSessions();
    const continuations = await projectSessionContinuations(ctx, sessions.flatMap(s => s.identity ? [s.identity] : []));
    json(res, { sessions: sessions.map(session => {
      const id = session.identity?.wolfpackSessionId;
      // A cached observation can predate a review or Later edit. Do not mix transitions.
      const current = id ? ctx.agentRuntimeStateStore.get(id) : undefined;
      return { ...session,
        ...(current && current.runId === id && current.transitionSequence === session.runtimeState.transitionSequence && { runtimeState: current }),
        ...(id && { continuation: continuations.get(id) }),
        organization: id ? ctx.sessionOrganization.project(id) : { status: "unavailable" },
      };
    }) });
  },

  "POST /api/agent-runtime-state/ack": async (req, res) => {
    const body = await parseObjectBody(req, res);
    if (!body) return;
    if (!isAgentRuntimeAckBody(body)) {
      return json(res, { error: "sessionId and positive integer transitionSequence required" }, 400);
    }
    const runtimeState = body.keep === undefined
      ? ctx.agentRuntimeStateStore.acknowledge(body.sessionId, body.transitionSequence)
      : ctx.agentRuntimeStateStore.setLater(body.sessionId, body.transitionSequence, body.keep);
    if (!runtimeState) return json(res, { error: "runtime state not found" }, 404);
    json(res, { ok: true, runtimeState });
  },

  ...createProjectSettingsRoutes(ctx),
  "POST /api/chatgpt": createChatGPTSettings(ctx, shutdown),

  "GET /api/backend": async (_req, res) => {
    const router = ctx.supervisor ?? {
      isBrokerAvailable: () => true,
      isBrokerReady: () => true,
      getSessionCounts: async () => ({ broker: (await ctx.backend.list()).length }),
    };
    // brokerReady tracks the live connection; brokerAvailable only flips on a
    // failed handshake. Reconnecting clients probe this to detect broker-down.
    let counts: Awaited<ReturnType<typeof router.getSessionCounts>>;
    try {
      counts = await router.getSessionCounts();
    } catch (e: unknown) {
      log.debug("backend status: session count failed", { error: errMsg(e) });
      json(res, { error: "broker unavailable", brokerAvailable: router.isBrokerAvailable(), brokerReady: false }, 503);
      return;
    }
    json(res, {
      brokerAvailable: router.isBrokerAvailable(),
      brokerReady: router.isBrokerReady(),
      counts,
    });
  },

  "POST /api/kill": async (req, res) => {
    const body = await parseObjectBody(req, res);
    if (!body) return;
    const selector = body.session;
    if (typeof selector !== "string" || !selector) return json(res, { error: "missing session" }, 400);
    const resolved = await resolveActiveSession(res, selector, ctx.backend);
    if (!resolved) return;
    const sessionId = resolved.identity.wolfpackSessionId;
    // Claim before the kill: the parent's exit frame can arrive during it.
    const claimed = ctx.sessionCascade.claimSessionCleanup(sessionId);
    try {
      // Cleans up any associated desktop PTY session (wp_*) before killing.
      await ctx.sessionCascade.killSessionWithTeardown(ctx.backend, resolved.name, sessionId);
    } catch (error: unknown) {
      if (claimed) ctx.sessionCascade.releaseSessionCleanup(sessionId);
      throw error;
    }
    let cascaded: CascadedChild[] = [];
    let cascadeError: string | undefined;
    if (claimed) {
      try {
        cascaded = await ctx.sessionCascade.cascadeChildCleanup(ctx.backend, sessionId);
      } catch (error: unknown) {
        // Its exit notification may already have arrived during the kill.
        ctx.sessionCascade.deferSessionCleanup(sessionId);
        cascadeError = errMsg(error);
        log.warn("kill cascade failed: session table unavailable", { sessionId, error: cascadeError });
      }
    }
    json(res, {
      ok: true,
      session: resolved.name,
      sessionId,
      cascaded,
      ...(cascadeError !== undefined && { cascadeError }),
    });
  },

  ...createSessionControlRoutes(ctx),
  ...createRemoteOpsRoutes(),
  ...createCopyRoutes(ctx),

  "POST /api/resize": async (req, res) => {
    const body = await parseObjectBody(req, res);
    if (!body) return;
    const { session, cols, rows } = body;
    if (
      !hasOnlyKeys(body, RESIZE_BODY_KEYS) ||
      typeof session !== "string" || !session ||
      typeof cols !== "number" || !Number.isInteger(cols) ||
      typeof rows !== "number" || !Number.isInteger(rows)
    ) return json(res, { error: "missing params" }, 400);
    if (!(await isAllowedSession(session, ctx.backend)))
      return json(res, { error: "session not found" }, 404);
    if (!ctx.terminals.activePtySessions.has(session)) {
      try {
        await ctx.backend.resize(session, clampCols(cols), clampRows(rows));
      } catch (e: unknown) {
        log.warn("resize failed", { session, error: errMsg(e) });
        return json(res, { error: "backend unavailable" }, 503);
      }
    }
    json(res, { ok: true });
  },

  "GET /api/tailnet/v1/candidates": async (_req, res) => {
    json(res, await enumerateLocalTailnetCandidates(ctx.readTailscaleStatus));
  },

  "GET /api/discover": async (_req, res) => {
    const discovery = await enumerateLocalTailnetCandidates(ctx.readTailscaleStatus);
    res.setHeader("Deprecation", "true");
    res.setHeader("Link", '</api/tailnet/v1/candidates>; rel="successor-version"');
    json(res, {
      peers: discovery.candidates
        .filter((candidate) => candidate.online)
        .map((candidate) => ({
          hostname: candidate.hostname,
          url: candidate.origin,
          name: candidate.hostname,
        })),
      ...(discovery.error ? { error: discovery.error } : {}),
    });
  },

  "GET /api/poll": async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const session = url.searchParams.get("session");
    if (!session) return json(res, { error: "missing session param" }, 400);
    if (!(await isAllowedSession(session, ctx.backend)))
      return json(res, { error: "session not found" }, 404);
    const pane = await ctx.backend.capturePane(session);
    json(res, { pane });
  },

  "GET /api/copy-text": async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const session = url.searchParams.get("session");
    if (!session) return json(res, { error: "missing session param" }, 400);
    if (!(await isAllowedSession(session, ctx.backend)))
      return json(res, { error: "session not found" }, 404);
    const text = await ctx.backend.capturePane(session);
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(text);
  },

  "GET /api/git-status": async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const session = url.searchParams.get("session");
    if (!validateProjectParam(res, session)) return;
    if (!(await isAllowedSession(session, ctx.backend)))
      return json(res, { error: "session not found" }, 404);
    const projectDir = ctx.backend.sessionDir(session);
    if (!projectDir || !existsSync(projectDir))
      return json(res, { error: "project directory not found" }, 404);
    try {
      const run = await openProjectGit(projectDir, { label: "Git status", maxOutput: GIT_STATUS_MAX_OUTPUT });
      const result = await run(["status", "--short", "--branch"]);
      if (result.code !== 0) return json(res, { error: result.stderr.trim() || "git status failed" }, 500);
      json(res, { status: result.stdout });
    } catch (e: unknown) {
      json(res, { error: errMsg(e) || "git status failed" }, 500);
    }
  },

  // ── Readiness and bounded operational metrics ──

  "GET /api/health": (_req, res) => {
    const health = operationalHealth(ctx);
    json(res, health, health.status === "ready" ? 200 : 503);
  },

  "GET /api/metrics": (_req, res) => json(res, boundedMetrics(ctx)),

  "GET /metrics": (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
    res.end(prometheusMetrics(ctx));
  },

  // ── Browser authentication ──

  "POST /api/auth/ws-ticket": (req, res) => {
    const client = classifyRequestClient({
      remoteAddress: req.socket.remoteAddress,
      tailscaleUserLogin: req.headers["tailscale-user-login"],
    });
    json(res, ctx.webSocketTickets.issueWebSocketTicket(client.clientKey));
  },

  // ── Push notifications ──

  ...createPushSubscriptionRoutes(ctx),

  // ── Agent-triggered notifications ──

  ...createTaskRoutes(ctx),
  ...createContinuationRoutes(ctx),
  ...createVolatileRelayRoutes(ctx),

  ...createPushNotifyRoutes(ctx),
  ...createEventRoutes(ctx),
};
}
export const routes = createRoutes(defaultServerContext);
