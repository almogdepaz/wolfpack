// Sign in with ChatGPT (open-source, locally hosted client) authorization protocol.
// Protocol only: the host layer owns the loopback listener, browser launch and storage.
// Endpoints follow the published OIDC discovery for https://auth.openai.com; they are
// fixed so no callback or token response can redirect credentials elsewhere.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";

export type Registration = { clientId: string; subject: string };
export type Grant = Registration & {
  accessToken: string;
  /** Absent only when `offline_access` was not granted (plan-disabled, identity-only sign-in). */
  refreshToken?: string;
  idToken: string;
  /** Epoch milliseconds, measured from before the token request was sent. */
  expiresAt: number;
  scopes: string[];
};

type Request = (url: string, init: RequestInit) => Promise<Response>;

export type AuthorizationErrorCode =
  | "invalid_options"
  | "already_used"
  | "invalid_callback"
  | "state_mismatch"
  | "access_denied"
  | "authorization_failed"
  | "registration_incomplete"
  | "client_mismatch"
  | "invalid_grant"
  | "token_request_failed"
  | "invalid_token_response"
  | "jwks_failed"
  | "invalid_id_token"
  | "identity_mismatch"
  | "refresh_unavailable"
  | "refresh_rejected"
  | "client_rejected"
  | "refresh_uncertain";

/** Messages are fixed per code so provider bodies, codes and tokens never reach logs. */
const messages: Record<AuthorizationErrorCode, string> = {
  invalid_options: "invalid ChatGPT authorization options",
  already_used: "ChatGPT authorization attempt already finished",
  invalid_callback: "invalid ChatGPT authorization callback",
  state_mismatch: "ChatGPT authorization state mismatch",
  access_denied: "ChatGPT authorization was denied",
  authorization_failed: "ChatGPT authorization failed",
  registration_incomplete: "ChatGPT registration did not return an issued client",
  client_mismatch: "ChatGPT authorization returned a different client",
  invalid_grant: "ChatGPT rejected the sign-in code, possibly because it expired. Sign in again and finish right away",
  token_request_failed: "ChatGPT token request failed",
  invalid_token_response: "invalid ChatGPT token response",
  jwks_failed: "could not load ChatGPT signing keys",
  invalid_id_token: "invalid ChatGPT ID token",
  identity_mismatch: "ChatGPT sign-in returned a different account",
  refresh_unavailable: "ChatGPT token refresh is temporarily unavailable; saved credentials were kept. Try again later",
  refresh_rejected: "ChatGPT rejected the saved session",
  client_rejected: "ChatGPT rejected this app's client registration; saved credentials were kept",
  refresh_uncertain: "ChatGPT token refresh did not complete",
};

/** Non-secret facts about a failed code exchange, for the host log only: secrets are redacted. */
export type ExchangeDiagnostic = Record<string, string | number>;

export class AuthorizationError extends Error {
  diagnostic?: ExchangeDiagnostic;
  /** On `invalid_grant` before any verified registration: the issued client to reuse for the retry. Not a secret. */
  constructor(readonly code: AuthorizationErrorCode, readonly issuedClient?: string) {
    super(messages[code]);
    this.name = "AuthorizationError";
  }
}

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS_ENDPOINT = "https://auth.openai.com/.well-known/jwks.json";
const RESOURCE = "https://api.openai.com/v1";
/** First-time registration entrypoint; never an issued client id. */
const DYNAMIC_CLIENT = "dynamic_agent_client";
const AGENT_NAME = "Wolfpack";
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PATH = "/auth/callback";
const IDENTITY_SCOPES = ["openid", "profile", "email"];
const OFFLINE_SCOPE = "offline_access";
const PLAN_SCOPES = [OFFLINE_SCOPE, "resource.invoke", "chatgpt.tokens.use.direct"];
/** RFC 6749 §3.3: scope = scope-token *( SP scope-token ). */
const SCOPE_LIST = /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_ID_TOKEN_LENGTH = 16 * 1024;
const MIN_RSA_BITS = 2048;
const CLOCK_SKEW_S = 60;
const MAX_EXPIRES_IN_S = 365 * 24 * 60 * 60;
/** Documented refresh error codes meaning the saved refresh token can never be used again. */
const UNUSABLE_REFRESH_CODES = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
  "refresh_token_invalidated", "refresh_token_reused"]);

