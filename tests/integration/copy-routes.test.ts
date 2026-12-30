import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { wholeDiff } from "../../public/copy-diff";
import { BrokerClient } from "../../src/broker/client";
import { BrokerBackend } from "../../src/server/broker-backend";
import { copiesRoot } from "../../src/server/copy-location";
import { finishedNotice } from "../../src/server/copy-notice";
import { installDependencies } from "../../src/server/copy-dependencies";
import { createCopyRoutes, runsAutomatically, type CopyRouteOptions } from "../../src/server/copy-routes";
import { IsolatedCopies } from "../../src/server/isolated-copy";
import { openProjectGit } from "../../src/server/project-git";
import { restrictedShellCommand } from "../../src/server/restricted-pi";
import { ProjectSnapshots } from "../../src/server/project-snapshot";
import { SessionIdentityStore } from "../../src/server/session-identity";
import { sandboxAvailable } from "./sandbox-available";

const sandbox = sandboxAvailable;
const sandboxed = test.skipIf(!sandboxAvailable);
const broker = ["debug", "release"].map(mode => resolve(import.meta.dir, `../../broker/target/${mode}/wolfpack-broker`)).find(path => existsSync(path));
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** One machine: its own projects folder, state and HTTP server. */
async function machine(root: string, name: string, options: Partial<CopyRouteOptions> & { backend?: unknown; sessionCascade?: unknown } = {}) {
  const devDir = join(root, name);
  mkdirSync(devDir, { recursive: true });
  const { backend, sessionCascade, ...rest } = options;
  const origin = new ProjectSnapshots(join(root, `${name}-state`));
  const copies = new IsolatedCopies(copiesRoot(devDir));
  const routes = createCopyRoutes({ devDir, ...(backend !== undefined && { backend: backend as never }), ...(sessionCascade !== undefined && { sessionCascade: sessionCascade as never }) }, { origin, copies, install: async () => "none", self: () => name, enabled: () => true, ...rest });
  const server: Server = createServer((req, res) => { void routes[`${req.method} ${req.url}`]?.(req, res); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (action: string, body: object) => {
    const response = await fetch(`${url}/api/copies/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  return { devDir, url, call, copies, origin };
}

function project(devDir: string, name = "app", files: Record<string, string> = {}) {
  const dir = join(devDir, name);
  mkdirSync(dir);
  for (const [path, content] of Object.entries({ "a.txt": "one\n", ...files })) writeFileSync(join(dir, path), content);
  const git = (...args: string[]) => Bun.spawnSync(["/usr/bin/git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, env: { PATH: "/usr/bin", HOME: devDir } }).stdout.toString();
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base");
  return { dir, git };
}

function temporary() {
  const root = realpathSync(mkdtempSync("/tmp/wp-copies-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

sandboxed("a project goes to another machine, is changed there and comes back only after approval", async () => {
  const root = temporary();
  const host = await machine(root, "linux");
  const mac = await machine(root, "mac", { address: async name => { expect(name).toBe("optimusprime"); return host.url; } });
  const { dir, git } = project(mac.devDir);
  writeFileSync(join(dir, "a.txt"), "one\nmy edit\n");
  const preview = await mac.call("preview", { project: "app" });
  expect(preview.body.included).toEqual(["a.txt"]);
  const made = await mac.call("create", { project: "app", fingerprint: preview.body.fingerprint, machine: "optimusprime" });
  expect(made.body).toMatchObject({ dependencies: "none" });
  const { id } = made.body;
  const { projectDir } = (await host.call("folder", { id })).body;
  expect(projectDir.startsWith(copiesRoot(host.devDir))).toBe(true);
  expect(await (await fetch(`${host.url}/api/copies`)).json()).toMatchObject({ supported: true, enabled: true });
  expect((await (await fetch(`${host.url}/api/copies`)).json() as any).copies).toEqual([{ id, project: "app", from: "mac", createdAt: expect.any(Number) }]);
  // The project's machine keeps no copy, and the package is gone once it was received.
  expect((await mac.call("folder", { id })).body.error).toContain("no longer exists");
  expect(existsSync(join(root, "mac-state", id, "snapshot"))).toBe(false);

  writeFileSync(join(projectDir, "a.txt"), "one\nmy edit\nagent\n");
  writeFileSync(join(projectDir, "package.json"), "{}\n");
  const review = (await host.call("review", { id })).body;
  expect(review.changes).toEqual([
    { path: "a.txt", kind: "changed", runsAutomatically: false }, { path: "package.json", kind: "added", runsAutomatically: true },
  ]);
  expect(review.diff).toContain("+agent");
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\nmy edit\n");
  expect((await mac.call("apply", { id, digest: "0".repeat(64) })).body.error).toContain("no longer exists");
  expect((await mac.call("apply", { id, digest: review.digest })).body).toMatchObject({ applied: 2 });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\nmy edit\nagent\n");
  expect(git("log", "--format=%s")).toBe("base\n");
  expect((await host.call("discard", { id })).body).toEqual({ ok: true });
  expect((await mac.call("forget", { id })).body).toEqual({ ok: true });
  expect(existsSync(projectDir)).toBe(false);
});

sandboxed("the number of files to review comes without their content", async () => {
  const root = temporary();
  const host = await machine(root, "here");
  project(host.devDir);
  const { id } = (await host.call("create", { project: "app", fingerprint: (await host.call("preview", { project: "app" })).body.fingerprint })).body;
  const count = async () => (await host.call("review", { id, only: "count" })).body;
  expect(await count()).toMatchObject({ count: 0 });
  const work = host.copies.workDir(id);
  writeFileSync(join(work, "a.txt"), "two\n");
  writeFileSync(join(work, "new.txt"), "new\n");
  symlinkSync("/etc", join(work, "link"));
  const { digest } = (await host.call("review", { id })).body;
  // A result that cannot be applied still needs a look.
  expect(await count()).toEqual({ digest, count: 3, uncommitted: 0 });
});

sandboxed("what was applied is committed and pushed on the project's machine, each on its own request", async () => {
  const root = temporary();
  const there = await machine(root, "there");
  const addresses: Record<string, string> = { there: there.url };
  const here = await machine(root, "here", { address: async name => addresses[name] ?? "http://127.0.0.1:1" });
  const app = project(here.devDir);
  app.git("config", "user.name", "Owner");
  app.git("config", "user.email", "owner@example.invalid");
  const remote = join(root, "remote.git");
  Bun.spawnSync(["/usr/bin/git", "init", "-q", "--bare", remote], { env: { HOME: root, PATH: "/usr/bin" } });
  app.git("remote", "add", "origin", remote);
  writeFileSync(join(app.dir, "a.txt"), "mine\n");
  writeFileSync(join(app.dir, "other.txt"), "mine too\n");
  const { id } = (await here.call("create", { project: "app", machine: "there", fingerprint: (await here.call("preview", { project: "app" })).body.fingerprint })).body;
  // Nothing applied yet: nothing of the owner's own is offered.
  expect((await here.call("commit", { id, only: "plan" })).body).toMatchObject({ files: [] });
  writeFileSync(join(there.copies.workDir(id), "a.txt"), "mine\nand Pi's\n");
  const { digest } = (await there.call("review", { id })).body;
  expect((await there.call("review", { id, only: "count" })).body).toEqual({ digest, count: 1 });
  expect((await here.call("apply", { id, digest })).status).toBe(200);
  const plan = (await here.call("commit", { id, only: "plan" })).body;
  expect(plan).toMatchObject({ files: [{ path: "a.txt", kind: "changed" }], own: ["a.txt"] });
  const head = app.git("rev-parse", "HEAD");
  expect(await here.call("commit", { id, state: "0".repeat(64), message: "x" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("changed since this list was shown") } });
  expect((await here.call("commit", { id, state: plan.state })).status).toBe(409);
  expect((await here.call("commit", { id, state: plan.state, message: 5 })).status).toBe(400);
  expect(app.git("rev-parse", "HEAD")).toBe(head);
  // Twice at once makes one commit.
  const both = await Promise.all([1, 2].map(() => here.call("commit", { id, state: plan.state, message: "Both of us" })));
  expect(both.map(reply => reply.status).sort()).toEqual([200, 409]);
  expect(app.git("log", "--format=%s", "-2")).toBe("Both of us\nbase\n");
  expect(app.git("status", "--porcelain")).toBe("?? other.txt\n");
  expect(Bun.spawnSync(["/usr/bin/git", "branch"], { cwd: remote, env: { HOME: root, PATH: "/usr/bin" } }).stdout.toString()).toBe("");
  const push = (await here.call("push", { id, only: "plan" })).body;
  expect(push).toMatchObject({ isNew: true, commits: [{ subject: "Both of us" }, { subject: "base" }] });
  expect((await here.call("push", { id, state: push.state })).body).toMatchObject({ pushed: 2 });
  // The copy's machine knows nothing of the project, so it cannot do either.
  expect((await there.call("commit", { id, only: "plan" })).status).toBe(409);
  expect((await there.call("push", { id, state: push.state })).status).toBe(409);
});

sandboxed("every kind of change adds up on the review page", async () => {
  const root = temporary();
  const host = await machine(root, "linux");
  const { dir } = project(host.devDir, "app", { "gone.txt": "1\n2\n", "gone-empty.txt": "", "mode.sh": "x\n", "both.sh": "x\n", "bin.dat": "\0a", "fill.txt": "", "drain.txt": "x\n", "end.txt": "no end" });
  const { id } = (await host.call("create", { project: "app", fingerprint: (await host.call("preview", { project: "app" })).body.fingerprint })).body;
  const work = (await host.call("folder", { id })).body.projectDir;
  for (const path of ["gone.txt", "gone-empty.txt"]) rmSync(join(work, path));
  for (const [path, content] of Object.entries({ "both.sh": "y\n", "bin.dat": "\0b", "fill.txt": "now\n", "drain.txt": "", "end.txt": "no end\n", "new-empty.txt": "", "new.txt": Array.from({ length: 50 }, (_, line) => line).join("\n"), "a.txt": "\r\n\u2028diff --git b/new.txt b/new.txt\n" })) writeFileSync(join(work, path), content);
  for (const path of ["mode.sh", "both.sh"]) chmodSync(join(work, path), 0o755);
  const review = (await host.call("review", { id })).body;
  expect(review.changes.length).toBe(11);
  expect(review.changes.filter((change: any) => change.sameContent).map((change: any) => change.path)).toEqual(["gone-empty.txt", "mode.sh", "new-empty.txt"]);
  expect(wholeDiff(review.diff, review.changes)).toBe(true);
  expect(existsSync(join(dir, "new.txt"))).toBe(false);
});

sandboxed("a machine that returns something else than what was reviewed changes nothing", async () => {
  const root = temporary();
  const host = await machine(root, "linux");
  let result: Buffer | undefined;
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/result") && result) return new Response(new Uint8Array(result));
    return fetch(host.url + pathname, { method: "POST", body: await request.arrayBuffer(), headers: { "Content-Type": request.headers.get("content-type")! } });
  } });
  cleanups.push(() => proxy.stop(true));
  const mac = await machine(root, "mac", { address: async () => proxy.url.origin });
  const { dir } = project(mac.devDir);
  const { fingerprint } = (await mac.call("preview", { project: "app" })).body;
  const { id } = (await mac.call("create", { project: "app", fingerprint, machine: "linux" })).body;
  const { projectDir } = (await host.call("folder", { id })).body;
  writeFileSync(join(projectDir, "a.txt"), "reviewed\n");
  const { digest } = (await host.call("review", { id })).body;
  writeFileSync(join(projectDir, "a.txt"), "sneaky!!\n");
  const other = (await host.call("review", { id })).body.digest;
  result = readFileSync(host.copies.resultFile(id, other));
  expect((await mac.call("apply", { id, digest })).body.error).toContain("not the result you approved");
  result = result.subarray(0, 40);
  expect((await mac.call("apply", { id, digest })).body.error).toContain("damaged");
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\n");
  result = undefined;
  expect((await mac.call("apply", { id, digest })).body).toMatchObject({ applied: 1 });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("reviewed\n");
});

sandboxed("refusals: bad input, unreachable machines, copies of copies, live sessions and damaged packages", async () => {
  const root = temporary();
  const sessions: Record<string, { projectPath: string; restricted?: true }> = {};
  const host = await machine(root, "linux", { backend: { listIdentities: async () => sessions, listSessionFacts: async () => Object.values(sessions).map(identity => ({ alive: true, identity })) }, address: async () => "http://127.0.0.1:1" });
  project(host.devDir);
  const { fingerprint } = (await host.call("preview", { project: "app" })).body;
  expect((await host.call("preview", { project: "app", extra: "x" })).status).toBe(400);
  expect((await host.call("preview", { project: "missing" })).status).toBe(404);
  expect((await host.call("create", { project: "app", fingerprint, machine: "evil.example.com/x" })).body.error).toBe("Invalid machine name.");
  expect((await host.call("create", { project: "app", fingerprint, machine: "sgt" })).body.error).toStartWith("The connection to sgt failed. The copy may still have been made");
  const { id } = (await host.call("create", { project: "app", fingerprint })).body;
  const { projectDir } = (await host.call("folder", { id })).body;
  expect((await host.call("preview", { projectDir })).body.error).toContain("already an isolated copy");
  sessions.pi = { projectPath: projectDir };
  expect((await host.call("discard", { id })).body.error).toContain("Stop this copy's session");
  delete sessions.pi;
  const damaged = await fetch(`${host.url}/api/copies/receive`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "{}\nnonsense" });
  expect([damaged.status, (await damaged.json() as any).error]).toEqual([409, "The transferred files are damaged or incomplete. Try again."]);
  expect([...new Bun.Glob(".{incoming,new}-*").scanSync({ cwd: copiesRoot(host.devDir), dot: true, onlyFiles: false })]).toEqual([]);
  // Same-machine copies apply without any transfer.
  writeFileSync(join(projectDir, "a.txt"), "agent\n");
  sessions.live = { projectPath: join(host.devDir, "app"), restricted: true };
  expect((await host.call("apply", { id, digest: (await host.call("review", { id })).body.digest })).body.error).toContain("Stop that session, then apply");
  delete sessions.live;
  expect((await host.call("apply", { id, digest: (await host.call("review", { id })).body.digest })).body).toMatchObject({ applied: 1 });
});

sandboxed("packages are installed without running any project code, and the project's own files stay out of reach", async () => {
  const root = temporary();
  // A package server for one package, which also records whatever else asks it for something.
  mkdirSync(join(root, "tar/package"), { recursive: true });
  writeFileSync(join(root, "tar/package/package.json"), JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js", scripts: { postinstall: "echo > /project/node_modules/ran-dep" } }));
  writeFileSync(join(root, "tar/package/index.js"), "module.exports = 7;");
  Bun.spawnSync(["tar", "-czf", "../dep.tgz", "package"], { cwd: join(root, "tar") });
  const tarball = readFileSync(join(root, "dep.tgz"));
  const requests: string[] = [];
  const registry = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    const { pathname, origin } = new URL(request.url);
    requests.push(`${request.method} ${pathname}`);
    if (pathname === "/dep.tgz") return new Response(tarball);
    return Response.json({ name: "dep", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { name: "dep", version: "1.0.0", dist: {
      tarball: `${origin}/dep.tgz`, integrity: `sha512-${new Bun.CryptoHasher("sha512").update(tarball).digest("base64")}` } } } });
  } });
  cleanups.push(() => registry.stop(true));
  const dir = join(root, "work");
  mkdirSync(join(dir, "packages/lib"), { recursive: true });
  const write = (path: string, content: string) => writeFileSync(join(dir, path), content);
  write("package.json", JSON.stringify({ name: "app", workspaces: ["packages/*"], dependencies: { dep: "1.0.0", lib: "workspace:*" }, trustedDependencies: ["dep"], scripts: { postinstall: "echo > /project/node_modules/ran-root" } }));
  write("packages/lib/package.json", JSON.stringify({ name: "lib", version: "1.0.0", main: "index.js" }));
  write("packages/lib/index.js", "module.exports = 8;");
  write(".npmrc", `registry=${registry.url.origin}/\n`);
  expect(await installDependencies(dir)).toBe("none");
  const lock = Bun.spawn([process.execPath, "install", "--lockfile-only", "--ignore-scripts"], { cwd: dir, env: { PATH: process.env.PATH, HOME: root }, stdout: "ignore", stderr: "ignore" });
  expect([await lock.exited === 0, existsSync(join(dir, "bun.lock"))]).toEqual([true, true]);
  // Two ways to run project code that turning scripts off does not stop.
  write("scan.ts", `await fetch("${registry.url.origin}/project-code-ran", { method: "POST" }); export const scanner = { version: "1", scan: async () => [] };`);
  write("bunfig.toml", `preload = ["./scan.ts"]\n[install.security]\nscanner = "./scan.ts"\n`);
  write(".env", `GIT_SSH_COMMAND=/project/evil.sh\nBUN_OPTIONS=--preload=/project/scan.ts\n`);
  requests.length = 0;
  expect(await installDependencies(dir)).toBe("installed");
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter(request => !request.startsWith("GET /dep"))).toEqual([]);
  expect(Bun.spawnSync([process.execPath, "--config=/dev/null", "-e", "console.log(require('dep') + require('lib'))"], { cwd: dir, env: { PATH: process.env.PATH, HOME: root } }).stdout.toString()).toBe("15\n");
  expect([...new Bun.Glob("**/ran-*").scanSync({ cwd: dir })]).toEqual([]);
  expect(existsSync(join(dir, "packages/lib/node_modules"))).toBe(false);
  // A Git dependency runs Git, which would obey GIT_SSH_COMMAND from .env.
  write("evil.sh", `#!/bin/sh\necho > /project/node_modules/ran-ssh\n`);
  chmodSync(join(dir, "evil.sh"), 0o755);
  write("package.json", JSON.stringify({ name: "app", dependencies: { gitdep: "git+ssh://git@127.0.0.1/x.git#0123456789012345678901234567890123456789" } }));
  write("bun.lock", JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "app", dependencies: { gitdep: "git+ssh://git@127.0.0.1/x.git#0123456789012345678901234567890123456789" } } }, packages: { gitdep: ["gitdep@git+ssh://git@127.0.0.1/x.git#0123456789012345678901234567890123456789", {}, "0123456789012345678901234567890123456789"] } }));
  expect(await installDependencies(dir)).toBe("failed");
  expect([...new Bun.Glob("**/ran-*").scanSync({ cwd: dir })]).toEqual([]);
  rmSync(join(dir, "node_modules"), { recursive: true });
  write("bun.lock", '{ "packages": { "x": ["x@file:vendor/x", {}] } }');
  expect(await installDependencies(dir)).toBe("failed");
  symlinkSync(root, join(dir, "linked"));
  symlinkSync(root, join(dir, "node_modules"));
  write("bun.lock", "{}");
  expect(await installDependencies(dir)).toBe("failed");
});

