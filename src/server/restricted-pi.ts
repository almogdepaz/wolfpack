import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { writePrivateFile } from "../persistence.js";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { defaultBrokerSocketPath } from "../broker/client.js";
import { resolveWolfpackDir } from "../wolfpack-dir.js";
import { DEV_DIR } from "./dev-dir.js";
import runtime from "./restricted-pi-runtime.py.txt" with { type: "text" };

export class RestrictedPiError extends Error {}

const systemDirs = ["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share/terminfo"];

function requireSafe(condition: unknown): asserts condition {
  if (!condition) throw new RestrictedPiError("Restricted Pi configuration or project is unsafe or invalid.");
}

async function source(path: string) {
  requireSafe(typeof path === "string" && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path) && await realpath(path) === path);
  return lstat(path, { bigint: true });
}

async function checkParent(path: string, owner: bigint) {
  const parent = await source(dirname(path));
  requireSafe(parent.uid === owner && (parent.mode & 0o022n) === 0n);
}

function contains(dir: string, path: string) {
  return dir === "/" || dir === path || path.startsWith(`${dir}/`);
}

// Protect both a host-configured name and its current target, even if the
// service uses symlinks. Some optional stores/sockets may not exist yet.
async function hostPaths(paths: (string | undefined)[]) {
  const names = paths.flatMap(path => path ? [resolve(path)] : []);
  const targets = await Promise.all(names.map(path => realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return path;
  })));
  return [...names, ...targets];
}

const decodeMountPoint = (encoded: string) => encoded.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/**
 * bwrap binds recursively, so host mounts nested under a shared folder (WSL2 puts some under /usr/lib)
 * also appear in the sandbox. Returns where they land, so the sandbox's exact mount check expects them.
 */
export function nestedMounts(mountinfo: string, binds: readonly (readonly [string, string])[]): string[] {
  const points = mountinfo.trimEnd().split("\n").map(line => decodeMountPoint(line.split(" ")[4] ?? ""));
  return binds.flatMap(([source, dest]) => points.filter(point => point.startsWith(`${source}/`)).map(point => dest + point.slice(source.length)));
}

// realpath rejects symlink aliases, but bind mounts can still introduce host trees.
async function checkMounts(roots: string[]) {
  const mounts = await readFile("/proc/self/mountinfo", "utf8");
  for (const line of mounts.trimEnd().split("\n")) {
    const [, , , root, encoded] = line.split(" ");
    const mount = decodeMountPoint(encoded);
    for (const dir of roots) {
      requireSafe(!contains(dir, mount) && !(mount !== "/" && root !== "/" && contains(mount, dir)));
    }
  }
}

/** Supplied only by the trusted host trial, never from launch arguments or the checkout. */
export interface RestrictedPlanBinding {
  readonly projectDir: string;
  readonly profile: string;
  readonly model: string;
  readonly modelSocket: string;
}

type ApprovedBinding = RestrictedPlanBinding & {
  readonly piPackageDir: string;
  readonly projectIdentity: string;
  readonly packageIdentity: string;
};

type LaunchBinding = RestrictedPlanBinding | ApprovedBinding;

async function configuredPolicy(projectDir: string, owner: bigint, binding?: RestrictedPlanBinding) {
  const file = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
  if (!file) throw new RestrictedPiError("Restricted Pi is not configured on this server.");
  const config = await source(file);
  requireSafe(config.isFile() && config.uid === owner && config.nlink === 1n && (config.mode & 0o077n) === 0n && config.size <= 16384n);
  await checkParent(file, owner);
  const data: Record<string, unknown> = JSON.parse(await readFile(file, "utf8"));
  requireSafe(data && Object.keys(data).length === 4 && projectDir === data.projectDir);
  const { piPackageDir, model } = data;
  if (binding) {
    requireSafe(binding.projectDir === projectDir && binding.model === model && typeof binding.profile === "string"
      && binding.profile === data.chatgptProfile && !Object.hasOwn(data, "modelSocket"));
  }
  const modelSocket = binding ? binding.modelSocket : data.modelSocket;
  requireSafe(typeof piPackageDir === "string" && typeof modelSocket === "string" && typeof model === "string");
  return { piPackageDir, modelSocket, model, file };
}

