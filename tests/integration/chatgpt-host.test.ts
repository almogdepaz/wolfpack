import { afterEach, expect, jest, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { dlopen, FFIType } from "bun:ffi";
import { chmodSync, closeSync, existsSync, openSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthorizationError } from "../../src/chatgpt/authorization";
import { AccountError, credentialStore, fileSecrets, manageChatGPT, savedPlanLogin, withPlanAccess, type HostOptions } from "../../src/chatgpt/host";

// Real loopback browser callback and signed ID token; no external HTTP. The OS keyring is opt-in.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "wolfpack-account-"));
  roots.push(directory);
  const secrets = new Map<string, string>();
  const attempts: URL[] = [];
  const revoked: string[] = [];
  const responses: Response[] = [];
  const exchanges: string[] = [];
  /** The provider's redirect after consent for one authorization URL, as a browser would receive it. */
  const redirect = (url: URL) => {
    attempts.push(url);
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("code", "fixture-code");
    if (url.searchParams.get("client_id") === "dynamic_agent_client") callback.searchParams.set("client_id", `oaiapp_test${attempts.length}`);
    return callback;
  };
  const options: HostOptions = {
    directory,
    secrets: {
      async get({ name }) { return secrets.get(name) ?? null; },
      async set({ name, value }) { secrets.set(name, value); },
    },
    async open(url) {
      const callback = redirect(url);
      expect(callback.hostname).toBe("127.0.0.1");
      expect(callback.pathname).toBe("/auth/callback");
      expect((await fetch(new URL("/", callback))).status).toBe(404);
      const wrong = new URL(callback);
      wrong.searchParams.set("state", "wrong");
      expect((await fetch(wrong)).status).toBe(400);
      responses.push(await fetch(callback));
    },
    async request(url, init) {
      expect(init.redirect).toBe("error");
      // Bun's verbose fetch logging would print credential-bearing requests.
      expect((init as BunFetchRequestInit).verbose).toBe(false);
      if (url === "https://auth.openai.com/.well-known/jwks.json") {
        return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] });
      }
      const body = new URLSearchParams(String(init.body));
      if (url === "https://auth.openai.com/api/accounts/oauth/revoke") {
        revoked.push(body.get("token")!);
        return new Response(null, { status: 200 });
      }
      expect(url).toBe("https://auth.openai.com/api/accounts/oauth/token");
      expect(body.get("code")).toBe("fixture-code");
      exchanges.push(body.get("code")!);
      const query = attempts.at(-1)!.searchParams;
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const jwt = encode({ kid: "test", alg: "RS256" }) + "." + encode({
        iss: "https://auth.openai.com", aud: body.get("client_id"), sub: "test-user", nonce: query.get("nonce"), iat: now, exp: now + 300,
      });
      return Response.json({
        id_token: jwt + "." + sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString("base64url"),
        scope: query.get("scope"), token_type: "Bearer", access_token: "fake-access", refresh_token: `fake-refresh-${attempts.length}`, expires_in: 600,
      });
    },
  };
  return { options, secrets, attempts, revoked, responses, exchanges, redirect };
}

test("loopback authorization persists isolated profiles, reuses the host and preserves the registration across sign-out", async () => {
  const { options, secrets, attempts, revoked, responses } = fixture();
  const opened = Promise.withResolvers<void>();
  const open = options.open;
  options.open = url => open(url).then(opened.resolve, opened.reject);
  expect(await manageChatGPT("status", "personal", options)).toBe("signed-out");
  expect(await manageChatGPT("login", "personal", options)).toBe("saved");
  await opened.promise;
  expect(responses[0].status).toBe(200);
  expect(responses[0].headers.get("cache-control")).toBe("no-store");
  expect(await responses[0].text()).not.toContain("fixture-code");
  expect(await manageChatGPT("status", "personal", options)).toBe("saved");
  expect(await manageChatGPT("login", "work", options)).toBe("saved");
  expect(secrets.size).toBe(2);
  expect(await manageChatGPT("logout", "personal", options)).toBe("revoked");
  expect(revoked).toEqual(["fake-refresh-1"]);
  expect(Array.from(secrets.values()).join("")).not.toContain("fake-refresh-1");
  expect(await manageChatGPT("status", "work", options)).toBe("saved");
  expect(await manageChatGPT("status", "personal", options)).toBe("signed-out");
  expect(await manageChatGPT("login", "personal", options)).toBe("saved");
  expect(new Set(attempts.map(url => url.searchParams.get("ext_agent_host_id"))).size).toBe(1);
  expect(attempts.map(url => url.searchParams.get("client_id"))).toEqual(["dynamic_agent_client", "dynamic_agent_client", "oaiapp_test1"]);
  for (const file of readdirSync(options.directory)) {
    expect(readFileSync(join(options.directory, file), "utf8")).not.toMatch(/fake-|test-user|oaiapp_|fixture-code/);
  }
});

const linux = test.skipIf(process.platform !== "linux");

linux("Linux keeps credentials in owner-only files named by hash, not in a keyring that may need an unlock prompt", async () => {
  const { options } = fixture();
  const store = fileSecrets(options.directory);
  expect(credentialStore(options.directory)).not.toBe(Bun.secrets);
  const files = { ...options, secrets: store };
  expect(await manageChatGPT("login", "personal", files)).toBe("saved");
  expect(await manageChatGPT("status", "personal", files)).toBe("saved");
  expect(await withPlanAccess("personal", files, async token => token)).toBe("fake-access");
  const dir = join(options.directory, "credentials");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  const [file, ...rest] = readdirSync(dir);
  expect(rest).toEqual([]);
  expect(file).toMatch(/^[0-9a-f]{64}\.json$/);
  expect(statSync(join(dir, file!)).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, file!), "utf8")).toContain("fake-refresh-1");
  // Tokens stay out of the host file and any other path.
  expect(readFileSync(join(options.directory, "host.json"), "utf8")).not.toMatch(/fake-|oaiapp_/);
  expect(await manageChatGPT("logout", "personal", files)).toBe("revoked");
  expect(readFileSync(join(dir, file!), "utf8")).not.toContain("fake-");
  expect(await manageChatGPT("status", "personal", files)).toBe("signed-out");
});

