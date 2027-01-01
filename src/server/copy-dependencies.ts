import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger, errMsg } from "../log.js";
import { macPath, macTool } from "./mac-sandbox.js";
import { IsolatedCopyError, requireRealParents, runTool, safeRelativePath } from "./copy-package.js";

const log = createLogger("server");
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const MAX_PACKAGES = 500;
/** Newer releases are refused when a package is added: a hijacked one is usually found within days. */
const MIN_AGE_DAYS = 3;
/** Bun reads all of them and installs the versions they lock. */
const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;

/** `installed`: ready. `none`: no supported lockfile. `failed`: the agent starts without packages. */
export type DependencyStatus = "installed" | "none" | "failed";

/**
 * Copies what an installer needs, and nothing else, into a new folder: package.json files, the lockfile,
 * registry addresses and patches. Later sources win.
 *
 * Installing is the only step with network access, and that includes this machine's own services, which
 * accept commands from local programs. So no project code may be near it. Turning scripts off is not
 * enough: Bun also runs a security scanner named in bunfig.toml, and passes .env settings to Git.
 */
export function stageManifests(sources: readonly string[], stage: string): { lockfile: typeof LOCKFILES[number] | undefined; folders: string[] } {
  const regular = (source: string, path: string) => {
    requireRealParents(source, path);
    return lstatSync(join(source, path), { throwIfNoEntry: false })?.isFile() === true;
  };
  const take = (path: string) => {
    const source = sources.findLast(candidate => regular(candidate, path));
    if (!source) return false;
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    cpSync(join(source, path), join(stage, path));
    return true;
  };
  const manifests = [...new Set(sources.flatMap(source => existsSync(source) ? [...new Bun.Glob("**/package.json").scanSync({ cwd: source, followSymlinks: false })] : []))]
    .filter(path => !path.split("/").includes("node_modules")).sort();
  if (manifests.length > MAX_PACKAGES) throw new IsolatedCopyError("The project has too many packages.");
  for (const path of manifests) take(path);
  if (!existsSync(join(stage, "package.json"))) writeFileSync(join(stage, "package.json"), "{}\n");
  const lockfile = LOCKFILES.find(take);
  if (lockfile === "pnpm-lock.yaml") take("pnpm-workspace.yaml");
  // Such a package is copied from a project folder, which is not here.
  // pnpm writes workspace packages as link:, and those are fine.
  if (lockfile && /(@|"|\s)file:(?!\/\/)[^\s"']/.test(readFileSync(join(stage, lockfile), "latin1"))) throw new IsolatedCopyError("A dependency of this project is a folder in the project, which is not supported yet.");
  // Only addresses: other npm settings name programs to run, and tokens do not belong in a copy.
  const settings = sources.findLast(source => regular(source, ".npmrc"));
  if (settings) {
    const lines = readFileSync(join(settings, ".npmrc"), "utf8").split("\n").filter(line => /^\s*(@[a-z0-9._~-]+:)?registry\s*=\s*["']?https?:\/\/[^\s$"']+["']?\s*$/i.test(line));
    writeFileSync(join(stage, ".npmrc"), `${lines.join("\n")}\n`);
  }
  const { patchedDependencies } = JSON.parse(readFileSync(join(stage, "package.json"), "utf8")) as { patchedDependencies?: Record<string, unknown> };
  for (const path of Object.values(patchedDependencies ?? {})) if (safeRelativePath(path)) take(path);
  return { lockfile, folders: ["", ...manifests.map(path => dirname(path)).filter(path => path !== ".")] };
}

/**
 * Installs a new copy's locked packages before any agent runs in it; the agent itself has no network.
 * Never throws: a copy without packages is still usable.
 */
export async function installDependencies(workDir: string): Promise<DependencyStatus> {
  const stage = join(dirname(workDir), `.stage-${crypto.randomUUID()}`);
  try {
    if (!existsSync(join(workDir, "package.json"))) return "none";
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    const { lockfile, folders } = stageManifests([workDir], stage);
    if (!lockfile) return "none";
    await runInstaller(stage, "", ["bun", "install", "--config=/dev/null", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile", "--no-progress"], "Could not install the copy's packages.");
    for (const folder of folders) {
      const path = join(folder, "node_modules");
      if (!existsSync(join(stage, path))) continue;
      requireRealParents(workDir, path);
      // Fails when the project itself has something there, except an empty folder.
      renameSync(join(stage, path), join(workDir, path));
    }
    return "installed";
  } catch (error) {
    log.warn("package installation in an isolated copy failed", { copy: dirname(workDir), error: errMsg(error), stderr: String((error as Error).cause ?? "") });
    return "failed";
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** Adds one package in `folder` of a stage. Returns whether the project's own lockfile has it too. */
export async function addPackage(stage: string, folder: string, spec: string, dev: boolean, lockfile: string | undefined): Promise<boolean> {
  await runInstaller(stage, folder, ["bun", "add", "--config=/dev/null", "--ignore-scripts", "--backend=copyfile", "--no-progress", "--exact", `--minimum-release-age=${MIN_AGE_DAYS * 86_400}`, ...(dev ? ["--dev"] : []), "--", spec],
    `The package could not be added. It may not exist, or be newer than ${MIN_AGE_DAYS} days.`);
  if (!lockfile || lockfile === "bun.lock") return true;
  if (lockfile !== "package-lock.json" || !npm()) return false;
  try {
    const before = new Date(Date.now() - MIN_AGE_DAYS * 86_400_000).toISOString();
    await runInstaller(stage, "", ["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier", `--before=${before}`], "npm could not update package-lock.json.");
    return true;
  } catch (error) {
    log.info("package-lock.json was not updated", { error: errMsg(error), stderr: String((error as Error).cause ?? "") });
    return false;
  }
}

const npm = () => process.platform === "darwin" ? Bun.which("npm", { PATH: macPath() }) : existsSync("/usr/bin/npm") ? "/usr/bin/npm" : null;

async function runInstaller(stage: string, folder: string, command: string[], failure: string): Promise<void> {
  const bun = Bun.which("bun", { PATH: process.env.PATH });
  if (!bun) throw new IsolatedCopyError("Bun is not installed on this machine.");
  const [program, ...args] = command;
  if (process.platform === "darwin") {
    const [project, binary] = [realpathSync(stage), realpathSync(bun)];
    // No cache is shared between copies here either.
    const temp = mkdtempSync(join(dirname(project), ".stage-"));
    try {
      await runTool(macTool({ read: [binary], write: [project, temp], network: true }, { HOME: temp, TMPDIR: temp, PATH: macPath(), BUN_INSTALL_CACHE_DIR: join(temp, "cache") },
        ["/bin/sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", join(project, folder), program === "npm" ? npm()! : binary, ...args]), failure, INSTALL_TIMEOUT_MS);
    } finally { rmSync(temp, { recursive: true, force: true }); }
    return;
  }
  const optional = ["/etc/ssl", "/etc/ca-certificates", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"].filter(path => existsSync(path));
  // resolv.conf is often a link into /run, which the sandbox lacks: bind the file it names.
  const etc = optional.flatMap(path => ["--ro-bind", realpathSync(path), path]);
  await runTool(["/usr/bin/bwrap", "--unshare-all", "--share-net", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--new-session", "--die-with-parent", "--clearenv",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", ...etc,
    "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--ro-bind", realpathSync(bun), "/opt/bun", "--bind", stage, "/project",
    // No cache is shared between copies: one project could poison it for the next.
    "--setenv", "HOME", "/tmp", "--setenv", "PATH", "/opt:/usr/bin:/bin", "--setenv", "BUN_INSTALL_CACHE_DIR", "/tmp/cache", "--remount-ro", "/", "--chdir", join("/project", folder),
    "--", program === "npm" ? npm()! : "/opt/bun", ...args], failure, INSTALL_TIMEOUT_MS);
}
