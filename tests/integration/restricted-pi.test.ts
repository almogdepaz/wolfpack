import { expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { BrokerClient } from "../../src/broker/client";
import { BrokerBackend } from "../../src/server/broker-backend";
import { RestrictedPiError, restrictedPiCommand } from "../../src/server/restricted-pi";
import { openRestrictedPlanTrial, type RestrictedPlanHost } from "../../src/server/restricted-plan";
import { createPlanApproval } from "../../src/chatgpt/approval";
import { createTopLevelSession } from "../../src/server/session-create";
import { SessionIdentityStore } from "../../src/server/session-identity";

const broker = ["debug", "release"].map(mode => resolve(import.meta.dir, `../../broker/target/${mode}/wolfpack-broker`)).find(p => existsSync(p));
// Integration hosts need suitable *system* runtimes, not just a Node on PATH.
const supported = process.platform === "linux" && broker && ["bwrap", "python3", "node"].every(bin => existsSync(`/usr/bin/${bin}`))
  && Bun.spawnSync(["/usr/bin/python3", "-ISB", "-c", `
import subprocess, sys
node = subprocess.check_output(['/usr/bin/node', '--version']).decode().strip().lstrip('v')
sys.exit(sys.version_info < (3, 11) or tuple(map(int, node.split('.'))) < (22, 19))
`], { cwd: "/", env: {} }).success;

async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 4000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw Error(`timeout: ${condition}`);
    await Bun.sleep(15);
  }
}

function privateBroker(root: string, socketPath: string) {
  if (!broker) throw Error("Build the local Wolfpack broker before running this test.");
  return Bun.spawn([broker], {
    cwd: root, env: { WOLFPACK_BROKER_SOCKET: socketPath, WOLFPACK_BROKER_LOG: "warn", HOME: root, PATH: "/usr/bin", HOST_ONLY: "fixture-marker" },
    stdout: "ignore", stderr: "inherit",
  });
}