test("the picker hint reports only a saved, renewable plan login and never locks, renews or writes", async () => {
  const { options, secrets } = fixture();
  expect(await savedPlanLogin("personal", options)).toBe(false);
  expect(await manageChatGPT("login", "personal", options)).toBe("saved");
  const [name, saved] = [...secrets.entries()][0]!;
  mkdirSync(join(options.directory, "account.lock"));
  expect(await savedPlanLogin("personal", options)).toBe(true);
  rmdirSync(join(options.directory, "account.lock"));
  expect(await savedPlanLogin("work", options)).toBe(false);
  const grant = JSON.parse(saved);
  secrets.set(name, JSON.stringify({ ...grant, refreshPending: true }));
  expect(await savedPlanLogin("personal", options)).toBe(false);
  secrets.set(name, JSON.stringify({ ...grant, scopes: ["openid"], refreshToken: undefined }));
  expect(await savedPlanLogin("personal", options)).toBe(false);
  secrets.set(name, "not json");
  expect(await savedPlanLogin("personal", options)).toBe(false);
  expect(secrets.get(name)).toBe("not json");
});

linux("a credential file or directory others can read, or a symlink, is refused rather than used", async () => {
  const { options } = fixture();
  const store = fileSecrets(options.directory);
  const key = { service: "svc", name: "host:profile" };
  expect(await store.get(key)).toBeNull();
  await store.set({ ...key, value: "secret-value" });
  expect(await store.get(key)).toBe("secret-value");
  const dir = join(options.directory, "credentials");
  const [file] = readdirSync(dir);
  chmodSync(join(dir, file!), 0o640);
  await expect(store.get(key)).rejects.toThrow("not private");
  chmodSync(join(dir, file!), 0o600);
  chmodSync(dir, 0o750);
  await expect(store.get(key)).rejects.toThrow("not private");
  await expect(store.set({ ...key, value: "other" })).rejects.toThrow("not private");
  chmodSync(dir, 0o700);
  const target = join(options.directory, "elsewhere");
  writeFileSync(target, "planted", { mode: 0o600 });
  rmSync(join(dir, file!));
  symlinkSync(target, join(dir, file!));
  await expect(store.get(key)).rejects.toThrow("not private");
});

test("a callback completes sign-in even when the browser opener runs until the browser exits", async () => {
  const { options } = fixture();
  const browserClosed = Promise.withResolvers<void>();
  const signIn = manageChatGPT("login", "personal", {
    ...options, async open(url) {
      await options.open(url);
      await browserClosed.promise;
      throw Error("browser closed after sign-in");
    },
  });
  const deadline = setTimeout(() => browserClosed.resolve(), 1000);
  try {
    expect(await signIn).toBe("saved");
  } finally {
    clearTimeout(deadline);
    browserClosed.resolve();
  }
});

test("an identity-only sign-in has no plan access; explicit retry requests consent for the same registration", async () => {
  const { options, attempts, revoked } = fixture();
  const request = options.request!;
  const identityOnly: HostOptions = {
    ...options, async request(url, init) {
      const response = await request(url, init);
      if (!url.endsWith("/oauth/token")) return response;
      const tokens = await response.json();
      return Response.json({ ...tokens, refresh_token: undefined, scope: "openid profile email" });
    },
  };
  expect(await manageChatGPT("login", "personal", identityOnly)).toBe("plan-disabled");
  expect(await manageChatGPT("status", "personal", options)).toBe("plan-disabled");
  expect(await manageChatGPT("login", "personal", options)).toBe("saved");
  expect(attempts[1].searchParams.get("client_id")).toBe("oaiapp_test1");
  expect(attempts[1].searchParams.get("prompt")).toBe("consent");
  expect(await manageChatGPT("login", "work", identityOnly)).toBe("plan-disabled");
  expect(await manageChatGPT("logout", "work", options)).toBe("signed-out");
  expect(revoked).toEqual([]);
});

test("keyring failure never falls back to disk; cancellation and failed reauthorization leave the previous grant intact", async () => {
  const { options, secrets, revoked } = fixture();
  await manageChatGPT("login", "test", options);
  const saved = Array.from(secrets.values());
  const denied = { ...options, open: async (url: URL) => {
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("error", "access_denied");
    await fetch(callback);
  } };
  await expect(manageChatGPT("login", "test", denied)).rejects.toThrow();
  await expect(manageChatGPT("login", "test", { ...options, open: async () => {}, timeoutMs: 20 })).rejects.toThrow();
  const locked = { ...options, secrets: { ...options.secrets, async set() { throw Error("locked"); } } };
  await expect(manageChatGPT("login", "test", locked)).rejects.toThrow();
  expect(revoked).toEqual(["fake-refresh-2"]);
  expect(Array.from(secrets.values())).toEqual(saved);
  expect(await manageChatGPT("logout", "test", { ...options, request: async () => new Response(null, { status: 400 }) })).toBe("unconfirmed");
  expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
});

test("an unverifiable new session is revoked without replacing the last verified profile", async () => {
  const { options, secrets, revoked } = fixture();
  await manageChatGPT("login", "test", options);
  const saved = Array.from(secrets.values());
  const request = options.request!;
  await expect(manageChatGPT("login", "test", {
    ...options, async request(url, init) {
      if (url.endsWith("/jwks.json")) return Response.json({ keys: [] });
      return request(url, init);
    },
  })).rejects.toThrow();
  expect(revoked).toEqual(["fake-refresh-2"]);
  expect(Array.from(secrets.values())).toEqual(saved);
});

