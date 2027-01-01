import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BrokerClient } from "../../src/broker/client";
import { BrokerBackend } from "../../src/server/broker-backend";
import { SessionIdentityStore } from "../../src/server/session-identity";
import { macDeveloperBin, macPath, macProfile, macTool } from "../../src/server/mac-sandbox";

// Runs only on a Mac: what macOS really enforces for our rules, not what they say.
const mac = test.skipIf(process.platform !== "darwin");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture() {
  const root = realpathSync(mkdtempSync("/tmp/wp-mac-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ["work", "home", "secret"]) mkdirSync(join(root, folder));
  writeFileSync(join(root, "secret/key"), "canary");
  const access = { read: [], write: [join(root, "work"), join(root, "home")], socket: join(root, "model.sock") };
  const python = async (code: string, inside = true) => {
    const command = [`${macDeveloperBin()}/python3`, "-I", "-S", "-B", "-c", code];
    const proc = Bun.spawn(inside ? macTool(access, { HOME: join(root, "home"), PATH: macPath() }, command) : command, { cwd: join(root, "work"), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return (out + err).trim();
  };
  return { root, access, python };
}

test("a folder name cannot add a rule of its own", () => {
  const profile = macProfile({ read: ['/a")(allow default)("'], write: ["/b\\"] });
  expect(profile).toContain('(subpath "/a\\")(allow default)(\\"")');
  expect(profile).toContain('(subpath "/b\\\\")');
  expect(() => macProfile({ read: ["/a\n(allow default)"], write: [] })).toThrow("cannot be used");
  expect(() => macProfile({ read: ["relative"], write: [] })).toThrow("cannot be used");
});

mac("files outside are neither read, listed, written nor linked, by any path to them", async () => {
  const { root, python } = fixture();
  symlinkSync(join(root, "secret/key"), join(root, "work/link"));
  const out = await python(`
import os
root, home = ${JSON.stringify(root)}, ${JSON.stringify(homedir())}
def attempt(name, action):
    try: action(); print(name, 'OPEN')
    except OSError as e: print(name, 'denied')
for path in (root + '/secret/key', '/System/Volumes/Data' + root + '/secret/key', 'link'): attempt('read', lambda: open(path).read())
for path in (home, '/Users', root, '/private/tmp', '/System/Volumes/Data' + home, '/Volumes', '/private/etc', '/opt/homebrew/var', '/opt/homebrew/etc', '/Library/Preferences', '/Applications'): 
    if os.path.exists(path) or True: attempt('list', lambda: os.listdir(path))
attempt('stat', lambda: os.stat(root + '/secret/key'))
attempt('write', lambda: open(root + '/secret/new', 'w'))
attempt('write', lambda: open('/private/tmp/wp-mac-planted', 'w'))
attempt('hard link', lambda: os.link(root + '/secret/key', 'mine'))
attempt('rename', lambda: os.rename(root + '/secret', 'secret'))
open('own', 'w').write('fine'); print('own', open('own').read())`);
  expect(out).not.toContain("OPEN");
  expect(out).toContain("own fine");
  expect(out.match(/denied/g)!.length).toBe(19);
  expect([existsSync(join(root, "secret/new")), existsSync("/private/tmp/wp-mac-planted"), readFileSync(join(root, "secret/key"), "utf8")]).toEqual([false, false, "canary"]);
});

mac("only the model socket and sockets of its own can be reached; no port, also not this machine's", async () => {
  const { root, python } = fixture();
  const listen = (options: object) => { const server = Bun.serve({ fetch: () => new Response("x"), ...options } as never); cleanups.push(() => server.stop(true)); return server; };
  listen({ unix: join(root, "model.sock") });
  listen({ unix: join(root, "other.sock") });
  const { port } = listen({ hostname: "127.0.0.1", port: 0 });
  const code = `
import socket
def attempt(name, family, address):
    s = socket.socket(family); s.settimeout(2)
    try: s.connect(address); print(name, 'OPEN')
    except OSError: print(name, 'denied')
attempt('model', socket.AF_UNIX, ${JSON.stringify(join(root, "model.sock"))})
attempt('other', socket.AF_UNIX, ${JSON.stringify(join(root, "other.sock"))})
attempt('port', socket.AF_INET, ('127.0.0.1', ${port}))
s = socket.socket(socket.AF_UNIX); s.bind('own.sock'); s.listen(); attempt('own', socket.AF_UNIX, 'own.sock')`;
  expect(await python(code)).toBe("model OPEN\nother denied\nport denied\nown OPEN");
  rmSync(join(root, "work/own.sock"));
  // The same program outside reaches them, so the refusals above come from the sandbox.
  expect(await python(code, false)).toBe("model OPEN\nother OPEN\nport OPEN\nown OPEN");
});

mac("the owner's other programs, their environment and their terminals stay out of reach", async () => {
  const { python } = fixture();
  // Not one of Apple's own programs: macOS hides the environment of those from everyone.
  const victim = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30_000)"], { env: { SECRET_TOKEN: "canary-env" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => victim.kill());
  await Bun.sleep(300);
  const memory = "import ctypes; lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib'); print(";
  const block = await python(`${memory}lib.shmget(0, 4096, 0o1600))`, false);
  cleanups.push(() => python(`${memory}lib.shmctl(${block}, 0, None))`, false));
  const code = `
import ctypes, os, pty, signal
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
def seen(*mib):
    size, data = ctypes.c_size_t(1 << 20), ctypes.create_string_buffer(1 << 20)
    return lib.sysctl((ctypes.c_int * len(mib))(*mib), len(mib), data, ctypes.byref(size), None, 0) == 0 and b'canary-env' in data.raw[:size.value]
print('environment', seen(1, 49, ${victim.pid}) or seen(1, 38, ${victim.pid}))
path = ctypes.create_string_buffer(4096)
print('path', lib.proc_pidpath(${victim.pid}, path, 4096) > 0, 'own', lib.proc_pidpath(os.getpid(), path, 4096) > 0)
try: os.kill(${victim.pid}, 0); print('signal', True)
except OSError: print('signal', False)
lib.shmat.restype = ctypes.c_ssize_t
print('memory', lib.shmat(${block}, None, 0) != -1)`;
  expect(await python(code)).toBe("environment False\npath False own True\nsignal False\nmemory False");
  expect(await python(code, false)).toBe("environment True\npath True own True\nsignal True\nmemory True");
  // A terminal that was opened outside belongs to the same user.
  const terminal = Bun.spawn([`${macDeveloperBin()}/python3`, "-c", "import os,pty,time;m,s=pty.openpty();print(os.ttyname(s),flush=True);time.sleep(20)"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  cleanups.push(() => terminal.kill());
  const name = new TextDecoder().decode((await terminal.stdout.getReader().read()).value).trim();
  expect(name).toStartWith("/dev/ttys");
  const open = `import os\ntry: os.open(${JSON.stringify(name)}, os.O_RDWR); print('OPEN')\nexcept OSError: print('denied')`;
  expect([await python(open), await python(open, false)]).toEqual(["denied", "OPEN"]);
});

mac("nothing outside can be started for it, and no process can leave the rules", async () => {
  const { python } = fixture();
  const out = await python(`
import subprocess
for command in (['/usr/bin/open', '-g', '-a', 'TextEdit'], ['/usr/bin/osascript', '-e', 'tell application "Finder" to get name of home'], ['/bin/launchctl', 'submit', '-l', 'wp.never', '--', '/usr/bin/true'],
                ['/usr/bin/security', 'list-keychains'], ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/bin/ls', '/Users'], ['/usr/bin/defaults', 'read', '-g', 'AppleLocale'], ['/usr/bin/crontab', '-l'], ['/usr/bin/sudo', '-n', 'true']):
    try: r = subprocess.run(command, capture_output=True, timeout=10); print(command[0], 'OPEN' if r.returncode == 0 or r.stdout else 'denied')
    except OSError: print(command[0], 'denied')`);
  expect(out).not.toContain("OPEN");
  expect(out.match(/denied/g)!.length).toBe(8);
});

mac("a program that outlives its session keeps the rules", async () => {
  const { root, python } = fixture();
  await python(`
import os, sys, time
if os.fork() == 0:
    os.setsid()
    if os.fork(): os._exit(0)
    for fd in (0, 1, 2): os.close(fd)
    time.sleep(1)
    result = []
    for path in (${JSON.stringify(join(root, "secret/key"))}, 'late'):
        try: open(path, 'a').write('x'); result.append('OPEN')
        except OSError: result.append('denied')
    open('result', 'w').write(' '.join(result))
    os._exit(0)
os.wait()`);
  for (let i = 0; i < 100 && !existsSync(join(root, "work/result")); i++) await Bun.sleep(50);
  await Bun.sleep(100);
  expect(readFileSync(join(root, "work/result"), "utf8")).toBe("denied OPEN");
  expect(readFileSync(join(root, "secret/key"), "utf8")).toBe("canary");
});

const broker = ["debug", "release"].map(mode => resolve(import.meta.dir, `../../broker/target/${mode}/wolfpack-broker`)).find(path => existsSync(path));
test.skipIf(process.platform !== "darwin" || !broker)("a shell in a copy works like any terminal, within the rules, and takes its home with it", async () => {
  const { root } = fixture();
  const copy = join(root, "dev/.wolfpack-copies", crypto.randomUUID());
  mkdirSync(join(copy, "work"), { recursive: true });
  writeFileSync(join(copy, "copy.json"), "{}");
  Bun.spawnSync(["/usr/bin/git", "init", "-q", join(copy, "work")], { env: { HOME: root, PATH: "/usr/bin:/bin" } });
  const socketPath = join(root, "broker.sock");
  const proc = Bun.spawn([broker!], { cwd: root, env: { WOLFPACK_BROKER_SOCKET: socketPath, WOLFPACK_BROKER_LOG: "warn", HOME: root, PATH: "/usr/bin", SECRET_TOKEN: "canary-env" }, stdout: "ignore", stderr: "inherit" });
  cleanups.push(async () => { proc.kill(); await proc.exited; });
  let output = "";
  const until = async (ready: () => boolean) => { for (let i = 0; !ready(); i++) { if (i > 600) throw Error(`timeout: ${ready} ${output.slice(-1500)}`); await Bun.sleep(15); } };
  await until(() => existsSync(socketPath));
  const client = new BrokerClient({ socketPath });
  client.start();
  cleanups.push(() => client.close());
  await until(() => client.isConnected());
  const identities = new SessionIdentityStore(undefined, "memory");
  const backend = new BrokerBackend(client, undefined, { sessionIdentityStore: () => identities });
  const settings = () => ({ agentCmd: "shell" });
  await expect(backend.createSession("live", root, "shell", settings, { restricted: true })).rejects.toThrow();
  const { wolfpackSessionId: id } = await backend.createSession("shell", join(copy, "work"), "shell", settings, { restricted: true });
  client.subscribeOutput(id, frame => { output += Buffer.from(frame.data).toString(); });
  await client.subscribe(id, { sinceSeq: 0n });
  const type = (text: string) => client.writeInput(id, new TextEncoder().encode(`${text}\r`));
  await until(() => output.includes("isolated copy"));
  type(`echo "a$((1+1))"; tty; pwd; env | grep -c SECRET; cat ${root}/secret/key; ls ~; git status --short | wc -l; echo made > file; echo "done$((2+3))"`);
  await until(() => output.includes("done5"));
  expect(output).toContain("a2");
  expect(output).toMatch(/\/dev\/ttys\d+/);
  expect(output).toContain(join(copy, "work"));
  expect(output).toContain("Operation not permitted");
  expect(output).not.toContain("canary\r");
  expect(readFileSync(join(copy, "work/file"), "utf8")).toBe("made\n");
  // Ctrl-C ends a program, not the shell.
  type("sleep 30");
  await Bun.sleep(300);
  client.writeInput(id, new Uint8Array([3]));
  type('echo "still$((3+4))"');
  await until(() => output.includes("still7"));
  expect(readdirSync(copy).filter(name => name.startsWith(".home-"))).toHaveLength(1);
  type("exit");
  await until(() => !readdirSync(copy).some(name => name.startsWith(".home-")));
}, 30_000);