// A synthetic Node CLI exercises the real command and PTY, never an installed agent or account.
test.skipIf(!supported)("restricted Pi: private broker PTY, live checkout, isolated model transport and lifetime", async () => {
  const root = mkdtempSync("/tmp/wp-rpi-it-");
  const projectDir = `${root}/project with spaces`;
  const piPackageDir = `${root}/package`;
  const modelSocket = `${root}/inference.sock`;
  const socketPath = `${root}/broker.sock`;
  const config = `${root}/private.json`;
  const model = "sample/local-model";
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
  const requests: string[] = [];
  const endpoint = Bun.serve({ unix: modelSocket, async fetch(request) {
    requests.push(`${request.method} ${new URL(request.url).pathname} ${await request.text()}`);
    return requests.length === 1 ? new Response("data: fixture\n\n", { headers: { "content-type": "text/event-stream" } }) : new Response("denied", { status: 403 });
  } });
  const proc = privateBroker(root, socketPath);
  let client = new BrokerClient({ socketPath });
  try {
    mkdirSync(`${projectDir}/.git`, { recursive: true });
    writeFileSync(`${projectDir}/.git/config`, "untouched");
    symlinkSync(config, `${projectDir}/outside`);
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(config, JSON.stringify({ projectDir, piPackageDir, modelSocket, model }), { mode: 0o600 });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, `
const fs = require('node:fs'), assert = require('node:assert/strict');
(async () => {
  const argv = process.argv.slice(2);
  assert.deepEqual(argv.slice(-2), ['--model', ${JSON.stringify(model)}]);
  for (const flag of ['--no-approve', '--offline', '--no-session', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes']) assert(argv.includes(flag));
  assert.equal(process.execPath, '/usr/bin/node');
  assert.equal(process.cwd(), '/project');
  assert(process.stdin.isTTY && process.stdout.isTTY);
  fs.closeSync(fs.openSync('/dev/tty', 'r'));
  for (const path of ${JSON.stringify([root, config, socketPath, modelSocket, "outside", "/etc/passwd", "/usr/local", "/run/user"])}) assert(!fs.existsSync(path), path);
  for (const path of ['.git/config', __filename, '/usr/bin/new']) assert.throws(() => fs.writeFileSync(path, 'oops'));
  assert(fs.statSync('unintended.sock').isCharacterDevice());
  await new Promise((ok, fail) => require('node:net').connect('unintended.sock').on('connect', () => fail(Error('connected'))).on('error', ok));
  assert.equal(fs.readFileSync('node_modules/pkg/index.js', 'utf8'), 'store');
  assert.throws(() => fs.writeFileSync('node_modules/pkg/index.js', 'poison'));
  assert.throws(() => fs.writeFileSync('node_modules/new.js', 'x'));
  assert(!Object.keys(process.env).some(k => k === 'HOST_ONLY' || k.startsWith('WOLFPACK_')));
  assert(!fs.readFileSync('/proc/1/environ').includes('fixture-marker'));
  assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo']);
  const cfg = JSON.parse(fs.readFileSync(process.env.HOME + '/.pi/agent/models.json'));
  const provider = cfg.providers[argv[argv.indexOf('--provider') + 1]];
  assert.equal(provider.api, 'openai-completions');
  assert.equal(provider.models[0].id, argv[argv.indexOf('--model') + 1]);
  assert.match(provider.baseUrl, /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/v1$/);
  const infer = () => fetch(provider.baseUrl + '/chat/completions', {method: 'POST', body: provider.models[0].id});
  assert.equal(await (await infer()).text(), 'data: fixture\\n\\n');
  assert.equal((await infer()).status, 403);
  process.on('SIGINT', () => console.log('interrupted'));
  const size = () => process.stdout.columns + ' ' + process.stdout.rows;
  process.stdout.on('resize', () => console.log('size ' + size()));
  console.log('ready ' + size());
  for await (const data of process.stdin) {
    if (data.toString().trim() === 'stop') {
      // Even if a detached descendant holds the inner PTY open, the session must end.
      require('node:child_process').spawn('/usr/bin/sleep', ['60'], {detached:true, stdio:'inherit'}).unref();
      fs.writeSync(2, 'final diagnostic\\n');
      process.exit(7);
    }
    assert.equal(fs.readFileSync('live', 'utf8'), 'host');
    fs.writeFileSync('live', 'guest');
    console.log('edited');
  }
})().catch(e => { console.error(e); process.exit(1) });`);

    await until(() => existsSync(socketPath));
    // A live control socket and a package-store file shared with outside: covered, not refused.
    linkSync(socketPath, `${projectDir}/unintended.sock`);
    writeFileSync(`${root}/store.js`, "store");
    mkdirSync(`${projectDir}/node_modules/pkg`, { recursive: true });
    linkSync(`${root}/store.js`, `${projectDir}/node_modules/pkg/index.js`);
    const command = await restrictedPiCommand(projectDir);
    expect(command.slice(0, 3)).toEqual(["/usr/bin/env", "-i", "/usr/bin/bwrap"]);
    expect(requests).toEqual([]);
    client.start();
    await until(() => client.isConnected());
    async function launch(argv: string[]) {
      const response = await client.request("create_session", { command: argv, name: "restricted", cwd: projectDir, env: [], cols: 80, rows: 24 });
      expect(response.status).toBe("ok");
      return (response.payload?.session as { id: string }).id;
    }
    async function exited(sessionId: string) {
      await until(async () => {
        const sessions = (await client.request("list_sessions", {})).payload?.sessions as { id: string; alive: boolean }[];
        return !sessions.some(s => s.id === sessionId && s.alive);
      });
    }
    const id = await launch(command);
    let output = "";
    async function attach() {
      client.subscribeOutput(id, f => { output += Buffer.from(f.data).toString(); });
      await client.subscribe(id, { sinceSeq: 0n });
    }
    await attach();
    await until(() => output.includes("ready 80 24")).catch(e => { throw Error(`${e}: ${output}`); });
    expect(requests).toEqual(Array(2).fill(`POST /v1/chat/completions ${model}`));
    client.close();
    client = new BrokerClient({ socketPath });
    client.start();
    await until(() => client.isConnected());
    await attach();
    await client.request("resize", { session_id: id, cols: 107, rows: 32 });
    await until(() => output.includes("size 107 32"));
    client.writeInput(id, Buffer.from("\x03"));
    await until(() => output.includes("interrupted"));
    writeFileSync(`${projectDir}/live`, "host");
    client.writeInput(id, Buffer.from("edit\r"));
    await until(() => output.includes("edited"));
    expect(readFileSync(`${projectDir}/live`, "utf8")).toBe("guest");
    expect(readFileSync(`${root}/store.js`, "utf8")).toBe("store");
    client.writeInput(id, Buffer.from("stop\r"));
    await exited(id);
    await until(() => output.includes("final diagnostic"));
    expect(readFileSync(`${projectDir}/.git/config`, "utf8")).toBe("untouched");

    // Replacement between preflight and exec must not transfer authority. A
    // newly approved launch gets the whole socket, but only until broker kill.
    renameSync(modelSocket, `${root}/old.sock`);
    let connected = false, closed = false;
    const replacement = createServer(socket => {
      socket.once("data", data => {
        if (data.toString() === "lingering") socket.write("ready");
        connected = true;
        socket.once("close", () => { closed = true; });
      });
    }).listen(modelSocket);
    try {
      await once(replacement, "listening");
      writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, `require('node:net').connect('/run/model.sock').write('held');`);
      await exited(await launch(command));
      expect(connected).toBe(false);
      const second = await launch(await restrictedPiCommand(projectDir));
      await until(() => connected);
      expect(closed).toBe(false);
      expect((await client.request("kill_session", { session_id: second, signal: 1 })).status).toBe("ok");
      await exited(second);
      await until(() => closed);

      // A detached tool with an in-flight bridged connection must not keep
      // the adapter (and therefore the model capability) alive after Pi exits.
      connected = closed = false;
      writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, `
if (process.send) {
  const cfg = require(process.env.HOME + '/.pi/agent/models.json');
  const { port } = new URL(cfg.providers.restricted.baseUrl);
  const socket = require('node:net').connect(Number(port), '127.0.0.1');
  socket.once('data', () => process.send('connected'));
  socket.write('lingering');
} else {
  const child = require('node:child_process').fork(__filename, [], { detached: true, stdio: 'ignore' });
  child.once('message', () => process.exit(0));
}`);
      const third = await launch(await restrictedPiCommand(projectDir));
      await until(() => connected);
      await exited(third);
      await until(() => closed);
    } finally {
      replacement.close();
    }
  } finally {
    client.close();
    proc.kill();
    await proc.exited;
    await endpoint.stop(true);
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

test.skipIf(!supported)("a Responses policy requires a matching private launch binding and cannot fall back to a configured socket", async () => {
  const root = mkdtempSync("/tmp/wp-rpi-bind-");
  const projectDir = `${root}/checkout`;
  const piPackageDir = `${root}/pi`;
  const modelSocket = `${root}/dedicated.sock`;
  const config = `${root}/config.json`;
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  const binding = { projectDir, modelSocket, model: "offline-fixture", profile: "trial" };
  const policy = { projectDir, piPackageDir, model: binding.model, chatgptProfile: binding.profile };
  const socket = createServer(peer => peer.end()).listen(modelSocket);
  try {
    await once(socket, "listening");
    mkdirSync(projectDir);
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, "");
    process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
    writeFileSync(config, JSON.stringify(policy), { mode: 0o600 });
    await expect(restrictedPiCommand(projectDir)).rejects.toThrow(RestrictedPiError);
    for (const change of [{ profile: "other" }, { projectDir: root }, { model: "other" }]) {
      await expect(restrictedPiCommand(projectDir, { ...binding, ...change })).rejects.toThrow(RestrictedPiError);
    }
    const command = await restrictedPiCommand(projectDir, binding);
    expect(command.slice(-3)).toEqual(["run", binding.model, "openai-responses"]);
    expect(command).not.toContain(binding.profile);
    const identity = (path: string) => {
      const stat = statSync(path, { bigint: true });
      return `${stat.dev}:${stat.ino}`;
    };
    const approved = { ...binding, piPackageDir, projectIdentity: identity(projectDir), packageIdentity: identity(piPackageDir) };
    delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    expect((await restrictedPiCommand(projectDir, approved)).slice(-1)).toEqual(["openai-responses"]);
    for (const changed of [{ projectIdentity: "old" }, { packageIdentity: "old" }]) {
      await expect(restrictedPiCommand(projectDir, { ...approved, ...changed })).rejects.toThrow(RestrictedPiError);
    }
    process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
    writeFileSync(config, JSON.stringify({ ...policy, modelSocket }));
    await expect(restrictedPiCommand(projectDir, binding)).rejects.toThrow(RestrictedPiError);
  } finally {
    socket.close();
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
});

// The provider and keyring are the only simulated parts of the Responses trial.
function offlinePlan(root: string, model: string, calls: string[]) {
  const directory = `${root}/account`;
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(`${directory}/host.json`, JSON.stringify(`urn:uuid:${crypto.randomUUID()}`));
  const stalled: AbortSignal[] = [];
  const host: RestrictedPlanHost = {
      directory,
      secrets: {
        async get() { return JSON.stringify({
          idToken: "synthetic-id", accessToken: "synthetic-access", refreshToken: "synthetic-refresh", subject: "test", clientId: "test",
          expiresAt: Date.now() + 3600_000, scopes: ["openid", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
        }); },
        async set() { throw Error("unexpected keyring mutation"); },
      },
      async request(url, init) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic-access");
        if (url === "https://api.openai.com/v1/models") return Response.json({ models: [{ slug: model, display_name: model, visibility: "list" }] });
        expect(url).toBe("https://api.openai.com/v1/responses");
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({ model, stream: true, store: false });
        expect(body.input[0].type).toBe("additional_tools");
        expect(body.input[1].role).toBe("developer");
        const last = body.input.at(-1);
        calls.push(last.type === "function_call_output" ? "tool" : last.role);
        if (calls.length >= 4) {
          stalled.push(init.signal!);
          return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
        }
        const tool = calls.length === 1;
        const text = `OfflineReply${calls.length}`;
        const item = tool ? { type: "function_call", id: "fc_1", name: "write", call_id: "call_edit", status: "completed",
          arguments: JSON.stringify({ path: "edited.txt", content: "written by restricted Pi" }) }
          : { type: "message", role: "assistant", phase: "final_answer", id: `msg_${calls.length}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
        const events = [
          { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", ...(tool ? { arguments: "" } : { content: [] }) } },
          { type: tool ? "response.function_call_arguments.delta" : "response.output_text.delta", output_index: 0, delta: tool ? item.arguments : text },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
        ];
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      },
  };
  return { host, stalled };
}

test.skipIf(process.platform !== "linux")("a disconnect during plan admission burns only that approval and cannot start Pi", async () => {
  const root = mkdtempSync("/tmp/wp-plan-admit-");
  const projectDir = `${root}/checkout`;
  const piPackageDir = `${root}/pi`;
  const { host } = offlinePlan(root, "fixture", []);
  const client = new BrokerClient({ socketPath: `${root}/unused.sock` });
  const backend = new BrokerBackend(client, undefined, { restrictedPlanHost: host });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const approve = () => createPlanApproval({ projectDir, piPackageDir, profile: "trial", model: "fixture" }, {
    ...host, async open() { throw Error("unexpected login"); },
  });
  try {
    mkdirSync(projectDir);
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, "");
    const approval = await approve();
    const get = host.secrets.get;
    host.secrets = { ...host.secrets, async get(key) {
      entered.resolve();
      await release.promise;
      return get(key);
    } };
    const launch = () => backend.createSession("trial", projectDir, "pi", () => ({ agentCmd: "pi" }), {
      restricted: true, chatgptApproval: approval.id,
    });
    await expect(backend.createSession("bad", projectDir, "pi", () => ({ agentCmd: "pi" }), {
      restricted: true, chatgptApproval: approval.id, initialPrompt: "not permitted",
    })).rejects.toThrow("interactive top-level Pi");
    const first = launch();
    await entered.promise;
    await expect(launch()).rejects.toThrow("already active");
    backend.handleBrokerDisconnected();
    // The OS read can remain pending after disconnect. Do not wait for an unlock dialog.
    await expect(Promise.race([first, Bun.sleep(300).then(() => "still pending")])).rejects.toThrow("ChatGPT approval unavailable");
    expect(existsSync(`${host.directory}/account.lock`)).toBe(false);
    release.resolve();
    backend.handleBrokerConnected();
    await expect(launch()).rejects.toThrow("ChatGPT approval unavailable");
    expect((await approve()).id).not.toBe(approval.id);
  } finally {
    release.resolve();
    backend.revokeRestrictedPlan();
    client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failure of ["activation", "identity"]) test.skipIf(!supported)(`an interrupted trial ${failure} rolls back the exact broker session`, async () => {
  const root = mkdtempSync("/tmp/wp-plan-launch-");
  const projectDir = `${root}/checkout`;
  const piPackageDir = `${root}/pi`;
  const socketPath = `${root}/broker.sock`;
  const config = `${root}/config.json`;
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  const model = "fixture";
  const { host } = offlinePlan(root, model, []);
  const trial = await openRestrictedPlanTrial({ projectDir, model, profile: "trial", signal: new AbortController().signal, host });
  const proc = privateBroker(root, socketPath);
  const client = new BrokerClient({ socketPath });
  try {
    await until(() => existsSync(socketPath));
    client.start();
    await until(() => client.isConnected());
    mkdirSync(projectDir);
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, "require('node:fs').writeFileSync('ready', 'yes'); setInterval(() => {}, 1000)");
    process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
    writeFileSync(config, JSON.stringify({ projectDir, piPackageDir, model, chatgptProfile: "trial" }), { mode: 0o600 });
    const identities = new SessionIdentityStore(undefined, "memory");
    if (failure === "identity") identities.capture = () => { throw Error("identity store unavailable"); };
    let created: string | undefined;
    // Delay delivery until the sandbox has mounted the socket. Otherwise removing it
    // before bwrap starts makes the process exit by itself and hides a missing rollback.
    const request = client.request.bind(client);
    client.request = async (method, params, options) => {
      const reply = await request(method, params, options);
      if (method === "create_session") {
        await until(() => existsSync(`${projectDir}/ready`));
        created = (reply.payload?.session as { id: string }).id;
        if (failure === "activation") trial.close();
      }
      return reply;
    };
    const backend = new BrokerBackend(client, undefined, { restrictedPlanTrial: trial, sessionIdentityStore: () => identities });
    await expect(backend.createSession("test", projectDir, "pi", () => ({ agentCmd: "pi" }), { restricted: true })).rejects.toThrow();
    expect(created).toBeTruthy();
    await until(async () => !(await backend.list()).length);
  } finally {
    trial.close();
    client.close();
    proc.kill();
    await proc.exited;
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

// Explicit opt-in: never discover or run a developer's installed harness in CI.
const installedPi = process.env.WOLFPACK_TEST_PI_PACKAGE_DIR;
for (const protocol of ["completions", "responses"]) test.skipIf(!installedPi)(`restricted Pi: installed Pi edits a disposable checkout and resumes after reconnect with offline ${protocol}`, async () => {
  if (!supported) throw Error("Restricted Pi requires a built broker and the Linux sandbox prerequisites.");
  const root = mkdtempSync("/tmp/wp-rpi-live-");
  const projectDir = `${root}/checkout`;
  const modelSocket = `${root}/model.sock`;
  const socketPath = `${root}/broker.sock`;
  const config = `${root}/private.json`;
  const model = "offline-fixture";
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  const calls: string[] = [];
  const plan = protocol === "responses" ? offlinePlan(root, model, calls) : undefined;
  const endpoint = plan ? undefined : Bun.serve({ unix: modelSocket, async fetch(request) {
    const { model: requested, stream, messages } = await request.json();
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions" || requested !== model || !stream) {
      return new Response("Unexpected inference request", { status: 400 });
    }
    calls.push(messages.at(-1).role);
    const write = calls.length === 1;
    const delta = write ? {
      role: "assistant", tool_calls: [{ index: 0, id: "call_edit", type: "function", function: {
        name: "write", arguments: JSON.stringify({ path: "edited.txt", content: "written by restricted Pi" }),
      } }],
    } : { role: "assistant", content: `OfflineReply${calls.length}` };
    const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
      id: "chatcmpl-test", object: "chat.completion.chunk", model, created: 1, choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    return new Response(chunk(delta, null) + chunk({}, write ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  } });
  const proc = privateBroker(root, socketPath);
  let client = new BrokerClient({ socketPath });
  const owner = client;
  let ownerBackend: BrokerBackend | undefined;
  async function connect() {
    client.start();
    await until(() => client.isConnected());
    const identities = new SessionIdentityStore(undefined, "memory");
    return new BrokerBackend(client, undefined, {
      sessionIdentityStore: () => identities, restrictedPlanHost: client === owner ? plan?.host : undefined,
    });
  }
  async function turn(id: string, prompt: string, reply: string) {
    let output = "";
    client.subscribeOutput(id, frame => { output += Buffer.from(frame.data).toString(); });
    await client.subscribe(id, { sinceSeq: 0n });
    // Pi 1.10 publishes idle before its editor accepts input. Wait for the
    // completed startup screen, not a sleep or just the OSC status.
    if (calls.length === 0) await until(() => output.includes("full startup help") && output.includes(model));
    client.writeInput(id, Buffer.from(`${prompt}\r`));
    await until(() => Bun.stripANSI(output).includes(reply)).catch(error => {
      throw Error(`${error}: waiting for ${reply}, roles=${calls.join(",")}\n${Bun.stripANSI(output).slice(-1200)}`);
    });
  }
  try {
    mkdirSync(projectDir);
    let chatgptApproval: string | undefined;
    if (plan) {
      delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
      chatgptApproval = (await createPlanApproval({ profile: "trial", model, projectDir, piPackageDir: installedPi! }, {
        ...plan.host, async open() { throw Error("unexpected login"); },
      })).id;
    } else {
      writeFileSync(config, JSON.stringify({ projectDir, piPackageDir: installedPi, modelSocket, model }), { mode: 0o600 });
      process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
    }
    await until(() => existsSync(socketPath));
    const backend = await connect();
    ownerBackend = backend;
    const { sessionId } = await createTopLevelSession({
      backend, project: "checkout", projectDir, command: "pi", restricted: true, chatgptApproval, loadSettings: () => ({ agentCmd: "shell" }),
    });
    await turn(sessionId, "Edit the fixture", "OfflineReply2");
    expect(readFileSync(`${projectDir}/edited.txt`, "utf8")).toBe("written by restricted Pi");
    // The trial authority stays on its original control connection while a fresh viewer attaches.
    if (plan) await client.unsubscribe(sessionId);
    else client.close();
    client = new BrokerClient({ socketPath });
    const recovered = await connect();
    expect((await recovered.listSessionFacts())[0].identity).toMatchObject({ wolfpackSessionId: sessionId, restricted: true, agentKind: "pi" });
    await turn(sessionId, "Continue", "OfflineReply3");
    expect(calls).toEqual(["user", "tool", "user"]);
    if (plan) {
      await expect(backend.createSession("replay", projectDir, "pi", () => ({ agentCmd: "pi" }), {
        restricted: true, chatgptApproval,
      })).rejects.toThrow(RestrictedPiError);
      client.writeInput(sessionId, Buffer.from("Cancel this turn\r"));
      await until(() => plan.stalled.length === 1);
      client.writeInput(sessionId, Buffer.from("\x1b"));
      await until(() => plan.stalled[0].aborted);
      expect((await backend.list())).toContain("checkout");
      client.writeInput(sessionId, Buffer.from("One more turn\r"));
      await until(() => plan.stalled.length === 2);
      await backend.killSessionById(sessionId);
      expect(plan.stalled[1].aborted).toBe(true);
    } else await recovered.killSessionById(sessionId);
    await until(async () => !(await recovered.list()).length);
  } finally {
    ownerBackend?.handleBrokerDisconnected();
    if (owner !== client) owner.close();
    client.close();
    proc.kill();
    await proc.exited;
    await endpoint?.stop(true);
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