// Use a unique service as well as a fresh host id: never read or replace a Wolfpack account.
test.skipIf(process.env.WOLFPACK_TEST_NATIVE_KEYRING !== "1")("native keyring saves, renews and clears only a synthetic profile", async () => {
  const { options, revoked } = fixture();
  const request = options.request!;
  options.request = async (url, init) => {
    if (!url.endsWith("/oauth/token")) return request(url, init);
    if (new URLSearchParams(String(init.body)).get("grant_type") === "refresh_token") return Response.json(ROTATED);
    const issued = await request(url, init);
    return Response.json({ ...await issued.json(), expires_in: 120 });
  };
  const service = `wolfpack-test-${crypto.randomUUID()}`;
  const names = new Set<string>();
  options.secrets = {
    get({ name }) { return Bun.secrets.get({ service, name }); },
    set({ name, value }) {
      names.add(name);
      return Bun.secrets.set({ service, name, value });
    },
  };
  try {
    expect(await manageChatGPT("login", "fixture", options)).toBe("saved");
    expect(await manageChatGPT("status", "fixture", options)).toBe("saved");
    expect(await withPlanAccess("fixture", options, async token => token)).toBe("fresh-access");
    expect(await manageChatGPT("logout", "fixture", options)).toBe("revoked");
    expect(revoked).toEqual(["fresh-refresh"]);
    expect(await manageChatGPT("status", "fixture", options)).toBe("signed-out");
  } finally {
    for (const name of names) {
      await Bun.secrets.delete({ service, name });
      expect(await Bun.secrets.get({ service, name })).toBeNull();
    }
  }
}, 60_000);

test("aborting during token exchange discards and revokes the new grant, then releases the account lock", async () => {
  const { options, secrets, revoked } = fixture();
  const controller = new AbortController();
  const request = options.request!;
  await expect(manageChatGPT("login", "test", {
    ...options, signal: controller.signal,
    async request(url, init) {
      if (url.endsWith("/oauth/token")) {
        await expect(manageChatGPT("logout", "test", options)).rejects.toThrow();
        controller.abort();
      }
      return request(url, init);
    },
  })).rejects.toThrow();
  expect(revoked).toEqual(["fake-refresh-1"]);
  expect(secrets.size).toBe(0);
  expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
});

const PLAN_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const ROTATED = { access_token: "fresh-access", refresh_token: "fresh-refresh", token_type: "Bearer", expires_in: 3600, scope: PLAN_SCOPE };

/** A saved plan grant expiring in `expiresInMs`; refresh-token requests go to `refresh` and nowhere else. */
async function planFixture(expiresInMs: number, refresh: (body: URLSearchParams) => Response | Promise<Response> = () => {
  throw Error("unexpected refresh");
}) {
  const fx = fixture();
  expect(await manageChatGPT("login", "test", fx.options)).toBe("saved");
  const [name, raw] = [...fx.secrets][0]!;
  fx.secrets.set(name, JSON.stringify({ ...JSON.parse(raw), expiresAt: Date.now() + expiresInMs }));
  const refreshes: URLSearchParams[] = [];
  let writes = 0;
  const { request, secrets } = fx.options;
  fx.options.request = async (url, init) => {
    const body = new URLSearchParams(String(init.body));
    if (url !== "https://auth.openai.com/api/accounts/oauth/token" || body.get("grant_type") !== "refresh_token") return request!(url, init);
    expect(init.redirect).toBe("error");
    expect((init as BunFetchRequestInit).verbose).toBe(false);
    refreshes.push(body);
    return refresh(body);
  };
  fx.options.secrets = { ...secrets, async set(item) { writes++; return secrets.set(item); } };
  const record = () => JSON.parse(fx.secrets.get(name)!);
  return { ...fx, refreshes, record, writes: () => writes };
}

async function refused(promise: Promise<unknown>) {
  const error = await promise.then(() => undefined, (error: unknown) => error);
  expect(error instanceof AccountError || error instanceof AuthorizationError).toBe(true);
  expect((error as Error).message).not.toMatch(/fake-|fresh-/);
  return (error as Error).message;
}

const unused = async (): Promise<never> => { throw Error("plan access must not be used"); };
const linuxOnly = test.skipIf(process.platform !== "linux");

test("a stalled plan keyring read times out, releases the account and ignores its late result", async () => {
  const { options, refreshes, writes } = await planFixture(60 * 60_000);
  const pending = Promise.withResolvers<string | null>();
  let used = false;
  const operation = withPlanAccess("test", {
    ...options, timeoutMs: 20, secrets: { ...options.secrets, get: () => pending.promise },
  }, async () => { used = true; });
  try {
    await expect(Promise.race([operation, Bun.sleep(500)])).rejects.toThrow("keyring timed out");
    expect(await manageChatGPT("status", "test", options)).toBe("saved");
  } finally {
    pending.resolve(null);
  }
  expect(used).toBe(false);
  expect(refreshes).toEqual([]);
  expect(writes()).toBe(0);
});

test("plan use does not hold the account lock: status and another use work meanwhile, and sign-out ends it", async () => {
  const { options, refreshes } = await planFixture(60 * 60_000);
  expect(await withPlanAccess("test", options, async (token, _login, signal) => {
    // A model turn can stream for minutes; the account must stay manageable meanwhile.
    expect(await manageChatGPT("status", "test", options)).toBe("saved");
    expect(await withPlanAccess("test", options, async other => other)).toBe("fake-access");
    expect(signal.aborted).toBe(false);
    expect(await manageChatGPT("logout", "test", options)).toBe("revoked");
    expect(signal.aborted).toBe(true);
    return token;
  })).toBe("fake-access");
  expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
  await expect(withPlanAccess("test", options, unused)).rejects.toThrow(AccountError);
  expect(refreshes).toEqual([]);
});

test("plan access fails with its use and contacts no provider for a fresh token", async () => {
  const { options, refreshes } = await planFixture(60 * 60_000);
  await expect(withPlanAccess("test", options, async () => { throw Error("use failed"); })).rejects.toThrow("use failed");
  expect(refreshes).toEqual([]);
  expect(await manageChatGPT("status", "test", options)).toBe("saved");
});