async function loadPolicy(projectDir: string, binding?: LaunchBinding) {
  if (process.platform !== "linux") throw new RestrictedPiError("Restricted Pi requires Linux.");
  const owner = BigInt(process.geteuid!());
  // An approval supplies its own pinned runtime, never a mix of two policies.
  const approval = binding && "piPackageDir" in binding ? binding : undefined;
  if (approval) requireSafe(approval.projectDir === projectDir);
  const { piPackageDir, modelSocket, model, file } = approval
    ? { ...approval, file: undefined } : await configuredPolicy(projectDir, owner, binding);
  requireSafe(typeof model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(model));

  const project = await source(projectDir);
  const pkg = await source(piPackageDir);
  const socket = await source(modelSocket);
  requireSafe(project.isDirectory() && project.uid === owner && pkg.isDirectory());
  requireSafe((await source(join(piPackageDir, "dist/bundle/cli.js"))).isFile());
  requireSafe(socket.isSocket() && socket.uid === owner && socket.nlink === 1n);
  await checkParent(modelSocket, owner);

  const home = homedir();
  const state = resolveWolfpackDir();
  const devDir = process.env.WOLFPACK_DEV_DIR || DEV_DIR;
  const controls = await hostPaths([defaultBrokerSocketPath(), process.env.WOLFPACK_BROKER_SOCKET, process.env.SSH_AUTH_SOCK]);
  requireSafe(!controls.includes(modelSocket) && !contains(state, modelSocket));
  requireSafe(!systemDirs.some(dir => (file && contains(dir, file)) || contains(dir, modelSocket)));
  const privatePaths = await hostPaths([
    state, join(home, ".wolfpack"), join(devDir, ".wolfpack"), join(home, ".pi"), join(home, ".ssh"), process.env.PI_CODING_AGENT_DIR,
    process.env.WOLFPACK_SESSION_IDENTITY_PATH, process.env.WOLFPACK_SETTINGS_PATH, process.env.WOLFPACK_TASK_RELAY_ROOT,
  ]);
  const roots = [projectDir, piPackageDir];
  for (const dir of roots) {
    requireSafe(dir.split("/").length >= 4 && !/^\/(usr|etc|proc|sys|dev|boot|run|var|root)(\/|$)/.test(dir));
    requireSafe(![home, file ?? process.env.WOLFPACK_RESTRICTED_PI_CONFIG, modelSocket, devDir, ...controls].some(p => p && contains(dir, resolve(p))));
    requireSafe(!privatePaths.some(p => contains(dir, p) || contains(p, dir)));
  }
  requireSafe(!contains(projectDir, piPackageDir) && !contains(piPackageDir, projectDir));
  requireSafe(!contains(home, projectDir) || !relative(home, projectDir).startsWith("."));
  await checkMounts([...roots, ...(file ? [file] : []), modelSocket]);

  // Never give bwrap a project-controlled host path as the source of another bind.
  const git = await lstat(join(projectDir, ".git")).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  requireSafe(!git || git.isDirectory() || git.isFile());
  const mask = git?.isDirectory() ? ["--tmpfs", "/project/.git", "--remount-ro", "/project/.git"]
    : git ? ["--ro-bind", "/dev/null", "/project/.git"] : [];

  // Pin what the broker must actually mount, not just the names we checked here.
  const identity = [project, pkg, socket].map(s => `${s.dev}:${s.ino}`);
  if (approval) requireSafe(approval.projectIdentity === identity[0] && approval.packageIdentity === identity[1]);
  return { piPackageDir, modelSocket, model, mask, identity };
}

/** Picker hint only. Never launch anything or contact the model socket during discovery. */
export async function restrictedPiConfigured(projectDir: string): Promise<boolean> {
  try {
    await loadPolicy(projectDir);
    return true;
  } catch {
    return false;
  }
}

const CHECK_TIMEOUT_MS = 30_000;
const TOO_LARGE = `Restricted Pi: the project is too large to check within ${CHECK_TIMEOUT_MS / 1000} seconds. Pick a smaller project.`;

