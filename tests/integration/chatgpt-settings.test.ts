import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumePlanApproval } from "../../src/chatgpt/approval";
import { chatgptPickerReady, createChatGPTSettings } from "../../src/server/chatgpt-settings";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
const linux = test.skipIf(process.platform !== "linux");

async function fixture() {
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
  let record: string | null = null;
  let auth: URLSearchParams;
  const stop = new AbortController();
  const host: Parameters<typeof createChatGPTSettings>[2] = {
    directory, secrets: {
      async get() { return record; },
      async set({ value }) { record = String(value); },
    },
    async request(url, init) {
      if (url === "https://auth.openai.com/.well-known/jwks.json") {
        return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] });
      }
      if (url === "https://api.openai.com/v1/models") {
        catalog++;
        return Response.json({ models: [{ visibility: "list", slug: "offline" }, { visibility: "hidden", slug: "other" }] });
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
        access_token: "synthetic-access", refresh_token: "synthetic-refresh", scope: auth.get("scope"), token_type: "Bearer", expires_in: 3600 });
    },
  };
  const handler = createChatGPTSettings({ devDir }, stop.signal, host);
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
  return { post, start, host, directory, project, runtime, revoked, catalog: () => catalog };
}

linux("Settings sign-in saves the login; status, models and one confirmed launch approval need no tab key", async () => {
  const f = await fixture();
  expect(await f.post({ action: "status" })).toEqual({ profile: "personal", status: "signed-out" });
  expect(await chatgptPickerReady(f.host)).toBe(false);
  const finish = await f.start();
  await f.post({ ...finish, key: crypto.randomUUID() }, 403);
  expect(await f.post(finish)).toEqual({ profile: "personal", status: "saved" });
  await f.post(finish, 403);
  expect(await chatgptPickerReady(f.host)).toBe(true);
  await f.post({ action: "status" }, 403, "https://sibling.test.ts.net");
  await f.post({ action: "models" }, 403, "https://sibling.test.ts.net");
  expect(f.catalog()).toBe(0);
  expect(await f.post({ action: "status" })).toEqual({ profile: "personal", status: "saved" });
  expect(await f.post({ action: "models" })).toEqual({ profile: "personal", models: ["offline"] });
  const launch = { action: "launch", model: "offline", project: "demo" };
  await f.post(launch, 400);
  await f.post({ ...launch, confirm: true, project: "../demo" }, 400);
  await f.post({ ...launch, confirm: true, key: "x" }, 400);
  await f.post({ ...launch, confirm: true, model: "other" }, 409);
  const first = await f.post({ ...launch, confirm: true });
  expect(first.model).toBe("offline");
  // A retry replaces the picker's own unclaimed approval instead of being refused as pending.
  const second = await f.post({ ...launch, confirm: true });
  await expect(consumePlanApproval(f.directory, f.project, first.id)).rejects.toThrow();
  expect(await consumePlanApproval(f.directory, f.project, second.id)).toMatchObject({ profile: "personal", model: "offline", piPackageDir: f.runtime });
  expect((await f.post({ action: "logout" })).status).toBe("signed-out");
  expect(f.revoked).toEqual(["synthetic-refresh"]);
  expect(await chatgptPickerReady(f.host)).toBe(false);
  await f.post({ action: "models" }, 409);
});

linux("the picker launches with the profile last connected in Settings", async () => {
  const f = await fixture();
  expect(await f.post(await f.start("work"))).toEqual({ profile: "work", status: "saved" });
  expect((await f.post({ action: "status" })).profile).toBe("work");
  const { id } = await f.post({ action: "launch", model: "offline", project: "demo", confirm: true });
  expect((await consumePlanApproval(f.directory, f.project, id)).profile).toBe("work");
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