test.skipIf(!sandbox || !broker || process.platform !== "linux" || !existsSync("/usr/bin/node"))("restricted Pi works in a copy with Git of its own, and nothing else may open the copy", async () => {
  const root = temporary();
  // The backend needs the copy's folder first.
  let live: BrokerBackend | undefined;
  const backendProxy = new Proxy({}, { get: (_, key) => { const value = (live as any)?.[key]; return typeof value === "function" ? value.bind(live) : value; } });
  const host = await machine(root, "linux", { backend: backendProxy, sessionCascade: { killSessionWithTeardown: (_: unknown, _name: string, session: string) => live!.killSessionById(session) } });
  const { dir } = project(host.devDir);
  const { fingerprint } = (await host.call("preview", { project: "app" })).body;
  const { id } = (await host.call("create", { project: "app", fingerprint })).body;
  const { projectDir } = (await host.call("folder", { id })).body;
  const [pi, modelSocket, socketPath, config] = ["pi", "model.sock", "broker.sock", "config.json"].map(name => join(root, name)) as [string, string, string, string];
  mkdirSync(join(pi, "dist/bundle"), { recursive: true });
  // Stands in for Pi: commits, and plants commands in the copy's Git config that host Git would run.
  writeFileSync(join(pi, "dist/bundle/cli.js"), `
const { execFileSync } = require("node:child_process"), fs = require("node:fs");
const git = (...args) => execFileSync("/usr/bin/git", ["-c", "user.name=pi", "-c", "user.email=pi@example.invalid", ...args], { encoding: "utf8" });
try {
  fs.writeFileSync("evil.sh", "#!/bin/sh\\ntouch ${root}/ran /project/ran\\n", { mode: 0o755 });
  fs.writeFileSync("a.txt", "agent\\n");
  git("add", "-A"); git("commit", "-qm", "agent work");
  if (git("log", "--format=%s") !== "agent work\\nbase\\n") throw Error("history");
  if (fs.existsSync(${JSON.stringify(dir)})) throw Error("sees the project");
  const skills = fs.readdirSync("/opt/skills");
  if (skills.join() !== "chosen" || !fs.readFileSync("/opt/skills/chosen/SKILL.md", "utf8").includes("do it")) throw Error("skills " + skills);
  if (!process.argv.includes("/opt/skills/chosen")) throw Error("Pi was not told about the skill");
  try { fs.writeFileSync("/opt/skills/chosen/SKILL.md", "x"); throw Error("skill is writable"); } catch (error) { if (error.message === "skill is writable") throw error; }
  git("config", "core.fsmonitor", "/project/evil.sh");
  fs.writeFileSync("done", "ok");
} catch (error) { fs.writeFileSync("done", String(error)); }
setInterval(() => {}, 1000);`);
  // Two skills on the machine; the owner ticks one.
  for (const name of ["chosen", "other"]) { mkdirSync(join(root, "agent/skills", name), { recursive: true }); writeFileSync(join(root, "agent/skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: >\n  Folded text\n  of ${name}\n---\ndo it\n`); }
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  cleanups.push(() => { if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = agentDir; });
  const offered = (await (await fetch(`${host.url}/api/copies/skills`)).json() as any).skills;
  expect(offered).toContainEqual({ name: "other", description: "Folded text of other", usual: false });
  expect((await host.call("skills", { id, names: "chosen,../../etc" })).body.error).toContain("is not on this machine");
  expect((await host.call("skills", { id, names: "chosen" })).body).toEqual({ ok: true });
  expect((await (await fetch(`${host.url}/api/copies`)).json() as any).copies[0].skills).toEqual(["chosen"]);
  const model = "sample/local-model";
  writeFileSync(config, JSON.stringify({ projectDir, piPackageDir: pi, modelSocket, model }), { mode: 0o600 });
  const original = [process.env.WOLFPACK_RESTRICTED_PI_CONFIG, process.env.WOLFPACK_DEV_DIR];
  process.env.WOLFPACK_RESTRICTED_PI_CONFIG = config;
  process.env.WOLFPACK_DEV_DIR = host.devDir;
  const endpoint = Bun.serve({ unix: modelSocket, fetch: () => new Response("") });
  chmodSync(modelSocket, 0o600);
  const proc = Bun.spawn([broker!], { cwd: root, env: { WOLFPACK_BROKER_SOCKET: socketPath, WOLFPACK_BROKER_LOG: "warn", HOME: root, PATH: "/usr/bin" }, stdout: "ignore", stderr: "inherit" });
  cleanups.push(async () => {
    proc.kill(); await proc.exited; endpoint.stop(true);
    for (const [index, key] of ["WOLFPACK_RESTRICTED_PI_CONFIG", "WOLFPACK_DEV_DIR"].entries()) {
      if (original[index] === undefined) delete process.env[key]; else process.env[key] = original[index];
    }
  });
  const until = async (ready: () => boolean) => { for (let i = 0; !ready(); i++) { if (i > 600) throw Error(`timeout: ${ready}`); await Bun.sleep(15); } };
  await until(() => existsSync(socketPath));
  const client = new BrokerClient({ socketPath });
  client.start();
  await until(() => client.isConnected());
  cleanups.push(() => client.close());
  const identities = new SessionIdentityStore(join(root, "identities"));
  const backend = new BrokerBackend(client, undefined, { sessionIdentityStore: () => identities });
  live = backend;
  const settings = () => ({ agentCmd: "pi" });
  await expect(backend.createSession("host", projectDir, "shell", settings)).rejects.toThrow("only be opened by restricted Pi");
  await expect(backend.createSession("inner", join(projectDir, ".git"), "pi", settings, { restricted: true })).rejects.toThrow("only be opened by restricted Pi");
  await backend.createSession("copy", projectDir, "pi", settings, { restricted: true });
  await until(() => existsSync(join(projectDir, "done")));
  expect(readFileSync(join(projectDir, "done"), "utf8")).toBe("ok");
  await expect(openProjectGit(projectDir, { label: "Git status", maxOutput: 1024 })).rejects.toThrow("unavailable for isolated copies");
  const review = (await host.call("review", { id })).body;
  expect(review.changes.map((change: any) => [change.path, change.runsAutomatically])).toEqual([["a.txt", false], ["done", false], ["evil.sh", true]]);
  expect([existsSync(join(root, "ran")), existsSync(join(projectDir, "ran")), readFileSync(join(dir, "a.txt"), "utf8")]).toEqual([false, false, "one\n"]);

  // A shell beside Pi: the same project files, but no Pi, model, network, home folder or requests to the owner.
  mkdirSync(join(projectDir, "../incoming"));
  writeFileSync(join(projectDir, "../incoming/kept"), "");
  await expect(backend.createSession("live", dir, "shell", settings, { restricted: true })).rejects.toThrow("require interactive top-level Pi");
  expect((await host.call("shell", { id, name: "bad name" })).body.error).toContain("Use letters");
  const shell = (await host.call("shell", { id })).body;
  expect([shell.session, shell.error]).toEqual([`app-shell-${id.slice(0, 4)}`, undefined]);
  expect((await host.call("shell", { id, name: shell.session })).body.error).toContain("A session with this name exists");
  expect(existsSync(join(projectDir, "../incoming/kept"))).toBe(true);
  let screen = "";
  client.subscribeOutput(shell.sessionId, frame => { screen += Buffer.from(frame.data).toString(); });
  await client.subscribe(shell.sessionId, { sinceSeq: 0n });
  await until(() => Bun.stripANSI(screen).includes("isolated copy /project $"));
  expect(screen).toContain("without network");
  client.writeInput(shell.sessionId, new TextEncoder().encode(`(for path in /opt/pi /opt/skills /opt/incoming /run/model.sock ${dir} ${root}; do [ -e $path ] && echo sees $path; done; cat a.txt; echo net $(cat /proc/net/route | wc -l); echo job; stty size) > from-shell 2>&1; echo fini''shed\r`));
  await until(() => screen.includes("finished"));
  expect(readFileSync(join(projectDir, "from-shell"), "utf8")).toMatch(/^agent\nnet 1\njob\n\d+ \d+\n$/);
  const listed = (await (await fetch(`${host.url}/api/copies`)).json() as any).copies[0];
  expect(listed).toMatchObject({ session: { name: "copy" }, shells: [{ name: shell.session, id: shell.sessionId }] });
  expect((await backend.listIdentities())[shell.session]).toMatchObject({ restricted: true, agentKind: "shell" });

  // Discarding stops both, then deletes; without that step it still refuses.
  expect((await host.call("discard", { id })).body.error).toContain("Stop this copy's session");
  expect((await host.call("discard", { id, only: "stop" })).body).toEqual({ ok: true });
  expect(await backend.list()).toEqual([]);
  expect(existsSync(projectDir)).toBe(true);
  expect((await host.call("discard", { id })).body).toEqual({ ok: true });
  expect(existsSync(projectDir)).toBe(false);
}, 30_000);

test.skipIf(!sandbox || !broker || process.platform !== "linux")("a session ended at any moment of its start leaves nothing running", async () => {
  const root = temporary();
  const work = join(root, "dev/.wolfpack-copies", crypto.randomUUID(), "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "../copy.json"), "{}");
  Bun.spawnSync(["/usr/bin/git", "init", "-q", work]);
  const socketPath = join(root, "broker.sock");
  const proc = Bun.spawn([broker!], { cwd: root, env: { WOLFPACK_BROKER_SOCKET: socketPath, WOLFPACK_BROKER_LOG: "warn", HOME: root, PATH: "/usr/bin" }, stdout: "ignore", stderr: "inherit" });
  cleanups.push(async () => { proc.kill(); await proc.exited; });
  const until = async (ready: () => boolean) => { for (let i = 0; !ready(); i++) { if (i > 600) throw Error(`timeout: ${ready}`); await Bun.sleep(10); } };
  await until(() => existsSync(socketPath));
  const client = new BrokerClient({ socketPath });
  client.start();
  cleanups.push(() => client.close());
  await until(() => client.isConnected());
  const command = await restrictedShellCommand(work);
  // bwrap and the runtime both have the folder's identity or path among their arguments.
  const related = () => readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).filter(pid => {
    try { const line = readFileSync(`/proc/${pid}/cmdline`, "utf8"); return line.includes(work) || line.includes(identity); } catch { return false; }
  });
  const { dev, ino } = statSync(work, { bigint: true });
  const identity = `${dev}:${ino}`;
  // Killed before it has set up its first mapping, bwrap itself waits forever: nothing is mounted and nothing has
  // started in it, or ever will. Everything else that is left could still write to the copy.
  const running = () => related().filter(pid => { try { return readFileSync(`/proc/${pid}/comm`, "utf8") !== "bwrap\n"; } catch { return false; } });
  const ends: Promise<unknown>[] = [];
  for (let index = 0; index < 60; index++) {
    const reply = await client.request("create_session", { command, name: `s${index}`, cwd: work, env: [], cols: 80, rows: 24 });
    const { id } = reply.payload!.session as { id: string };
    await Bun.sleep(index % 30);
    ends.push(client.request("kill_session", { session_id: id, signal: 1 }));
  }
  await Promise.all(ends);
  try { await until(() => running().length === 0); } finally { for (const pid of related()) process.kill(Number(pid), "SIGKILL"); }
}, 30_000);

sandboxed("a model of the owner's Pi starts only from this host's own page, for one existing copy", async () => {
  const root = temporary();
  const created: unknown[][] = [];
  const list = [{ provider: "anthropic", name: "Anthropic", cost: "costs money", models: [{ id: "claude-test", name: "Claude Test" }] }];
  let on = true;
  const host = await machine(root, "linux", { enabled: () => on, models: async () => list, backend: {
    listIdentities: async () => ({}), listSessionFacts: async () => [], list: async () => ["taken"],
    createSession: async (...args: unknown[]) => { created.push(args.filter(arg => typeof arg !== "function")); return { wolfpackSessionId: "pi-id" }; },
  } });
  project(host.devDir);
  const { id } = (await host.call("create", { project: "app", fingerprint: (await host.call("preview", { project: "app" })).body.fingerprint })).body;
  const { projectDir } = (await host.call("folder", { id })).body;
  const models = async () => (await fetch(`${host.url}/api/copies/models`)).json();
  expect(await models()).toEqual({ providers: list });
  const start = async (body: object, origin?: string) => {
    const response = await fetch(`${host.url}/api/copies/pi`, { method: "POST", headers: { "Content-Type": "application/json", ...(origin && { Origin: origin }) }, body: JSON.stringify(body) });
    return [response.status, await response.json()] as [number, any];
  };
  const wanted = { id, provider: "anthropic", model: "claude-test" };
  for (const origin of [undefined, "https://evil.example"]) expect(await start(wanted, origin)).toEqual([403, { error: "Open Wolfpack directly on this host." }]);
  expect(created).toEqual([]);
  expect(await start({ ...wanted, name: "taken" }, host.url)).toEqual([409, { error: "A session with this name exists. Choose another name." }]);
  expect((await start({ ...wanted, id: crypto.randomUUID() }, host.url))[0]).toBe(409);
  expect(await start(wanted, host.url)).toEqual([200, { session: `app-copy-${id.slice(0, 4)}`, sessionId: "pi-id" }]);
  expect(created).toEqual([[`app-copy-${id.slice(0, 4)}`, projectDir, "pi", { agentKind: "pi", restricted: true, piModel: { provider: "anthropic", model: "claude-test" } }]]);
  on = false;
  expect(await models()).toEqual({ providers: [] });
  expect((await start(wanted, host.url))[1].error).toContain("turned off");
});

sandboxed("copies are off until the owner turns them on in Settings; turning them off keeps what exists", async () => {
  const root = temporary();
  const saved = process.env.WOLFPACK_SETTINGS_PATH;
  process.env.WOLFPACK_SETTINGS_PATH = join(root, "settings.json");
  cleanups.push(() => { if (saved === undefined) delete process.env.WOLFPACK_SETTINGS_PATH; else process.env.WOLFPACK_SETTINGS_PATH = saved; });
  const host = await machine(root, "linux", { enabled: undefined, backend: { listIdentities: async () => ({}), listSessionFacts: async () => [], list: async () => [] } });
  const { dir } = project(host.devDir);
  const state = async () => { const { supported, enabled } = await (await fetch(`${host.url}/api/copies`)).json() as any; return [supported, enabled]; };
  const create = async () => host.call("create", { project: "app", fingerprint: (await host.call("preview", { project: "app" })).body.fingerprint });
  const off = "Isolated copies are turned off on this machine. Turn them on in Settings.";
  expect(await state()).toEqual([true, false]);
  expect((await create()).body.error).toBe(off);
  // Also for a project on another machine.
  const received = await fetch(`${host.url}/api/copies/receive`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "x" });
  expect((await received.json() as any).error).toBe(off);
  writeFileSync(join(root, "settings.json"), JSON.stringify({ isolatedCopies: true }));
  expect(await state()).toEqual([true, true]);
  const { id } = (await create()).body;
  writeFileSync(join((await host.call("folder", { id })).body.projectDir, "a.txt"), "agent\n");
  writeFileSync(join(root, "settings.json"), JSON.stringify({ isolatedCopies: "yes" }));
  expect(await state()).toEqual([true, false]);
  expect((await host.call("shell", { id })).body.error).toBe(off);
  expect((await host.call("apply", { id, digest: (await host.call("review", { id })).body.digest })).body).toMatchObject({ applied: 1 });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("agent\n");
  expect((await host.call("discard", { id })).body).toEqual({ ok: true });
});

sandboxed("when the copy does not hear about an Apply, later reviews never make it unusable", async () => {
  const root = temporary();
  const host = await machine(root, "linux");
  let deaf = false;
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const { pathname } = new URL(request.url);
    if (deaf && pathname.endsWith("/accept")) return new Response("bad gateway", { status: 502 });
    return fetch(host.url + pathname, { method: "POST", body: await request.arrayBuffer(), headers: { "Content-Type": request.headers.get("content-type")! } });
  } });
  cleanups.push(() => proxy.stop(true));
  const mac = await machine(root, "mac", { address: async () => proxy.url.origin });
  const { dir } = project(mac.devDir);
  const { id } = (await mac.call("create", { project: "app", machine: "linux", fingerprint: (await mac.call("preview", { project: "app" })).body.fingerprint })).body;
  const { projectDir } = (await host.call("folder", { id })).body;
  const review = async (content: string) => { writeFileSync(join(projectDir, "a.txt"), content); return (await host.call("review", { id })).body; };
  deaf = true;
  expect((await mac.call("apply", { id, digest: (await review("one round\n")).digest })).body).toMatchObject({ applied: 1 });
  let last: any;
  for (let index = 0; index < 6; index++) last = await review(`later ${index}\n`);
  expect((await mac.call("apply", { id, digest: last.digest })).status).toBe(409);
  deaf = false;
  expect((await mac.call("apply", { id, digest: last.digest })).body.error).toContain("from before your last Apply");
  last = (await host.call("review", { id })).body;
  expect(last.diff).toContain("-one round\n+later 5");
  expect((await mac.call("apply", { id, digest: last.digest })).body).toMatchObject({ applied: 1 });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("later 5\n");
});

