import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { nestedMounts, RestrictedPiError, restrictedPiCommand, restrictedPiConfigured } from "../../src/server/restricted-pi";

/** A minimal valid repository: what host Git needs before it reads the masked root .git. */
function gitRoot(dir: string) {
  mkdirSync(`${dir}/.git/objects`, { recursive: true });
  mkdirSync(`${dir}/.git/refs`);
  writeFileSync(`${dir}/.git/HEAD`, "ref: refs/heads/main\n");
}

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

// Launch-path tests run the real sandbox self-check; CI images without a usable bwrap skip them.
const sandboxTest = test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/bwrap")
  || !Bun.spawnSync(["/usr/bin/bwrap", "--unshare-user", "--ro-bind", "/", "/", "/bin/true"]).success);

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
    gitRoot(project);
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
    rmSync(`${project}/.git`, { recursive: true });
    symlinkSync(root, `${project}/.git`);
    await denied();
    rmSync(`${project}/.git`);
    // Restore the Git root, so the next refusals are for their own reasons.
    gitRoot(project);
    linkSync(file, `${project}/secret`);
    await denied();
    rmSync(`${project}/secret`);
    rmSync(`${pkg}/dist/bundle/cli.js`);
    symlinkSync(file, `${pkg}/dist/bundle/cli.js`);
    await denied();
  });

  /** bwrap option triples such as ["--ro-bind", source, destination]. */
  function binds(argv: string[]) {
    return argv.flatMap((arg, i) => arg === "--ro-bind" ? [[argv[i + 1], argv[i + 2]].join(" -> ")] : []);
  }

  sandboxTest("hides sockets and makes files shared with outside read-only, instead of refusing the project", async () => {
    // Links kept inside the project, like Cargo output, need nothing.
    mkdirSync(`${project}/target/release/deps`, { recursive: true });
    writeFileSync(`${project}/target/release/deps/tool-0123`, "binary");
    linkSync(`${project}/target/release/deps/tool-0123`, `${project}/target/release/tool`);
    // A live socket a dev tool left in the checkout.
    const dev = createServer(c => c.end()).listen(`${project}/dev.sock`);
    await once(dev, "listening");
    // A package-store style link under node_modules and a stray one elsewhere.
    writeFileSync(`${root}/store-file`, "shared");
    mkdirSync(`${project}/node_modules/pkg/lib`, { recursive: true });
    linkSync(`${root}/store-file`, `${project}/node_modules/pkg/lib/index.js`);
    writeFileSync(`${root}/other`, "shared");
    linkSync(`${root}/other`, `${project}/shared.txt`);
    // A second name for the same outside file must be covered too, not only the first one found.
    mkdirSync(`${project}/docs`);
    linkSync(`${root}/other`, `${project}/docs/copy.txt`);
    try {
      expect(await restrictedPiConfigured(project)).toBe(true);
      const argv = await restrictedPiCommand(project);
      const covers = binds(argv);
      expect(covers).toContain("/dev/null -> /project/dev.sock");
      expect(covers).toContain(`${project}/node_modules -> /project/node_modules`);
      expect(covers).toContain(`${project}/shared.txt -> /project/shared.txt`);
      expect(covers).toContain(`${project}/docs/copy.txt -> /project/docs/copy.txt`);
      expect(covers.filter(c => c.includes("target"))).toEqual([]);
      // Covers come after the writable project mount, so they apply on top of it.
      expect(argv.indexOf("/project/dev.sock")).toBeGreaterThan(argv.indexOf("/project"));
    } finally {
      dev.close();
    }
  });

  sandboxTest("a named pipe where a tool should be is skipped at once, not waited on", async () => {
    const env = { WOLFPACK_DIR: process.env.WOLFPACK_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
    process.env.WOLFPACK_DIR = `${root}/state`;
    process.env.PI_CODING_AGENT_DIR = `${root}/agent`;
    try {
      mkdirSync(`${root}/agent/bin`, { recursive: true });
      expect(Bun.spawnSync(["/usr/bin/mkfifo", `${root}/agent/bin/rg`]).exitCode).toBe(0);
      // No writer ever opens the pipe; preparing the launch must not block on it.
      const argv = await Promise.race([restrictedPiCommand(project), Bun.sleep(5000).then(() => undefined)]);
      expect(argv).toBeDefined();
      expect(argv!.join(" ")).not.toContain("/opt/tools/rg");
    } finally {
      for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });

  sandboxTest("copies Pi's own fd and ripgrep into a private store and runs them in the sandbox; skips unsafe ones", async () => {
    const env = { WOLFPACK_DIR: process.env.WOLFPACK_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
    process.env.WOLFPACK_DIR = `${root}/state`;
    process.env.PI_CODING_AGENT_DIR = `${root}/agent`;
    try {
      mkdirSync(`${root}/agent/bin`, { recursive: true, mode: 0o775 });
      writeFileSync(`${root}/agent/bin/rg`, "#!/bin/sh\necho rg-ok\n", { mode: 0o755 });
      writeFileSync(`${root}/agent/bin/fd`, "#!/bin/sh\necho fd-ok\n");
      // Explicit, because the umask can clear the group bit from a create mode.
      chmodSync(`${root}/agent/bin`, 0o775);
      chmodSync(`${root}/agent/bin/fd`, 0o775); // others in the group could swap it
      const argv = await restrictedPiCommand(project);
      const covers = binds(argv);
      const rg = covers.find(c => c.endsWith(" -> /opt/tools/rg"));
      expect(rg).toMatch(new RegExp(`^${root}/state/restricted-tools/rg-[0-9a-f]{32} -> /opt/tools/rg$`));
      expect(covers.some(c => c.endsWith("/opt/tools/fd"))).toBe(false);
      const copy = rg!.split(" -> ")[0]!;
      expect(statSync(copy).mode & 0o777).toBe(0o500);
      expect(statSync(`${root}/state/restricted-tools`).mode & 0o777).toBe(0o700);
      expect(argv[argv.indexOf("PATH") + 1]).toBe("/opt/tools:/usr/bin:/bin");
      // Actually runs inside the same sandbox, from PATH.
      const sandbox = argv.slice(0, argv.indexOf("--"));
      const ran = Bun.spawnSync([...sandbox, "--", "/bin/sh", "-c", "rg; command -v fd || echo no-fd"], { cwd: "/", env: {}, timeout: 5000 });
      expect(ran.stdout.toString()).toBe("rg-ok\nno-fd\n");
      // An unchanged tool reuses its copy.
      expect(binds(await restrictedPiCommand(project)).find(c => c.endsWith("/opt/tools/rg"))).toBe(rg);
      // A copy left non-executable (crash between write and chmod) is repaired, not reused as is.
      chmodSync(copy, 0o600);
      await restrictedPiCommand(project);
      expect(statSync(copy).mode & 0o777).toBe(0o500);
      // A copy whose content no longer matches its name is replaced with the verified bytes.
      chmodSync(copy, 0o700);
      writeFileSync(copy, "#!/bin/sh\necho tampered\n");
      chmodSync(copy, 0o500);
      await restrictedPiCommand(project);
      expect(readFileSync(copy, "utf8")).toBe("#!/bin/sh\necho rg-ok\n");
    } finally {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  sandboxTest("the sandbox refuses any mount it did not request, such as a cover redirected outside the project", async () => {
    writeFileSync(`${root}/secret`, "HOST-SECRET");
    const argv = await restrictedPiCommand(project);
    const end = argv.indexOf("--");
    // A destination swapped back after the mount leaves the leaked bind somewhere else in the sandbox.
    const tampered = [...argv.slice(0, end), "--ro-bind", `${root}/secret`, "/home/pi/leak", ...argv.slice(end)];
    const check = tampered.slice(0, tampered.length - 3); // the check run: drop "run", model, api
    const ran = Bun.spawnSync([...check, "check"], { cwd: "/", env: {}, timeout: 10000 });
    expect(ran.exitCode).not.toBe(0);
    expect(ran.stderr.toString().trim()).toBe('Restricted Pi: unexpected sandbox mount "/home/pi/leak". Try again.');
    const clean = Bun.spawnSync([...argv.slice(0, argv.length - 3), "check"], { cwd: "/", env: {}, timeout: 10000 });
    expect(clean.exitCode, clean.stderr.toString()).toBe(0);
  });

  describe("skills", () => {
    const saved = { WOLFPACK_DIR: process.env.WOLFPACK_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
    beforeEach(() => {
      process.env.WOLFPACK_DIR = `${root}/state`;
      process.env.PI_CODING_AGENT_DIR = `${root}/agent`; // no tools: keep these tests about skills
      mkdirSync(`${root}/state`, { mode: 0o700 });
    });
    afterEach(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const listSkills = (skills: unknown) => writeFileSync(`${root}/state/restricted-pi-skills.json`, JSON.stringify({ skills }), { mode: 0o600 });

    sandboxTest("listed skills are copied read-only, mounted at /opt/skills and passed to Pi; nothing else from their folder", async () => {
      const skill = `${root}/dotfiles/skills/careful`;
      mkdirSync(`${skill}/reference`, { recursive: true });
      writeFileSync(`${skill}/SKILL.md`, "---\nname: careful\ndescription: test\n---\nbody\n");
      writeFileSync(`${skill}/reference/notes.md`, "notes");
      writeFileSync(`${root}/private`, "HOST");
      symlinkSync(`${root}/private`, `${skill}/leak`);
      mkdirSync(`${skill}/.git`);
      writeFileSync(`${skill}/.git/config`, "x");
      listSkills([skill]);
      const argv = await restrictedPiCommand(project);
      const mount = binds(argv).find(c => c.endsWith(" -> /opt/skills/careful"));
      expect(mount).toMatch(new RegExp(`^${root}/state/restricted-skills/careful-[0-9a-f]{32} -> /opt/skills/careful$`));
      const spec = JSON.parse(argv[argv.indexOf("--") + 10]!);
      expect(spec.skills).toEqual(["careful"]);
      expect(spec.mounts).toContain("/opt/skills/careful");
      const sandbox = argv.slice(0, argv.indexOf("--"));
      const ran = Bun.spawnSync([...sandbox, "--", "/bin/sh", "-c",
        "cat /opt/skills/careful/reference/notes.md; ls -A /opt/skills/careful; echo x > /opt/skills/careful/new 2>/dev/null || echo read-only"], { cwd: "/", env: {}, timeout: 5000 });
      expect(ran.stdout.toString()).toBe("notesSKILL.md\nreference\nread-only\n");
      // The probe accepted the extra mount: the exact mount check expects it.
      expect(binds(await restrictedPiCommand(project)).find(c => c.endsWith("/opt/skills/careful"))).toBe(mount);
      // A tampered copy is rebuilt from the source, not reused.
      const copy = mount!.split(" -> ")[0]!;
      chmodSync(`${copy}/reference/notes.md`, 0o600);
      writeFileSync(`${copy}/reference/notes.md`, "tampered");
      await restrictedPiCommand(project);
      expect(readFileSync(`${copy}/reference/notes.md`, "utf8")).toBe("notes");
    });

    sandboxTest("no list means no skills; a broken list refuses the launch with a clear reason", async () => {
      expect(binds(await restrictedPiCommand(project)).filter(c => c.includes("/opt/skills/"))).toEqual([]);
      mkdirSync(`${root}/notaskill`);
      for (const [skills, reason] of [
        [["relative/skill"], "must be an absolute path"],
        [[`${root}/notaskill`], "has no SKILL.md"],
        [[`${root}/missing`], "is unavailable"],
        ["not-a-list", "must list skill folders"],
      ] as const) {
        listSkills(skills);
        const error = await restrictedPiCommand(project).then(() => Error("launched"), (e: unknown) => e as Error);
        expect(error).toBeInstanceOf(RestrictedPiError);
        expect(error.message).toContain(reason);
        expect(error.message).not.toContain(root);
      }
    });
  });

  test("refuses an oversized cover list with its own reason instead of a generic failure", async () => {
    // Under the count cap, but long names would exceed the single-argument limit.
    const dir = `${project}/${"d".repeat(200)}/${"e".repeat(200)}`;
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 200; i++) expect(Bun.spawnSync(["mkfifo", `${dir}/${"p".repeat(100)}${i}`]).exitCode).toBe(0);
    const error = await restrictedPiCommand(project).then(() => Error("launched"), (e: unknown) => e as Error);
    expect(error.message).toBe("Restricted Pi: the project needs too many covers. Remove sockets or hard-linked files, or pick another project.");
  });

  test("refuses when too many separate files outside node_modules are shared with outside", async () => {
    writeFileSync(`${root}/outside`, "shared");
    for (let i = 0; i < 257; i++) linkSync(`${root}/outside`, `${project}/f${i}`);
    const error = await restrictedPiCommand(project).then(() => Error("launched"), (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(RestrictedPiError);
    expect(error.message).not.toContain(root);
    expect(error.message).toMatch(/^Restricted Pi: too many files are hard-linked outside the project \(for example "f\d+"\)\. Reinstall them as copies, or pick another project\.$/);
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

test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/python3"))(
  "the in-sandbox check refuses a covered path whose identity changed and an outside link that is still writable", () => {
    const runtime = resolve(import.meta.dir, "../../src/server/restricted-pi-runtime.py.txt");
    const root = mkdtempSync("/tmp/wp-rpi-check-");
    try {
      mkdirSync(`${root}/project/node_modules`, { recursive: true });
      writeFileSync(`${root}/outside`, "shared");
      linkSync(`${root}/outside`, `${root}/project/shared.txt`);
      const check = (covers: unknown) => Bun.spawnSync(["/usr/bin/python3", "-ISB", "-c", String.raw`
import json, runpy, sys
check = runpy.run_path(sys.argv[1])['check_tree']
check(sys.argv[2], json.loads(sys.argv[3]))
`, runtime, `${root}/project`, JSON.stringify(covers)], { cwd: "/", env: {}, timeout: 5000 });
      // A cover whose path now has another identity (e.g. swapped for a symlink) is refused.
      const swapped = check([{ path: "node_modules", id: "0:0", kind: "ro", type: "dir" }]);
      expect(swapped.stderr.toString().trim()).toBe('Restricted Pi: "node_modules" changed before launch. Try again.');
      // On a writable mount an outside-shared link is still refused.
      const writable = check([]);
      expect(writable.stderr.toString().trim()).toBe('Restricted Pi: "shared.txt" is hard-linked to a file outside the project and is not read-only. Try again.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/bwrap") || !existsSync("/usr/bin/python3"))(
  "the in-sandbox check refuses a read-only cover whose source was swapped, and accepts the recorded one", () => {
    const runtime = resolve(import.meta.dir, "../../src/server/restricted-pi-runtime.py.txt");
    const root = mkdtempSync("/tmp/wp-rpi-swap-");
    try {
      mkdirSync(`${root}/project/node_modules`, { recursive: true });
      mkdirSync(`${root}/elsewhere`);
      const { dev, ino } = statSync(`${root}/project/node_modules`);
      const covers = JSON.stringify([{ path: "node_modules", kind: "ro", type: "dir", id: `${dev}:${ino}` }]);
      const check = (source: string) => Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "--ro-bind", source, `${root}/project/node_modules`,
        "/usr/bin/python3", "-ISB", "-c", String.raw`
import json, runpy, sys
runpy.run_path(sys.argv[1])['check_tree'](sys.argv[2], json.loads(sys.argv[3]))
`, runtime, `${root}/project`, covers], { cwd: "/", env: {}, timeout: 5000 });
      // Read-only, but a different directory: what a symlink swap before the mount would produce.
      expect(check(`${root}/elsewhere`).stderr.toString().trim()).toBe('Restricted Pi: "node_modules" changed before launch. Try again.');
      const genuine = check(`${root}/project/node_modules`);
      expect(genuine.exitCode, genuine.stderr.toString()).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

describe.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/bwrap") || !existsSync("/usr/bin/python3"))("restricted Pi cover swaps", () => {
  const runtime = resolve(import.meta.dir, "../../src/server/restricted-pi-runtime.py.txt");
  let root: string;
  beforeEach(() => { root = mkdtempSync("/tmp/wp-rpi-swap2-"); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  test("a cover reached through a symlinked folder is refused even when its identity and read-only mount match", () => {
    // What a swap of z -> .. after the scan produces: the bind resolves outside the project.
    mkdirSync(`${root}/project`);
    writeFileSync(`${root}/secret`, "HOST-SECRET");
    symlinkSync("..", `${root}/project/z`);
    const { dev, ino } = statSync(`${root}/secret`);
    const covers = JSON.stringify([{ path: "z/secret", kind: "ro", type: "file", id: `${dev}:${ino}` }]);
    const ran = Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "--ro-bind", `${root}/secret`, `${root}/secret`,
      "/usr/bin/python3", "-ISB", "-c", String.raw`
import json, runpy, sys
runpy.run_path(sys.argv[1])['check_tree'](sys.argv[2], json.loads(sys.argv[3]))
`, runtime, `${root}/project`, covers], { cwd: "/", env: {}, timeout: 5000 });
    expect(ran.stderr.toString().trim()).toBe('Restricted Pi: "z/secret" changed before launch. Try again.');
  });
});

test("host mounts nested under a shared system or package folder are expected at their sandbox place", () => {
  const info = [
    "22 1 259:2 / / rw - ext4 /dev/root rw",
    "90 22 0:50 / /usr/lib/wsl/drivers ro - 9p drivers ro",
    "91 22 0:51 / /usr/lib/wsl/with\\040space ro - 9p lib ro",
    "92 22 0:52 / /usr/library-lookalike ro - tmpfs none ro",
    "93 22 0:53 / /home/me/pi/dist/cache rw - tmpfs none rw",
  ].join("\n");
  expect(nestedMounts(info, [["/usr/lib", "/usr/lib"], ["/home/me/pi", "/opt/pi"]]))
    .toEqual(["/usr/lib/wsl/drivers", "/usr/lib/wsl/with space", "/opt/pi/dist/cache"]);
});

test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/python3"))(
  "scan records walk-time identities, so a swap after the walk cannot change what a cover points to", () => {
    const runtime = resolve(import.meta.dir, "../../src/server/restricted-pi-runtime.py.txt");
    const root = mkdtempSync("/tmp/wp-rpi-scan-");
    try {
      const project = `${root}/project`;
      mkdirSync(`${project}/z`, { recursive: true });
      mkdirSync(`${project}/node_modules/pkg`, { recursive: true });
      mkdirSync(`${root}/tmp`);
      writeFileSync(`${root}/outside-a`, "a");
      writeFileSync(`${root}/outside-b`, "b");
      linkSync(`${root}/outside-a`, `${project}/z/creds.txt`);
      linkSync(`${root}/outside-b`, `${project}/node_modules/pkg/i.js`);
      writeFileSync(`${root}/z-creds.txt`, "host");
      const before = { file: statSync(`${project}/z/creds.txt`), dir: statSync(`${project}/node_modules`) };
      // Swap right after the walk finishes, before covers are built.
      const ran = Bun.spawnSync(["/usr/bin/python3", "-ISB", "-c", String.raw`
import os, runpy, sys
ns = runpy.run_path(sys.argv[1])
walk, project, root = ns['files'], sys.argv[2], sys.argv[3]
def swapped(*args, **kwargs):
    yield from walk(*args, **kwargs)
    os.rename(f'{project}/z', f'{root}/z-old'); os.symlink('..', f'{project}/z')
    os.rename(f'{project}/node_modules', f'{root}/nm-old'); os.symlink('../tmp', f'{project}/node_modules')
ns['scan'].__globals__['files'] = swapped
ns['scan'](project)
`, runtime, project, root], { cwd: "/", env: {}, timeout: 5000 });
      expect(ran.exitCode, ran.stderr.toString()).toBe(0);
      const { covers }: { covers: unknown } = JSON.parse(ran.stdout.toString());
      expect(covers).toEqual([
        { path: "node_modules", kind: "ro", type: "dir", id: `${before.dir.dev}:${before.dir.ino}` },
        { path: "z/creds.txt", kind: "ro", type: "file", id: `${before.file.dev}:${before.file.ino}` },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!existsSync("/usr/bin/python3"))("Pi's model entry uses the catalog's window and levels, hiding levels the model lacks", () => {
  const runtime = resolve(import.meta.dir, "../../src/server/restricted-pi-runtime.py.txt");
  const entry = (info: unknown) => JSON.parse(Bun.spawnSync(["/usr/bin/python3", "-ISB", "-c", String.raw`
import json, runpy, sys
ns = runpy.run_path(sys.argv[1])
print(json.dumps([ns['pi_model']('gpt-lab', json.loads(sys.argv[2])), ns['pi_settings'](json.loads(sys.argv[2]))]))
`, runtime, JSON.stringify(info)], { cwd: "/", env: {} }).stdout.toString());
  expect(entry({ contextWindow: 272000, reasoningLevels: ["low", "medium", "high", "xhigh"], defaultReasoning: "medium" })).toEqual([
    { id: "gpt-lab", contextWindow: 272000, reasoning: true,
      thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null } },
    { defaultThinkingLevel: "medium" },
  ]);
  expect(entry({ reasoningLevels: ["none", "medium"], defaultReasoning: "none" })).toEqual([
    { id: "gpt-lab", reasoning: true, thinkingLevelMap: { off: "none", minimal: null, low: null, medium: "medium", high: null, xhigh: null, max: null } },
    { defaultThinkingLevel: "off" },
  ]);
  expect(entry({})).toEqual([{ id: "gpt-lab" }, {}]);
});

test.skipIf(!existsSync("/usr/bin/python3"))("the model is told which common tools the sandbox lacks, and not to install them", () => {
  const runtime = resolve(import.meta.dir, "../../src/server/restricted-pi-runtime.py.txt");
  const run = Bun.spawnSync(["/usr/bin/python3", "-ISB", "-c", String.raw`
import json, runpy, sys
ns = runpy.run_path(sys.argv[1])
print(json.dumps([ns['COMMON_TOOLS'], ns['sandbox_note'](['cc', 'bun'])]))
`, runtime], { cwd: "/", env: {} });
  const [tools, note] = JSON.parse(run.stdout.toString());
  expect(tools).toEqual(expect.arrayContaining(["awk", "cc", "make", "git", "bun", "rg"]));
  expect(note).toContain("not available: cc, bun");
  expect(note).toContain("no network access");
});

