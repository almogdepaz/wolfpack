import { createHash } from "node:crypto";
import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { readValidatedJsonFile, writePrivateJsonFile } from "../persistence";
import { AuthorizationError, beginAuthorization, hasPlanAccess, refreshGrant, type Grant, type Registration } from "./authorization";

export interface HostOptions {
  directory: string;
  secrets: Pick<typeof Bun.secrets, "get" | "set">;
  open: (url: URL) => Promise<void>;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type AccountAction = "login" | "status" | "logout";
export type AccountResult = "saved" | "expired" | "plan-disabled" | "signed-out" | "revoked" | "unconfirmed" | "refresh-uncertain";
export class AccountError extends Error {}
export const PROFILE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const CALLBACK = "/auth/callback";
const SERVICE = "io.github.almogdepaz.wolfpack.chatgpt";
/** Refresh before use when less than this remains, so one bounded listing or probe cannot outlive the token. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const PLAN_KEYRING_READ_TIMEOUT_MS = 15_000;
const PLAN_DISABLED = "ChatGPT plan access is not enabled for this profile. Run login again to request it.";
const REFRESH_UNCERTAIN = "ChatGPT renewal could not be confirmed. Disconnect the app in ChatGPT settings, then sign in again.";

type AccountKey = { service: string; name: string };
/** `refreshPending` is saved before a refresh request and cleared only by a classified outcome or a new sign-in. */
type Saved = Grant & { refreshPending?: true };

/** Serializes every account operation across processes. A held lock is never stolen. */
async function locked<T>(directory: string, busy: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, "account.lock");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new AccountError(busy);
    throw error;
  }
  try {
    return await run();
  } finally {
    rmdirSync(lock);
  }
}

const readHostId = (directory: string) => readValidatedJsonFile(join(directory, "host.json"), "ChatGPT host",
  (id): id is string => typeof id === "string" && /^urn:uuid:[0-9a-f-]{36}$/.test(id));

function readAccount(raw: string | null): Registration | Saved | undefined {
  if (raw === null) return undefined;
  const account = JSON.parse(raw);
  if (account && typeof account.clientId === "string" && account.clientId && typeof account.subject === "string" && account.subject) {
    if (Object.keys(account).length === 2) return account;
    if ([account.accessToken, account.idToken].every(t => typeof t === "string" && t.length > 0)
      && (account.refreshPending === undefined || account.refreshPending === true)
      && Number.isSafeInteger(account.expiresAt) && Array.isArray(account.scopes) && account.scopes.includes("openid")
      && (account.refreshToken === undefined ? !account.scopes.includes("offline_access")
        : typeof account.refreshToken === "string" && account.refreshToken.length > 0)) return account;
  }
  throw Error("Invalid ChatGPT keyring record");
}

async function authorize(hostId: string, registration: Registration | Grant | undefined, options: HostOptions) {
  const callback = Promise.withResolvers<URL>();
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 180_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  signal.throwIfAborted();
  let accepted = false;
  let state: string | null = null;
  const listener = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 5, maxRequestBodySize: 1024,
    fetch(request) {
      const url = new URL(request.url);
      const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'" };
      if (request.method !== "GET" || url.pathname !== CALLBACK || request.headers.get("host") !== listener.url.host) {
        return new Response(null, { headers, status: 404 });
      }
      const states = url.searchParams.getAll("state");
      if (accepted || url.origin !== listener.url.origin || states.length !== 1 || states[0] !== state) {
        return new Response(null, { headers, status: 400 });
      }
      accepted = true;
      callback.resolve(url);
      return new Response("Return to Wolfpack in your terminal to check sign-in. You can close this tab.", { headers });
    },
  });
  const cancel = () => callback.reject(Error("ChatGPT sign-in cancelled"));
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const attempt = beginAuthorization({
      hostId, registration, redirectUri: new URL(CALLBACK, listener.url).href, request: options.request,
      requestConsent: registration && "idToken" in registration && !hasPlanAccess(registration),
      async discard(clientId, refreshToken) {
        if (await revoke(clientId, refreshToken, options.request) !== "revoked") {
          throw new AccountError("Sign-in verification failed and revocation is unconfirmed. Disconnect the app in ChatGPT settings.");
        }
      },
    });
    state = attempt.url.searchParams.get("state");
    // xdg-open may stay alive for the entire browser lifetime. Its exit is not consent.
    void options.open(attempt.url).catch(callback.reject);
    const url = await callback.promise;
    signal.throwIfAborted();
    return await attempt.finish(url);
  } finally {
    signal.removeEventListener("abort", cancel);
    // Let the browser receive the final response even on immediate denial.
    await listener.stop();
  }
}