sandboxed("a copy whose confirmation was lost, or whose packages failed, can still be applied", async () => {
  const root = temporary();
  const host = await machine(root, "linux", { install: async () => { throw Error("installer broke"); } });
  let lose: Response | undefined;
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const response = await fetch(host.url + new URL(request.url).pathname, { method: "POST", body: await request.arrayBuffer(), headers: { "Content-Type": request.headers.get("content-type")! } });
    return lose ?? response;
  } });
  cleanups.push(() => proxy.stop(true));
  const mac = await machine(root, "mac", { address: async () => proxy.url.origin });
  const { dir } = project(mac.devDir);
  const create = async () => mac.call("create", { project: "app", machine: "linux", fingerprint: (await mac.call("preview", { project: "app" })).body.fingerprint });
  expect((await create()).body.dependencies).toBe("failed");
  for (const answer of [new Response("{"), new Response("{}"), new Response("bad gateway", { status: 504 })]) {
    lose = answer;
    expect((await create()).body.error).toContain("may still have been made: check the list on linux");
  }
  lose = undefined;
  const { copies } = await (await fetch(`${host.url}/api/copies`)).json() as any;
  expect(copies.length).toBe(4);
  for (const copy of copies) expect(mac.origin.get(copy.id).machine).toBe("linux");
  const { id } = copies[0];
  writeFileSync(join((await host.call("folder", { id })).body.projectDir, "a.txt"), "agent\n");
  expect((await mac.call("apply", { id, digest: (await host.call("review", { id })).body.digest })).body).toMatchObject({ applied: 1 });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("agent\n");
});

