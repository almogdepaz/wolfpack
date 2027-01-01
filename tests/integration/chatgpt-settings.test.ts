import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumePlanApproval } from "../../src/chatgpt/approval";
import { chatgptPickerReady, createChatGPTSettings } from "../../src/server/chatgpt-settings";
import { BrokerBackend } from "../../src/server/broker-backend";
import { openRestrictedPlanTrial } from "../../src/server/restricted-plan";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
const linux = test.skipIf(process.platform !== "linux");

async function fixture(backend?: Parameters<typeof createChatGPTSettings>[0]["backend"]) {
  const devDir = mkdtempSync(join(tmpdir(), "wp-chatgpt-settings-"));
  const directory = join(devDir, ".data");
  const runtime = join(devDir, ".pi");
  const project = join(devDir, "demo");
  mkdirSync(project);
  mkdirSync(join(runtime, "dist/bundle"), { recursive: true });
  const entry = join(runtime, "dist/bundle/cli.js");
  writeFileSync(entry, "", { mode: 0o755 });
  symlinkSync(entry, join(runtime, "pi"));
  // Managed startup replaces the process PATH after Bun starts, before serving Settings.
  const original = process.env.PATH;
  process.env.PATH = runtime;
  cleanup.push(() => { process.env.PATH = original; });
  const revoked: string[] = [];
  let catalog = 0;
  const records = new Map<string, string>();
  /** Off: ChatGPT returns an identity-only grant (the person declined plan use). */
  let planAccess = true;
  let signIns = 0;
  let auth: URLSearchParams;
  const stop = new AbortController();
  const host: Parameters<typeof createChatGPTSettings>[2] = {
    directory, secrets: {
      async get({ name }) { return records.get(name) ?? null; },
      async set({ name, value }) { records.set(name, String(value)); },
    },
    async request(url, init) {
      if (url === "https://auth.openai.com/.well-known/jwks.json") {
        return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] });
      }
      if (url === "https://api.openai.com/v1/models") {
        catalog++;
        return Response.json({ models: [{ visibility: "list", slug: "offline", context_window: 200000, supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], default_reasoning_level: "high" }, { visibility: "hidden", slug: "other" }] });
      }
      const form = new URLSearchParams(String(init.body));
      if (url === "https://auth.openai.com/api/accounts/oauth/revoke") {
        revoked.push(form.get("token")!);
        return new Response(null);
      }
      if (url !== "https://auth.openai.com/api/accounts/oauth/token" || form.get("code") !== "synthetic-code") throw Error("unexpected request");
      const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const jwt = encode({ alg: "RS256", kid: "test" }) + "." + encode({
        iss: "https://auth.openai.com", aud: "oaiapp_test", nonce: auth.get("nonce"), sub: "example", iat: now, exp: now + 600,
      });
      return Response.json({ id_token: jwt + "." + sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString("base64url"),
        access_token: "synthetic-access", refresh_token: `synthetic-refresh-${++signIns}`, token_type: "Bearer", expires_in: 3600,
        scope: planAccess ? auth.get("scope") : "openid profile email offline_access" });
    },
  };
  const handler = createChatGPTSettings({ devDir, ...(backend && { backend }) }, stop.signal, host);
  const server = createServer(handler);
  cleanup.push(() => { stop.abort(); server.close(); rmSync(devDir, { recursive: true, force: true }); });
  await new Promise<void>(done => { server.listen(0, "127.0.0.1", done); });
  const address = server.address();
  if (typeof address !== "object" || !address) throw Error("missing fixture listener");
  const base = `http://127.0.0.1:${address.port}`;
  async function post(body: object, status = 200, origin = base) {
    const result = await fetch(`${base}/api/chatgpt`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect(result.headers.get("cache-control")).toBe("no-store");
    const raw = await result.text();
    expect(raw).not.toMatch(/synthetic-|code_verifier|id_token|access_token|refresh_token/);
    expect(result.status, raw).toBe(status);
    return JSON.parse(raw);
  }
  async function start(profile = "personal") {
    const result = await post({ action: "begin", profile });
    auth = new URL(result.url).searchParams;
    const callback = new URL(auth.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: auth.get("state")!, code: "synthetic-code", client_id: "oaiapp_test" }).toString();
    return { action: "finish", key: result.key, callback: callback.href };
  }
  return { post, start, host, directory, project, runtime, revoked, catalog: () => catalog, setPlanAccess(on: boolean) { planAccess = on; } };
}

