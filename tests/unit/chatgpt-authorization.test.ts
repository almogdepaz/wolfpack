import { describe, expect, test } from "bun:test";
import { createHash, createHmac, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { AuthorizationError, beginAuthorization, hasPlanAccess, type Grant, type Registration } from "../../src/chatgpt/authorization";

// Synthetic fixtures only: no provider traffic, no real credentials.
const issuer = "https://auth.openai.com";
const authorizeUrl = "https://auth.openai.com/api/accounts/authorize";
const tokenUrl = "https://auth.openai.com/api/accounts/oauth/token";
const jwksUrl = "https://auth.openai.com/.well-known/jwks.json";
const resource = "https://api.openai.com/v1";
const redirectUri = "http://127.0.0.1:1455/auth/callback";
const hostId = "urn:uuid:00000000-0000-4000-8000-000000000001";
const issuedClient = "oaiapp_synthetic_client";
const subject = "user-synthetic-subject";
const planScope = "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke";
const secrets = { code: "synthetic-code-SECRET", access: "synthetic-access-SECRET", refresh: "synthetic-refresh-SECRET" };

const trusted = generateKeyPairSync("rsa", { modulusLength: 2048 });
const untrusted = generateKeyPairSync("rsa", { modulusLength: 2048 });
const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
const kid = "synthetic-kid";

function jwk(key: KeyObject, id: string, extra: Record<string, unknown> = {}) {
  return { ...key.export({ format: "jwk" }), kid: id, use: "sig", alg: "RS256", ...extra };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function signToken(claims: Record<string, unknown>, options: { key?: KeyObject; header?: Record<string, unknown> } = {}) {
  const header = options.header ?? { alg: "RS256", typ: "JWT", kid };
  const data = `${b64(header)}.${b64(claims)}`;
  const signature = createSign("RSA-SHA256").update(data).sign(options.key ?? trusted.privateKey).toString("base64url");
  return `${data}.${signature}`;
}

type Captured = { url: string; init: RequestInit };
type Scenario = {
  claims?: (base: Record<string, unknown>) => Record<string, unknown>;
  idToken?: (claims: Record<string, unknown>) => string;
  tokenBody?: (base: Record<string, unknown>) => unknown;
  tokenResponse?: () => Response;
  jwks?: unknown;
  jwksResponse?: () => Response;
  audience?: string;
};

function harness(scenario: Scenario = {}) {
  const calls: Captured[] = [];
  let nonce = "";
  const request = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === tokenUrl) {
      if (scenario.tokenResponse) return scenario.tokenResponse();
      const now = Math.floor(Date.now() / 1000);
      const body = new URLSearchParams(String(init.body));
      const audience = scenario.audience ?? body.get("client_id");
      const base = { iss: issuer, aud: audience, sub: subject, nonce, iat: now, exp: now + 3600, email: "user@example.com" };
      const claims = scenario.claims ? scenario.claims(base) : base;
      const idToken = scenario.idToken ? scenario.idToken(claims) : signToken(claims);
      const tokens = { access_token: secrets.access, refresh_token: secrets.refresh, id_token: idToken, token_type: "Bearer", expires_in: 3600, scope: planScope };
      return Response.json(scenario.tokenBody ? scenario.tokenBody(tokens) : tokens);
    }
    if (url === jwksUrl) {
      if (scenario.jwksResponse) return scenario.jwksResponse();
      return Response.json(scenario.jwks ?? { keys: [jwk(trusted.publicKey, kid)] });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const start = (registration?: Registration, issuedClient?: string) => {
    const attempt = beginAuthorization({ hostId, redirectUri, registration, issuedClient, request });
    nonce = attempt.url.searchParams.get("nonce") ?? "";
    return attempt;
  };
  return { calls, start };
}

function callback(attempt: { url: URL }, params: Record<string, string> | [string, string][], base = redirectUri) {
  const url = new URL(base);
  const entries = Array.isArray(params) ? params : Object.entries(params);
  for (const [key, value] of entries) url.searchParams.append(key, value === "$state" ? attempt.url.searchParams.get("state")! : value);
  return url;
}

const firstCallback = { code: secrets.code, state: "$state", client_id: issuedClient, scope: planScope };
const returning: Registration = { clientId: issuedClient, subject };

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AuthorizationError);
    const message = (error as Error).message;
    for (const secret of Object.values(secrets)) expect(message).not.toContain(secret);
    return error as AuthorizationError;
  }
  throw new Error("expected rejection");
}

