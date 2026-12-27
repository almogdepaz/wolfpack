import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { AuthorizationError } from "../chatgpt/authorization";
import { ApprovalError, cancelPlanApprovals, createPlanApproval, discoverPiPackageDir } from "../chatgpt/approval";
import { AccountError, credentialStore, manageChatGPT, PROFILE_NAME, savedPlanLogin, withPlanAccess, type HostOptions } from "../chatgpt/host";
import { listPlanModels, MODEL_SLUG, ModelError } from "../chatgpt/models";
import { WOLFPACK_DIR } from "../config";
import { createLogger } from "../log";
import { readValidatedJsonFile, writePrivateJsonFile } from "../persistence";
import { isValidProjectName } from "../validation";
import { isLoopbackAddress } from "./client-address";
import type { ServerContext } from "./context";
import { copiesRoot } from "./copy-location";
import { COPY_ID, IsolatedCopyError } from "./copy-package";
import { DEV_DIR } from "./dev-dir";
import { json, parseObjectBody } from "./http";
import { IsolatedCopies } from "./isolated-copy";
import { loadSettings } from "./project-settings-routes";
import { resolveExistingProjectSelection } from "./project-selection";
import type { RouteHandler } from "./route-handler";

// Origin checks keep other sites' pages out; they are not an access-control boundary. Anything that can
// run as this user can already read the saved login, so launching is gated by an explicit browser click.
export function browserOrigin(req: IncomingMessage): string | undefined {
  const local = isLoopbackAddress(req.socket.remoteAddress);
  let origin = req.headers.origin;
  // Serve can strip Origin. The outer server also validates this recovered origin.
  if (!origin && local && req.headers["tailscale-user-login"] && req.headers.referer) {
    try { origin = new URL(req.headers.referer).origin; } catch { return; }
  }
  if (!origin || !req.headers.host) return;
  if (origin === `https://${req.headers.host}`) return origin;
  if (local && origin === `http://${req.headers.host}` && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) return origin;
  return undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What Settings says about a connected profile; signed-out profiles get none. */
function summary(profile: string, status: string): { summary?: string } {
  const text = status === "saved" || status === "expired" ? `Connected as ${profile}.`
    : status === "plan-disabled" ? `${profile} is signed in without plan access.`
    : status === "refresh-uncertain" ? `${profile}: renewal unconfirmed. Disconnect, remove Wolfpack in ChatGPT settings, then sign in again.`
    : undefined;
  return text ? { summary: text } : {};
}

function parseAction(body: Record<string, unknown>) {
  const { action, profile, key, callback, project, model } = body;
  const size = Object.keys(body).length;
  const named = typeof profile === "string" && PROFILE_NAME.test(profile);
  if (action === "begin" && size === 2 && named) return { action, profile } as const;
  // status and models report the connected profile they used; the page shows it.
  if (size === 1 && (action === "status" || action === "models" || action === "access")) return { action } as const;
  // Ends model access for the session Settings showed; its terminal keeps running.
  if (action === "stop" && size === 2 && typeof body.sessionId === "string" && UUID.test(body.sessionId)) {
    return { action, sessionId: body.sessionId } as const;
  }
  // Actions name the profile the page showed, so another tab's sign-in cannot redirect them.
  if (action === "logout" && size === 2 && named) return { action, profile } as const;
  const launch = action === "launch" && size === 5 && named && body.confirm === true && typeof model === "string" && MODEL_SLUG.test(model);
  if (launch && typeof body.copy === "string" && COPY_ID.test(body.copy)) return { action, profile, copy: body.copy, model } as const;
  if (launch
    && typeof project === "string" && !project.startsWith(".") && isValidProjectName(project)) return { action, profile, project, model } as const;
  if (typeof key !== "string" || !key) return;
  if (action === "finish" && size === 3 && typeof callback === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}\/auth\/callback\?[^#\s]+$/.test(callback)
    && URL.canParse(callback)) return { action, key, callback: new URL(callback) } as const;
  if (action === "cancel" && size === 2) return { action, key } as const;
  return undefined;
}

type Host = Pick<HostOptions, "directory" | "secrets" | "request" | "timeoutMs">;
const log = createLogger("auth");
const DEFAULT_PROFILE = "personal";
/** Non-secret: the profile last connected in Settings, which the project picker launches with. */
const CONNECTED = "connected.json";
const defaultHost = (): Host => {
  const directory = join(WOLFPACK_DIR, "chatgpt");
  return { directory, secrets: credentialStore(directory) };
};

function connectedProfile(directory: string): string {
  try {
    return readValidatedJsonFile(join(directory, CONNECTED), "ChatGPT profile",
      (value): value is string => typeof value === "string" && PROFILE_NAME.test(value)) ?? DEFAULT_PROFILE;
  } catch {
    return DEFAULT_PROFILE;
  }
}

/** Picker hint only: whether the connected profile has a saved plan login. Launching rechecks it. */
export async function chatgptPickerReady(host: Host = defaultHost()): Promise<boolean> {
  return process.platform === "linux" && savedPlanLogin(connectedProfile(host.directory), { ...host, open: refuseOpen });
}

async function refuseOpen(): Promise<void> { throw Error("Browser sign-in requires a manual callback"); }

export function createChatGPTSettings(
  ctx: Pick<ServerContext, "devDir"> & Partial<Pick<ServerContext, "backend">>,
  shutdown?: AbortSignal,
  host: Host = defaultHost(),
): RouteHandler {
  let pending: ReturnType<typeof begin> | undefined;
  /** The picker's own unclaimed approval; a retry replaces it instead of being refused as already pending. */
  let launched: string | undefined;
  const options = { ...host, open: refuseOpen };

  function begin(profile: string, origin: string) {
    const key = crypto.randomUUID();
    const start = Promise.withResolvers<string>();
    const callback = Promise.withResolvers<URL>();
    const controller = new AbortController();
    const result = manageChatGPT("login", profile, {
      ...options, signal: shutdown ? AbortSignal.any([shutdown, controller.signal]) : controller.signal,
      receiveCallback(url) { start.resolve(url.href); return callback.promise; },
    }).finally(() => { if (pending?.key === key) pending = undefined; });
    // The first HTTP request ends when the URL is ready. Observe timeouts and
    // cancellation even if a browser never makes the second request.
    void result.catch(start.reject);
    return { key, origin, profile, start, callback, controller, result };
  }

  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const origin = browserOrigin(req);
    if (!origin || req.url !== "/api/chatgpt") return json(res, { error: "Open Wolfpack directly on this host." }, 403);
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") return json(res, { error: "JSON required" }, 415);
    const body = await parseObjectBody(req, res, { maxBytes: 16_384, respondOnTooLarge: true });
    if (!body) return;
    const invalid = () => json(res, { error: "Invalid ChatGPT request." }, 400);
    const command = parseAction(body);
    if (!command) return invalid();
    const { action } = command;

    const disconnect = new AbortController();
    res.once("close", () => { if (!res.writableEnded) disconnect.abort(); });
    const signed = { ...options, signal: disconnect.signal };
    const profile = connectedProfile(host.directory);
    try {
      if (process.platform !== "linux") return json(res, { error: "ChatGPT for restricted Pi requires a Linux host." }, 409);
      if (action === "begin") {
        if (pending) return json(res, { error: "Sign-in already in progress. Finish it or wait three minutes." }, 409);
        const attempt = begin(command.profile, origin);
        pending = attempt;
        disconnect.signal.addEventListener("abort", () => attempt.controller.abort(), { once: true });
        return json(res, { key: attempt.key, url: await attempt.start.promise });
      }
      if (action === "finish" || action === "cancel") {
        const attempt = pending;
        if (!attempt || attempt.key !== command.key || attempt.origin !== origin) return json(res, { error: "Start sign-in again." }, 403);
        pending = undefined;
        if (action === "cancel") {
          attempt.controller.abort();
          await attempt.result.catch(() => undefined); // cancelled before any code exchange
          return json(res, { message: "Sign-in cancelled." });
        }
        disconnect.signal.addEventListener("abort", () => attempt.controller.abort(), { once: true });
        attempt.callback.resolve(command.callback);
        const status = await attempt.result;
        // Also without plan access: Settings then shows this profile and offers plan consent again.
        if (status === "saved" || status === "plan-disabled") writePrivateJsonFile(join(host.directory, CONNECTED), attempt.profile);
        return json(res, { profile: attempt.profile, status, ...summary(attempt.profile, status) });
      }
      if (action === "status") {
        const status = await manageChatGPT("status", profile, signed);
        return json(res, { profile, status, ...summary(profile, status) });
      }
      if (action === "access") {
        const access = ctx.backend?.restrictedPlanAccess?.() ?? null;
        return json(res, { access, message: access
          ? `Model access: active for ${access.session ?? access.sessionId} (${access.model}, profile ${access.profile}).`
          : "Model access: none." });
      }
      if (action === "stop") {
        const stopped = ctx.backend?.stopRestrictedPlan?.(command.sessionId) ?? false;
        return json(res, { stopped, message: stopped
          ? "Model access stopped. The terminal stays open; stop the session to close it."
          : "That session no longer has model access." });
      }
      if (action === "logout") {
        const result = await manageChatGPT("logout", command.profile, signed);
        // An idle session of this profile would otherwise keep reporting access and block a new launch.
        const access = ctx.backend?.restrictedPlanAccess?.();
        // Graceful: a turn in progress was just aborted and is writing Pi's "access ended" event.
        if (access?.profile === command.profile) ctx.backend?.stopRestrictedPlan?.(access.sessionId, true);
        if (connectedProfile(host.directory) === command.profile) rmSync(join(host.directory, CONNECTED), { force: true });
        return json(res, { profile: command.profile, status: "signed-out", message: result === "unconfirmed"
          ? "Signed out here. Revocation unconfirmed. Disconnect Wolfpack in ChatGPT settings."
          : "Disconnected. Model access for this profile has ended; stop its sessions to close their terminals." });
      }
      if (action === "models") {
        const models = await withPlanAccess(profile, signed, token => listPlanModels(token, signed));
        return json(res, { profile, models: models.map(entry => entry.slug) });
      }
      if (action !== "launch") return invalid();
      let projectDir: string;
      if (command.copy !== undefined && !loadSettings().isolatedCopies) throw new IsolatedCopyError("Isolated copies are turned off on this machine. Turn them on in Settings.");
      if (command.copy !== undefined) projectDir = new IsolatedCopies(copiesRoot(ctx.devDir ?? DEV_DIR)).workDir(command.copy);
      else {
        const selection = resolveExistingProjectSelection({ project: command.project }, ctx.devDir);
        if (!selection.ok) return invalid();
        projectDir = selection.value.projectDir;
      }
      // Bun.which defaults to the process startup PATH, before the service loads the login shell PATH.
      const piPackageDir = discoverPiPackageDir(name => Bun.which(name, { PATH: process.env.PATH }));
      if (launched) cancelPlanApprovals(host.directory, launched);
      launched = undefined;
      const approval = await createPlanApproval({ profile: command.profile, model: command.model, projectDir, piPackageDir }, signed);
      launched = approval.id;
      return json(res, { id: approval.id, model: approval.model });
    } catch (error) {
      // Redacted provider reason, timing and code shape; the browser still gets only the fixed message.
      if (error instanceof AuthorizationError && error.diagnostic) log.warn("ChatGPT code exchange failed", error.diagnostic);
      const safe = error instanceof AuthorizationError || error instanceof AccountError || error instanceof ApprovalError || error instanceof ModelError || error instanceof IsolatedCopyError;
      json(res, { error: safe ? error.message : "ChatGPT request failed. Check Wolfpack credential storage on this host and try again." }, 409);
    }
  };
}
