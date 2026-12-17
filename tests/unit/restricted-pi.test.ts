import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { RestrictedPiError, restrictedPiCommand, restrictedPiConfigured } from "../../src/server/restricted-pi";

const configKey = "WOLFPACK_RESTRICTED_PI_CONFIG";
const original = process.env[configKey];

test("unconfigured restricted Pi never falls back to an ordinary command", async () => {
  delete process.env[configKey];
  try {
    await expect(restrictedPiCommand("/tmp")).rejects.toBeInstanceOf(RestrictedPiError);
  } finally {
    if (original !== undefined) process.env[configKey] = original;
  }
});

test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/python3"))(
  "restricted Pi drains queued diagnostics after exit without waiting on a held PTY or stalled reader", () => {
    const runtime = resolve(import.meta.dir, "../../src/server/restricted-pi-runtime.py.txt");
    const result = Bun.spawnSync(["/usr/bin/python3", "-ISB", "-c", String.raw`
import fcntl, os, runpy, sys
relay = runpy.run_path(sys.argv[1])['relay']
for stalled in (False, True):
    master, slave = os.openpty()
    child = os.fork()
    if not child:
        os.write(slave, b'x' * 5000 + b'last startup diagnostic\n')
        os._exit(7)
    # Deterministically enter relay after exit; retain the slave as a detached tool would.
    os.waitid(os.P_PID, child, os.WEXITED | os.WNOWAIT)
    if stalled:
        reader, writer = os.pipe()
        os.write(writer, b' ' * fcntl.fcntl(writer, fcntl.F_GETPIPE_SZ))
        os.dup2(writer, 1)
    assert relay(child, master) == 7
`, runtime], { cwd: "/", env: {}, timeout: 2000, killSignal: "SIGKILL" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString().slice(5000)).toBe("last startup diagnostic\r\n");
  },
);

describe.skipIf(process.platform !== "linux")("restricted Pi policy", () => {
  let root: string, project: string, pkg: string, socket: string, file: string;
  let server: Server;

  function configure(overrides = {}) {
    writeFileSync(file, JSON.stringify({ projectDir: project, piPackageDir: pkg, modelSocket: socket, model: "local", ...overrides }), { mode: 0o600 });
  }

  async function denied(dir = project) {
    expect(await restrictedPiConfigured(dir)).toBe(false);
    const error = await restrictedPiCommand(dir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RestrictedPiError);
    expect((error as Error).message).not.toContain(root);
  }

  beforeEach(async () => {
    root = mkdtempSync("/tmp/wp-rpi-");
    project = `${root}/checkout`;
    pkg = `${root}/pi`;
    socket = `${root}/model.sock`;
    file = `${root}/private.json`;
    mkdirSync(project);
    mkdirSync(`${pkg}/dist/bundle`, { recursive: true });
    writeFileSync(`${pkg}/dist/bundle/cli.js`, "throw Error('must not run during preflight')");
    server = createServer(c => c.end()).listen(socket);
    await once(server, "listening");
    configure();
    process.env[configKey] = file;
  });

  afterEach(() => {
    if (original === undefined) delete process.env[configKey];
    else process.env[configKey] = original;
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("configuration hint checks only the approved directory and never contacts inference", async () => {
    let connections = 0;
    server.on("connection", () => { connections++; });
    expect(await restrictedPiConfigured(project)).toBe(true);
    expect(await restrictedPiConfigured(pkg)).toBe(false);
    expect(connections).toBe(0);
  });

  test("only a private, canonical regular config with an exact schema is accepted", async () => {
    process.env[configKey] = "relative.json";
    await denied();
    symlinkSync(file, `${root}/alias`);
    process.env[configKey] = `${root}/alias`;
    await denied();
    process.env[configKey] = file;
    chmodSync(file, 0o640);
    await denied();
    chmodSync(file, 0o600);
    writeFileSync(file, "{malformed");
    await denied();
    for (const invalid of [{ apiKey: "no" }, { model: "--extension" }, { model: null }, { modelSocket: file }]) {
      configure(invalid);
      await denied();
    }
  });

  test("rejects unapproved cwd, aliases, broad roots, and overlapping mounts", async () => {
    await denied(pkg);
    symlinkSync(project, `${root}/alias`);
    for (const dir of ["/", "/tmp", homedir(), root, pkg, `${root}/alias`, `${project}/../checkout`]) {
      configure({ projectDir: dir });
      await denied(dir);
    }
    file = `${project}/secret-config`;
    process.env[configKey] = file;
    configure();
    await denied();
  });

  test("rejects a symlinked bundle, linked config and unsafe Git source", async () => {
    symlinkSync(root, `${project}/.git`);
    await denied();
    rmSync(`${project}/.git`);
    linkSync(file, `${project}/secret`);
    await denied();
    rmSync(`${project}/secret`);
    rmSync(`${pkg}/dist/bundle/cli.js`);
    symlinkSync(file, `${pkg}/dist/bundle/cli.js`);
    await denied();
  });

  test("rejects config and socket parents writable by other users", async () => {
    mkdirSync(`${root}/shared`, { mode: 0o700 });
    file = `${root}/shared/config`;
    process.env[configKey] = file;
    configure();
    chmodSync(`${root}/shared`, 0o777);
    await denied();
    file = `${root}/private.json`;
    process.env[configKey] = file;
    renameSync(socket, `${root}/shared/model.sock`);
    configure({ modelSocket: `${root}/shared/model.sock` });
    await denied();
  });

  test("the development root and its private Wolfpack state are not projects", async () => {
    const before = process.env.WOLFPACK_DEV_DIR;
    process.env.WOLFPACK_DEV_DIR = project;
    try {
      await denied();
      const state = `${project}/.wolfpack`;
      mkdirSync(state);
      configure({ projectDir: state });
      await denied(state);
    } finally {
      if (before === undefined) delete process.env.WOLFPACK_DEV_DIR;
      else process.env.WOLFPACK_DEV_DIR = before;
    }
  });

  test("rejects explicit credential roots nested in the project", async () => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = `${project}/agent`;
      mkdirSync(process.env.PI_CODING_AGENT_DIR);
      await denied();
      symlinkSync(`${project}/agent`, `${root}/alias`);
      process.env.PI_CODING_AGENT_DIR = `${root}/alias`;
      await denied();
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  test("does not grant a known control socket as model authority", async () => {
    const old = process.env.WOLFPACK_BROKER_SOCKET;
    process.env.WOLFPACK_BROKER_SOCKET = socket;
    try {
      await denied();
      symlinkSync(socket, `${root}/broker-alias`);
      process.env.WOLFPACK_BROKER_SOCKET = `${root}/broker-alias`;
      await denied();
    } finally {
      if (old === undefined) delete process.env.WOLFPACK_BROKER_SOCKET;
      else process.env.WOLFPACK_BROKER_SOCKET = old;
    }
  });
});