describe("authorization URL", () => {
  test("first-time registration uses the dynamic client, host id, name hint, PKCE S256 and fresh unique params", () => {
    const { start } = harness();
    const attempt = start();
    const url = attempt.url;
    expect(`${url.origin}${url.pathname}`).toBe(authorizeUrl);
    const keys = [...url.searchParams.keys()];
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual(["agent_name_hint", "client_id", "code_challenge", "code_challenge_method", "ext_agent_host_id", "nonce", "redirect_uri", "resource", "response_type", "scope", "state"]);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toMatchObject({
      client_id: "dynamic_agent_client",
      agent_name_hint: "Wolfpack",
      ext_agent_host_id: hostId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource,
      code_challenge_method: "S256",
    });
    for (const key of ["state", "nonce", "code_challenge"]) expect(params[key]).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    const other = start().url.searchParams;
    for (const key of ["state", "nonce", "code_challenge"]) expect(other.get(key)).not.toBe(params[key]);
  });

  test("returning sign-in reuses the issued client without name or identity hints", () => {
    const { start } = harness();
    const params = start(returning).url.searchParams;
    expect(params.get("client_id")).toBe(issuedClient);
    expect(params.get("ext_agent_host_id")).toBe(hostId);
    for (const key of ["agent_name_hint", "id_token_hint", "login_hint", "prompt"]) expect(params.has(key)).toBe(false);
  });

  test("explicit consent is requested only when asked for with a saved registration", () => {
    const consent = beginAuthorization({ hostId, redirectUri, registration: returning, requestConsent: true }).url.searchParams;
    expect(consent.getAll("prompt")).toEqual(["consent"]);
    expect(consent.get("client_id")).toBe(issuedClient);
    expect(consent.get("scope")).toBe("openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
    expect(beginAuthorization({ hostId, redirectUri, registration: returning, requestConsent: false }).url.searchParams.has("prompt")).toBe(false);
    // First-time registration always shows consent; never mint an extra dynamic client for it.
    const first = beginAuthorization({ hostId, redirectUri, requestConsent: true }).url.searchParams;
    expect(first.has("prompt")).toBe(false);
    expect(first.get("client_id")).toBe("dynamic_agent_client");
  });

  test.each([
    "http://localhost:1455/auth/callback",
    "https://127.0.0.1:1455/auth/callback",
    "http://127.0.0.1/auth/callback",
    "http://127.0.0.1:80/auth/callback",
    "http://127.0.0.1:0/auth/callback",
    "http://127.0.0.1:1455/callback",
    "http://127.0.0.1:1455/auth/callback/",
    "http://127.0.0.1:1455/auth/callback?x=1",
    "http://127.0.0.1:1455/auth/callback#x",
    "http://user@127.0.0.1:1455/auth/callback",
    "http://127.0.0.1:01455/auth/callback",
    "http://[::1]:1455/auth/callback",
    "not a url",
  ])("rejects non-canonical redirect %s", (uri) => {
    expect(() => beginAuthorization({ hostId, redirectUri: uri })).toThrow(AuthorizationError);
  });

  test("rejects empty host ids and dynamic or empty registrations", () => {
    expect(() => beginAuthorization({ hostId: "", redirectUri })).toThrow(AuthorizationError);
    expect(() => beginAuthorization({ hostId: "a\nb", redirectUri })).toThrow(AuthorizationError);
    expect(() => beginAuthorization({ hostId, redirectUri, registration: { clientId: "dynamic_agent_client", subject } })).toThrow(AuthorizationError);
    expect(() => beginAuthorization({ hostId, redirectUri, registration: { clientId: issuedClient, subject: "" } })).toThrow(AuthorizationError);
  });
});

describe("finish", () => {
  test("first-time registration exchanges the code with PKCE and returns the verified grant", async () => {
    const { calls, start } = harness();
    const attempt = start();
    const before = Date.now();
    const grant = await attempt.finish(callback(attempt, firstCallback));
    expect(grant).toMatchObject({ clientId: issuedClient, subject, accessToken: secrets.access, refreshToken: secrets.refresh });
    expect(hasPlanAccess(grant)).toBe(true);
    expect(grant.scopes.sort()).toEqual(planScope.split(" ").sort());
    expect(grant.expiresAt).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
    expect(grant.expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(grant.idToken.split(".")).toHaveLength(3);

    expect(calls.map((call) => call.url)).toEqual([tokenUrl, jwksUrl]);
    for (const call of calls) {
      expect(call.init.redirect).toBe("error");
      expect((call.init as BunFetchRequestInit).verbose).toBe(false);
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
    const exchange = calls[0]!.init;
    expect(exchange.method).toBe("POST");
    expect(new Headers(exchange.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    const body = new URLSearchParams(String(exchange.body));
    const keys = [...body.keys()];
    expect(keys.sort()).toEqual(["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"]);
    expect(Object.fromEntries(body)).toMatchObject({ grant_type: "authorization_code", client_id: issuedClient, code: secrets.code, redirect_uri: redirectUri, resource });
    const verifier = body.get("code_verifier")!;
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(attempt.url.searchParams.get("code_challenge")!);
    expect(calls[1]!.init.method ?? "GET").toBe("GET");
  });

  test("returning sign-in keeps the registered client when the callback omits it", async () => {
    const { calls, start } = harness();
    const attempt = start(returning);
    const grant = await attempt.finish(callback(attempt, { code: secrets.code, state: "$state" }));
    expect(grant.clientId).toBe(issuedClient);
    expect(grant.subject).toBe(subject);
    expect(new URLSearchParams(String(calls[0]!.init.body)).get("client_id")).toBe(issuedClient);
  });

  test("returning sign-in rejects another account", async () => {
    const { start } = harness({ claims: (base) => ({ ...base, sub: "someone-else" }) });
    const attempt = start(returning);
    expect((await rejection(attempt.finish(callback(attempt, { code: secrets.code, state: "$state", client_id: issuedClient })))).code).toBe("identity_mismatch");
  });

  test.each([
    ["state mismatch", { ...firstCallback, state: "forged" }, "state_mismatch"],
    ["missing state", { code: secrets.code, client_id: issuedClient }, "state_mismatch"],
    ["forged error", { error: "access_denied", state: "forged" }, "state_mismatch"],
    ["denied", { error: "access_denied", state: "$state" }, "access_denied"],
    ["provider error", { error: "server_error", error_description: secrets.code, state: "$state" }, "authorization_failed"],
    ["error with code", { error: "access_denied", code: secrets.code, state: "$state" }, "invalid_callback"],
    ["missing code", { state: "$state", client_id: issuedClient }, "invalid_callback"],
    ["missing issued client", { code: secrets.code, state: "$state" }, "registration_incomplete"],
    ["dynamic client echoed", { ...firstCallback, client_id: "dynamic_agent_client" }, "registration_incomplete"],
    ["issuer mix-up", { ...firstCallback, iss: "https://evil.example" }, "invalid_callback"],
  ] as const)("first-time callback %s is rejected before any request", async (_name, params, code) => {
    const { calls, start } = harness();
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, params)))).code).toBe(code);
    expect(calls).toHaveLength(0);
  });

  test("duplicate callback parameters are rejected", async () => {
    const { calls, start } = harness();
    const attempt = start();
    const params: [string, string][] = [["code", secrets.code], ["code", "other"], ["state", "$state"], ["client_id", issuedClient]];
    expect((await rejection(attempt.finish(callback(attempt, params)))).code).toBe("invalid_callback");
    const again = start();
    const states: [string, string][] = [["code", secrets.code], ["state", "$state"], ["state", "$state"], ["client_id", issuedClient]];
    expect((await rejection(again.finish(callback(again, states)))).code).toBe("invalid_callback");
    expect(calls).toHaveLength(0);
  });

  test("callback on another origin or path is rejected", async () => {
    const { start } = harness();
    for (const base of ["http://127.0.0.1:9999/auth/callback", "http://127.0.0.1:1455/other", "http://localhost:1455/auth/callback"]) {
      const attempt = start();
      expect((await rejection(attempt.finish(callback(attempt, firstCallback, base)))).code).toBe("invalid_callback");
    }
  });

  test("returning callback with a different client id is rejected", async () => {
    const { calls, start } = harness();
    const attempt = start(returning);
    expect((await rejection(attempt.finish(callback(attempt, { ...firstCallback, client_id: "oaiapp_other" })))).code).toBe("client_mismatch");
    expect(calls).toHaveLength(0);
  });

  test("finish is one-shot after failure and success", async () => {
    const { start } = harness();
    const failed = start();
    await rejection(failed.finish(callback(failed, { ...firstCallback, state: "forged" })));
    expect((await rejection(failed.finish(callback(failed, firstCallback)))).code).toBe("already_used");
    const succeeded = start();
    await succeeded.finish(callback(succeeded, firstCallback));
    expect((await rejection(succeeded.finish(callback(succeeded, firstCallback)))).code).toBe("already_used");
  });
});

