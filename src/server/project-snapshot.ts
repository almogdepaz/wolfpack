import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { readValidatedJsonFile, writePrivateJsonFile } from "../persistence.js";
import { collide, COPY_ID, COPY_LIMITS, gitArgs, isResultHeader, IsolatedCopyError, openPackage, requireRealParents, resultDigest, runTool, safeRelativePath, sha256, START, writePackage, type LocalFile } from "./copy-package.js";
import { folderIdentity, ProjectApply, type ApplySteps } from "./project-apply.js";
import { removeLeftovers } from "./isolated-copy.js";
import { openProjectGit } from "./project-git.js";
import { ProjectPublish } from "./project-publish.js";


const hasRealParents = (root: string, path: string) => { try { requireRealParents(root, path); return true; } catch { return false; } };

/** Never follows a link, also when the file is swapped for one after the list was shown. */
function readProjectFile(projectDir: string, path: string): Buffer {
  const changed = () => new IsolatedCopyError(`${path} changed while the copy was made. Try again.`);
  if (!hasRealParents(projectDir, path)) throw changed();
  let fd: number;
  try { fd = openSync(join(projectDir, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw changed(); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > COPY_LIMITS.fileBytes) throw changed();
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export interface ProjectSnapshot {
  readonly id: string; readonly projectDir: string; readonly commit: string; readonly createdAt: number;
  /** Where the copy runs, when that is another machine. Results are fetched only from there. */
  readonly machine?: string;
  /** The project folder's identity, so a result never lands in another folder that took its place. */
  readonly root?: string;
  /** The owner's own uncommitted files that went along; absent in copies of older versions. */
  readonly dirty?: readonly string[];
}

/** The copy does not know yet that an earlier result was applied. */
export class StaleResult extends IsolatedCopyError {}

export interface SnapshotPreview {
  readonly commit: string;
  /** Uncommitted files the copy will include. */
  readonly included: readonly string[];
  /** Uncommitted files it will not: names that look secret, links, and very large files. */
  readonly leftOut: readonly { readonly path: string; readonly reason: "secret" | "unsupported" | "large" }[];
  /** `create` needs it, so nothing is sent that the owner was not shown. */
  readonly fingerprint: string;
}

/** Names that commonly hold credentials. Committed files are not checked: history is sent as it is. */
export function looksSecret(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (/^\.env(\.|$)/.test(name)) return !/\.(example|sample|template|dist)$/.test(name);
  return /\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|ovpn|tfvars|env)$/.test(name) || /\.(tfvars\.json|tfstate(\..*)?)$/.test(name)
    || /^(id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.htpasswd|\.git-credentials|auth\.json|kubeconfig)$/.test(name)
    || (/^[._-]?(credentials?|secrets?|service[-_]?account.*)(\.(json|ya?ml|toml|ini|txt|cfg|conf|local))*$/.test(name));
}

function isSnapshot(value: unknown): value is ProjectSnapshot {
  if (!value || typeof value !== "object") return false;
  const { id, projectDir, commit, createdAt, machine, root, dirty } = value as Record<string, unknown>;
  return typeof id === "string" && COPY_ID.test(id) && typeof projectDir === "string" && isAbsolute(projectDir)
    && typeof commit === "string" && Number.isSafeInteger(createdAt) && (machine === undefined || typeof machine === "string") && (root === undefined || typeof root === "string")
    && (dirty === undefined || (Array.isArray(dirty) && dirty.every(path => typeof path === "string")));
}

/**
 * The machine that owns the project. It decides what leaves (`preview`, `create`) and is the only place
 * that knows which folder a snapshot came from. A result from the copy's machine is untrusted: `apply`
 * writes it only when it hashes to the digest the owner approved and no touched file changed since.
 */
export class ProjectSnapshots {
  constructor(private readonly directory: string, private readonly steps?: ApplySteps) {}

  async preview(projectDir: string): Promise<SnapshotPreview> { return (await this.inspect(projectDir)).preview; }

  /** Writes the package for the copy's machine: HEAD's history plus the uncommitted files that were shown. */
  async create(projectDir: string, fingerprint: string, sent?: { readonly machine: string; readonly from: string }): Promise<{ snapshot: ProjectSnapshot; file: string }> {
    const { preview, files } = await this.inspect(projectDir);
    if (preview.fingerprint !== fingerprint) throw new IsolatedCopyError("The project changed since the list was shown. Review the list again.");
    const { commit } = preview;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const temp = await mkdtemp(join(this.directory, ".new-"));
    try {
      const bundle = join(temp, "history");
      await runTool(gitArgs(projectDir, "bundle", "create", "--quiet", bundle, "HEAD"), "Could not read the project's complete Git history. If it was cloned with --filter, run git fetch --refetch --no-filter in it first.");
      const heads = await runTool(gitArgs(projectDir, "bundle", "list-heads", bundle), "Could not read the project's Git history.");
      if (heads.trim() !== `${commit} HEAD`) throw new IsolatedCopyError("The project's current commit changed. Try again.");
      const history = statSync(bundle).size;
      if (history > COPY_LIMITS.historyBytes) throw new IsolatedCopyError("The project's Git history is larger than 1 GiB.");
      let total = 0;
      const contents: Buffer[] = [];
      const local = files.map(({ path, mode }): LocalFile => {
        if (mode === undefined) return { path };
        const bytes = readProjectFile(projectDir, path);
        total += bytes.length;
        if (bytes.length > COPY_LIMITS.fileBytes || total > COPY_LIMITS.totalBytes) throw new IsolatedCopyError("The uncommitted files are too large to send.");
        contents.push(bytes);
        return { path, hash: sha256(bytes), mode, size: bytes.length };
      });
      const snapshot: ProjectSnapshot = { id, projectDir, commit, createdAt: Date.now(), root: folderIdentity(projectDir), dirty: files.map(({ path }) => path), ...(sent && { machine: sent.machine }) };
      writePackage(join(temp, "snapshot"), { kind: "snapshot", id, commit, project: basename(projectDir), ...(sent && { from: sent.from }), history, files: local }, [{ file: bundle }, ...contents]);
      rmSync(bundle);
      writePrivateJsonFile(join(temp, "snapshot.json"), snapshot);
      renameSync(temp, join(this.directory, id));
      return { snapshot, file: join(this.directory, id, "snapshot") };
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  }

  get(id: string): ProjectSnapshot {
    const snapshot = COPY_ID.test(id) ? readValidatedJsonFile(join(this.directory, id, "snapshot.json"), "project snapshot", isSnapshot) : undefined;
    if (!snapshot || snapshot.id !== id) throw new IsolatedCopyError("This isolated copy no longer exists.");
    return snapshot;
  }

  async discard(id: string): Promise<void> {
    // The saved originals go with it, so nothing may still depend on them.
    this.settle(id, true);
    await rm(join(this.directory, id), { recursive: true, force: true });
  }

  /** The digest of the last result applied from this copy; what the copy's next result must start from. */
  revision(id: string): string {
    return this.applies(id).map(apply => apply.record()).findLast(record => record?.state === "applied")?.digest ?? START;
  }

  /** Commit and push of everything applied from this copy. */
  publisher(id: string): ProjectPublish {
    const { projectDir, root, dirty } = this.get(id);
    this.settle(id, true);
    const now = folderIdentity(projectDir);
    if (!now || (root !== undefined && now !== root)) throw new IsolatedCopyError(`The project folder ${projectDir} is missing or was replaced since the copy was made.`);
    return new ProjectPublish(projectDir, this.applies(id).flatMap(apply => { const record = apply.record(); return record?.state === "applied" ? record.changes : []; }), dirty);
  }

  /** What the owner still has to look at because the last Apply was undone, for example after a crash. */
  note(id: string): string | undefined {
    const last = this.applies(this.get(id).id).at(-1);
    const record = last?.record();
    return record && record.state !== "applied" && record.checks?.length ? `Your last Apply was undone. ${last!.describe(record.checks)}` : undefined;
  }

  /** Writes the approved result into the project: every file, or none. Runs no Git, hooks or project code. */
  apply(id: string, resultFile: string, digest: string): { applied: number; originals: string } {
    const { projectDir, root } = this.get(id);
    this.settle(id, true);
    const result = openPackage(resultFile, isResultHeader);
    let contents: (Buffer | undefined)[];
    const { changes, unsupported, snapshot, base } = result.header;
    try {
      if (snapshot !== id || resultDigest(result.header) !== digest) throw new IsolatedCopyError("This is not the result you approved. Review it again.");
      if (base !== this.revision(id)) throw new StaleResult("This review is from before your last Apply. Review the changes again.");
      if (unsupported.length) throw new IsolatedCopyError(`Cannot apply links, special or very large files, nested repositories, or a file replaced by a folder: ${unsupported.slice(0, 5).join(", ")}`);
      if (collide(changes.filter(change => change.after !== undefined).map(change => change.path))) throw new IsolatedCopyError("Some file names differ only in upper or lower case. Nothing was applied.");
      contents = changes.map((_, index) => result.content(index));
    } finally { result.close(); }
    const directory = join(this.appliesDir(id), String(this.applyNumbers(id).length + 1).padStart(4, "0"));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const apply = new ProjectApply(projectDir, root, directory, this.steps);
    try { apply.run(digest, changes, contents); } catch (error) {
      // Refused before anything was touched: there is nothing to keep.
      if (!apply.record()) rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    return { applied: changes.length, originals: apply.originals };
  }

  /** Finishes or undoes an Apply that a crash interrupted. `strict`: refuse while a file cannot be reached. */
  settle(id: string, strict = false): void {
    for (const apply of this.applies(id)) {
      const unreachable = apply.settle().filter(check => check.why === "unreachable");
      if (strict && unreachable.length) throw new IsolatedCopyError(`An earlier Apply is not finished. ${apply.describe(unreachable)}`);
    }
  }

  /** Removes what a crash left while a package was being made. Only for server start. */
  async cleanUp(): Promise<void> { await removeLeftovers(this.directory, /^\.new-/); }

  /** Snapshots with an Apply on record, for `settle` at server start. */
  started(): string[] {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory).filter(id => COPY_ID.test(id) && existsSync(this.appliesDir(id)));
  }

  /** Where a result fetched from another machine is kept until it is applied. */
  incoming(id: string): string { return join(this.directory, this.get(id).id, `.incoming-${crypto.randomUUID()}`); }

  private appliesDir(id: string): string { return join(this.directory, id, "applies"); }

  private applyNumbers(id: string): string[] {
    return existsSync(this.appliesDir(id)) ? readdirSync(this.appliesDir(id)).filter(name => /^\d{4}$/.test(name)).sort() : [];
  }

  private applies(id: string): ProjectApply[] {
    const { projectDir, root } = this.get(id);
    return this.applyNumbers(id).map(name => new ProjectApply(projectDir, root, join(this.appliesDir(id), name), this.steps));
  }

  private async inspect(projectDir: string) {
    const commit = (await runTool(gitArgs(projectDir, "rev-parse", "--verify", "HEAD^{commit}"), "The project has no commit to start from.")).trim();
    const [top, shallow] = (await runTool(gitArgs(projectDir, "rev-parse", "--show-toplevel", "--is-shallow-repository"), "Could not read the project's Git repository.")).split("\n");
    // Paths would be relative to the wrong folder.
    if (realpathSync(top!) !== realpathSync(projectDir)) throw new IsolatedCopyError(`This is a folder inside a larger repository. Choose ${basename(top!)} instead.`);
    if (shallow !== "false") throw new IsolatedCopyError("This repository has only part of its history. Run git fetch --unshallow in it first.");
    // The owner's global ignore file still counts; the rest of their Git configuration does not.
    const excludes = (await runTool(["git", "config", "--global", "--type=path", "--default", join(homedir(), ".config/git/ignore"), "--get", "core.excludesFile"],
      "Could not read your Git ignore settings.", 10_000, { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? join(homedir(), ".gitconfig") })).trim();
    const git = await openProjectGit(projectDir, { label: "Git changes", maxOutput: 16 * 1024 * 1024 });
    const names = async (args: string[]) => {
      const { code, stdout } = await git(["-c", `core.excludesFile=${excludes}`, ...args]);
      if (code !== 0) throw new IsolatedCopyError("Could not list the project's uncommitted files.");
      return stdout.split("\0").filter(Boolean);
    };
    const changed = await names(["diff", "--ignore-submodules=dirty", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "--relative", "-z", "HEAD", "--"]);
    const added = await names(["ls-files", "--others", "--exclude-standard", "-z"]);
    const files: { path: string; mode?: number }[] = [];
    const leftOut: { path: string; reason: "secret" | "unsupported" | "large" }[] = [];
    for (const path of [...new Set([...changed, ...added])].sort()) {
      const stat = lstatSync(join(projectDir, path), { throwIfNoEntry: false });
      if (looksSecret(path)) leftOut.push({ path, reason: "secret" });
      else if (!safeRelativePath(path) || !hasRealParents(projectDir, path) || (stat && !stat.isFile())) leftOut.push({ path, reason: "unsupported" });
      else if (stat && stat.size > COPY_LIMITS.fileBytes) leftOut.push({ path, reason: "large" });
      else files.push({ path, ...(stat && { mode: stat.mode & 0o100 ? 0o755 : 0o644 }) });
    }
    if (files.length > COPY_LIMITS.files) throw new IsolatedCopyError(`The project has more than ${COPY_LIMITS.files} uncommitted files. Ignore or commit some first.`);
    const included = files.map(file => file.path);
    return { files, preview: { commit, included, leftOut, fingerprint: sha256(JSON.stringify([projectDir, commit, included, leftOut])) } };
  }
}
