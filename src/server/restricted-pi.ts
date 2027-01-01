import { isCopyWork } from "./copy-location.js";
import { IsolatedCopyError } from "./copy-package.js";
import { skillListFile } from "./copy-skills.js";
import { macPi, macShell } from "./mac-copy.js";
import { createHash } from "node:crypto";
import { constants, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import type { ModelLimits } from "../chatgpt/models.js";
import { writePrivateFile } from "../persistence.js";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { defaultBrokerSocketPath } from "../broker/client.js";
import { resolveWolfpackDir } from "../wolfpack-dir.js";
import { DEV_DIR } from "./dev-dir.js";
import runtime from "./restricted-pi-runtime.py.txt" with { type: "text" };

export class RestrictedPiError extends Error {}

const requiredSystemDirs = ["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share/terminfo"];
/**
 * Mounted read-only when present, so common build and text tools work: /etc/alternatives holds the
 * awk, cc, c++ and vi links in /usr/bin; /usr/libexec holds compiler stages; /usr/include, C headers.
 */
const optionalSystemDirs = ["/etc/alternatives", "/usr/libexec", "/usr/include"];
const systemDirs = [...requiredSystemDirs, ...optionalSystemDirs];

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
  /** The protocol Pi speaks on the socket; the Responses dialect when absent. */
  readonly api?: "openai-responses" | "pi-messages";
  /** The catalog's context window and reasoning levels for `model`; sizes Pi's model entry. */
  readonly limits?: ModelLimits & { readonly entry?: PiModelEntry };
}