/** Plan inference needs every plan scope plus a refresh token; anything less is a plan-disabled sign-in. */
export function hasPlanAccess(grant: Grant): grant is Grant & { refreshToken: string } {
  return PLAN_SCOPES.every((scope) => grant.scopes.includes(scope)) && nonEmpty(grant.refreshToken);
}

const randomToken = () => randomBytes(32).toString("base64url");

function sameSecret(expected: string, actual: string | null): boolean {
  if (actual === null) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const printable = (value: string) => /^[\x21-\x7e]{1,256}$/.test(value);

function callbackUri(redirectUri: string): URL {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    throw new AuthorizationError("invalid_options");
  }
  // Canonical form only: the authorization request and exchange must send the exact same URI.
  const canonical = url.protocol === "http:" && url.hostname === CALLBACK_HOST && url.port !== "" && url.port !== "0"
    && url.pathname === CALLBACK_PATH && url.href === `http://${CALLBACK_HOST}:${url.port}${CALLBACK_PATH}`;
  if (!canonical || url.href !== redirectUri) throw new AuthorizationError("invalid_options");
  return url;
}

/** Reads each callback parameter at most once; duplicates are treated as tampering. */
function callbackParams(callback: URL, redirect: URL): Map<string, string> {
  if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname || callback.hash !== "") {
    throw new AuthorizationError("invalid_callback");
  }
  const params = new Map<string, string>();
  for (const [key, value] of callback.searchParams) {
    if (params.has(key)) throw new AuthorizationError("invalid_callback");
    params.set(key, value);
  }
  return params;
}

async function boundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (!(declared <= MAX_RESPONSE_BYTES) || !response.body) throw new Error("response too large");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function send(request: Request, url: string, init: RequestInit): Promise<Response> {
  // Explicit so a verbose-fetch environment cannot log codes, verifiers or tokens.
  const bounded: BunFetchRequestInit = { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), verbose: false };
  return request(url, bounded);
}

type TokenResponse = { accessToken: string; refreshToken?: string; idToken?: string; expiresIn: number; scopes: string[] };

/** Validates a successful token response. The ID token is optional here; code exchange requires it. */
function tokenFields(json: unknown): TokenResponse | undefined {
  if (!isRecord(json)) return undefined;
  const { access_token, refresh_token, id_token, token_type, expires_in, scope } = json;
  // Granted scopes are authoritative and must be explicit; plan access is decided later by hasPlanAccess.
  if (typeof scope !== "string" || !SCOPE_LIST.test(scope)) return undefined;
  const scopes = [...new Set(scope.split(" "))];
  // A rotating refresh token is required whenever offline access was granted, and optional only without it.
  const refreshToken = nonEmpty(refresh_token) ? refresh_token : undefined;
  const refreshOk = scopes.includes(OFFLINE_SCOPE) ? refreshToken !== undefined : refresh_token === undefined || refreshToken !== undefined;
  const valid = nonEmpty(access_token) && refreshOk && (id_token === undefined || nonEmpty(id_token)) && scopes.includes("openid")
    && typeof token_type === "string" && token_type.toLowerCase() === "bearer"
    && typeof expires_in === "number" && Number.isInteger(expires_in) && expires_in > 0 && expires_in <= MAX_EXPIRES_IN_S;
  if (!valid) return undefined;
  return { accessToken: access_token, refreshToken, idToken: id_token, expiresIn: expires_in, scopes };
}