linux("Settings sign-in saves the login; status, models and one confirmed launch approval need no tab key", async () => {
  const f = await fixture();
  expect(await f.post({ action: "status" })).toEqual({ profile: "personal", status: "signed-out" });
  expect(await chatgptPickerReady(f.host)).toBe(false);
  const finish = await f.start();
  await f.post({ ...finish, key: crypto.randomUUID() }, 403);
  expect(await f.post(finish)).toEqual({ profile: "personal", status: "saved", summary: "Connected as personal." });
  await f.post(finish, 403);
  expect(await chatgptPickerReady(f.host)).toBe(true);
  await f.post({ action: "status" }, 403, "https://sibling.test.ts.net");
  await f.post({ action: "models" }, 403, "https://sibling.test.ts.net");
  expect(f.catalog()).toBe(0);
  expect(await f.post({ action: "status" })).toEqual({ profile: "personal", status: "saved", summary: "Connected as personal." });
  expect(await f.post({ action: "models" })).toEqual({ profile: "personal", models: ["offline"] });
  const launch = { action: "launch", model: "offline", project: "demo", profile: "personal" };
  await f.post(launch, 400);
  await f.post({ ...launch, confirm: true, project: "../demo" }, 400);
  await f.post({ ...launch, confirm: true, key: "x" }, 400);
  await f.post({ ...launch, confirm: true, model: "other" }, 409);
  // Isolated copies are an opt-in; without it no session starts in an existing one either.
  expect((await f.post({ action: "launch", model: "offline", profile: "personal", copy: crypto.randomUUID(), confirm: true }, 409)).error).toContain("Isolated copies are turned off");
  const first = await f.post({ ...launch, confirm: true });
  expect(first.model).toBe("offline");
  // A retry replaces the picker's own unclaimed approval instead of being refused as pending.
  const second = await f.post({ ...launch, confirm: true });
  await expect(consumePlanApproval(f.directory, f.project, first.id)).rejects.toThrow();
  expect(await consumePlanApproval(f.directory, f.project, second.id)).toMatchObject({ profile: "personal", model: "offline", piPackageDir: f.runtime,
    limits: { contextWindow: 200000, reasoningLevels: ["low", "high"], defaultReasoning: "high" } });
  expect((await f.post({ action: "logout", profile: "personal" })).status).toBe("signed-out");
  expect(f.revoked).toEqual(["synthetic-refresh-1"]);
  expect(await chatgptPickerReady(f.host)).toBe(false);
  await f.post({ action: "models" }, 409);
});

linux("the picker launches with the profile last connected in Settings", async () => {
  const f = await fixture();
  expect(await f.post(await f.start("work"))).toEqual({ profile: "work", status: "saved", summary: "Connected as work." });
  expect((await f.post({ action: "status" })).profile).toBe("work");
  const { id } = await f.post({ action: "launch", model: "offline", project: "demo", confirm: true, profile: "work" });
  expect((await consumePlanApproval(f.directory, f.project, id)).profile).toBe("work");
});

linux("a sign-in without plan access becomes the shown profile, and plan use is enabled again without disconnecting", async () => {
  const f = await fixture();
  expect(await f.post(await f.start("personal"))).toEqual({ profile: "personal", status: "saved", summary: "Connected as personal." });
  f.setPlanAccess(false);
  expect(await f.post(await f.start("work"))).toEqual({ profile: "work", status: "plan-disabled", summary: "work is signed in without plan access." });
  // Settings shows and acts on the profile just signed in, not the previous one.
  expect(await f.post({ action: "status" })).toEqual({ profile: "work", status: "plan-disabled", summary: "work is signed in without plan access." });
  f.setPlanAccess(true);
  expect(await f.post(await f.start("work"))).toEqual({ profile: "work", status: "saved", summary: "Connected as work." });
  expect(await f.post({ action: "status" })).toEqual({ profile: "work", status: "saved", summary: "Connected as work." });
  expect(f.revoked).toEqual([]);
});

linux("Disconnect and Start act on the profile the page showed, even after another tab connects a different one", async () => {
  const f = await fixture();
  expect(await f.post(await f.start("personal"))).toEqual({ profile: "personal", status: "saved", summary: "Connected as personal." });
  const shown = (await f.post({ action: "models" })).profile;
  expect(shown).toBe("personal");
  // Another tab connects a second account meanwhile.
  expect(await f.post(await f.start("work"))).toEqual({ profile: "work", status: "saved", summary: "Connected as work." });
  const launch = { action: "launch", model: "offline", project: "demo", confirm: true };
  await f.post(launch, 400);
  const { id } = await f.post({ ...launch, profile: shown });
  expect((await consumePlanApproval(f.directory, f.project, id)).profile).toBe("personal");
  // Disconnecting the shown profile leaves the other tab's connection in place.
  await f.post({ action: "logout" }, 400);
  expect((await f.post({ action: "logout", profile: shown })).profile).toBe("personal");
  expect(f.revoked).toEqual(["synthetic-refresh-1"]);
  expect(await f.post({ action: "status" })).toEqual({ profile: "work", status: "saved", summary: "Connected as work." });
  await f.post({ ...launch, profile: "personal" }, 409);
  expect((await f.post({ action: "logout", profile: "work" })).status).toBe("signed-out");
  expect(await f.post({ action: "status" })).toEqual({ profile: "personal", status: "signed-out" });
});