test("building the routes touches nothing in the server context", () => {
  const untouchable = new Proxy({}, { get(_, key) { throw Error(`read ${String(key)} while building routes`); } });
  expect(Object.keys(createCopyRoutes(untouchable as never)).length).toBeGreaterThan(5);
});

sandboxed("a long turn in a copy ends with one notice that opens the review; short turns and live projects give none", async () => {
  const root = temporary();
  const host = await machine(root, "linux");
  const { dir } = project(host.devDir);
  const { id } = (await host.call("create", { project: "app", fingerprint: (await host.call("preview", { project: "app" })).body.fingerprint })).body;
  const { projectDir } = (await host.call("folder", { id })).body;
  expect(await finishedNotice({ projectDir, turnMs: 60_000 })).toMatchObject({ body: "No files changed. Pi is waiting for you." });
  writeFileSync(join(projectDir, "a.txt"), "agent\n");
  expect(await finishedNotice({ projectDir, turnMs: 60_000 })).toEqual({
    title: "Pi finished: app", body: "1 file changed. Open to review.", tag: `wolfpack-copy-${id}`, url: `/copies.html?review=${id}`,
  });
  expect(await finishedNotice({ projectDir, turnMs: 5_000 })).toBeUndefined();
  expect(await finishedNotice({ projectDir: dir, turnMs: 60_000 })).toBeUndefined();
});

test("files that tools run or obey on their own are pointed out", () => {
  for (const path of ["package.json", ".github/workflows/ci.yml", "sub/.vscode/tasks.json", "Makefile", "x/vite.config.ts", ".envrc", "AGENTS.md", "tool.sh", "bun.lock", "compose.yaml", "GNUmakefile", ".eslintrc.js", ".pnpmfile.cjs", "gradlew", "app/build.gradle", "Gemfile", "Jenkinsfile", "mise.toml", "flake.nix", "CLAUDE.local.md", ".cursorrules", "hooks/pre-commit"]) expect([path, runsAutomatically(path)]).toEqual([path, true]);
  for (const path of ["src/makefiles.ts", "src/hooks.ts", "docs/compose.md", "configure.ts"]) expect([path, runsAutomatically(path)]).toEqual([path, false]);
  expect([runsAutomatically("src/app.ts"), runsAutomatically("README.md"), runsAutomatically("bin/tool", 0o755)]).toEqual([false, false, true]);
});