/** Pi's own catalog entry of a model, as far as the sandbox's Pi needs it. */
export interface PiModelEntry {
  readonly name: string; readonly contextWindow: number; readonly maxTokens: number; readonly reasoning: boolean;
  readonly thinkingLevelMap?: Record<string, string | null>;
  readonly cost: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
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

/** A plain shell in an isolated copy: the same sandbox, without Pi, its package or a model. */
const SHELL = "shell";

async function loadPolicy(projectDir: string, binding?: LaunchBinding | typeof SHELL) {
  if (process.platform !== "linux") throw new RestrictedPiError("Restricted Pi requires Linux.");
  const owner = BigInt(process.geteuid!());
  // An approval supplies its own pinned runtime, never a mix of two policies.
  const shell = binding === SHELL;
  if (shell && !isCopyWork(projectDir)) throw new RestrictedPiError("A sandboxed shell needs an isolated copy.");
  const approval = binding && !shell && "piPackageDir" in binding ? binding : undefined;
  if (approval) requireSafe(approval.projectDir === projectDir);
  const { piPackageDir, modelSocket, model, file } = shell ? { piPackageDir: undefined, modelSocket: undefined, model: SHELL, file: undefined } : approval
    ? { ...approval, file: undefined } : await configuredPolicy(projectDir, owner, binding);
  requireSafe(typeof model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(model));

  const project = await source(projectDir);
  requireSafe(project.isDirectory() && project.uid === owner);
  const pkg = piPackageDir === undefined ? undefined : await source(piPackageDir);
  const socket = modelSocket === undefined ? undefined : await source(modelSocket);
  if (piPackageDir !== undefined) requireSafe(pkg!.isDirectory() && (await source(join(piPackageDir, "dist/bundle/cli.js"))).isFile());
  if (modelSocket !== undefined) {
    requireSafe(socket!.isSocket() && socket!.uid === owner && socket!.nlink === 1n);
    await checkParent(modelSocket, owner);
  }

  const home = homedir();
  const state = resolveWolfpackDir();
  const devDir = process.env.WOLFPACK_DEV_DIR || DEV_DIR;
  const controls = await hostPaths([defaultBrokerSocketPath(), process.env.WOLFPACK_BROKER_SOCKET, process.env.SSH_AUTH_SOCK]);
  requireSafe(!modelSocket || (!controls.includes(modelSocket) && !contains(state, modelSocket)));
  requireSafe(!systemDirs.some(dir => (file && contains(dir, file)) || (modelSocket && contains(dir, modelSocket))));
  const privatePaths = await hostPaths([
    state, join(home, ".wolfpack"), join(devDir, ".wolfpack"), join(home, ".pi"), join(home, ".ssh"), process.env.PI_CODING_AGENT_DIR,
    process.env.WOLFPACK_SESSION_IDENTITY_PATH, process.env.WOLFPACK_SETTINGS_PATH, process.env.WOLFPACK_TASK_RELAY_ROOT,
  ]);
  const roots = [projectDir, ...(piPackageDir ? [piPackageDir] : [])];
  for (const dir of roots) {
    requireSafe(dir.split("/").length >= 4 && !/^\/(usr|etc|proc|sys|dev|boot|run|var|root)(\/|$)/.test(dir));
    requireSafe(![home, file ?? process.env.WOLFPACK_RESTRICTED_PI_CONFIG, modelSocket, devDir, ...controls].some(p => p && contains(dir, resolve(p))));
    requireSafe(!privatePaths.some(p => contains(dir, p) || contains(p, dir)));
  }
  requireSafe(!piPackageDir || (!contains(projectDir, piPackageDir) && !contains(piPackageDir, projectDir)));
  requireSafe(!contains(home, projectDir) || !relative(home, projectDir).startsWith("."));
  await checkMounts([...roots, ...(file ? [file] : []), ...(modelSocket ? [modelSocket] : [])]);

  // Never give bwrap a project-controlled host path as the source of another bind.
  const git = await lstat(join(projectDir, ".git")).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  requireSafe(!git || git.isDirectory() || git.isFile());
  // Nothing on the host runs Git in an isolated copy, so its agent may use and change the copy's own .git.
  const copy = isCopyWork(projectDir);
  if (copy) requireSafe(git?.isDirectory());
  const gitProblem = copy ? undefined : git ? await gitMetadataProblem(projectDir) : GIT_MISSING(projectDir);
  const mask = copy ? [] : git?.isDirectory() ? ["--tmpfs", "/project/.git", "--remount-ro", "/project/.git"]
    : ["--ro-bind", "/dev/null", "/project/.git"];

  // Pin what the broker must actually mount, not just the names we checked here.
  const identity = [project, pkg, socket].map(s => s ? `${s.dev}:${s.ino}` : "-");
  if (approval) requireSafe(approval.projectIdentity === identity[0] && approval.packageIdentity === identity[1]);
  return { piPackageDir, modelSocket, model, mask, identity, gitProblem };
}

const GIT_MISSING = (projectDir: string) => `Restricted Pi needs the project to be the root folder of a Git repository, so Pi cannot create one that runs commands on this host. Select the repository's root folder, or run git init in ${basename(projectDir)} if it is a dedicated checkout.`;
const GIT_UNSUPPORTED = "Restricted Pi needs Git metadata the sandbox cannot write: a valid root .git directory, or a .git file that points outside the project. Select the repository's root folder or a dedicated checkout.";
const GIT_INCLUDE = "Restricted Pi refuses a repository whose Git config uses include or includeIf, because an included file could be in the writable project. Remove those settings or pick another checkout.";

/**
 * Why the root .git does not protect the host, or undefined. Host Git reads only the masked root .git or
 * metadata outside the project. An invalid .git is not enough: Git then treats the writable folder itself
 * as a bare repository. Settings that run project files (core.hooksPath, filters) are not checked here.
 */
async function gitMetadataProblem(projectDir: string): Promise<string | undefined> {
  const masked = join(projectDir, ".git");
  /** Undefined only when absent; any other failure refuses the layout. */
  const optional = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  try {
    let gitDir = masked;
    if ((await lstat(masked)).isFile()) {
      const pointer = /^gitdir: ([^\n]+)\n?$/.exec(await readFile(masked, "utf8"));
      if (!pointer) return GIT_UNSUPPORTED;
      gitDir = await realpath(resolve(projectDir, pointer[1]));
    }
    // Git rejects a repository whose HEAD is not a ref or object ID, then falls back to the folder.
    const head = join(gitDir, "HEAD");
    if (!(await lstat(head)).isFile() || !/^(ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/.test(await readFile(head, "utf8"))) return GIT_UNSUPPORTED;
    const common = await optional(join(gitDir, "commondir"))
      ? await realpath(resolve(gitDir, (await readFile(join(gitDir, "commondir"), "utf8")).trim())) : gitDir;
    if (!(await lstat(join(common, "objects"))).isDirectory() || !(await lstat(join(common, "refs"))).isDirectory()) return GIT_UNSUPPORTED;
    const dirs = [...new Set([gitDir, common])];
    if (dirs.some(dir => contains(projectDir, dir) && !contains(masked, dir))) return GIT_UNSUPPORTED;
    for (const dir of dirs) {
      for (const name of ["config", "config.worktree"]) {
        const config = await optional(join(dir, name));
        if (!config) continue;
        // A linked config could be a project file the sandbox writes.
        if (!config.isFile()) return GIT_UNSUPPORTED;
        if (/^\s*\[\s*include(if)?\b/im.test(await readFile(join(dir, name), "utf8"))) return GIT_INCLUDE;
      }
    }
    return undefined;
  } catch {
    return GIT_UNSUPPORTED;
  }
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
export async function scanProject(projectDir: string): Promise<{ covers: Cover[]; repositories: string[] }> {
  const output = await runHelper(["/usr/bin/python3", "-I", "-S", "-B", "-c", runtime, "scan", projectDir],
    "Restricted Pi could not check the project.");
  let scan: { covers?: unknown; repositories?: unknown } = {};
  try { scan = JSON.parse(output); } catch { /* refused below */ }
  const { covers, repositories } = scan;
  requireSafe(Array.isArray(covers) && covers.every(validCover));
  requireSafe(Array.isArray(repositories) && repositories.every(id => typeof id === "string" && /^\d{1,20}:\d{1,20}$/.test(id)));
  return { covers, repositories };
}

/** What a project contained at launch, by identity (`device:inode`): its own folder and nested repositories. */
export interface ProjectBaseline { readonly root: string; readonly repositories: readonly string[] }

/** Renames HEAD of every nested repository not in the baseline. See RestrictedGitGuard. */
export async function disableRepositories(projectDir: string, { root, repositories }: ProjectBaseline):
Promise<{ replaced: boolean; disabled: string[]; total: number; unchecked: number }> {
  return JSON.parse(await runHelper(["/usr/bin/python3", "-I", "-S", "-B", "-c", runtime, "sweep", projectDir, root, JSON.stringify(repositories)],
    "Restricted Pi could not check the project for new repositories."));
}

const MAX_TOOL_BYTES = 64 * 1024 * 1024;

/** The bytes of an owner-only-writable executable regular file, read through one non-following descriptor. */
async function readOwnedExecutable(path: string, owner: bigint, limit: number): Promise<Buffer | undefined> {
  // O_NONBLOCK: a named pipe in place of a tool must not wait for a writer before the type check refuses it.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o022n) !== 0n || (stat.mode & 0o100n) === 0n
      || stat.size > BigInt(limit)) return undefined;
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) return undefined;
      offset += bytesRead;
    }
    // Grown since the check: refuse rather than copy a different file than the one checked.
    if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead !== 0) return undefined;
    return bytes;
  } finally {
    await handle.close();
  }
}
/** Bun is a single ~80 MB executable. */
const MAX_BUN_BYTES = 256 * 1024 * 1024;