// Real processes that hold the lock and are killed at random; recoveries race each other and new arrivals.
linuxOnly("processes killed while holding the account lock never let two processes hold it at once", async () => {
  const { options } = await planFixture(60 * 60_000);
  const { directory } = options;
  const host = join(import.meta.dir, "../../src/chatgpt/host.ts");
  const worker = `
    import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
    const { AccountError, withPlanAccess } = await import(${JSON.stringify(host)});
    const directory = ${JSON.stringify(directory)}, marker = directory + "/inside", end = Number(process.argv[1]);
    const record = JSON.stringify({ idToken: "i", accessToken: "g", refreshToken: "r", clientId: "c", subject: "s",
      expiresAt: Date.now() + 3600e3, scopes: ["openid", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"] });
    // Running user code: not a zombie and not exiting (PF_EXITING, set before the kernel drops its locks).
    const alive = pid => { try { const f = readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1].split(" "); return f[0] !== "Z" && f[0] !== "X" && (Number(f[6]) & 4) === 0; } catch { return false; } };
    const options = { directory, secrets: { async get() { return record; }, async set() {} }, async open() {} };
    while (Date.now() < end) {
      try {
        await withPlanAccess("test", options, async () => {
          let other = 0;
          try { other = Number(readFileSync(marker, "utf8")); } catch {}
          if (other && other !== process.pid && alive(other)) appendFileSync(directory + "/overlaps", process.pid + " with " + other + "\\n");
          writeFileSync(marker, String(process.pid));
          if (Math.random() < 0.05) process.kill(process.pid, "SIGKILL");
          await Bun.sleep(Math.random() * 2);
          if (readFileSync(marker, "utf8") === String(process.pid)) rmSync(marker, { force: true });
        }, { exclusive: true });
        appendFileSync(directory + "/done", ".");
      } catch (error) {
        // Busy is the expected loser's outcome; anything else fails this worker visibly.
        if (!(error instanceof AccountError) || !/busy/.test(error.message)) throw error;
      }
    }`;
  const end = Date.now() + 10_000;
  let kills = 0;
  const failures: string[] = [];
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (Date.now() < end) {
      const child = Bun.spawn([process.execPath, "-e", worker, String(end)], { stdout: "ignore", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (child.signalCode === "SIGKILL") kills++;
      else if (code !== 0) failures.push(stderr.slice(-500));
    }
  }));
  expect(failures).toEqual([]);
  expect(kills).toBeGreaterThan(20);
  expect(readFileSync(join(directory, "done"), "utf8").length).toBeGreaterThan(100);
  expect(existsSync(join(directory, "overlaps")) ? readFileSync(join(directory, "overlaps"), "utf8") : "").toBe("");
}, 30_000);

test("a lock left by a killed process is recovered; a live or unidentified owner keeps the account busy", async () => {
  const { options, secrets } = await planFixture(60 * 60_000);
  const lock = join(options.directory, "account.lock");
  // A real second process holds the lock inside an account operation, as a server does mid-renewal.
  const holder = Bun.spawn([process.execPath, "-e", `
    const { manageChatGPT } = await import(${JSON.stringify(join(import.meta.dir, "../../src/chatgpt/host.ts"))});
    await manageChatGPT("status", "test", { directory: ${JSON.stringify(options.directory)}, timeoutMs: 600_000,
      secrets: { get: () => new Promise(() => {}), async set() {} } });`], { stdout: "ignore", stderr: "inherit" });
  try {
    // Wait until the live child holds the lock: then the account is busy.
    const deadline = Date.now() + 10_000;
    let message = "";
    while (!/locked/.test(message) && Date.now() < deadline) {
      message = await manageChatGPT("status", "test", options).then(String, (error: Error) => error.message);
      if (!/locked/.test(message)) await Bun.sleep(20);
    }
    expect(message).toMatch(/locked/);
    expect(await refused(withPlanAccess("test", options, unused))).toMatch(/busy/);
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
  }
  // An interrupted renewal stays blocked by its own marker, not by the dead owner's lock.
  const [name, raw] = [...secrets][0]!;
  secrets.set(name, JSON.stringify({ ...JSON.parse(raw), refreshPending: true }));
  expect(await manageChatGPT("status", "test", options)).toBe("refresh-uncertain");
  expect(await refused(withPlanAccess("test", options, unused))).not.toMatch(/busy/);
  // An older version's directory lock may still be held by that version; it is never taken.
  mkdirSync(lock);
  expect(await refused(manageChatGPT("status", "test", options))).toMatch(/locked/);
  rmdirSync(lock);
}, 20_000);

test("plan access never signs in or falls back without verified plan credentials", async () => {
  const { options, attempts } = fixture();
  await expect(withPlanAccess("Bad name", options, unused)).rejects.toThrow();
  await refused(withPlanAccess("test", options, unused));
  const request = options.request!;
  const identityOnly: HostOptions = {
    ...options, async request(url, init) {
      const response = await request(url, init);
      if (!url.endsWith("/oauth/token")) return response;
      return Response.json({ ...await response.json(), refresh_token: undefined, scope: "openid profile email" });
    },
  };
  expect(await manageChatGPT("login", "test", identityOnly)).toBe("plan-disabled");
  expect(await refused(withPlanAccess("test", options, unused))).toMatch(/plan/);
  expect(await manageChatGPT("login", "other", options)).toBe("saved");
  expect(await manageChatGPT("logout", "other", options)).toBe("revoked");
  await refused(withPlanAccess("other", options, unused));
  expect(attempts.length).toBe(2);
});

test("a plan operation pinned to a prior login cannot use a new grant for the same profile", async () => {
  const { options } = await planFixture(60 * 60_000);
  const login = await withPlanAccess("test", options, async (_, id) => id);
  expect(typeof login).toBe("string");
  expect(login).not.toMatch(/fake-|test-user/);
  expect(await manageChatGPT("logout", "test", options)).toBe("revoked");
  expect(await manageChatGPT("login", "test", options)).toBe("saved");
  await expect(withPlanAccess("test", { ...options, expectedLogin: login }, unused)).rejects.toThrow("login changed");
});