async function exchangeCode(request: Request, body: URLSearchParams): Promise<TokenResponse & { idToken: string }> {
  let response: Response;
  try {
    response = await send(request, TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
  } catch {
    throw new AuthorizationError("token_request_failed");
  }
  let json: unknown;
  try {
    json = await boundedJson(response);
  } catch {
    const failure = new AuthorizationError(response.ok ? "invalid_token_response" : "token_request_failed");
    if (!response.ok) failure.diagnostic = { status: response.status };
    throw failure;
  }
  if (!response.ok) {
    // RFC 6749 or nested error form. The description is redacted by the caller, which knows the secrets.
    const body = isRecord(json) ? (isRecord(json.error) ? { error: json.error.code, description: json.error.message } : { error: json.error, description: json.error_description }) : {};
    const failure = new AuthorizationError(body.error === "invalid_grant" ? "invalid_grant" : "token_request_failed");
    failure.diagnostic = {
      status: response.status,
      error: typeof body.error === "string" && /^[a-z0-9_.-]{1,64}$/.test(body.error) ? body.error : "unrecognized",
      ...(typeof body.description === "string" && { description: body.description }),
    };
    throw failure;
  }
  const tokens = tokenFields(json);
  if (!tokens?.idToken) throw new AuthorizationError("invalid_token_response");
  return { ...tokens, idToken: tokens.idToken };
}

/**
 * Exchanges a saved refresh token once at the fixed token endpoint; `scope` is omitted to keep the grant.
 * Failures: `refresh_unavailable` (408, 429, 503) and `client_rejected` (`invalid_client`) refuse without
 * consuming the saved token. `refresh_rejected` is a documented unusable-token code. `refresh_uncertain`
 * means no trustworthy answer was classified, so the saved token may already be consumed and must not be reused.
 * The verified ID token is retained: a refresh response carries no nonce to validate a new one against.
 */
export async function refreshGrant(
  grant: Grant & { refreshToken: string }, request: Request, discardReplacement: (token: string) => Promise<void>,
): Promise<Grant> {
  const { clientId, subject } = grant;
  if (!nonEmpty(grant.refreshToken) || !printable(clientId) || clientId === DYNAMIC_CLIENT) throw new AuthorizationError("invalid_options");
  const requestedAt = Date.now();
  let response: Response;
  try {
    response = await send(request, TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: grant.refreshToken, resource: RESOURCE }).toString(),
    });
  } catch {
    throw new AuthorizationError("refresh_uncertain");
  }
  if (!response.ok) {
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      // A gateway failure may hide a successful upstream rotation.
      throw new AuthorizationError(response.status >= 500 && response.status !== 503 ? "refresh_uncertain" : "refresh_unavailable");
    }
    // Only the machine-readable code is read, in RFC 6749 or nested form; descriptions never leave here.
    let error: unknown;
    try {
      const json = await boundedJson(response);
      error = isRecord(json) ? (isRecord(json.error) ? json.error.code : json.error) : undefined;
    } catch {
      error = undefined;
    }
    if (error === "invalid_client") throw new AuthorizationError("client_rejected");
    throw new AuthorizationError(typeof error === "string" && UNUSABLE_REFRESH_CODES.has(error) ? "refresh_rejected" : "refresh_uncertain");
  }
  let json: unknown;
  try {
    json = await boundedJson(response);
  } catch {
    throw new AuthorizationError("refresh_uncertain");
  }
  const tokens = tokenFields(json);
  // This grant rotates on every successful refresh. Never re-enable the token we just spent.
  if (!tokens || tokens.refreshToken === grant.refreshToken) {
    if (isRecord(json) && nonEmpty(json.refresh_token) && json.refresh_token !== grant.refreshToken) {
      await discardReplacement(json.refresh_token);
    }
    throw new AuthorizationError("refresh_uncertain");
  }
  return {
    clientId,
    subject,
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken !== undefined && { refreshToken: tokens.refreshToken }),
    idToken: grant.idToken,
    expiresAt: requestedAt + tokens.expiresIn * 1000,
    scopes: tokens.scopes,
  };
}