async function revoke(clientId: string, refreshToken: string, request: HostOptions["request"] = fetch): Promise<AccountResult> {
  const body = new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId });
  for (let i = 0; i < 2; i++) {
    if (i) await Bun.sleep(500);
    try {
      const response = await request("https://auth.openai.com/api/accounts/oauth/revoke", {
        method: "POST", body, redirect: "error", signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (response.status === 200) return "revoked";
      if (response.status < 500) break;
    } catch { /* Network errors get one retry, then the CLI reports unconfirmed revocation. */ }
  }
  return "unconfirmed";
}

/**
 * Refreshes once. A pending marker is saved first, so a lost or unclassified answer, a crash or a failed
 * final write leaves the possibly consumed token blocked until sign-in or sign-out. The request ignores
 * the caller's signal: aborting it mid-flight would leave rotation uncertain.
 */
async function rotate(key: AccountKey, account: Grant & { refreshToken: string }, options: HostOptions): Promise<Grant> {
  const save = (value: Registration | Saved) => options.secrets.set({ ...key, value: JSON.stringify(value) });
  try {
    await save({ ...account, refreshPending: true });
  } catch {
    throw new AccountError("Could not update the OS keyring, so ChatGPT token renewal was not attempted.");
  }
  let grant: Grant;
  try {
    grant = await refreshGrant(account, options.request ?? fetch, async replacement => {
      // Even a successful cleanup cannot make the saved token safe to reuse.
      await revoke(account.clientId, replacement, options.request);
    });
  } catch (error) {
    const code = error instanceof AuthorizationError ? error.code : undefined;
    if (code !== "refresh_unavailable" && code !== "client_rejected" && code !== "refresh_rejected") {
      throw new AccountError(REFRESH_UNCERTAIN);
    }
    // Keep only the registration for a known unusable token. Otherwise restore the unconsumed grant.
    try {
      await save(code === "refresh_rejected" ? { clientId: account.clientId, subject: account.subject } : account);
    } catch {
      throw new AccountError("Could not update the OS keyring after ChatGPT refused renewal. Sign in again.");
    }
    if (code === "refresh_rejected") throw new AccountError("ChatGPT rejected the saved session. Sign in again.");
    throw error;
  }
  try {
    await save(grant);
  } catch {
    // The marker stays on the consumed token; the unsaved replacement must not outlive this call.
    const result = grant.refreshToken ? await revoke(grant.clientId, grant.refreshToken, options.request) : "revoked";
    throw new AccountError(result === "revoked" ? "Could not save the renewed ChatGPT session in the OS keyring. Sign in again."
      : "Could not save the renewed ChatGPT session and its revocation is unconfirmed. Disconnect the app in ChatGPT settings, then sign in again.");
  }
  return grant;
}

/** A stalled unlock prompt must not hold the server's launch slot or account lock.
 * Only race the read, never a rotation or write that may still commit after cancellation. */
async function readPlanAccount(key: AccountKey, { secrets, signal, timeoutMs }: HostOptions) {
  signal?.throwIfAborted();
  const stop = Promise.withResolvers<never>();
  const cancel = () => stop.reject(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => stop.reject(new AccountError("OS keyring timed out. Check that it is unlocked.")),
    timeoutMs ?? PLAN_KEYRING_READ_TIMEOUT_MS);
  try {
    return readAccount(await Promise.race([secrets.get(key), stop.promise]));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * Trusted host-only plan use for one bounded operation, such as listing models or one short probe.
 * Requires a saved, verified plan grant; never signs in or falls back to another credential. The account
 * lock is held until `use` settles, so sign-out, sign-in and other refreshes fail as busy instead of
 * racing a rotating token. The access token is passed to `use` only and never stored elsewhere or logged.
 */
export async function withPlanAccess<T>(
  profile: string, options: HostOptions & { expectedLogin?: string },
  use: (accessToken: string, login: string) => Promise<T>,
): Promise<T> {
  if (!PROFILE_NAME.test(profile)) throw Error("Invalid ChatGPT profile");
  options.signal?.throwIfAborted();
  return locked(options.directory, "ChatGPT account is busy with another operation. Try again when it finishes.", async () => {
    const signedOut = "No saved ChatGPT credentials for this profile. Run login first.";
    const hostId = readHostId(options.directory);
    if (!hostId) throw new AccountError(signedOut);
    const key = { service: SERVICE, name: `${hostId}:${profile}` };
    const account = await readPlanAccount(key, options);
    if (!account || !("idToken" in account)) throw new AccountError(signedOut);
    // Refresh retains the verified ID token; a new interactive login has a fresh nonce.
    const login = createHash("sha256").update(account.idToken).digest("base64url");
    if (options.expectedLogin !== undefined && options.expectedLogin !== login) throw new AccountError("ChatGPT login changed.");
    if (account.refreshPending) throw new AccountError(REFRESH_UNCERTAIN);
    if (!hasPlanAccess(account)) throw new AccountError(PLAN_DISABLED);
    let grant: Grant = account;
    if (account.expiresAt - Date.now() <= REFRESH_MARGIN_MS) {
      options.signal?.throwIfAborted();
      grant = await rotate(key, account, options);
      if (!hasPlanAccess(grant)) throw new AccountError(PLAN_DISABLED);
    }
    options.signal?.throwIfAborted();
    return await use(grant.accessToken, login);
  });
}

/** Only the opaque installation identifier goes on disk. Never fall back to file-based credentials. */
export async function manageChatGPT(action: AccountAction, profile: string, options: HostOptions): Promise<AccountResult> {
  if (!PROFILE_NAME.test(profile)) throw Error("Invalid ChatGPT profile");
  const { directory, secrets } = options;
  // Serialize across CLI processes, including consent and sign-out. Never steal a slow login's lock.
  return locked(directory, "ChatGPT account setup is locked. Check for another sign-in or an interrupted account operation.", async () => {
    let hostId = readHostId(directory);
    if (!hostId) {
      if (action !== "login") return "signed-out";
      hostId = `urn:uuid:${crypto.randomUUID()}`;
      writePrivateJsonFile(join(directory, "host.json"), hostId);
    }
    const key = { service: SERVICE, name: `${hostId}:${profile}` };
    const account = readAccount(await secrets.get(key));
    if (action === "login") {
      const grant = await authorize(hostId, account, options);
      try {
        options.signal?.throwIfAborted();
        await secrets.set({ ...key, value: JSON.stringify(grant) });
      } catch {
        // Consent already succeeded. Don't leave an unsaved renewable grant active.
        if (!grant.refreshToken) throw new AccountError("Sign-in did not finish. Check your OS keyring.");
        const result = await revoke(grant.clientId, grant.refreshToken, options.request);
        throw new AccountError(result === "revoked"
          ? "Sign-in did not finish. The new grant was revoked. Check your OS keyring."
          : "Sign-in did not finish and revocation is unconfirmed. Disconnect the app in ChatGPT settings.");
      }
      return hasPlanAccess(grant) ? "saved" : "plan-disabled";
    }
    if (!account || !("idToken" in account)) return "signed-out";
    if (action === "status") {
      if (account.refreshPending) return "refresh-uncertain";
      if (!hasPlanAccess(account)) return "plan-disabled";
      return account.expiresAt > Date.now() ? "saved" : "expired";
    }
    const { clientId, subject } = account;
    await secrets.set({ ...key, value: JSON.stringify({ clientId, subject }) });
    if (!account.refreshToken) return "signed-out";
    const result = await revoke(clientId, account.refreshToken, options.request);
    // A 200 for the previous token cannot confirm revocation of an unknown replacement.
    return account.refreshPending ? "unconfirmed" : result;
  });
}