test("near expiry marks the refresh pending, refreshes once and saves the rotated set before use", async () => {
  let pending: unknown;
  const fx = await planFixture(60_000, () => {
    pending = fx.record().refreshPending;
    return Response.json(ROTATED);
  });
  const { options, refreshes, record, writes } = fx;
  const before = record();
  expect(await withPlanAccess("test", options, async token => {
    expect(record().refreshToken).toBe("fresh-refresh");
    return token;
  })).toBe("fresh-access");
  expect(pending).toBe(true);
  expect(refreshes.map(body => Object.fromEntries(body))).toEqual([{
    grant_type: "refresh_token", client_id: before.clientId, refresh_token: "fake-refresh-1", resource: "https://api.openai.com/v1",
  }]);
  expect(writes()).toBe(2);
  expect(record()).toEqual({ ...before, accessToken: "fresh-access", refreshToken: "fresh-refresh", expiresAt: record().expiresAt });
  expect(record().expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
  expect(await withPlanAccess("test", options, async token => token)).toBe("fresh-access");
  expect(refreshes.length).toBe(1);
});

test("refresh failures are classified by documented code and never use, reuse or log a possibly consumed token", async () => {
  type Saved = "kept" | "marked" | "cleared" | "replaced";
  const cases: [name: string, respond: () => Response, status: string, saved: Saved, retried: boolean][] = [
    ["server error", () => new Response("fake-refresh-1 upstream", { status: 503 }), "saved", "kept", true],
    ["rate limited", () => new Response(null, { status: 429 }), "saved", "kept", true],
    ["request timeout", () => new Response(null, { status: 408 }), "saved", "kept", true],
    ["invalid client", () => Response.json({ error: "invalid_client", error_description: "fake-refresh-1" }, { status: 401 }), "saved", "kept", true],
    ["invalid grant", () => Response.json({ error: "invalid_grant", error_description: "fake-refresh-1 reused" }, { status: 400 }), "signed-out", "cleared", false],
    ["reused", () => Response.json({ error: { code: "refresh_token_reused", message: "fake-refresh-1" } }, { status: 401 }), "signed-out", "cleared", false],
    ["unknown refusal", () => Response.json({ error: "invalid_request" }, { status: 400 }), "refresh-uncertain", "marked", false],
    ["unreadable refusal", () => new Response("fake-refresh-1", { status: 400 }), "refresh-uncertain", "marked", false],
    ["network", () => { throw TypeError("fetch failed fake-refresh-1"); }, "refresh-uncertain", "marked", false],
    ["malformed", () => new Response("{fresh-refresh", { status: 200 }), "refresh-uncertain", "marked", false],
    ["no rotation", () => Response.json({ ...ROTATED, refresh_token: undefined }), "refresh-uncertain", "marked", false],
    ["unchanged refresh token", () => Response.json({ ...ROTATED, refresh_token: "fake-refresh-1" }), "refresh-uncertain", "marked", false],
    ["gateway timeout", () => new Response(null, { status: 504 }), "refresh-uncertain", "marked", false],
    ["gateway error", () => new Response(null, { status: 502 }), "refresh-uncertain", "marked", false],
    ["reduced scope", () => Response.json({ ...ROTATED, scope: "openid profile email offline_access" }), "plan-disabled", "replaced", false],
    ["identity only", () => Response.json({ ...ROTATED, refresh_token: undefined, scope: "openid profile email" }), "plan-disabled", "replaced", false],
  ];
  for (const [name, respond, status, saved, retried] of cases) {
    const { options, revoked, record, refreshes } = await planFixture(60_000, respond);
    const before = record();
    await refused(withPlanAccess("test", options, unused));
    const after = record();
    const expected = { kept: before, marked: { ...before, refreshPending: true }, cleared: { clientId: before.clientId, subject: before.subject } };
    expect([name, saved === "replaced" ? after.accessToken : after]).toEqual([name, saved === "replaced" ? "fresh-access" : expected[saved]]);
    expect([name, await manageChatGPT("status", "test", options)]).toEqual([name, status]);
    await refused(withPlanAccess("test", options, unused));
    expect([name, refreshes.length, revoked]).toEqual([name, retried ? 2 : 1, []]);
  }
});

test("a malformed successful grant revokes its unusable replacement and keeps renewal blocked", async () => {
  const { options, refreshes, revoked } = await planFixture(60_000, () => Response.json({ ...ROTATED, scope: undefined }));
  await refused(withPlanAccess("test", options, unused));
  expect(revoked).toEqual(["fresh-refresh"]);
  expect(await manageChatGPT("status", "test", options)).toBe("refresh-uncertain");
  await refused(withPlanAccess("test", options, unused));
  expect(refreshes.length).toBe(1);
});

test("an uncertain refresh blocks reuse and revoking the old token cannot confirm remote sign-out", async () => {
  const { options, refreshes, revoked } = await planFixture(60_000, () => { throw TypeError("connection reset"); });
  expect(await refused(withPlanAccess("test", options, unused))).toMatch(/sign in again/i);
  expect(await refused(withPlanAccess("test", options, unused))).toMatch(/sign in again/i);
  expect(refreshes.length).toBe(1);
  expect(await manageChatGPT("status", "test", options)).toBe("refresh-uncertain");
  expect(await manageChatGPT("logout", "test", options)).toBe("unconfirmed");
  expect(revoked).toEqual(["fake-refresh-1"]);
  expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
  expect(await manageChatGPT("login", "test", options)).toBe("saved");
  expect(await withPlanAccess("test", options, async token => token)).toBe("fake-access");
  expect(refreshes.length).toBe(1);
});

test("an unwritable pending marker prevents the refresh request", async () => {
  const { options, refreshes, record } = await planFixture(60_000, () => Response.json(ROTATED));
  const before = record();
  const { set } = options.secrets;
  options.secrets = { ...options.secrets, async set(item) {
    if (item.value.includes("refreshPending")) throw Error("keyring locked");
    return set(item);
  } };
  await refused(withPlanAccess("test", options, unused));
  expect(refreshes).toEqual([]);
  expect(record()).toEqual(before);
});

test("a failed keyring restore after a temporary refusal reports blocked renewal, not a retry", async () => {
  const { options, refreshes } = await planFixture(60_000, () => new Response(null, { status: 503 }));
  const { set } = options.secrets;
  options.secrets = { ...options.secrets, async set(item) {
    if (!item.value.includes("refreshPending")) throw Error("keyring locked");
    return set(item);
  } };
  expect(await refused(withPlanAccess("test", options, unused))).toMatch(/sign in again/i);
  expect(await manageChatGPT("status", "test", options)).toBe("refresh-uncertain");
  await refused(withPlanAccess("test", options, unused));
  expect(refreshes.length).toBe(1);
});

test("a keyring failure after rotation revokes the unsaved replacement and leaves the consumed token blocked", async () => {
  const { options, revoked, refreshes, record } = await planFixture(60_000, () => Response.json(ROTATED));
  const { set } = options.secrets;
  options.secrets = { ...options.secrets, async set(item) {
    if (item.value.includes("fresh-access")) throw Error("keyring locked fresh-access");
    return set(item);
  } };
  await refused(withPlanAccess("test", options, unused));
  expect(revoked).toEqual(["fresh-refresh"]);
  expect(record()).toMatchObject({ refreshToken: "fake-refresh-1", refreshPending: true });
  expect(await manageChatGPT("status", "test", options)).toBe("refresh-uncertain");
  await refused(withPlanAccess("test", options, unused));
  expect(refreshes.length).toBe(1);
});

test("cancellation never interrupts an in-flight rotation and prevents use", async () => {
  const controller = new AbortController();
  const { options, refreshes, record, revoked } = await planFixture(60_000, () => {
    controller.abort();
    return Response.json(ROTATED);
  });
  const before = record();
  await expect(withPlanAccess("test", { ...options, signal: AbortSignal.abort() }, unused)).rejects.toMatchObject({ name: "AbortError" });
  expect(refreshes).toEqual([]);
  expect(record()).toEqual(before);
  await expect(withPlanAccess("test", { ...options, signal: controller.signal }, unused)).rejects.toMatchObject({ name: "AbortError" });
  expect(record()).toMatchObject({ refreshToken: "fresh-refresh" });
  expect(record().refreshPending).toBeUndefined();
  expect(revoked).toEqual([]);
  expect(await withPlanAccess("test", options, async token => token)).toBe("fresh-access");
  expect(refreshes.length).toBe(1);
});

/** Asks the kernel: a non-blocking flock on the account lock file fails while someone holds it. */
function lockHeld(directory: string): boolean {
  const path = join(directory, "account.flock");
  if (!existsSync(path)) return false;
  const { symbols } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6",
    { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  const fd = openSync(path, "r");
  try {
    if (symbols.flock(fd, 2 | 4) !== 0) return true;
    symbols.flock(fd, 8);
    return false;
  } finally {
    closeSync(fd);
  }
}
const settled = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return done;
};

test("Settings sign-in completes only with the pasted callback; a loopback GET shows static copy instructions", async () => {
  const { options, secrets, exchanges, redirect } = fixture();
  const logins: string[] = [];
  const settings: HostOptions = {
    ...options,
    async open() { throw Error("Settings sign-in must not launch a browser"); },
    onLoginSaved(login) {
      expect(lockHeld(options.directory)).toBe(true);
      logins.push(login);
    },
    async receiveCallback(url, signal) {
      const before = [exchanges.length, [...secrets.values()], logins.length, false];
      expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
      expect([...url.searchParams.keys()].filter(key => /hint/.test(key))).toEqual(url.searchParams.get("client_id") === "dynamic_agent_client" ? ["agent_name_hint"] : []);
      const callback = redirect(url);
      // Same-host browser redirect: the listener holds the port but never completes the sign-in itself.
      const page = await fetch(callback);
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("set-cookie")).toBeNull();
      const text = await page.text();
      expect(text).toMatch(/address/i);
      expect(text).not.toContain("fixture-code");
      expect(text).not.toContain(url.searchParams.get("state")!);
      expect((await fetch(new URL("/", callback))).status).toBe(404);
      await Bun.sleep(50);
      expect([exchanges.length, [...secrets.values()], logins.length, signal.aborted]).toEqual(before);
      return callback;
    },
  };
  expect(await manageChatGPT("login", "personal", settings)).toBe("saved");
  expect(exchanges.length).toBe(1);
  expect(logins.length).toBe(1);
  expect(logins[0]).not.toMatch(/fake-|test-user|oaiapp_/);
  expect(await withPlanAccess("personal", options, async (_, login) => login)).toBe(logins[0]!);
  expect(await manageChatGPT("login", "personal", settings)).toBe("saved");
  expect(logins.length).toBe(2);
  expect(logins[1]).not.toBe(logins[0]);
});