async function signingKey(request: Request, kid: string) {
  let keys: unknown;
  try {
    const response = await send(request, JWKS_ENDPOINT, { method: "GET", headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("jwks status");
    const json = await boundedJson(response);
    keys = isRecord(json) ? json.keys : undefined;
  } catch {
    throw new AuthorizationError("jwks_failed");
  }
  if (!Array.isArray(keys)) throw new AuthorizationError("jwks_failed");
  const matches = keys.filter((key) => isRecord(key) && key.kid === kid);
  // An ambiguous kid cannot be resolved safely.
  if (matches.length !== 1) throw new AuthorizationError("invalid_id_token");
  const { kty, use, alg, n, e } = matches[0] as Record<string, unknown>;
  const usable = kty === "RSA" && (use === undefined || use === "sig") && (alg === undefined || alg === "RS256");
  if (!usable || !nonEmpty(n) || !nonEmpty(e)) throw new AuthorizationError("invalid_id_token");
  try {
    // Only the public RSA members are imported; any other JWK members are ignored.
    const key = createPublicKey({ key: { kty: "RSA", n, e }, format: "jwk" });
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) throw new Error("weak key");
    return key;
  } catch {
    throw new AuthorizationError("invalid_id_token");
  }
}

function decodeSegment(segment: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new AuthorizationError("invalid_id_token");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(segment, "base64url")));
  } catch {
    throw new AuthorizationError("invalid_id_token");
  }
  if (!isRecord(value)) throw new AuthorizationError("invalid_id_token");
  return value;
}