/** A runtime helper's own one-line reason names only paths inside the project; anything else stays generic. */
async function runHelper(argv: string[], generic: string) {
  const proc = Bun.spawn(argv, {
    cwd: "/", env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CHECK_TIMEOUT_MS, killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code === 0) return stdout;
  if (proc.signalCode === "SIGKILL") throw new RestrictedPiError(TOO_LARGE);
  const reason = stderr.trim();
  throw new RestrictedPiError(/^Restricted Pi[ :][\x20-\x7e]{1,500}$/.test(reason) ? reason : generic);
}

type Cover = { path: string; kind: "mask" } | { path: string; kind: "ro"; type: "dir" | "file"; id: string };

function validCover(value: unknown): value is Cover {
  if (!value || typeof value !== "object") return false;
  const { path, kind, id, type } = value as Record<string, unknown>;
  return typeof path === "string" && path.length > 0 && !path.startsWith("/") && !/[\x00]/.test(path)
    && !path.split("/").some(part => part === "" || part === "." || part === "..")
    && (kind === "mask" ? id === undefined && type === undefined
      : kind === "ro" && (type === "dir" || type === "file") && typeof id === "string" && /^\d{1,20}:\d{1,20}$/.test(id));
}

/**
 * Sockets, pipes and devices in the checkout are masked; files hard-linked outside it become read-only.
 * The scan only reads metadata on the host. The sandbox re-checks every cover, including identity.
 */
async function scanProject(projectDir: string): Promise<Cover[]> {
  const output = await runHelper(["/usr/bin/python3", "-I", "-S", "-B", "-c", runtime, "scan", projectDir],
    "Restricted Pi could not check the project.");
  let covers: unknown;
  try { covers = JSON.parse(output); } catch { covers = undefined; }
  requireSafe(Array.isArray(covers) && covers.every(validCover));
  return covers;
}

const SEARCH_TOOLS = ["rg", "fd"] as const;
const MAX_TOOL_BYTES = 64 * 1024 * 1024;

/**
 * Pi downloads ripgrep and fd into its own bin folder, which stays hidden from the sandbox. Mount a
 * private, content-addressed copy of each instead, so a writable source folder cannot swap the binary
 * between this check and the mount. Optional: an unsafe or missing tool is skipped and Pi warns.
 */
async function searchTools(owner: bigint, mounts: string[]): Promise<string[]> {
  const source = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "bin");
  const store = join(resolveWolfpackDir(), "restricted-tools");
  try {
    await mkdir(store, { recursive: true, mode: 0o700 });
    const dir = await lstat(store, { bigint: true });
    if (!dir.isDirectory() || dir.uid !== owner || (dir.mode & 0o077n) !== 0n) return [];
  } catch {
    return [];
  }
  const args: string[] = [];
  for (const name of SEARCH_TOOLS) {
    try {
      const path = join(source, name);
      const stat = await lstat(path, { bigint: true });
      if (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o022n) !== 0n || (stat.mode & 0o100n) === 0n
        || stat.size > BigInt(MAX_TOOL_BYTES)) continue;
      const bytes = await readFile(path);
      const copy = join(store, `${name}-${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}`);
      const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex").slice(0, 32);
      const existing = await lstat(copy, { bigint: true }).catch(() => undefined);
      // Repair a copy left by a crash before chmod, or one that no longer matches its name.
      if (!existing || !existing.isFile() || (existing.mode & 0o100n) === 0n || digest(await readFile(copy)) !== copy.slice(-32)) {
        await rm(copy, { force: true });
        writePrivateFile(copy, bytes);
        await chmod(copy, 0o500);
      }
      const mounted = await lstat(copy, { bigint: true });
      if (!mounted.isFile() || mounted.uid !== owner || (mounted.mode & 0o077n) !== 0n || (mounted.mode & 0o100n) === 0n
        || mounted.size !== BigInt(bytes.length)) continue;
      args.push("--ro-bind", copy, `/opt/tools/${name}`);
      mounts.push(`/opt/tools/${name}`);
    } catch {
      continue;
    }
  }
  return args;
}

async function command(projectDir: string, binding?: LaunchBinding): Promise<string[]> {
  const { piPackageDir, modelSocket, model, mask, identity } = await loadPolicy(projectDir, binding);
  const covers = await scanProject(projectDir);
  // Every mount point this launch requests; the sandbox refuses any other (bwrap adds its own fixed set).
  const nested = nestedMounts(await readFile("/proc/self/mountinfo", "utf8"),
    [...systemDirs.map(dir => [dir, dir] as const), [piPackageDir, "/opt/pi"] as const]);
  const mounts = [...systemDirs, ...nested, "/opt/pi", "/run/model.sock", "/project", ...(mask.length ? ["/project/.git"] : [])];
  const tools = await searchTools(BigInt(process.geteuid!()), mounts);
  // Read-only covers first; masks after them so a socket inside a read-only tree is masked too.
  const coverArgs = covers.flatMap(cover => cover.kind === "ro"
    ? ["--ro-bind", join(projectDir, cover.path), `/project/${cover.path}`]
    : ["--ro-bind", "/dev/null", `/project/${cover.path}`]);
  const base = [
    // --clearenv alone leaks the broker's original environment in /proc/1/environ.
    // Keep bwrap's PID 1 reaper: --as-pid-1 can lose parent-death teardown on exec.
    "/usr/bin/env", "-i", "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
    "--cap-drop", "ALL", "--new-session", "--die-with-parent", "--clearenv",
    ...systemDirs.flatMap(dir => ["--ro-bind", dir, dir]),
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/home/pi",
    "--setenv", "HOME", "/home/pi", "--setenv", "PATH", "/opt/tools:/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "TERM", "xterm-256color", "--setenv", "COLORTERM", "truecolor",
    "--ro-bind", piPackageDir, "/opt/pi", "--ro-bind", modelSocket, "/run/model.sock", ...tools,
    "--bind", projectDir, "/project", ...coverArgs, ...mask, "--remount-ro", "/", "--chdir", "/project",
    "--", "/usr/bin/python3", "-I", "-S", "-B", "-c", runtime, ...identity, JSON.stringify({ covers, mounts }),
  ];
  await runHelper([...base, "check"], "Restricted Pi sandbox, checkout or model socket unavailable.");
  return [...base, "run", model, binding ? "openai-responses" : "openai-completions"];
}

export async function restrictedPiCommand(projectDir: string, binding?: LaunchBinding): Promise<string[]> {
  try {
    return await command(projectDir, binding);
  } catch (error) {
    if (error instanceof RestrictedPiError) throw error;
    throw new RestrictedPiError("Restricted Pi is unavailable. Check the server configuration and sandbox prerequisites.");
  }
}