test("a rejected first-time code is retried with the issued client, kept only in memory for this host and profile", async () => {
  const { options, secrets, attempts, redirect } = fixture();
  const request = options.request!;
  let reject = true;
  options.request = async (url, init) => {
    if (reject && url.endsWith("/oauth/token")) { reject = false; return Response.json({ error: "invalid_grant" }, { status: 400 }); }
    return request(url, init);
  };
  const settings: HostOptions = { ...options, async receiveCallback(url) { return redirect(url); } };
  const error = await manageChatGPT("login", "personal", settings).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AuthorizationError);
  expect((error as AuthorizationError).code).toBe("invalid_grant");
  expect(secrets.size).toBe(0);
  for (const file of readdirSync(options.directory)) {
    expect(readFileSync(join(options.directory, file), "utf8")).not.toMatch(/oaiapp_/);
  }
  expect(await manageChatGPT("login", "personal", settings)).toBe("saved");
  // Another profile has no rejected attempt and still registers normally.
  expect(await manageChatGPT("login", "work", settings)).toBe("saved");
  expect(attempts.map(url => [url.searchParams.get("client_id"), url.searchParams.has("agent_name_hint")])).toEqual([
    ["dynamic_agent_client", true], ["oaiapp_test1", false], ["dynamic_agent_client", true],
  ]);
  expect(await manageChatGPT("status", "personal", options)).toBe("saved");
});