linux("incorrect, cancelled and superseded callbacks save nothing", async () => {
  const f = await fixture();
  const first = await f.start();
  await f.post({ action: "cancel", key: first.key });
  const second = await f.start();
  await f.post(first, 403);
  await f.post({ ...second, callback: second.callback.replace("127.0.0.1", "localhost") }, 400);
  await f.post({ ...second, callback: second.callback.replace("state=", "state=wrong") }, 409);
  await f.post(second, 403);
  expect(existsSync(join(f.directory, "account.lock"))).toBe(false);
  expect(f.catalog()).toBe(0);
  expect(await f.post({ action: "status" })).toEqual({ profile: "personal", status: "signed-out" });
  expect(await chatgptPickerReady(f.host)).toBe(false);
});

linux("Settings shows which session has model access and stops it without closing the terminal", async () => {
  const sessionId = crypto.randomUUID();
  let active: { sessionId: string; session?: string; model: string; profile: string } | undefined = { sessionId, session: "demo", model: "offline", profile: "personal" };
  const stopped: string[] = [];
  const backend = {
    restrictedPlanAccess: () => active ? [active] : [],
    stopRestrictedPlan(id: string) {
      if (active?.sessionId !== id) return false;
      stopped.push(id);
      active = undefined;
      return true;
    },
  } as unknown as Parameters<typeof createChatGPTSettings>[0]["backend"];
  const f = await fixture(backend);
  expect(await f.post({ action: "access" })).toEqual({ access: [{ sessionId, message: "Model access: active for demo (offline, profile personal)." }] });
  await f.post({ action: "access" }, 403, "https://sibling.test.ts.net");
  await f.post({ action: "stop" }, 400);
  await f.post({ action: "stop", sessionId: "not-a-uuid" }, 400);
  expect((await f.post({ action: "stop", sessionId: crypto.randomUUID() })).stopped).toBe(false);
  expect(stopped).toEqual([]);
  const reply = await f.post({ action: "stop", sessionId });
  expect(reply.stopped).toBe(true);
  expect(reply.message).toMatch(/terminal stays open/);
  expect(stopped).toEqual([sessionId]);
  expect(await f.post({ action: "access" })).toEqual({ access: [] });
});

linux("without a broker, Settings reports no model access", async () => {
  const f = await fixture();
  expect(await f.post({ action: "access" })).toEqual({ access: [] });
});

linux("Disconnect retires the idle model access of that profile only, so a new session can start", async () => {
  const sessionId = crypto.randomUUID();
  const second = crypto.randomUUID();
  let active: { sessionId: string; model: string; profile: string }[] = [];
  const stopped: string[] = [];
  const backend = {
    restrictedPlanAccess: () => active,
    stopRestrictedPlan(id: string) { stopped.push(id); active = active.filter(access => access.sessionId !== id); return true; },
  } as unknown as Parameters<typeof createChatGPTSettings>[0]["backend"];
  const f = await fixture(backend);
  expect(await f.post(await f.start("personal"))).toMatchObject({ status: "saved" });
  expect(await f.post(await f.start("work"))).toMatchObject({ status: "saved" });
  active = [{ sessionId, model: "offline", profile: "work" }, { sessionId: second, model: "offline", profile: "work" }];
  const claude = { sessionId: crypto.randomUUID(), model: "claude", profile: "Pi · Anthropic" };
  active.push(claude);
  await f.post({ action: "logout", profile: "personal" });
  expect(stopped).toEqual([]);
  await f.post({ action: "logout", profile: "work" });
  // Every session of that account, and no other.
  expect(stopped).toEqual([sessionId, second]);
  expect((await f.post({ action: "access" })).access).toMatchObject([{ sessionId: claude.sessionId }]);
});

linux("Disconnect during a turn tells Pi that access ended, then retires the trial", async () => {
  let backend: BrokerBackend | undefined;
  const f = await fixture({
    restrictedPlanAccess: () => backend?.restrictedPlanAccess() ?? [],
    stopRestrictedPlan: (id: string, graceful?: boolean) => backend?.stopRestrictedPlan(id, graceful) ?? false,
  } as unknown as Parameters<typeof createChatGPTSettings>[0]["backend"]);
  expect(await f.post(await f.start("personal"))).toMatchObject({ status: "saved" });
  const started = Promise.withResolvers<void>();
  const { request } = f.host;
  // Same account store as Settings; the provider stalls the turn until it is cancelled.
  const host = { ...f.host, async request(url: string, init: RequestInit) {
    if (!url.endsWith("/responses")) return request!(url, init);
    started.resolve();
    return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
  } };
  const trial = await openRestrictedPlanTrial({ projectDir: f.project, model: "offline", profile: "personal", host, signal: new AbortController().signal });
  cleanup.push(() => trial.close());
  const socket = trial.claim().modelSocket;
  trial.activate(crypto.randomUUID(), async () => true);
  backend = new BrokerBackend({} as never, undefined, { restrictedPlanTrial: trial });
  const turn = fetch("http://localhost/v1/responses", { unix: socket, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "offline", stream: true, store: false, input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }] }) })
    .then(response => response.text(), (error: { code?: string }) => `turn error: ${error.code}`);
  await started.promise;
  await f.post({ action: "logout", profile: "personal" });
  expect(await turn).toContain("restricted_access_ended");
  expect(trial.closed).toBe(true);
  expect(await f.post({ action: "access" })).toEqual({ access: [] });
});
