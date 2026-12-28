import { expect, test } from "bun:test";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { BrokerClient } from "../../src/broker/client";
import { BrokerBackend } from "../../src/server/broker-backend";
import { RestrictedPiError, restrictedPiCommand } from "../../src/server/restricted-pi";
import { openRestrictedPlanTrial, type RestrictedPlanHost } from "../../src/server/restricted-plan";
import { createPlanApproval } from "../../src/chatgpt/approval";
import { createTopLevelSession } from "../../src/server/session-create";
import { SessionIdentityStore } from "../../src/server/session-identity";
import { RestrictedGitGuard } from "../../src/server/restricted-git";

const broker = ["debug", "release"].map(mode => resolve(import.meta.dir, `../../broker/target/${mode}/wolfpack-broker`)).find(p => existsSync(p));
// Integration hosts need suitable *system* runtimes, not just a Node on PATH.
const supported = process.platform === "linux" && broker && ["bwrap", "python3", "node"].every(bin => existsSync(`/usr/bin/${bin}`))
  && Bun.spawnSync(["/usr/bin/python3", "-ISB", "-c", `
import subprocess, sys
node = subprocess.check_output(['/usr/bin/node', '--version']).decode().strip().lstrip('v')
sys.exit(sys.version_info < (3, 11) or tuple(map(int, node.split('.'))) < (22, 19))
`], { cwd: "/", env: {} }).success;

/** A minimal valid repository: what host Git needs before it reads the masked root .git. */
function gitRoot(dir: string) {
  mkdirSync(`${dir}/.git/objects`, { recursive: true });
  mkdirSync(`${dir}/.git/refs`);
  writeFileSync(`${dir}/.git/HEAD`, "ref: refs/heads/main\n");
}


// Opt-in: make the scripted provider stay silent this long before a text reply (real-Pi quiet-turn check).
const QUIET_MS = Number(process.env.WOLFPACK_TEST_QUIET_MS ?? 0);

async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 4000 + 2 * QUIET_MS;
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
    gitRoot(projectDir);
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
  // A repository that existed at launch: host Git would run commands named in its config.
  assert.throws(() => fs.writeFileSync('vendored/.git/config', 'oops'));
  assert.throws(() => fs.renameSync('vendored/.git', 'vendored/moved'));
  // Not even the host shell's PWD: the sandbox must not learn host paths.
  assert(!fs.readFileSync('/proc/1/environ', 'utf8').includes(${JSON.stringify(root)}));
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
    gitRoot(`${projectDir}/vendored`);
    writeFileSync(`${projectDir}/vendored/.git/config`, "[core]\n");
    writeFileSync(`${root}/store.js`, "store");
    mkdirSync(`${projectDir}/node_modules/pkg`, { recursive: true });
    linkSync(`${root}/store.js`, `${projectDir}/node_modules/pkg/index.js`);
    const command = await restrictedPiCommand(projectDir);
    expect(command.slice(0, 7)).toEqual(["/usr/bin/env", "-i", "/usr/bin/python3", "-I", "-S", "-B", "-c"]);
    expect(command[8]).toBe("/usr/bin/bwrap");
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

