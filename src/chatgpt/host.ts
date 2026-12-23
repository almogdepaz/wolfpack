import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readValidatedJsonFile, writePrivateFile, writePrivateJsonFile } from "../persistence";
import { AuthorizationError, beginAuthorization, hasPlanAccess, refreshGrant, type Grant, type Registration } from "./authorization";

export interface HostOptions {
  directory: string;
  secrets: Pick<typeof Bun.secrets, "get" | "set">;
  open: (url: URL) => Promise<void>;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Settings sign-in only. Replaces `open`: receives the authorization URL once the loopback listener is
   * up and resolves with the callback address the user pasted. The listener then never completes sign-in.
   * `signal` aborts on timeout, cancellation or when sign-in settles.
   */
  receiveCallback?: (url: URL, signal: AbortSignal) => Promise<URL>;
  /** Runs synchronously under the account lock after a sign-in is saved, with its login fingerprint. */
  onLoginSaved?: (login: string) => void;
  /** Login fingerprint pin for plan use, status and sign-out. Sign-in ignores it. */
  expectedLogin?: string;
}

type Secrets = HostOptions["secrets"];

function requirePrivate(path: string, kind: "file" | "directory"): void {
  const stat = lstatSync(path);
  const right = kind === "file" ? stat.isFile() : stat.isDirectory();
  if (!right || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    // No host path: this message can reach the browser.
    throw new AccountError(`ChatGPT credential ${kind} is not private. Check permissions under $WOLFPACK_DIR/chatgpt/credentials.`);
  }
}

/**
 * Owner-only credential files, as OpenAI documents for locally hosted tools. A headless host has no
 * unlocked keyring and no display for its unlock prompt. Same-user processes can read these, as they
 * could an unlocked keyring; backups and disk copies can too. Names are hashed so profiles stay opaque.
 */
