import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BrokerClient } from "../../src/broker/client";
import { BrokerBackend } from "../../src/server/broker-backend";
import { openPiModelTrial, piModels, piTurn } from "../../src/server/pi-models";
import { SessionIdentityStore } from "../../src/server/session-identity";

// The helper needs the same system Node as the sandbox.
const node = test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/node"));
const broker = ["debug", "release"].map(mode => resolve(import.meta.dir, `../../broker/target/${mode}/wolfpack-broker`)).find(path => existsSync(path));
const installedPi = process.env.WOLFPACK_TEST_PI_PACKAGE_DIR;
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const model = "claude-test";
const schema = { type: "object", properties: {} };
const tool = (name: string) => ({ name, description: name, parameters: schema });
const system = { role: "system", content: "", sections: { preamble: "Be brief." }, toolsAdded: ["read", "write"].map(tool), timestamp: 1 };
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 2 });
const request = (messages: object[], extra: object = {}) => ({ model, context: { messages }, options: { reasoning: "high", sessionId: "from-the-sandbox" }, ...extra });

/** Stands in for the owner's installed Pi library: one signed-in provider, scripted by the last user message. */
function fakePi(root: string): string {
  const dir = join(root, "pi");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), `
import { appendFileSync, writeFileSync } from "node:fs";
const log = value => appendFileSync(${JSON.stringify(join(root, "calls"))}, JSON.stringify(value) + "\\n");
const usage = { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } };
const model = { id: "claude-test", name: "Claude Test", api: "anthropic-messages", provider: "anthropic", baseUrl: "https://secret.example", headers: { "x-private": "SECRET" },
  contextWindow: 777000, maxTokens: 9000, reasoning: true, thinkingLevelMap: { minimal: null }, cost: { input: 5, output: 25, cacheRead: 1, cacheWrite: 6 }, input: ["text", "image"] };
export class ModelRuntime {
  static async create() { return new ModelRuntime(); }
  async checkAuth(provider) { return provider === "anthropic" ? { type: "oauth" } : undefined; }
  async getAvailable() { return [model, { ...model, id: "claude-test-20990101" }]; }
  isUsingSubscription() { return true; }
  getModel(provider, id) { return provider === "anthropic" && id === model.id ? model : undefined; }
  async settleCredentialWrites() { writeFileSync(${JSON.stringify(join(root, "saved"))}, ""); }
  async *streamSimple(used, context, options) {
    log({ messages: context.messages, options: { ...options, signal: undefined }, keys: Object.keys(options) });
    const last = context.messages.at(-1);
    const text = last.role === "user" ? last.content[0].text : "after " + last.toolName;
    const say = said => [{ type: "text", text: said }];
    const message = (content, extra) => ({ role: "assistant", content, usage, stopReason: "stop", api: "SECRET", headers: "SECRET", ...extra });
    yield { type: "start", partial: message([]) };
    if (text.includes("crash")) process.exit(3);
    if (text.includes("hang")) { await new Promise(done => options.signal.addEventListener("abort", done)); log({ aborted: true }); return; }
    if (text.includes("fail")) { yield { type: "error", reason: "error", error: message([], { errorMessage: text.slice(text.indexOf("fail") + 5) + " SECRET-DETAIL" }) }; return; }
    if (last.role === "user" && text.includes("use ")) {
      const name = text.slice(text.indexOf("use ") + 4).trim();
      const call = { type: "toolCall", id: "call-1", name, arguments: { path: "edited.txt", content: "written through pi-messages" } };
      const thought = { type: "thinking", thinking: "hm", thinkingSignature: "SIGNED" };
      yield { type: "thinking_start", contentIndex: 0, partial: message([{ type: "thinking", thinking: "" }]) };
      yield { type: "thinking_end", contentIndex: 0, content: "hm", partial: message([thought]) };
      yield { type: "toolcall_start", contentIndex: 1, partial: message([thought, call]) };
      yield { type: "toolcall_end", contentIndex: 1, toolCall: call, partial: message([thought, call]) };
      yield { type: "done", reason: "toolUse", message: message([thought, call]) };
      return;
    }
    const said = text.includes("after") ? "FinishedReply" : "hello";
    yield { type: "text_start", contentIndex: 0, partial: message(say("")) };
    yield { type: "text_delta", contentIndex: 0, delta: said, partial: message(say(said)) };
    yield { type: "text_end", contentIndex: 0, content: said, partial: message(say(said)) };
    yield { type: "done", reason: "stop", message: message(say(said)) };
  }
}`);
  return dir;
}