describe("token exchange", () => {
  test("invalid_grant is surfaced without the response body", async () => {
    const { start } = harness({ tokenResponse: () => Response.json({ error: "invalid_grant", error_description: secrets.code }, { status: 400 }) });
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("invalid_grant");
  });

  test("a failed code exchange carries a redacted diagnostic: provider reason, timing and code shape, never secrets", async () => {
    const { start } = harness({ tokenResponse: () => Response.json({
      error: "invalid_grant", error_description: `Code ab+c/d${secrets.code} for ${issuedClient} expired\u0007`,
    }, { status: 400 }) });
    const attempt = start();
    const error = await rejection(attempt.finish(callback(attempt, { ...firstCallback, code: "ab+c/d" + secrets.code })));
    const diagnostic = error.diagnostic!;
    expect(diagnostic).toMatchObject({ status: 400, error: "invalid_grant", codeLength: 6 + secrets.code.length, codeSymbols: "+-/" });
    expect(diagnostic.callbackKeys).toBe("client_id,code,scope,state");
    expect(typeof diagnostic.elapsedMs).toBe("number");
    expect(diagnostic.description).toBe("Code [redacted] for [redacted] expired?");
    const text = JSON.stringify(diagnostic);
    for (const secret of [secrets.code, attempt.url.searchParams.get("state")!, attempt.url.searchParams.get("nonce")!]) expect(text).not.toContain(secret);
    // Unrecognized provider codes are not echoed.
    const odd = harness({ tokenResponse: () => Response.json({ error: { code: "Weird Code!", message: "no" } }, { status: 401 }) });
    const other = odd.start();
    expect((await rejection(other.finish(callback(other, firstCallback)))).diagnostic).toMatchObject({ status: 401, error: "unrecognized", description: "no" });
  });

  test("a rejected first-time code keeps the issued client for the retry; other failures do not", async () => {
    const rejected = harness({ tokenResponse: () => Response.json({ error: "invalid_grant" }, { status: 400 }) });
    const attempt = rejected.start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).issuedClient).toBe(issuedClient);
    const returningAttempt = rejected.start(returning);
    expect((await rejection(returningAttempt.finish(callback(returningAttempt, { code: secrets.code, state: "$state" })))).issuedClient).toBeUndefined();
    const failed = harness({ tokenResponse: () => new Response("busy", { status: 500 }) });
    const other = failed.start();
    expect((await rejection(other.finish(callback(other, firstCallback)))).issuedClient).toBeUndefined();
  });

  test("a retry with a kept issued client skips dynamic registration and still verifies the new identity", async () => {
    const { calls, start } = harness();
    expect(() => start(undefined, "dynamic_agent_client")).toThrow(AuthorizationError);
    expect(() => start(returning, issuedClient)).toThrow(AuthorizationError);
    const params = start(undefined, issuedClient).url.searchParams;
    expect(params.get("client_id")).toBe(issuedClient);
    expect(params.get("ext_agent_host_id")).toBe(hostId);
    for (const key of ["agent_name_hint", "prompt"]) expect(params.has(key)).toBe(false);
    const mismatch = start(undefined, issuedClient);
    expect((await rejection(mismatch.finish(callback(mismatch, { ...firstCallback, client_id: "oaiapp_other" })))).code).toBe("client_mismatch");
    expect(calls).toEqual([]);
    // Reauthorization may omit client_id; the kept client is used for exchange and ID-token audience.
    const retry = start(undefined, issuedClient);
    const grant = await retry.finish(callback(retry, { code: secrets.code, state: "$state", scope: planScope }));
    expect([grant.clientId, grant.subject]).toEqual([issuedClient, subject]);
    expect(new URLSearchParams(String(calls[0]!.init.body)).get("client_id")).toBe(issuedClient);
  });

  test("other token failures and transport errors are generic", async () => {
    const failing = harness({ tokenResponse: () => new Response(secrets.access, { status: 500 }) });
    const attempt = failing.start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("token_request_failed");

    const thrown = harness({ tokenResponse: () => { throw new TypeError(`redirect to ${secrets.code}`); } });
    const next = thrown.start();
    expect((await rejection(next.finish(callback(next, firstCallback)))).code).toBe("token_request_failed");
  });

  test("oversized token responses are rejected", async () => {
    const { start } = harness({ tokenResponse: () => new Response(`{"pad":"${"x".repeat(200_000)}"}`, { headers: { "content-type": "application/json" } }) });
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("invalid_token_response");
  });

  test("streamed token responses without a length are bounded", async () => {
    const chunk = new TextEncoder().encode("x".repeat(16_384));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ > 100) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const { start } = harness({ tokenResponse: () => new Response(body) });
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("invalid_token_response");
    expect(sent).toBeLessThan(10);
  });

  test.each([
    ["missing refresh token", (base: Record<string, unknown>) => ({ ...base, refresh_token: undefined })],
    ["missing access token", (base: Record<string, unknown>) => ({ ...base, access_token: "" })],
    ["non-bearer", (base: Record<string, unknown>) => ({ ...base, token_type: "mac" })],
    ["bad expiry", (base: Record<string, unknown>) => ({ ...base, expires_in: -1 })],
    ["string expiry", (base: Record<string, unknown>) => ({ ...base, expires_in: "3600" })],
    ["fractional expiry", (base: Record<string, unknown>) => ({ ...base, expires_in: 3600.5 })],
    ["empty refresh token without offline access", (base: Record<string, unknown>) => ({ ...base, refresh_token: "", scope: "openid profile email" })],
    ["non-string refresh token without offline access", (base: Record<string, unknown>) => ({ ...base, refresh_token: 1, scope: "openid profile email" })],
    ["missing scope", (base: Record<string, unknown>) => ({ ...base, scope: undefined })],
    ["non-string scope", (base: Record<string, unknown>) => ({ ...base, scope: ["openid"] })],
    ["empty scope", (base: Record<string, unknown>) => ({ ...base, scope: "" })],
    ["scope without openid", (base: Record<string, unknown>) => ({ ...base, scope: "profile email offline_access resource.invoke chatgpt.tokens.use.direct" })],
    ["scope with double space", (base: Record<string, unknown>) => ({ ...base, scope: "openid  profile" })],
    ["scope with leading space", (base: Record<string, unknown>) => ({ ...base, scope: " openid profile" })],
    ["scope with invalid character", (base: Record<string, unknown>) => ({ ...base, scope: "openid pro\"file" })],
    ["not an object", () => ["array"]],
  ])("rejects token response with %s", async (_name, tokenBody) => {
    const { start } = harness({ tokenBody });
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("invalid_token_response");
  });

  test("offline_access requires a refresh token", async () => {
    const { start } = harness({ tokenBody: (base) => ({ ...base, refresh_token: undefined }) });
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("invalid_token_response");
  });

  test.each([
    ["identity only", "openid profile email", false],
    ["no plan scope", "openid profile email offline_access resource.invoke", true],
    ["no resource scope", "openid profile email offline_access chatgpt.tokens.use.direct", true],
    ["plan scope without offline access", "openid profile email resource.invoke chatgpt.tokens.use.direct", false],
  ] as const)("%s returns a verified grant with plan usage disabled", async (_name, scope, refresh) => {
    const { calls, start } = harness({ tokenBody: (base) => ({ ...base, scope, refresh_token: refresh ? secrets.refresh : undefined }) });
    const attempt = start();
    const grant = await attempt.finish(callback(attempt, firstCallback));
    expect(grant).toMatchObject({ clientId: issuedClient, subject, accessToken: secrets.access, scopes: scope.split(" ") });
    expect(grant.refreshToken).toBe(refresh ? secrets.refresh : undefined);
    expect(hasPlanAccess(grant)).toBe(false);
    expect(calls.map((call) => call.url)).toEqual([tokenUrl, jwksUrl]);
  });

  test("returning plan-disabled sign-in keeps the registered client and still checks identity", async () => {
    const disabled = harness({ tokenBody: (base) => ({ ...base, scope: "openid profile email", refresh_token: undefined }) });
    const attempt = disabled.start(returning);
    const grant = await attempt.finish(callback(attempt, { code: secrets.code, state: "$state" }));
    expect(grant).toMatchObject({ clientId: issuedClient, subject });
    expect(hasPlanAccess(grant)).toBe(false);

    const other = harness({ tokenBody: (base) => ({ ...base, scope: "openid profile email", refresh_token: undefined }), claims: (base) => ({ ...base, sub: "someone-else" }) });
    const next = other.start(returning);
    expect((await rejection(next.finish(callback(next, { code: secrets.code, state: "$state" })))).code).toBe("identity_mismatch");
  });

  test.each([
    ["untrusted signature", { idToken: (claims: Record<string, unknown>) => signToken(claims, { key: untrusted.privateKey }) }],
    ["wrong nonce", { claims: (base: Record<string, unknown>) => ({ ...base, nonce: "replayed" }) }],
    ["missing subject", { claims: (base: Record<string, unknown>) => ({ ...base, sub: undefined }) }],
  ] as [string, Scenario][])("plan-disabled grant still rejects %s", async (_name, scenario) => {
    const { start } = harness({ ...scenario, tokenBody: (base) => ({ ...base, scope: "openid profile email", refresh_token: undefined }) });
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("invalid_id_token");
  });

  test("hasPlanAccess requires every plan scope and a refresh token", () => {
    const grant: Grant = { clientId: issuedClient, subject, accessToken: "a", refreshToken: "r", idToken: "i", expiresAt: 0, scopes: planScope.split(" ") };
    expect(hasPlanAccess(grant)).toBe(true);
    expect(hasPlanAccess({ ...grant, refreshToken: "" })).toBe(false);
    expect(hasPlanAccess({ ...grant, refreshToken: undefined })).toBe(false);
    for (const scope of ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"]) {
      expect(hasPlanAccess({ ...grant, scopes: grant.scopes.filter((granted) => granted !== scope) })).toBe(false);
    }
  });
});

