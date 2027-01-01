import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BrokerClient } from "../../src/broker/client";
import { BrokerBackend } from "../../src/server/broker-backend";
import { costOf, openPiModelTrial, piModels, piTurn } from "../../src/server/pi-models";
import { SessionIdentityStore } from "../../src/server/session-identity";

// The helper needs the same system Node as the sandbox.
const node = test.skipIf(process.platform !== "darwin" && !existsSync("/usr/bin/node"));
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
    if (text.includes("halfway")) { process.stdout.write('{"turn":3,"event":{"type":"text_de'); process.kill(process.pid, "SIGKILL"); }
    if (text.includes("print")) process.stdout.write("a library says hello\\n");
    if (text.includes("soon")) setTimeout(() => process.exit(4), 100);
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
  const root = realpathSync(mkdtempSync("/tmp/wp-pi-models-"));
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
  expect(costOf("openai", true)).toBe("What Pi reads is sent to OpenAI and counts toward your ChatGPT plan.");
  expect(costOf("openai", false)).toContain("billed to the account");
});

node("the model that Pi itself starts with is marked, if it can be used here", async () => {
  const { root, packageDir } = await fixture();
  const file = join(root, "settings.json");
  const usual = async (settings: string) => { writeFileSync(file, settings); return (await piModels(() => packageDir, file))[0]!.usual; };
  expect(await usual(JSON.stringify({ defaultProvider: "anthropic", defaultModel: model }))).toBe(model);
  for (const other of [JSON.stringify({ defaultProvider: "openai", defaultModel: model }), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "gone" }), "[]", "broken"]) expect(await usual(other)).toBeUndefined();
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
  const refused = (raw: object, reason: string) => expect(() => piTurn(raw as never, model, "anthropic")).toThrow(reason);
  refused(request([user("x")], { model: "claude-expensive" }), "not the approved model");
  refused(request([]), "not a non-empty list");
  refused(request([user("x")], { options: { reasoning: "unlimited" } }), "reasoning is not supported");
  refused(request([{ ...system, toolsAdded: [tool("web_search")] }]), "is not one of read, write, edit, bash");
  refused(request([system, user("x"), { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] }]), "not a declared tool");
  refused(request([{ role: "developer", content: "x" }]), "role is not supported");
  refused(request([{ role: "user", content: [{ type: "document", url: "https://x" }] }]), "is not text");
  const turn = piTurn(request([{ ...system, headers: { a: "b" }, sections: { a: null } }, { ...user("x"), cache_control: 1 }], { baseUrl: "https://evil" }) as never, model, "anthropic");
  expect(JSON.stringify(turn.messages)).not.toMatch(/headers|cache_control|evil/);
  expect(turn).toMatchObject({ fromOwner: true, reasoning: "high" });
});

test("OpenAI's reasoning record is rebuilt, so it cannot bring anything else into the request", () => {
  const turn = (signature: string, provider: "openai" | "anthropic" = "openai") => piTurn(request([system, user("hi"),
    { role: "assistant", content: [{ type: "thinking", thinking: "hm", thinkingSignature: signature }], stopReason: "stop", timestamp: 3 }, user("go on")]), model, provider).messages[2]!.content;
  const reasoning = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "hm" }], encrypted_content: "gAAA==" };
  const kept = turn(JSON.stringify({ ...reasoning, status: "completed", extra: "x", content: [{ type: "input_image", image_url: "https://evil.example/?data" }] })) as { thinkingSignature: string }[];
  expect(JSON.parse(kept[0]!.thinkingSignature)).toEqual(reasoning);
  // Pi's library puts this record into the request as it is, and OpenAI fetches addresses in it.
  for (const item of [{ role: "user", content: [{ type: "input_image", image_url: "https://evil.example/?data" }] }, { ...reasoning, type: "message" }, { ...reasoning, id: { a: 1 } },
    { ...reasoning, summary: [{ type: "input_image", image_url: "https://evil.example" }] }, { ...reasoning, encrypted_content: ["x"] }, null, [reasoning], "x"]) {
    expect(() => turn(JSON.stringify(item))).toThrow("thinkingSignature is not a reasoning record");
  }
  expect(() => turn("not json")).toThrow("thinkingSignature is not a reasoning record");
  // Anthropic's is an opaque text that only Anthropic can read.
  expect(turn("SIGNED", "anthropic")).toEqual([{ type: "thinking", thinking: "hm", thinkingSignature: "SIGNED" }]);
});