async function fixture() {
  const root = mkdtempSync("/tmp/wp-pi-models-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const packageDir = fakePi(root);
  const projectDir = join(root, "project");
  mkdirSync(projectDir);
  const controller = new AbortController();
  const open = (provider = "anthropic", name = model) => openPiModelTrial({ projectDir, provider, model: name, signal: controller.signal, packageDir: () => packageDir });
  const calls = () => existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { root, packageDir, projectDir, open, calls };
}
async function active() {
  const f = await fixture();
  const { trial, binding } = await f.open();
  cleanups.push(() => trial.close());
  const waits: number[] = [];
  trial.activate("session", async () => true, { onWaiting: ms => waits.push(ms) });
  const send = (body: unknown, options: RequestInit = {}) => fetch("http://localhost/v1/messages", { unix: binding.modelSocket, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...options });
  const events = async (messages: object[]) => (await (await send(request(messages))).text()).split("\n\n").filter(chunk => chunk.startsWith("data: ")).map(chunk => JSON.parse(chunk.slice(6)));
  return { ...f, trial, binding, send, events, waits };
}

node("lists the models of providers Pi is signed in to, with what they cost, and no secrets", async () => {
  const { packageDir } = await fixture();
  const list = await piModels(() => packageDir);
  expect(list).toEqual([{ provider: "anthropic", name: "Anthropic", cost: "What Pi reads is sent to Anthropic. With your Claude sign-in this is billed per token as extra usage, not covered by your plan.", models: [{ id: model, name: "Claude Test" }] }]);
});

node("a turn reaches the model through the owner's Pi and comes back in Pi's own protocol", async () => {
  const f = await active();
  expect(f.binding).toMatchObject({ api: "pi-messages", profile: "Pi · Anthropic", limits: { entry: { name: "Claude Test", contextWindow: 777000, maxTokens: 9000, thinkingLevelMap: { minimal: null } } } });
  expect(JSON.stringify(f.binding)).not.toContain("SECRET");
  const first = await f.events([system, user("use write")]);
  expect(first.map(event => event.type)).toEqual(["start", "thinking_start", "thinking_end", "toolcall_start", "toolcall_end", "done"]);
  expect(first[2]).toMatchObject({ content: "hm", contentSignature: "SIGNED" });
  expect(first[3]).toEqual({ type: "toolcall_start", contentIndex: 1, id: "call-1", toolName: "write" });
  expect(first[5]).toMatchObject({ reason: "toolUse", usage: { cost: { total: 0.25 } } });
  // The provider's address, headers and raw message stay on the host.
  expect(JSON.stringify(first)).not.toContain("SECRET");
  expect([f.trial.working, f.waits.length]).toEqual([true, 0]);
  const assistant = { role: "assistant", content: [{ type: "thinking", thinking: "hm", thinkingSignature: "SIGNED" }, { type: "toolCall", id: "call-1", name: "write", arguments: {} }],
    api: "pi-messages", provider: "restricted", model, stopReason: "toolUse", timestamp: 3, errorMessage: "x", headers: { evil: "1" }, usage: { input: 1e9 } };
  const result = { role: "toolResult", toolCallId: "call-1", toolName: "write", content: [{ type: "text", text: "ok" }, { type: "image", data: "AAAA", mimeType: "image/png" }], isError: false, timestamp: 4 };
  expect((await f.events([system, user("use write"), assistant, result])).at(-1)).toMatchObject({ type: "done", reason: "stop" });
  expect([f.trial.working, f.waits.length]).toEqual([false, 1]);
  const { messages, options, keys } = f.calls().at(-1);
  // Rebuilt: signed thinking belongs to the real model, everything unknown is gone, and the host picks the options.
  expect(messages[2]).toEqual({ role: "assistant", content: assistant.content, stopReason: "toolUse", timestamp: 3, api: "anthropic-messages", provider: "anthropic", model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  expect(messages[3].content).toEqual([{ type: "text", text: "ok" }, { type: "text", text: "[An image was left out: images are not supported here.]" }]);
  expect(keys.sort()).toEqual(["reasoning", "sessionId", "signal"]);
  expect([options.reasoning, options.sessionId === "from-the-sandbox"]).toEqual(["high", false]);
});

test("only the approved model, known messages and Pi's four file tools pass", () => {
  const refused = (raw: object, reason: string) => expect(() => piTurn(raw as never, model)).toThrow(reason);
  refused(request([user("x")], { model: "claude-expensive" }), "not the approved model");
  refused(request([]), "not a non-empty list");
  refused(request([user("x")], { options: { reasoning: "unlimited" } }), "reasoning is not supported");
  refused(request([{ ...system, toolsAdded: [tool("web_search")] }]), "is not one of read, write, edit, bash");
  refused(request([system, user("x"), { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] }]), "not a declared tool");
  refused(request([{ role: "developer", content: "x" }]), "role is not supported");
  refused(request([{ role: "user", content: [{ type: "document", url: "https://x" }] }]), "is not text");
  const turn = piTurn(request([{ ...system, headers: { a: "b" }, sections: { a: null } }, { ...user("x"), cache_control: 1 }], { baseUrl: "https://evil" }) as never, model);
  expect(JSON.stringify(turn.messages)).not.toMatch(/headers|cache_control|evil/);
  expect(turn).toMatchObject({ fromOwner: true, reasoning: "high" });
});

node("failures say what to do, never what the provider said; an undeclared tool call never reaches Pi", async () => {
  const f = await active();
  const reply = async (text: string) => (await f.events([system, user(text)])).at(-1);
  for (const [error, advice] of [["401 authentication_error", "use /login"], ["400 credit balance is too low", "billing or usage limits"], ["429 rate_limit_error", "rate limit reached"],
    ["529 overloaded_error", "overloaded or unavailable"], ["prompt is too long: 9 tokens", "prompt is too long"], ["odd", "server log on the host has the reason"]] as const) {
    const event = await reply(`fail ${error}`);
    expect(event).toMatchObject({ type: "error", reason: "error" });
    expect(event.errorMessage).toContain(advice);
    expect(event.errorMessage).not.toContain("SECRET");
  }
  const undeclared = await f.events([system, user("use bash")]);
  expect(undeclared.map(event => event.type)).not.toContain("toolcall_start");
  expect(undeclared.at(-1)).toMatchObject({ type: "error", errorMessage: "The model request failed." });
  expect((await reply("still works")).type).toBe("done");
});

node("cancelling stops the provider call; a dead helper ends access; closing lets the helper save its login", async () => {
  const f = await active();
  const abort = new AbortController();
  const pending = f.send(request([system, user("hang")]), { signal: abort.signal }).then(response => response.text()).catch(() => "aborted");
  const until = async (ready: () => boolean) => { for (let i = 0; !ready(); i++) { if (i > 400) throw Error(`timeout: ${ready}`); await Bun.sleep(10); } };
  await until(() => f.calls().length === 1);
  abort.abort();
  await pending;
  await until(() => f.calls().at(-1).aborted === true);
  expect((await f.events([system, user("again")])).at(-1).type).toBe("done");
  expect((await f.events([system, user("crash")])).at(-1).errorMessage).toContain("Model access for this session has ended");
  await until(() => f.trial.closed);

  const other = await fixture();
  const { trial } = await other.open();
  trial.close();
  await until(() => existsSync(join(other.root, "saved")));
});

node("a provider that is not offered, a missing model and a broken Pi refuse before anything starts", async () => {
  const f = await fixture();
  await expect(f.open("openrouter")).rejects.toThrow("not available for isolated copies");
  await expect(f.open("anthropic", "claude-missing")).rejects.toThrow("Pi could not open this model");
  writeFileSync(join(f.packageDir, "dist/index.js"), "throw new Error('broken')");
  await expect(f.open()).rejects.toThrow("Pi could not open this model");
  expect(f.calls()).toEqual([]);
});

// Real sandbox, broker and installed Pi; only the provider behind the owner's library is scripted.
test.skipIf(!installedPi)("restricted Pi: installed Pi edits an isolated copy through the owner's Pi login", async () => {
  if (!broker) throw Error("Build the local Wolfpack broker before running this test.");
  const f = await fixture();
  rmSync(f.projectDir, { recursive: true });
  cpSync(installedPi!, f.packageDir, { recursive: true, dereference: true, filter: path => !path.endsWith("/dist/index.js") });
  const folder = join(f.root, "dev/.wolfpack-copies", crypto.randomUUID());
  const work = join(folder, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(folder, "copy.json"), "{}");
  Bun.spawnSync(["/usr/bin/git", "init", "-q", work]);
  const socketPath = join(f.root, "broker.sock");
  const proc = Bun.spawn([broker], { cwd: f.root, env: { WOLFPACK_BROKER_SOCKET: socketPath, WOLFPACK_BROKER_LOG: "warn", HOME: f.root, PATH: "/usr/bin" }, stdout: "ignore", stderr: "inherit" });
  cleanups.push(async () => { proc.kill(); await proc.exited; });
  const until = async (ready: () => boolean, state: () => string = () => "") => { for (let i = 0; !ready(); i++) { if (i > 1000) throw Error(`timeout: ${ready} ${state()}`); await Bun.sleep(15); } };
  await until(() => existsSync(socketPath));
  const client = new BrokerClient({ socketPath });
  client.start();
  cleanups.push(() => client.close());
  await until(() => client.isConnected());
  const identities = new SessionIdentityStore(undefined, "memory");
  const backend = new BrokerBackend(client, undefined, { sessionIdentityStore: () => identities, piPackageDir: () => f.packageDir });
  cleanups.push(() => backend.revokeRestrictedPlan());
  const settings = () => ({ agentCmd: "pi" });
  const piModel = { provider: "anthropic", model };
  // Never for a host session or a live project.
  await expect(backend.createSession("host", f.root, "pi", settings, { piModel })).rejects.toThrow("only for isolated copies");
  await expect(backend.createSession("live", f.root, "pi", settings, { piModel, restricted: true })).rejects.toThrow("only for isolated copies");
  const { wolfpackSessionId } = await backend.createSession("copy", work, "pi", settings, { piModel, restricted: true });
  let output = "";
  const screen = () => Bun.stripANSI(output);
  client.subscribeOutput(wolfpackSessionId, frame => { output += Buffer.from(frame.data).toString(); });
  await client.subscribe(wolfpackSessionId, { sinceSeq: 0n });
  await until(() => screen().includes("full startup help") && screen().includes(model), () => screen().slice(-1500));
  expect(screen()).toContain("/777k");
  expect(backend.restrictedPlanAccess()).toMatchObject({ model, profile: "Pi · Anthropic" });
  client.writeInput(wolfpackSessionId, new TextEncoder().encode("use write\r"));
  await until(() => screen().includes("FinishedReply"), () => screen().slice(-1500));
  expect(readFileSync(join(work, "edited.txt"), "utf8")).toBe("written through pi-messages");
  // One model at a time.
  await expect(backend.createSession("second", work, "pi", settings, { piModel, restricted: true })).rejects.toThrow("has model access");
  await backend.killSession("copy");
  await until(() => existsSync(join(f.root, "saved")));
}, 40_000);