test("a Settings sign-in that only reaches the loopback listener times out without exchange, save or authority", async () => {
  const { options, secrets, exchanges, redirect } = fixture();
  let received: AbortSignal | undefined;
  let callback: URL | undefined;
  await expect(manageChatGPT("login", "test", {
    ...options, timeoutMs: 300,
    onLoginSaved() { throw Error("nothing was saved"); },
    async receiveCallback(url, signal) {
      received = signal;
      callback = redirect(url);
      expect((await fetch(callback)).status).toBe(200);
      return new Promise<URL>(() => {}); // Ignores its signal: the host deadline still applies.
    },
  })).rejects.toThrow();
  expect(received?.aborted).toBe(true);
  expect([exchanges.length, secrets.size]).toEqual([0, 0]);
  await expect(fetch(callback!)).rejects.toThrow();
  expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
});

test("a cancelled, failed or mismatched Settings callback saves nothing and releases the account", async () => {
  const { options, secrets, exchanges, revoked, redirect } = fixture();
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  await expect(manageChatGPT("login", "test", {
    ...options, signal: controller.signal,
    receiveCallback(_url, signal) {
      received = signal;
      controller.abort();
      return new Promise<URL>(() => {});
    },
  })).rejects.toThrow();
  expect(received?.aborted).toBe(true);
  await expect(manageChatGPT("login", "test", { ...options, async receiveCallback() { throw Error("form closed"); } })).rejects.toThrow("form closed");
  await expect(manageChatGPT("login", "test", { ...options, receiveCallback() { throw Error("sync failure"); } })).rejects.toThrow("sync failure");
  const tampered: ((callback: URL) => void)[] = [
    callback => { callback.port = String(Number(callback.port) + 1); },
    callback => { callback.hostname = "localhost"; },
    callback => { callback.pathname = "/auth/other"; },
    callback => { callback.searchParams.set("state", "wrong"); },
    callback => { callback.searchParams.append("code", "second"); },
    callback => { callback.hash = "x"; },
  ];
  for (const tamper of tampered) {
    expect(await refused(manageChatGPT("login", "test", {
      ...options, async receiveCallback(url) {
        const callback = redirect(url);
        tamper(callback);
        return callback;
      },
    }))).not.toContain("fixture-code");
  }
  expect([exchanges.length, secrets.size, revoked.length]).toEqual([0, 0, 0]);
  expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
});

test("the saved-login hook reports identity-only and plan sign-ins only after the keyring save", async () => {
  const { options, revoked } = fixture();
  const request = options.request!;
  const identityOnly: HostOptions = {
    ...options, async request(url, init) {
      const response = await request(url, init);
      if (!url.endsWith("/oauth/token")) return response;
      return Response.json({ ...await response.json(), refresh_token: undefined, scope: "openid profile email" });
    },
  };
  const logins: string[] = [];
  const onLoginSaved = (login: string) => { logins.push(login); };
  expect(await manageChatGPT("login", "test", { ...identityOnly, onLoginSaved })).toBe("plan-disabled");
  expect(logins.length).toBe(1);
  expect(await manageChatGPT("status", "test", { ...options, expectedLogin: logins[0]! })).toBe("plan-disabled");
  const locked = { ...options, onLoginSaved, secrets: { ...options.secrets, async set() { throw Error("locked"); } } };
  await expect(manageChatGPT("login", "test", locked)).rejects.toThrow();
  expect(logins.length).toBe(1);
  expect(revoked).toEqual(["fake-refresh-2"]);
  expect(await manageChatGPT("login", "test", { ...options, onLoginSaved })).toBe("saved");
  expect(logins.length).toBe(2);
  expect(await withPlanAccess("test", options, async (_, login) => login)).toBe(logins[1]!);
});

test("Settings status and sign-out are pinned to the login they saved, even after a CLI re-login", async () => {
  const { options, secrets, revoked } = fixture();
  let saved: string | undefined;
  expect(await manageChatGPT("login", "test", { ...options, onLoginSaved(login) { saved = login; } })).toBe("saved");
  const pinned: HostOptions = { ...options, expectedLogin: saved! };
  expect(await manageChatGPT("status", "test", pinned)).toBe("saved");
  expect(await refused(manageChatGPT("status", "test", { ...options, expectedLogin: "other" }))).toMatch(/login changed/);
  expect(await manageChatGPT("login", "test", options)).toBe("saved");
  const before = [...secrets.values()];
  expect(await refused(manageChatGPT("status", "test", pinned))).toMatch(/login changed/);
  expect(await refused(manageChatGPT("logout", "test", pinned))).toMatch(/login changed/);
  await expect(withPlanAccess("test", pinned, unused)).rejects.toThrow("login changed");
  expect(revoked).toEqual([]);
  expect([...secrets.values()]).toEqual(before);
  expect(await manageChatGPT("status", "test", options)).toBe("saved");
  const current = await withPlanAccess("test", options, async (_, login) => login);
  expect(await manageChatGPT("logout", "test", { ...options, expectedLogin: current })).toBe("revoked");
  expect(revoked).toEqual(["fake-refresh-2"]);
  expect(await manageChatGPT("status", "test", pinned)).toBe("signed-out");
});