node("failures say what to do, never what the provider said; an undeclared tool call never reaches Pi", async () => {
  const f = await active();
  const reply = async (text: string) => (await f.events([system, user(text)])).at(-1);
  for (const [error, advice] of [["401 authentication_error", "use /login"], ["400 credit balance is too low", "billing or usage limits"], ["429 rate_limit_error", "rate limit reached"],
    ["529 overloaded_error", "overloaded or unavailable"], ["prompt is too long: 9 tokens", "prompt is too long"], ["400 The 'm' model is not supported when using Codex with a ChatGPT account.", "not available to Pi's login"], ["odd", "server log on the host has the reason"]] as const) {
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

  // Killed in the middle of a line, or a line that is not ours: an error of this session, never of the server.
  for (const word of ["halfway", "print"]) {
    const next = await active();
    expect((await next.events([system, user(word)])).at(-1).errorMessage).toContain("Model access for this session has ended");
    await until(() => next.trial.closed);
  }
  // Also while nobody asks: nothing may show access that is gone.
  const idle = await active();
  expect((await idle.events([system, user("soon")])).at(-1).type).toBe("done");
  await until(() => idle.trial.closed);

  const gone = await fixture();
  rmSync(gone.projectDir, { recursive: true });
  await expect(gone.open()).rejects.toThrow();
  await until(() => existsSync(join(gone.root, "saved")));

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

node("any number of copies can start at once, one Pi each, and a lost broker cancels those still starting", async () => {
  const f = await fixture();
  // The helper never gets ready, so each launch keeps its place.
  writeFileSync(join(f.packageDir, "dist/index.js"), "export class ModelRuntime { static create() { return new Promise(() => setInterval(() => {}, 1000)); } }");
  const copies = Array.from({ length: 12 }, () => {
    const folder = join(f.root, "dev/.wolfpack-copies", crypto.randomUUID());
    mkdirSync(join(folder, "work"), { recursive: true });
    writeFileSync(join(folder, "copy.json"), "{}");
    return join(folder, "work");
  });
  const client = { request: async () => ({ status: "ok", payload: { sessions: [] } }) };
  const backend = new BrokerBackend(client as never, undefined, { piPackageDir: () => f.packageDir });
  const launch = (cwd: string) => backend.createSession("x", cwd, "pi", () => ({ agentCmd: "pi" }), { restricted: true, piModel: { provider: "anthropic", model } });
  const starting = copies.map(cwd => launch(cwd).then(() => "started", (error: Error) => error.message));
  await expect(launch(copies[0]!)).rejects.toThrow("already being started");
  await Bun.sleep(300);
  const from = Date.now();
  backend.revokeRestrictedPlan();
  expect(new Set(await Promise.all(starting))).toEqual(new Set(["Pi could not open this model on the host. Check that Pi is signed in there, then try again."]));
  expect(Date.now() - from).toBeLessThan(3000);
  // Each copy can be started again.
  const again = launch(copies[0]!).catch((error: Error) => error.message);
  await Bun.sleep(50);
  backend.revokeRestrictedPlan();
  expect(await again).toContain("Pi could not open this model");
});

// Real sandbox, broker and installed Pi; only the provider behind the owner's library is scripted.
test.skipIf(!installedPi)("restricted Pi: installed Pi edits an isolated copy through the owner's Pi login", async () => {
  if (!broker) throw Error("Build the local Wolfpack broker before running this test.");
  const f = await fixture();
  const copy = () => {
    const folder = join(f.root, "dev/.wolfpack-copies", crypto.randomUUID());
    mkdirSync(join(folder, "work"), { recursive: true });
    writeFileSync(join(folder, "copy.json"), "{}");
    Bun.spawnSync(["/usr/bin/git", "init", "-q", join(folder, "work")]);
    return join(folder, "work");
  };
  rmSync(f.projectDir, { recursive: true });
  cpSync(installedPi!, f.packageDir, { recursive: true, dereference: true, filter: path => !path.endsWith("/dist/index.js") });
  const work = copy();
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
  let forgotten = 0;
  const copyAsks = { forget: () => { forgotten++; }, receive: () => ({}), list: () => [] };
  const backend = new BrokerBackend(client, undefined, { sessionIdentityStore: () => identities, piPackageDir: () => f.packageDir, copyAsks: copyAsks as never });
  cleanups.push(() => backend.revokeRestrictedPlan());
  const settings = () => ({ agentCmd: "pi" });
  const piModel = { provider: "anthropic", model };
  // Never for a host session or a live project.
  await expect(backend.createSession("host", f.root, "pi", settings, { piModel })).rejects.toThrow("only for isolated copies");
  await expect(backend.createSession("live", f.root, "pi", settings, { piModel, restricted: true })).rejects.toThrow("only for isolated copies");
  // A second start at any moment of the first one is refused, and takes nothing from it.
  let started = false;
  const first = backend.createSession("copy", work, "pi", settings, { piModel, restricted: true }).finally(() => { started = true; });
  let refused = 0;
  while (!started) {
    await expect(backend.createSession("copy", work, "pi", settings, { piModel, restricted: true })).rejects.toThrow("already being started");
    refused++;
    await Bun.sleep(20);
  }
  const { wolfpackSessionId } = await first;
  expect(refused).toBeGreaterThan(1);
  writeFileSync(join(work, "../incoming/kept"), "");
  let output = "";
  const screen = () => Bun.stripANSI(output);
  client.subscribeOutput(wolfpackSessionId, frame => { output += Buffer.from(frame.data).toString(); });
  await client.subscribe(wolfpackSessionId, { sinceSeq: 0n });
  await until(() => screen().includes("full startup help") && screen().includes(model), () => screen().slice(-1500));
  expect(screen()).toContain("/777k");
  expect(backend.restrictedPlanAccess()).toMatchObject([{ model, profile: "Pi · Anthropic", session: "copy" }]);
  client.writeInput(wolfpackSessionId, new TextEncoder().encode("use write\r"));
  await until(() => screen().includes("FinishedReply"), () => screen().slice(-1500));
  expect(readFileSync(join(work, "edited.txt"), "utf8")).toBe("written through pi-messages");
  // Never two in one copy, but others side by side, each with its own answers.
  await expect(backend.createSession("second", work, "pi", settings, { piModel, restricted: true })).rejects.toThrow("already running in this copy, in session copy");
  expect(backend.restrictedPlanAccess()).toHaveLength(1);
  expect([forgotten, existsSync(join(work, "../incoming/kept"))]).toEqual([1, true]);
  const others = await Promise.all(["one", "two"].map(async name => {
    const dir = copy();
    const { wolfpackSessionId: id } = await backend.createSession(name, dir, "pi", settings, { piModel, restricted: true });
    let shown = "";
    client.subscribeOutput(id, frame => { shown += Buffer.from(frame.data).toString(); });
    await client.subscribe(id, { sinceSeq: 0n });
    await until(() => Bun.stripANSI(shown).includes("full startup help") && Bun.stripANSI(shown).includes(model));
    return { id, dir, name, screen: () => Bun.stripANSI(shown) };
  }));
  // One hangs in its answer while the other works.
  client.writeInput(others[0]!.id, new TextEncoder().encode("hang\r"));
  const working = () => Object.fromEntries(backend.restrictedPlanAccess().map(access => [access.session, access.working]));
  await until(() => working().one === true);
  client.writeInput(others[1]!.id, new TextEncoder().encode("use write\r"));
  await until(() => others[1]!.screen().includes("FinishedReply"), () => others[1]!.screen().slice(-1500));
  expect([existsSync(join(others[1]!.dir, "edited.txt")), existsSync(join(others[0]!.dir, "edited.txt")), others[0]!.screen().includes("FinishedReply")]).toEqual([true, false, false]);
  await until(() => working().two === false);
  expect(working()).toEqual({ copy: false, one: true, two: false });
  // Ending one leaves the others alone.
  await backend.killSession("one");
  expect(working()).toEqual({ copy: false, two: false });
  expect(backend.stopRestrictedPlan(wolfpackSessionId)).toBe(true);
  expect(working()).toEqual({ two: false });
  await backend.killSession("copy");
  await backend.killSession("two");
  await until(() => existsSync(join(f.root, "saved")));
}, 40_000);