/**
 * Pi downloads ripgrep and fd into its own bin folder, which stays hidden from the sandbox. Mount a
 * private, content-addressed copy of each instead, so a writable source folder cannot swap the binary
 * between this check and the mount. Optional: an unsafe or missing tool is skipped and Pi warns.
 */
async function toolCopies(owner: bigint): Promise<[name: string, path: string][]> {
  const source = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "bin");
  // Bun from the server's PATH (the login-shell PATH under the managed service), copied the same way.
  const bun = Bun.which("bun", { PATH: process.env.PATH ?? "" });
  const tools: [name: string, path: string, limit: number][] = [
    ["rg", join(source, "rg"), MAX_TOOL_BYTES], ["fd", join(source, "fd"), MAX_TOOL_BYTES],
    ...(bun ? [["bun", await realpath(bun).catch(() => bun), MAX_BUN_BYTES] as [string, string, number]] : []),
  ];
  const store = join(resolveWolfpackDir(), "restricted-tools");
  try {
    await mkdir(store, { recursive: true, mode: 0o700 });
    const dir = await lstat(store, { bigint: true });
    if (!dir.isDirectory() || dir.uid !== owner || (dir.mode & 0o077n) !== 0n) return [];
  } catch {
    return [];
  }
  const copies: [string, string][] = [];
  for (const [name, path, limit] of tools) {
    try {
      // Check and read one opened file, never the path twice: a link or a swap after the check is refused.
      const bytes = await readOwnedExecutable(path, owner, limit);
      if (!bytes) continue;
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
      copies.push([name, copy]);
    } catch {
      continue;
    }
  }
  return copies;
}

