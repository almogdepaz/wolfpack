import { lstat, readFile, realpath } from "node:fs/promises";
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

// realpath rejects symlink aliases, but bind mounts can still introduce host trees.
async function checkMounts(roots: string[]) {
  const mounts = await readFile("/proc/self/mountinfo", "utf8");
  for (const line of mounts.trimEnd().split("\n")) {
    const [, , , root, encoded] = line.split(" ");
    const mount = encoded.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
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

async function command(projectDir: string, binding?: LaunchBinding): Promise<string[]> {
  const { piPackageDir, modelSocket, model, mask, identity } = await loadPolicy(projectDir, binding);
  const base = [
    // --clearenv alone leaks the broker's original environment in /proc/1/environ.
    // Keep bwrap's PID 1 reaper: --as-pid-1 can lose parent-death teardown on exec.
    "/usr/bin/env", "-i", "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
    "--cap-drop", "ALL", "--new-session", "--die-with-parent", "--clearenv",
    ...systemDirs.flatMap(dir => ["--ro-bind", dir, dir]),
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/home/pi",
    "--setenv", "HOME", "/home/pi", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "TERM", "xterm-256color", "--setenv", "COLORTERM", "truecolor",
    "--ro-bind", piPackageDir, "/opt/pi", "--ro-bind", modelSocket, "/run/model.sock",
    "--bind", projectDir, "/project", ...mask, "--remount-ro", "/", "--chdir", "/project",
    "--", "/usr/bin/python3", "-I", "-S", "-B", "-c", runtime, ...identity,
  ];
  const probe = Bun.spawn([...base, "check"], {
    cwd: "/", env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10000, killSignal: "SIGKILL",
  });
  if (await probe.exited !== 0) throw new RestrictedPiError("Restricted Pi sandbox, checkout or model socket unavailable.");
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