/** Verifies an RS256 ID token against the fixed issuer's JWKS and returns its subject. */
async function verifyIdToken(request: Request, token: string, clientId: string, nonce: string): Promise<string> {
  const parts = token.length <= MAX_ID_TOKEN_LENGTH ? token.split(".") : [];
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[2]!)) throw new AuthorizationError("invalid_id_token");
  const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];
  const header = decodeSegment(encodedHeader);
  if (header.alg !== "RS256" || !nonEmpty(header.kid) || header.crit !== undefined) throw new AuthorizationError("invalid_id_token");
  const claims = decodeSegment(encodedClaims);
  const key = await signingKey(request, header.kid);
  const signed = verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedClaims}`), key, Buffer.from(encodedSignature, "base64url"));
  if (!signed) throw new AuthorizationError("invalid_id_token");

  const now = Date.now() / 1000;
  const { iss, aud, azp, sub, exp, iat, nbf } = claims;
  const audiences = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : [];
  const audienceOk = audiences.includes(clientId) && (audiences.length === 1 || azp === clientId) && (azp === undefined || azp === clientId);
  const timeOk = typeof exp === "number" && exp > now - CLOCK_SKEW_S
    && typeof iat === "number" && iat <= now + CLOCK_SKEW_S
    && (nbf === undefined || (typeof nbf === "number" && nbf <= now + CLOCK_SKEW_S));
  const nonceOk = typeof claims.nonce === "string" && sameSecret(nonce, claims.nonce);
  if (iss !== ISSUER || !audienceOk || !timeOk || !nonceOk || !nonEmpty(sub)) throw new AuthorizationError("invalid_id_token");
  return sub;
}

/**
 * Starts one authorization attempt. Without a registration this is first-time dynamic
 * registration; with one, the saved issued client and verified subject must be reused.
 * `finish` accepts exactly one callback; any later call fails with `already_used`.
 * `finish` returns a verified grant even when plan scopes were withheld; callers must gate
 * inference on `hasPlanAccess`. `requestConsent` adds `prompt=consent` for an explicit
 * re-enable with a saved registration; first-time registration always shows consent.
 * `issuedClient` retries a first-time registration whose code was rejected with the client the
 * provider already issued, instead of registering another one. It has no verified subject yet.
 */
export function beginAuthorization(options: {
  hostId: string;
  redirectUri: string;
  registration?: Registration;
  issuedClient?: string;
  requestConsent?: boolean;
  request?: Request;
  discard?: (clientId: string, refreshToken: string) => Promise<void>;
}): { url: URL; finish(callback: URL): Promise<Grant> } {
  const { hostId, registration } = options;
  const redirect = callbackUri(options.redirectUri);
  if (!nonEmpty(hostId) || !printable(hostId)) throw new AuthorizationError("invalid_options");
  if (registration && (!nonEmpty(registration.clientId) || !printable(registration.clientId)
    || registration.clientId === DYNAMIC_CLIENT || !nonEmpty(registration.subject))) {
    throw new AuthorizationError("invalid_options");
  }
  const { issuedClient } = options;
  if (issuedClient !== undefined && (registration || !nonEmpty(issuedClient) || !printable(issuedClient) || issuedClient === DYNAMIC_CLIENT)) {
    throw new AuthorizationError("invalid_options");
  }
  const knownClient = registration?.clientId ?? issuedClient;
  const request = options.request ?? fetch;
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const startedAt = Date.now();

  const url = new URL(AUTHORIZE_ENDPOINT);
  const params = url.searchParams;
  params.set("client_id", knownClient ?? DYNAMIC_CLIENT);
  if (!knownClient) params.set("agent_name_hint", AGENT_NAME);
  params.set("ext_agent_host_id", hostId);
  params.set("response_type", "code");
  params.set("redirect_uri", redirect.href);
  params.set("scope", [...IDENTITY_SCOPES, ...PLAN_SCOPES].join(" "));
  params.set("resource", RESOURCE);
  params.set("state", state);
  params.set("nonce", nonce);
  params.set("code_challenge_method", "S256");
  params.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  if (registration && options.requestConsent === true) params.set("prompt", "consent");

  let used = false;
  async function finish(callback: URL): Promise<Grant> {
    if (used) throw new AuthorizationError("already_used");
    used = true;
    const result = callbackParams(callback, redirect);
    // State is checked before anything else, including provider errors.
    if (!sameSecret(state, result.get("state") ?? null)) throw new AuthorizationError("state_mismatch");
    const iss = result.get("iss");
    if (iss !== undefined && iss !== ISSUER) throw new AuthorizationError("invalid_callback");
    const code = result.get("code");
    const error = result.get("error");
    if (error !== undefined) {
      if (code !== undefined) throw new AuthorizationError("invalid_callback");
      throw new AuthorizationError(error === "access_denied" ? "access_denied" : "authorization_failed");
    }
    if (!nonEmpty(code)) throw new AuthorizationError("invalid_callback");

    const returnedClient = result.get("client_id");
    let clientId: string;
    if (knownClient) {
      if (returnedClient !== undefined && returnedClient !== knownClient) throw new AuthorizationError("client_mismatch");
      clientId = knownClient;
    } else {
      if (!nonEmpty(returnedClient) || returnedClient === DYNAMIC_CLIENT || !printable(returnedClient)) {
        throw new AuthorizationError("registration_incomplete");
      }
      clientId = returnedClient;
    }

    const requestedAt = Date.now();
    const tokens = await exchangeCode(request, new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect.href,
      resource: RESOURCE,
    })).catch((error: unknown) => {
      if (!(error instanceof AuthorizationError)) throw error;
      // Documented recovery: discard the code, retry with the issued client kept for this attempt.
      const failure = !registration && error.code === "invalid_grant" ? new AuthorizationError("invalid_grant", clientId) : error;
      if (error.diagnostic) {
        const redact = (text: string) => [code, verifier, state, nonce, clientId]
          .reduce((out, secret) => out.split(secret).join("[redacted]"), text).replace(/[^\x20-\x7e]/g, "?").slice(0, 300);
        const { description } = error.diagnostic;
        failure.diagnostic = {
          ...error.diagnostic,
          ...(typeof description === "string" && { description: redact(description) }),
          elapsedMs: Date.now() - startedAt,
          codeLength: code.length,
          // A mangled copy (decoded escapes, spaces for '+') shows up here without revealing the code.
          codeSymbols: [...new Set(code.replace(/[A-Za-z0-9]/g, ""))].sort().join(""),
          callbackKeys: [...result.keys()].sort().join(","),
        };
      }
      throw failure;
    });
    let subject: string;
    try {
      subject = await verifyIdToken(request, tokens.idToken, clientId, nonce);
      if (registration && subject !== registration.subject) throw new AuthorizationError("identity_mismatch");
    } catch (error) {
      if (tokens.refreshToken) await options.discard?.(clientId, tokens.refreshToken);
      throw error;
    }
    return {
      clientId,
      subject,
      accessToken: tokens.accessToken,
      // Omitted rather than undefined so `"refreshToken" in grant` stays meaningful.
      ...(tokens.refreshToken !== undefined && { refreshToken: tokens.refreshToken }),
      idToken: tokens.idToken,
      expiresAt: requestedAt + tokens.expiresIn * 1000,
      scopes: tokens.scopes,
    };
  }
  return { url, finish };
}