// Pi could otherwise create a root .git whose config later runs commands in a plain host `git status`.
test.skipIf(!supported)("a project without its own root .git is refused until it is a Git repository", async () => {
  const root = mkdtempSync("/tmp/wp-rpi-git-");
  const projectDir = `${root}/checkout`;
  const piPackageDir = `${root}/package`;
  const modelSocket = `${root}/inference.sock`;
  const config = `${root}/private.json`;
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
  const endpoint = Bun.serve({ unix: modelSocket, fetch: () => new Response("unused", { status: 403 }) });
  try {
    mkdirSync(projectDir);
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, "");
    writeFileSync(config, JSON.stringify({ projectDir, piPackageDir, modelSocket, model: "sample/local-model" }), { mode: 0o600 });
    await expect(restrictedPiCommand(projectDir)).rejects.toThrow(/git init/);
    const git = (cwd: string, ...args: string[]) => {
      const run = Bun.spawnSync(["/usr/bin/git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, env: { PATH: "/usr/bin", HOME: root } });
      if (!run.success) throw Error(run.stderr.toString());
    };
    // Layouts where the host's later `git status` would read metadata Pi can write, all refused:
    // an invalid .git makes Git treat the writable folder itself as a bare repository.
    mkdirSync(`${projectDir}/.git`);
    await expect(restrictedPiCommand(projectDir)).rejects.toThrow(/Git metadata/);
    rmSync(`${projectDir}/.git`, { recursive: true });
    git(root, "init", "-q", "--separate-git-dir", `${projectDir}/meta`, projectDir);
    await expect(restrictedPiCommand(projectDir)).rejects.toThrow(/Git metadata/);
    rmSync(`${projectDir}/.git`);
    rmSync(`${projectDir}/meta`, { recursive: true });
    git(projectDir, "init", "-q");
    git(projectDir, "config", "include.path", "../.gitconfig");
    await expect(restrictedPiCommand(projectDir)).rejects.toThrow(/include/);
    git(projectDir, "config", "--unset", "include.path");
    // Git rejects a corrupt HEAD and falls back to the writable folder; a linked config can point into it.
    const head = readFileSync(`${projectDir}/.git/HEAD`, "utf8");
    writeFileSync(`${projectDir}/.git/HEAD`, "");
    await expect(restrictedPiCommand(projectDir)).rejects.toThrow(/Git metadata/);
    writeFileSync(`${projectDir}/.git/HEAD`, head);
    renameSync(`${projectDir}/.git/config`, `${projectDir}/gitconfig`);
    symlinkSync(`${projectDir}/gitconfig`, `${projectDir}/.git/config`);
    await expect(restrictedPiCommand(projectDir)).rejects.toThrow(/Git metadata/);
    rmSync(`${projectDir}/.git/config`);
    renameSync(`${projectDir}/gitconfig`, `${projectDir}/.git/config`);
    // Unreadable metadata is not treated as absent.
    chmodSync(`${projectDir}/.git/config`, 0);
    if (process.getuid!() !== 0) await expect(restrictedPiCommand(projectDir)).rejects.toThrow(/Git metadata/);
    chmodSync(`${projectDir}/.git/config`, 0o644);
    // A plain repository and a worktree whose metadata is outside the project are masked and allowed.
    expect((await restrictedPiCommand(projectDir)).length).toBeGreaterThan(0);
    rmSync(`${projectDir}/.git`, { recursive: true });
    git(root, "init", "-q", "origin");
    git(`${root}/origin`, "commit", "-q", "--allow-empty", "-m", "base");
    rmSync(projectDir, { recursive: true });
    git(`${root}/origin`, "worktree", "add", "-q", projectDir);
    expect((await restrictedPiCommand(projectDir)).length).toBeGreaterThan(0);
  } finally {
    await endpoint.stop(true);
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
});

// Common build and text tools must work in the sandbox, so the model does not burn requests on workarounds.
const buildTools = ["/usr/bin/cc", "/usr/bin/make", "/usr/bin/awk"].every(path => existsSync(path)) && Bun.which("bun");
test.skipIf(!supported || !buildTools)("a C project builds and runs with cc and make, and awk and Bun work inside the sandbox", async () => {
  const root = mkdtempSync("/tmp/wp-rpi-tools-");
  const projectDir = `${root}/checkout`;
  const piPackageDir = `${root}/package`;
  const modelSocket = `${root}/inference.sock`;
  const socketPath = `${root}/broker.sock`;
  const config = `${root}/private.json`;
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
  const endpoint = Bun.serve({ unix: modelSocket, fetch: () => new Response("unused", { status: 403 }) });
  const proc = privateBroker(root, socketPath);
  const client = new BrokerClient({ socketPath });
  try {
    gitRoot(projectDir);
    writeFileSync(`${projectDir}/main.c`, "#include <stdio.h>\nint main(void) { puts(\"c-ok\"); return 0; }\n");
    writeFileSync(`${projectDir}/Makefile`, "main: main.c\n\tcc -o main main.c\n");
    mkdirSync(`${projectDir}/node_modules/.bin`, { recursive: true });
    writeFileSync(`${projectDir}/node_modules/.bin/local-tool`, "#!/bin/sh\necho bunx-ok\n", { mode: 0o755 });
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(config, JSON.stringify({ projectDir, piPackageDir, modelSocket, model: "sample/local-model" }), { mode: 0o600 });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, `
const { execSync } = require('node:child_process');
const run = command => { try { return execSync(command, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return 'FAILED ' + command + ': ' + String(e.stderr || e.message).slice(0, 300); } };
console.log('tools: ' + JSON.stringify([run('make -s && ./main'), run("echo a b | awk '{print $2}'"), run('bun -e "console.log(40 + 2)"'), run('bunx local-tool')]));
setInterval(() => {}, 1000);`);
    await until(() => existsSync(socketPath));
    client.start();
    await until(() => client.isConnected());
    const response = await client.request("create_session", {
      command: await restrictedPiCommand(projectDir), name: "tools", cwd: projectDir, env: [], cols: 200, rows: 24,
    });
    const id = (response.payload?.session as { id: string }).id;
    let output = "";
    client.subscribeOutput(id, f => { output += Buffer.from(f.data).toString(); });
    await client.subscribe(id, { sinceSeq: 0n });
    await until(() => output.includes("tools: ")).catch(e => { throw Error(`${e}: ${output}`); });
    await until(() => /tools: \[.*\]/.test(Bun.stripANSI(output)));
    expect(JSON.parse(/tools: (\[.*\])/.exec(Bun.stripANSI(output))![1])).toEqual(["c-ok", "b", "42", "bunx-ok"]);
    await client.request("kill_session", { session_id: id, signal: 1 });
  } finally {
    client.close();
    proc.kill();
    await proc.exited;
    await endpoint.stop(true);
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

// After a server restart the host socket is gone; Pi must get a reason, not a reset connection.
test.skipIf(!supported)("when the host's model socket is gone, Pi gets a 503 that says model access ended", async () => {
  const root = mkdtempSync("/tmp/wp-rpi-ended-");
  const projectDir = `${root}/checkout`;
  const piPackageDir = `${root}/package`;
  const modelSocket = `${root}/inference.sock`;
  const socketPath = `${root}/broker.sock`;
  const config = `${root}/private.json`;
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
  const endpoint = Bun.serve({ unix: modelSocket, fetch: () => new Response("unused", { status: 403 }) });
  const proc = privateBroker(root, socketPath);
  const client = new BrokerClient({ socketPath });
  try {
    gitRoot(projectDir);
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(config, JSON.stringify({ projectDir, piPackageDir, modelSocket, model: "sample/local-model" }), { mode: 0o600 });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, `
const cfg = require(process.env.HOME + '/.pi/agent/models.json');
const { baseUrl } = Object.values(cfg.providers)[0];
console.log('ready');
process.stdin.on('data', async () => {
  try {
    const response = await fetch(baseUrl + '/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    console.log('reply ' + response.status + ' ' + (await response.text()));
  } catch (e) { console.log('reply error ' + e.message); }
});`);
    await until(() => existsSync(socketPath));
    client.start();
    await until(() => client.isConnected());
    const response = await client.request("create_session", {
      command: await restrictedPiCommand(projectDir), name: "ended", cwd: projectDir, env: [], cols: 200, rows: 24,
    });
    const id = (response.payload?.session as { id: string }).id;
    let output = "";
    client.subscribeOutput(id, f => { output += Buffer.from(f.data).toString(); });
    await client.subscribe(id, { sinceSeq: 0n });
    await until(() => output.includes("ready"));
    await endpoint.stop(true);
    rmSync(modelSocket, { force: true });
    client.writeInput(id, Buffer.from("go\r"));
    await until(() => output.includes("reply ")).catch(e => { throw Error(`${e}: ${output}`); });
    expect(Bun.stripANSI(output)).toMatch(/reply 503 .*Model access for this session has ended/);
    expect(Bun.stripANSI(output)).not.toMatch(/ChatGPT/);
    await client.request("kill_session", { session_id: id, signal: 1 });
  } finally {
    client.close();
    proc.kill();
    await proc.exited;
    await endpoint.stop(true);
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

// The broker forks sessions on a tokio blocking thread that exits after 10 s idle, and
// --die-with-parent follows the forking *thread*. The sandbox must not die with it.
test.skipIf(!supported)("a restricted session outlives the idle broker thread that launched it", async () => {
  const root = mkdtempSync("/tmp/wp-rpi-idle-");
  const projectDir = `${root}/checkout`;
  const piPackageDir = `${root}/package`;
  const modelSocket = `${root}/inference.sock`;
  const socketPath = `${root}/broker.sock`;
  const config = `${root}/private.json`;
  const original = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
  const endpoint = Bun.serve({ unix: modelSocket, fetch: () => new Response("unused", { status: 403 }) });
  const proc = privateBroker(root, socketPath);
  const client = new BrokerClient({ socketPath });
  try {
    gitRoot(projectDir);
    mkdirSync(`${piPackageDir}/dist/bundle`, { recursive: true });
    writeFileSync(config, JSON.stringify({ projectDir, piPackageDir, modelSocket, model: "sample/local-model" }), { mode: 0o600 });
    writeFileSync(`${piPackageDir}/dist/bundle/cli.js`, `
console.log('ready');
process.stdin.on('data', data => { if (data.toString().includes('ping')) console.log('pong'); });`);
    await until(() => existsSync(socketPath));
    client.start();
    await until(() => client.isConnected());
    const response = await client.request("create_session", {
      command: await restrictedPiCommand(projectDir), name: "idle", cwd: projectDir, env: [], cols: 80, rows: 24,
    });
    const id = (response.payload?.session as { id: string }).id;
    let output = "";
    client.subscribeOutput(id, f => { output += Buffer.from(f.data).toString(); });
    await client.subscribe(id, { sinceSeq: 0n });
    await until(() => output.includes("ready"));
    // No control requests: the launching broker thread idles out (tokio keep-alive is 10 s).
    await Bun.sleep(12_000);
    client.writeInput(id, Buffer.from("ping\r"));
    await until(() => output.includes("pong")).catch(e => { throw Error(`${e}: session died while idle: ${output}`); });
    expect((await client.request("kill_session", { session_id: id, signal: 1 })).status).toBe("ok");
    await until(async () => {
      const sessions = (await client.request("list_sessions", {})).payload?.sessions as { id: string; alive: boolean }[];
      return !sessions.some(s => s.id === id && s.alive);
    });
  } finally {
    client.close();
    proc.kill();
    await proc.exited;
    await endpoint.stop(true);
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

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
    gitRoot(projectDir);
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
        if (url === "https://api.openai.com/v1/models") return Response.json({ models: [{ slug: model, display_name: model, visibility: "list",
          context_window: 272000, supported_reasoning_levels: ["low", "medium", "high"].map(effort => ({ effort })), default_reasoning_level: "high" }] });
        expect(url).toBe("https://api.openai.com/v1/responses");
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({ model, stream: true, store: false });
        // Pi starts at the catalog's default level; only the effort reaches the provider.
        expect(body.reasoning).toEqual({ effort: "high" });
        expect(body.include).toBeUndefined();
        expect(body.input[0].type).toBe("additional_tools");
        expect(body.input[1].role).toBe("developer");
        const last = body.input.at(-1);
        calls.push(last.type === "function_call_output" ? "tool" : last.role);
        if (calls.length >= 4) {
          stalled.push(init.signal!);
          return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
        }
        const tool = calls.length === 1;
        if (QUIET_MS && !tool) await Bun.sleep(QUIET_MS);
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
    gitRoot(projectDir);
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
    await expect(launch()).rejects.toThrow("already being started");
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
    gitRoot(projectDir);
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
      sessionIdentityStore: () => identities, restrictedPlanHost: client === owner ? plan?.host : undefined, restrictedGit: guard,
    });
  }
  const disabled: string[] = [];
  const guard = new RestrictedGitGuard({ directory: `${root}/restricted-git`,
    live: async () => ownerBackend?.restrictedProjects(), notify: ({ heads }) => { disabled.push(...heads); } });
  let startup = "";
  async function turn(id: string, prompt: string, reply: string) {
    let output = "";
    client.subscribeOutput(id, frame => { output += Buffer.from(frame.data).toString(); });
    await client.subscribe(id, { sinceSeq: 0n });
    // Pi 1.10 publishes idle before its editor accepts input. Wait for the
    // completed startup screen, not a sleep or just the OSC status.
    if (calls.length === 0) {
      await until(() => output.includes("full startup help") && output.includes(model));
      startup = Bun.stripANSI(output);
    }
    client.writeInput(id, Buffer.from(`${prompt}\r`));
    await until(() => Bun.stripANSI(output).includes(reply)).catch(error => {
      throw Error(`${error}: waiting for ${reply}, roles=${calls.join(",")}\n${Bun.stripANSI(output).slice(-1200)}`);
    });
  }
  try {
    gitRoot(projectDir);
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
    // The catalog's context window, not Pi's 128k default for unknown models.
    if (plan) expect(startup).toContain("/272k");
    expect(readFileSync(`${projectDir}/edited.txt`, "utf8")).toBe("written by restricted Pi");
    // Production wiring: this launch is guarded, and a repository that appears during it is disabled.
    gitRoot(`${projectDir}/planted`);
    await guard.check();
    expect(disabled).toEqual(["planted/.git/HEAD.wolfpack-disabled"]);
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
    guard.stop();
    if (owner !== client) owner.close();
    client.close();
    proc.kill();
    await proc.exited;
    await endpoint?.stop(true);
    if (original === undefined) delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    else process.env.WOLFPACK_RESTRICTED_PI_CONFIG = original;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000 + 3 * QUIET_MS);