describe("ID token validation", () => {
  const now = () => Math.floor(Date.now() / 1000);
  test.each([
    ["untrusted signature", { idToken: (claims: Record<string, unknown>) => signToken(claims, { key: untrusted.privateKey }) }],
    ["tampered payload", { idToken: (claims: Record<string, unknown>) => {
      const [header, , signature] = signToken(claims).split(".");
      return `${header}.${b64({ ...claims, sub: "attacker" })}.${signature}`;
    } }],
    ["alg none", { idToken: (claims: Record<string, unknown>) => `${b64({ alg: "none", kid })}.${b64(claims)}.` }],
    ["HS256 with public key as secret", { idToken: (claims: Record<string, unknown>) => {
      const data = `${b64({ alg: "HS256", kid })}.${b64(claims)}`;
      const secret = trusted.publicKey.export({ format: "pem", type: "spki" });
      return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
    } }],
    ["mislabelled RS384 header", { idToken: (claims: Record<string, unknown>) => signToken(claims, { header: { alg: "RS384", kid } }) }],
    ["unknown kid", { idToken: (claims: Record<string, unknown>) => signToken(claims, { header: { alg: "RS256", kid: "other" } }) }],
    ["missing kid", { idToken: (claims: Record<string, unknown>) => signToken(claims, { header: { alg: "RS256" } }) }],
    ["critical header", { idToken: (claims: Record<string, unknown>) => signToken(claims, { header: { alg: "RS256", kid, crit: ["x"] } }) }],
    ["weak key", { jwks: { keys: [jwk(weak.publicKey, kid)] }, idToken: (claims: Record<string, unknown>) => signToken(claims, { key: weak.privateKey }) }],
    ["duplicate kid", { jwks: { keys: [jwk(trusted.publicKey, kid), jwk(untrusted.publicKey, kid)] } }],
    ["encryption key", { jwks: { keys: [jwk(trusted.publicKey, kid, { use: "enc" })] } }],
    ["malformed", { idToken: () => "a.b" }],
    ["wrong issuer", { claims: (base: Record<string, unknown>) => ({ ...base, iss: "https://evil.example" }) }],
    ["wrong audience", { audience: "oaiapp_other" }],
    ["audience array with foreign azp", { claims: (base: Record<string, unknown>) => ({ ...base, aud: [issuedClient, "oaiapp_other"], azp: "oaiapp_other" }) }],
    ["audience array without azp", { claims: (base: Record<string, unknown>) => ({ ...base, aud: [issuedClient, "oaiapp_other"] }) }],
    ["wrong nonce", { claims: (base: Record<string, unknown>) => ({ ...base, nonce: "replayed" }) }],
    ["missing nonce", { claims: (base: Record<string, unknown>) => ({ ...base, nonce: undefined }) }],
    ["missing subject", { claims: (base: Record<string, unknown>) => ({ ...base, sub: "" }) }],
    ["expired", { claims: (base: Record<string, unknown>) => ({ ...base, exp: now() - 600 }) }],
    ["missing expiry", { claims: (base: Record<string, unknown>) => ({ ...base, exp: undefined }) }],
    ["issued in future", { claims: (base: Record<string, unknown>) => ({ ...base, iat: now() + 3600 }) }],
    ["not yet valid", { claims: (base: Record<string, unknown>) => ({ ...base, nbf: now() + 3600 }) }],
  ] as [string, Scenario][])("rejects %s", async (_name, scenario) => {
    const { start } = harness(scenario);
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("invalid_id_token");
  });

  test("accepts a single-element audience array and matching azp", async () => {
    const { start } = harness({ claims: (base) => ({ ...base, aud: [issuedClient], azp: issuedClient }) });
    const attempt = start();
    expect((await attempt.finish(callback(attempt, firstCallback))).subject).toBe(subject);
  });

  test("JWKS fetch failures are generic", async () => {
    const { start } = harness({ jwksResponse: () => new Response("nope", { status: 503 }) });
    const attempt = start();
    expect((await rejection(attempt.finish(callback(attempt, firstCallback)))).code).toBe("jwks_failed");
  });
});