test("a stalled management keyring read honors cancellation and its own deadline, not the callback deadline", async () => {
  const { options } = fixture();
  expect(await manageChatGPT("login", "test", options)).toBe("saved");
  const pending = Promise.withResolvers<string | null>();
  const stalled: HostOptions = { ...options, timeoutMs: 20, secrets: { ...options.secrets, get: () => pending.promise } };
  const controller = new AbortController();
  const cancelled = manageChatGPT("logout", "test", { ...stalled, signal: controller.signal });
  controller.abort();
  try {
    await expect(Promise.race([cancelled, Bun.sleep(500)])).rejects.toMatchObject({ name: "AbortError" });
    expect(await manageChatGPT("status", "test", options)).toBe("saved");
    jest.useFakeTimers();
    try {
      const status = manageChatGPT("status", "test", stalled);
      jest.advanceTimersByTime(14_999);
      expect(await settled(status)).toBe(false);
      jest.advanceTimersByTime(1);
      await expect(status).rejects.toThrow("keyring timed out");
    } finally {
      jest.useRealTimers();
    }
  } finally {
    pending.resolve(null);
  }
  expect(lockHeld(options.directory)).toBe(false);
  expect(await manageChatGPT("status", "test", options)).toBe("saved");
});

test("a Settings sign-in waits for its callback and exchanges the code without holding the account lock", async () => {
  const { options, redirect } = fixture();
  expect(await manageChatGPT("login", "test", options)).toBe("saved");
  const request = options.request!;
  const logins: string[] = [];
  expect(await manageChatGPT("login", "test", {
    ...options, onLoginSaved(login) { logins.push(login); },
    async request(url, init) {
      if (url.endsWith("/oauth/token")) expect(lockHeld(options.directory)).toBe(false);
      return request(url, init);
    },
    async receiveCallback(url) {
      expect(lockHeld(options.directory)).toBe(false);
      expect(await manageChatGPT("status", "test", options)).toBe("saved");
      expect(await withPlanAccess("test", options, async token => token)).toBe("fake-access");
      // Another profile is a separate keyring record and does not invalidate this sign-in.
      expect(await manageChatGPT("login", "other", options)).toBe("saved");
      return redirect(url);
    },
  })).toBe("saved");
  expect(logins.length).toBe(1);
  expect(await withPlanAccess("test", options, async (_, login) => login)).toBe(logins[0]!);
  expect(await manageChatGPT("status", "other", options)).toBe("saved");
});

test("a Settings sign-in is refused and its new grant revoked when the account changes while it waits", async () => {
  type Fixture = ReturnType<typeof fixture>;
  const changes: [name: string, change: (fx: Fixture) => Promise<unknown> | void][] = [
    ["CLI re-login", fx => manageChatGPT("login", "test", fx.options)],
    ["CLI sign-out", fx => manageChatGPT("logout", "test", fx.options)],
    ["renewal", fx => {
      const [name, raw] = [...fx.secrets][0]!;
      fx.secrets.set(name, JSON.stringify({ ...JSON.parse(raw), accessToken: "fake-renewed" }));
    }],
    ["host id removed", fx => rmSync(join(fx.options.directory, "host.json"))],
    ["host id replaced", fx => writeFileSync(join(fx.options.directory, "host.json"), JSON.stringify(`urn:uuid:${crypto.randomUUID()}`))],
  ];
  for (const [name, change] of changes) {
    const fx = fixture();
    expect(await manageChatGPT("login", "test", fx.options)).toBe("saved");
    let changed: string[] = [];
    let issued = "";
    let saved = false;
    const message = await refused(manageChatGPT("login", "test", {
      ...fx.options, onLoginSaved() { saved = true; },
      async receiveCallback(url) {
        await change(fx);
        changed = [...fx.secrets.values()];
        const callback = fx.redirect(url);
        issued = `fake-refresh-${fx.attempts.length}`;
        return callback;
      },
    }));
    expect([name, message]).toEqual([name, expect.stringMatching(/changed/)]);
    expect([name, fx.revoked.at(-1), saved, [...fx.secrets.values()]]).toEqual([name, issued, false, changed]);
    expect([name, lockHeld(fx.options.directory)]).toEqual([name, false]);
  }
});

test("a Settings sign-in that finds the account busy at commit revokes its unsaved grant and reports unconfirmed revocation", async () => {
  const { options, secrets, revoked, redirect } = fixture();
  const lock = join(options.directory, "account.lock");
  let saved = false;
  const busy = (extra: Partial<HostOptions> = {}) => manageChatGPT("login", "test", {
    ...options, ...extra, onLoginSaved() { saved = true; },
    async receiveCallback(url) {
      mkdirSync(lock);
      return redirect(url);
    },
  });
  try {
    expect(await refused(busy())).toMatch(/not saved because the account changed, was busy/);
    expect([revoked, secrets.size, saved]).toEqual([["fake-refresh-1"], 0, false]);
    rmdirSync(lock);
    const request = options.request!;
    expect(await refused(busy({
      async request(url, init) {
        if (url.endsWith("/revoke")) return new Response(null, { status: 503 });
        return request(url, init);
      },
    }))).toMatch(/unconfirmed/);
    expect([secrets.size, saved]).toEqual([0, false]);
  } finally {
    if (existsSync(lock)) rmdirSync(lock);
  }
  expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
});

test("cancelling a Settings sign-in during token exchange revokes the unsaved grant and leaves the account free", async () => {
  const { options, secrets, revoked, redirect } = fixture();
  const controller = new AbortController();
  const request = options.request!;
  await expect(manageChatGPT("login", "test", {
    ...options, signal: controller.signal,
    async receiveCallback(url) { return redirect(url); },
    async request(url, init) {
      if (url.endsWith("/oauth/token")) {
        expect(await manageChatGPT("status", "test", options)).toBe("signed-out");
        controller.abort();
      }
      return request(url, init);
    },
  })).rejects.toThrow();
  expect([revoked, secrets.size, lockHeld(options.directory)]).toEqual([["fake-refresh-1"], 0, false]);
});