async function searchTools(owner: bigint, mounts: string[]): Promise<string[]> {
  return (await toolCopies(owner)).flatMap(([name, copy]) => {
    mounts.push(`/opt/tools/${name}`);
    // Bun is `bunx` when called by that name; package scripts use it.
    return ["--ro-bind", copy, `/opt/tools/${name}`, ...(name === "bun" ? ["--symlink", "bun", "/opt/tools/bunx"] : [])];
  });
}

const SKILL_LIMITS = { files: 2000, skillBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024 };
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Regular files only, sorted; symlinks, special files and `.git` are left out. */
async function skillFiles(dir: string, owner: bigint, prefix = ""): Promise<{ path: string; bytes: Buffer }[]> {
  const out: { path: string; bytes: Buffer }[] = [];
  for (const entry of (await readdir(join(dir, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory() && entry.name !== ".git") out.push(...await skillFiles(dir, owner, path));
    else if (entry.isFile()) {
      const stat = await lstat(join(dir, path), { bigint: true });
      if (stat.isFile() && stat.uid === owner) out.push({ path, bytes: await readFile(join(dir, path)) });
    }
    if (out.length > SKILL_LIMITS.files) throw new RestrictedPiError("Restricted Pi: a listed skill has too many files.");
  }
  return out;
}

/** A plain copy of a skill for a running session: regular files only, within the usual limits. */
export function copySkill(source: string, target: string): void {
  let count = 0, size = 0;
  const visit = (prefix: string) => {
    mkdirSync(join(target, prefix), { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(join(source, prefix), { withFileTypes: true })) {
      const path = join(prefix, entry.name);
      if (entry.isDirectory() && entry.name !== ".git") visit(path);
      else if (entry.isFile()) {
        const bytes = readFileSync(join(source, path));
        size += bytes.length;
        if (++count > SKILL_LIMITS.files || size > SKILL_LIMITS.skillBytes) throw new RestrictedPiError("This skill is too large.");
        writePrivateFile(join(target, path), bytes);
      }
    }
  };
  visit("");
}

const skillDigest = (files: { path: string; bytes: Buffer }[]) => {
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.path}\0${file.bytes.length}\0`).update(file.bytes);
  return hash.digest("hex").slice(0, 32);
};

/**
 * Skills the operator lists in `$WOLFPACK_DIR/restricted-pi-skills.json` ({"skills": ["/abs/skill-dir", ...]}),
 * or the ones the owner chose for an isolated copy (same format, see copy-skills.ts).
 * Each is copied into a private, content-addressed, read-only store, on Linux mounted at /opt/skills/<name>; the rest
 * of its source tree stays hidden. No list means no skills. A broken list refuses the launch so it is noticed.
 */
async function skillCopies(owner: bigint, list: string): Promise<[name: string, path: string][]> {
  const state = resolveWolfpackDir();
  let text: string;
  try {
    text = await readFile(list, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new RestrictedPiError("Restricted Pi: the skill list is unreadable.");
  }
  let listed: unknown;
  try { listed = (JSON.parse(text) as { skills?: unknown }).skills; } catch { listed = undefined; }
  if (!Array.isArray(listed) || !listed.every(item => typeof item === "string")) {
    throw new RestrictedPiError("Restricted Pi: the skill list must list skill folders as {\"skills\": [\"/path\", ...]}.");
  }
  const store = join(state, "restricted-skills");
  await mkdir(store, { recursive: true, mode: 0o700 });
  const dir = await lstat(store, { bigint: true });
  requireSafe(dir.isDirectory() && dir.uid === owner && (dir.mode & 0o077n) === 0n);
  const copies: [string, string][] = [];
  let total = 0;
  for (const [index, entry] of (listed as string[]).entries()) {
    const label = `skill ${index + 1} in the skill list`;
    if (!isAbsolute(entry)) throw new RestrictedPiError(`Restricted Pi: ${label} must be an absolute path.`);
    let source: string;
    try { source = await realpath(entry); } catch { throw new RestrictedPiError(`Restricted Pi: ${label} is unavailable.`); }
    const name = basename(source);
    const top = await lstat(source, { bigint: true });
    const manifest = await lstat(join(source, "SKILL.md"), { bigint: true }).catch(() => undefined);
    if (!top.isDirectory() || !manifest?.isFile()) throw new RestrictedPiError(`Restricted Pi: ${label} has no SKILL.md.`);
    if (!SKILL_NAME.test(name) || copies.some(([taken]) => taken === name)) throw new RestrictedPiError(`Restricted Pi: ${label} has an unusable or duplicate folder name.`);
    const files = await skillFiles(source, owner);
    const size = files.reduce((sum, file) => sum + file.bytes.length, 0);
    total += size;
    if (size > SKILL_LIMITS.skillBytes || total > SKILL_LIMITS.totalBytes) throw new RestrictedPiError(`Restricted Pi: ${label} is too large.`);
    const digest = skillDigest(files);
    const copy = join(store, `${name}-${digest}`);
    // Reuse a copy only when its content still matches its name; otherwise rebuild it.
    const existing = await lstat(copy, { bigint: true }).catch(() => undefined);
    const intact = existing?.isDirectory() && existing.uid === owner
      && await skillFiles(copy, owner).then(skillDigest, () => "") === digest;
    if (!intact) {
      if (existing) await rm(copy, { recursive: true, force: true });
      // Files are read-only; folders stay owner-writable so the store can be cleaned up.
      // Inside the sandbox the whole copy is a read-only mount.
      const temp = await mkdtemp(join(store, `.${name}-`));
      for (const file of files) {
        await mkdir(join(temp, dirname(file.path)), { recursive: true, mode: 0o700 });
        writePrivateFile(join(temp, file.path), file.bytes);
        await chmod(join(temp, file.path), 0o400);
      }
      await rename(temp, copy);
    }
    copies.push([name, copy]);
  }
  return copies;
}

/**
 * The parent of the sandbox; it lives exactly as long as the session, because the broker's kill or a PTY hangup
 * ends it. It has one thread: --die-with-parent follows the *thread* that forked bwrap, and the broker's own
 * forking thread exits after 10 s idle. That signal alone is not enough: a parent that dies before bwrap has asked
 * for it leaves the sandbox running. So this process also holds the only write end of a pipe, and the runtime in the
 * sandbox, which inherits the read end as fd 3, stops when that closes. bwrap gets an empty environment.
 */
const LAUNCH = `
import os, signal, sys
read, write = os.pipe()
child = os.fork()
if child == 0:
    for name in ('SIGINT', 'SIGPIPE', 'SIGXFSZ'):
        signal.signal(getattr(signal, name), signal.SIG_DFL)
    os.dup2(read, 3)
    os.set_inheritable(3, True)
    os.execve(sys.argv[1], sys.argv[1:], {})
os.close(read)
signal.signal(signal.SIGINT, signal.SIG_DFL)
code = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
sys.exit(code if code >= 0 else 128 - code)
`;

async function command(projectDir: string, binding?: LaunchBinding | typeof SHELL, admit?: (baseline: ProjectBaseline) => Promise<void>): Promise<string[]> {
  const shell = binding === SHELL;
  const { piPackageDir, modelSocket, model, mask, identity, gitProblem } = await loadPolicy(projectDir, binding);
  // The root .git is masked read-only; launching refuses layouts where that does not protect host Git.
  // The picker hint (restrictedPiConfigured) does not, so Start can show this reason.
  if (gitProblem) throw new RestrictedPiError(gitProblem);
  const { covers, repositories } = await scanProject(projectDir);
  // Every mount point this launch requests; the sandbox refuses any other (bwrap adds its own fixed set).
  const system = [...requiredSystemDirs];
  for (const dir of optionalSystemDirs) if ((await lstat(dir).catch(() => undefined))?.isDirectory()) system.push(dir);
  const nested = nestedMounts(await readFile("/proc/self/mountinfo", "utf8"),
    [...system.map(dir => [dir, dir] as const), ...(piPackageDir ? [[piPackageDir, "/opt/pi"] as const] : [])]);
  const mounts = [...system, ...nested, ...(piPackageDir ? ["/opt/pi", "/run/model.sock"] : []), "/project", ...(mask.length ? ["/project/.git"] : [])];
  const tools = await searchTools(BigInt(process.geteuid!()), mounts);
  // What the owner allows while Pi runs arrives here; the host never writes to the project folder.
  const asks = isCopyWork(projectDir) && !!binding && !shell;
  const incoming = join(dirname(projectDir), "incoming");
  if (asks) {
    await rm(incoming, { recursive: true, force: true });
    await mkdir(incoming, { mode: 0o700 });
    mounts.push("/opt/incoming");
  }
  const skills = shell ? [] : await skillCopies(BigInt(process.geteuid!()), skillListFile(projectDir));
  mounts.push(...skills.map(([name]) => `/opt/skills/${name}`));
  // Read-only covers first; masks after them so a socket inside a read-only tree is masked too.
  const coverArgs = covers.flatMap(cover => cover.kind === "ro"
    ? ["--ro-bind", join(projectDir, cover.path), `/project/${cover.path}`]
    : ["--ro-bind", "/dev/null", `/project/${cover.path}`]);
  const base = [
    // --clearenv alone leaks the broker's original environment in /proc/1/environ.
    // Keep bwrap's PID 1 reaper: --as-pid-1 can lose parent-death teardown on exec.
    "/usr/bin/env", "-i", "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
    "--cap-drop", "ALL", "--new-session", "--die-with-parent", "--clearenv",
    ...system.flatMap(dir => ["--ro-bind", dir, dir]),
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/home/pi",
    "--setenv", "HOME", "/home/pi", "--setenv", "PATH", "/opt/tools:/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "TERM", "xterm-256color", "--setenv", "COLORTERM", "truecolor",
    ...(piPackageDir && modelSocket ? ["--ro-bind", piPackageDir, "/opt/pi", "--ro-bind", modelSocket, "/run/model.sock"] : []), ...tools, ...skills.flatMap(([name, copy]) => ["--ro-bind", copy, `/opt/skills/${name}`]), ...(asks ? ["--ro-bind", incoming, "/opt/incoming"] : []),
    "--bind", projectDir, "/project", ...coverArgs, ...mask, "--remount-ro", "/", "--chdir", "/project",
    "--", "/usr/bin/python3", "-I", "-S", "-B", "-c", runtime, ...identity, JSON.stringify({ covers, mounts, skills: skills.map(([name]) => name), limits: (!shell && binding?.limits) || {}, asks, ...(shell && { shell }) }),
  ];
  await runHelper([...base, "check"], "Restricted Pi sandbox, checkout or model socket unavailable.");
  // Only once every check passed, and before the broker can run Pi: later repositories are the session's own.
  await admit?.({ root: identity[0], repositories });
  const [env, clear, ...sandbox] = base;
  return [env, clear, "/usr/bin/python3", "-I", "-S", "-B", "-c", LAUNCH, ...sandbox, "run", model, binding && !shell ? binding.api ?? "openai-responses" : "openai-completions"];
}

export async function restrictedPiCommand(projectDir: string, binding?: LaunchBinding, admit?: (baseline: ProjectBaseline) => Promise<void>): Promise<string[]> {
  if (process.platform !== "darwin") return guarded(() => command(projectDir, binding, admit));
  return guarded(async () => {
    if (!binding || !isCopyWork(projectDir)) throw new RestrictedPiError("On macOS, sandboxed Pi works only in an isolated copy.");
    requireSafe("piPackageDir" in binding && binding.projectDir === projectDir);
    const identity = async (path: string) => { const { dev, ino } = await source(path); return `${dev}:${ino}`; };
    requireSafe(await identity(projectDir) === binding.projectIdentity && await identity(await realpath(binding.piPackageDir)) === binding.packageIdentity);
    const owner = BigInt(process.geteuid!());
    return macPi(projectDir, binding, await toolCopies(owner), (await skillCopies(owner, skillListFile(projectDir))).map(([, path]) => path));
  });
}

/** Bash in the sandbox of an isolated copy. */
export const restrictedShellCommand = (projectDir: string): Promise<string[]> => guarded(async () => process.platform === "darwin"
  ? macShell(projectDir, await toolCopies(BigInt(process.geteuid!()))) : command(projectDir, SHELL));

async function guarded(build: () => Promise<string[]>): Promise<string[]> {
  try {
    return await build();
  } catch (error) {
    if (error instanceof RestrictedPiError) throw error;
    if (error instanceof IsolatedCopyError) throw new RestrictedPiError(error.message);
    throw new RestrictedPiError("Restricted Pi is unavailable. Check the server configuration and sandbox prerequisites.", { cause: error });
  }
}