export function fileSecrets(directory: string): Secrets {
  const dir = join(directory, "credentials");
  const path = (service: string, name: string) => join(dir, `${createHash("sha256").update(`${service}\0${name}`).digest("hex")}.json`);
  return {
    async get({ service, name }) {
      const file = path(service, name);
      try {
        requirePrivate(dir, "directory");
        requirePrivate(file, "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      return readFileSync(file, "utf8");
    },
    async set({ service, name, value }) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      requirePrivate(dir, "directory");
      writePrivateFile(path(service, name), value);
    },
  };
}

/** Linux: owner-only files. macOS: the login Keychain, which is unlocked for the signed-in user. */
export function credentialStore(directory: string): Secrets {
  return process.platform === "linux" ? fileSecrets(directory) : Bun.secrets;
}

export type AccountAction = "login" | "status" | "logout";
export type AccountResult = "saved" | "expired" | "plan-disabled" | "signed-out" | "revoked" | "unconfirmed" | "refresh-uncertain";
export class AccountError extends Error {}
/** Definitive loss of plan access (signed out, plan disabled, login replaced): retrying cannot help. */
export class AccessEndedError extends AccountError {}
export class LoginChangedError extends AccessEndedError {
  constructor() { super("ChatGPT login changed. Sign in again."); }
}
export const PROFILE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const CALLBACK = "/auth/callback";
const SERVICE = "io.github.almogdepaz.wolfpack.chatgpt";
/** Refresh before use when less than this remains, so one bounded listing or probe cannot outlive the token. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const KEYRING_READ_TIMEOUT_MS = 15_000;
const PLAN_DISABLED = "ChatGPT plan access is not enabled for this profile. Sign in again to request it.";
const REFRESH_UNCERTAIN = "ChatGPT renewal could not be confirmed. Disconnect the app in ChatGPT settings, then sign in again.";
const SETUP_LOCKED = "ChatGPT account setup is locked. Check for another sign-in or an interrupted account operation.";
const SECURITY_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'" };

type AccountKey = { service: string; name: string };

/**
 * Issued clients from a rejected first-time code, per host profile, so the retry reuses the registration
 * the user just approved. Memory only: unverified until a later sign-in validates an ID token for it.
 */
const RETRY_CLIENT_MS = 30 * 60_000;
const retryClients = new Map<string, { clientId: string; expires: number }>();
const retryKeyOf = (directory: string, key: AccountKey) => `${directory}\0${key.name}`;
/** `refreshPending` is saved before a refresh request and cleared only by a classified outcome or a new sign-in. */
type Saved = Grant & { refreshPending?: true };

const LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
let flock: ((fd: number, operation: number) => number) | undefined;
/** flock(2) from the C library: an advisory lock the kernel releases when its process dies. */
function kernelLock(): (fd: number, operation: number) => number {
  flock ??= dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
    { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock;
  return flock;
}

/**
 * Serializes account operations across processes with flock(2) on a file that is never removed. The
 * kernel releases it when the holder exits or is killed, so a crash or shutdown mid-operation needs no
 * recovery step. Any flock failure counts as busy. An older version's lock directory, `account.lock/`,
 * may still be held by that version and is never taken.
 */
async function locked<T>(directory: string, busy: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(join(directory, "account.lock"), { throwIfNoEntry: false })) throw new AccountError(busy);
  // O_NOFOLLOW: never lock (or create) through a planted link. Bun does not set O_CLOEXEC here, but its
  // spawn marks inherited descriptors close-on-exec, so executed children never hold the lock.
  const fd = openSync(join(directory, "account.flock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if (kernelLock()(fd, LOCK_EX | LOCK_NB) !== 0) throw new AccountError(busy);
    try {
      return await run();
    } finally {
      kernelLock()(fd, LOCK_UN);
    }
  } finally {
    closeSync(fd);
  }
}

/** Signals of plan uses in this process by account, so sign-out can end them. */
const activeUses = new Map<string, Set<AbortController>>();
const useKeyOf = (directory: string, profile: string) => `${directory}\0${profile}`;

/** Opaque fingerprint of one interactive sign-in. Refresh retains the verified ID token; a new sign-in has a fresh nonce. */
const loginOf = (grant: Grant) => createHash("sha256").update(grant.idToken).digest("base64url");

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

async function authorize(hostId: string, key: AccountKey, registration: Registration | Grant | undefined, options: HostOptions) {
  const retryKey = retryKeyOf(options.directory, key);
  const kept = registration ? undefined : retryClients.get(retryKey);
  const issuedClient = kept && kept.expires > Date.now() ? kept.clientId : undefined;
  const callback = Promise.withResolvers<URL>();
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 180_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  signal.throwIfAborted();
  const { receiveCallback } = options;
  // Ends the Settings receiver however sign-in settles.
  const settled = new AbortController();
  let accepted = false;
  let state: string | null = null;
  const listener = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 5, maxRequestBodySize: 1024,
    fetch(request) {
      const url = new URL(request.url);
      const headers = SECURITY_HEADERS;
      if (request.method !== "GET" || url.pathname !== CALLBACK || request.headers.get("host") !== listener.url.host) {
        return new Response(null, { headers, status: 404 });
      }
      // Settings sign-in: the listener only holds the redirect port. Only the pasted address can finish it.
      if (receiveCallback) {
        return new Response("Copy this page's full address from the address bar and paste it into Wolfpack Settings to finish sign-in.", { headers });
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
      hostId, registration, issuedClient, redirectUri: new URL(CALLBACK, listener.url).href, request: options.request,
      requestConsent: registration && "idToken" in registration && !hasPlanAccess(registration),
      async discard(clientId, refreshToken) {
        if (await revoke(clientId, refreshToken, options.request) !== "revoked") {
          throw new AccountError("Sign-in verification failed and revocation is unconfirmed. Disconnect the app in ChatGPT settings.");
        }
      },
    });
    state = attempt.url.searchParams.get("state");
    if (receiveCallback) {
      const receiving = AbortSignal.any([signal, settled.signal]);
      void (async () => receiveCallback(new URL(attempt.url), receiving))().then(callback.resolve, callback.reject);
    } else {
      // xdg-open may stay alive for the entire browser lifetime. Its exit is not consent.
      void options.open(attempt.url).catch(callback.reject);
    }
    const url = await callback.promise;
    signal.throwIfAborted();
    return await attempt.finish(url).catch((error: unknown) => {
      if (error instanceof AuthorizationError && error.issuedClient) {
        retryClients.set(retryKey, { clientId: error.issuedClient, expires: Date.now() + RETRY_CLIENT_MS });
      }
      throw error;
    });
  } finally {
    settled.abort();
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
      // Explicit so a verbose-fetch environment cannot log the refresh token.
      const init: BunFetchRequestInit = { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(5000), verbose: false };
      const response = await request("https://auth.openai.com/api/accounts/oauth/revoke", init);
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
async function readSavedRecord(key: AccountKey, { secrets, signal }: HostOptions, timeoutMs: number) {
  signal?.throwIfAborted();
  const stop = Promise.withResolvers<never>();
  const cancel = () => stop.reject(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => stop.reject(new AccountError("OS keyring timed out. Check that it is unlocked.")),
    timeoutMs);
  try {
    return await Promise.race([secrets.get(key), stop.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * Trusted host-only plan use, such as listing models or one model turn. Requires a saved, verified plan
 * grant; never signs in or falls back to another credential. The account lock covers only reading and
 * renewing the grant, so a token is never rotated twice; it is released before `use`, because a turn can
 * stream for minutes. Sign-out in this process aborts `use`'s signal. The access token is passed to
 * `use` only and never stored elsewhere or logged.
 */
export async function withPlanAccess<T>(
  profile: string, options: HostOptions,
  use: (accessToken: string, login: string, signal: AbortSignal) => Promise<T>,
  /** Keep the lock through a short `use` that must not interleave with other account operations (approvals). */
  { exclusive = false } = {},
): Promise<T> {
  if (!PROFILE_NAME.test(profile)) throw Error("Invalid ChatGPT profile");
  options.signal?.throwIfAborted();
  const busy = "ChatGPT account is busy with another operation. Try again when it finishes.";
  if (exclusive) return locked(options.directory, busy, async () => usePlan(profile, options, await planGrant(profile, options), use));
  return usePlan(profile, options, await locked(options.directory, busy, () => planGrant(profile, options)), use);
}

/** Reads and, near expiry, renews the grant. Callers hold the account lock. */
async function planGrant(profile: string, options: HostOptions) {
  const signedOut = "No saved ChatGPT credentials for this profile. Run login first.";
  const hostId = readHostId(options.directory);
  if (!hostId) throw new AccessEndedError(signedOut);
  const key = { service: SERVICE, name: `${hostId}:${profile}` };
  const account = readAccount(await readSavedRecord(key, options, options.timeoutMs ?? KEYRING_READ_TIMEOUT_MS));
  if (!account || !("idToken" in account)) throw new AccessEndedError(signedOut);
  const login = loginOf(account);
  if (options.expectedLogin !== undefined && options.expectedLogin !== login) throw new LoginChangedError();
  if (account.refreshPending) throw new AccountError(REFRESH_UNCERTAIN);
  if (!hasPlanAccess(account)) throw new AccessEndedError(PLAN_DISABLED);
  let grant: Grant = account;
  if (account.expiresAt - Date.now() <= REFRESH_MARGIN_MS) {
    options.signal?.throwIfAborted();
    grant = await rotate(key, account, options);
    if (!hasPlanAccess(grant)) throw new AccessEndedError(PLAN_DISABLED);
  }
  return { accessToken: grant.accessToken, login };
}

async function usePlan<T>(profile: string, options: HostOptions, { accessToken, login }: { accessToken: string; login: string },
  use: (accessToken: string, login: string, signal: AbortSignal) => Promise<T>): Promise<T> {
  const signedOut = new AbortController();
  const key = useKeyOf(options.directory, profile);
  const uses = activeUses.get(key) ?? new Set();
  activeUses.set(key, uses.add(signedOut));
  try {
    const signal = options.signal ? AbortSignal.any([options.signal, signedOut.signal]) : signedOut.signal;
    signal.throwIfAborted();
    return await use(accessToken, login, signal);
  } finally {
    uses.delete(signedOut);
    if (!uses.size) activeUses.delete(key);
  }
}

/**
 * Passive hint that `profile` has a saved plan login. No lock, renewal, network or write, and any doubt
 * is false; `withPlanAccess` still decides whether the login can be used.
 */
export async function savedPlanLogin(profile: string, options: HostOptions): Promise<boolean> {
  try {
    const hostId = readHostId(options.directory);
    if (!hostId || !PROFILE_NAME.test(profile)) return false;
    const record = await readSavedRecord({ service: SERVICE, name: `${hostId}:${profile}` }, options, KEYRING_READ_TIMEOUT_MS);
    const account = readAccount(record);
    return !!account && "idToken" in account && !account.refreshPending && hasPlanAccess(account);
  } catch {
    return false;
  }
}

/** Revokes a verified grant that was never saved. Without a refresh token there is nothing to revoke. */
async function discardUnsaved(grant: Grant, options: HostOptions): Promise<AccountResult> {
  return grant.refreshToken ? revoke(grant.clientId, grant.refreshToken, options.request) : "revoked";
}

/** Saves a verified sign-in under the account lock and reports it to `onLoginSaved`. */
async function saveLogin(key: AccountKey, grant: Grant, options: HostOptions): Promise<AccountResult> {
  try {
    options.signal?.throwIfAborted();
    await options.secrets.set({ ...key, value: JSON.stringify(grant) });
  } catch {
    // Consent already succeeded. Don't leave an unsaved renewable grant active.
    if (!grant.refreshToken) throw new AccountError("Sign-in did not finish. Check Wolfpack credential storage.");
    throw new AccountError(await discardUnsaved(grant, options) === "revoked"
      ? "Sign-in did not finish. The new grant was revoked. Check Wolfpack credential storage."
      : "Sign-in did not finish and revocation is unconfirmed. Disconnect the app in ChatGPT settings.");
  }
  retryClients.delete(retryKeyOf(options.directory, key));
  options.onLoginSaved?.(loginOf(grant));
  return hasPlanAccess(grant) ? "saved" : "plan-disabled";
}

/** Reads one profile under the account lock. Sign-in creates the opaque host id; other actions never do. */
async function openProfile(action: AccountAction, profile: string, options: HostOptions) {
  let hostId = readHostId(options.directory);
  if (!hostId) {
    if (action !== "login") return undefined;
    hostId = `urn:uuid:${crypto.randomUUID()}`;
    writePrivateJsonFile(join(options.directory, "host.json"), hostId);
  }
  const key = { service: SERVICE, name: `${hostId}:${profile}` };
  // `timeoutMs` is the sign-in deadline; the keyring read keeps its own bound.
  const record = await readSavedRecord(key, options, KEYRING_READ_TIMEOUT_MS);
  return { hostId, key, record, account: readAccount(record) };
}

/**
 * Settings sign-in waits for a person, so it must not hold the account lock meanwhile. The lock is
 * taken to read the profile and again to save. The save requires the same host id and the same raw
 * keyring record; any change, or a busy lock, refuses it and revokes the unsaved grant.
 */
async function settingsLogin(profile: string, options: HostOptions): Promise<AccountResult> {
  const { directory } = options;
  const opened = await locked(directory, SETUP_LOCKED, () => openProfile("login", profile, options));
  if (!opened) throw Error("ChatGPT sign-in did not open a profile");
  const grant = await authorize(opened.hostId, opened.key, opened.account, options);
  let unchanged = false;
  try {
    return await locked(directory, SETUP_LOCKED, async () => {
      if (readHostId(directory) !== opened.hostId
        || await readSavedRecord(opened.key, options, KEYRING_READ_TIMEOUT_MS) !== opened.record) {
        throw new AccountError("ChatGPT account changed during sign-in");
      }
      unchanged = true;
      return saveLogin(opened.key, grant, options);
    });
  } catch (error) {
    // `saveLogin` already discarded an unsaved grant; past it, the grant is saved.
    if (unchanged) throw error;
    const notSaved = "ChatGPT sign-in was not saved because the account changed, was busy or sign-in was cancelled.";
    throw new AccountError(await discardUnsaved(grant, options) === "revoked" ? `${notSaved} Try again.`
      : `${notSaved} Its revocation is unconfirmed. Disconnect the app in ChatGPT settings.`);
  }
}

/** Credentials go only to `options.secrets` (see `credentialStore`); never fall back between stores. */
export async function manageChatGPT(action: AccountAction, profile: string, options: HostOptions): Promise<AccountResult> {
  if (!PROFILE_NAME.test(profile)) throw Error("Invalid ChatGPT profile");
  const { directory, secrets } = options;
  options.signal?.throwIfAborted();
  if (action === "login" && options.receiveCallback) return settingsLogin(profile, options);
  // Serialize across CLI processes, including consent and sign-out. Never steal a slow login's lock.
  return locked(directory, SETUP_LOCKED, async () => {
    const opened = await openProfile(action, profile, options);
    if (!opened) return "signed-out";
    const { hostId, key, account } = opened;
    if (action === "login") return saveLogin(key, await authorize(hostId, key, account, options), options);
    if (!account || !("idToken" in account)) return "signed-out";
    // Checked before any write, so a pinned caller cannot act on a later sign-in.
    if (options.expectedLogin !== undefined && options.expectedLogin !== loginOf(account)) throw new LoginChangedError();
    if (action === "status") {
      if (account.refreshPending) return "refresh-uncertain";
      if (!hasPlanAccess(account)) return "plan-disabled";
      return account.expiresAt > Date.now() ? "saved" : "expired";
    }
    const { clientId, subject } = account;
    await secrets.set({ ...key, value: JSON.stringify({ clientId, subject }) });
    // Model access ends now, not when an in-progress turn finishes.
    for (const use of activeUses.get(useKeyOf(directory, profile)) ?? []) use.abort(new AccessEndedError("Signed out of ChatGPT."));
    if (!account.refreshToken) return "signed-out";
    const result = await revoke(clientId, account.refreshToken, options.request);
    // A 200 for the previous token cannot confirm revocation of an unknown replacement.
    return account.refreshPending ? "unconfirmed" : result;
  });
}
