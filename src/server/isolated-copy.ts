import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createLogger, errMsg } from "../log.js";
import { readValidatedJsonFile, writePrivateFile, writePrivateJsonFile } from "../persistence.js";
import { COPY_ID, COPY_LIMITS, gitArgs, isCopyLabel, isResultHeader, isRevision, IsolatedCopyError, isSnapshotHeader, MAX_HEADER_BYTES, openPackage, requireRealParents, resultDigest, runTool, sha256, START, writePackage, type CopyLabel, type ResultHeader } from "./copy-package.js";
import { macDeveloperBin, macTool } from "./mac-sandbox.js";
import freezeScript from "./isolated-copy-freeze.py.txt" with { type: "text" };

const log = createLogger("server");
const MIN_FREE_BYTES = 2 * 1024 ** 3;
const FREEZE_TIMEOUT_MS = 60_000;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const KEPT_RESULTS = 3;
/** Marks a result that the project's machine has fetched. */
const HANDED_OUT = "handed-out";

/** An agent can leave folders that even their owner may not open or empty. */
async function removeTree(path: string): Promise<void> {
  if (process.platform === "darwin") {
    // A program that outlived its session can still change this folder, so only a sandbox may walk through it.
    if (lstatSync(path, { throwIfNoEntry: false })) await runTool(macTool({ read: [], write: [realpathSync(path)] }, { PATH: "/usr/bin:/bin" }, ["/bin/sh", "-c",
      '/usr/bin/chflags -R nouchg "$1"; /bin/chmod -RN "$1"; /bin/chmod -R u+rwX "$1"; exec /bin/rm -rf -- "$1"', "sh", realpathSync(path)]), "Could not delete the copy's files.");
    return;
  }
  // chmod -R does not follow links below its argument.
  if (lstatSync(path).isDirectory()) await runTool(["chmod", "-R", "u+rwX", "--", path], "Could not delete the copy's files.").catch(() => undefined);
  await rm(path, { recursive: true, force: true });
}

export async function removeLeftovers(directory: string, names: RegExp): Promise<void> {
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory).filter(name => names.test(name))) {
    await removeTree(join(directory, name)).catch((error: unknown) => log.warn("could not remove leftovers of an isolated copy", { directory, name, error: errMsg(error) }));
  }
}

export interface IsolatedCopy extends CopyLabel {
  readonly id: string; readonly commit: string; readonly createdAt: number;
  /** The last applied result, or `start`. */
  readonly revision: string;
  /** Folder with the project's files at that revision. */
  readonly base: string;
}
export type FrozenChange = ResultHeader & { readonly digest: string };

function isCopy(value: unknown): value is IsolatedCopy {
  if (!value || typeof value !== "object") return false;
  const { id, commit, createdAt, revision, base } = value as Record<string, unknown>;
  return isCopyLabel(value) && typeof id === "string" && COPY_ID.test(id) && typeof commit === "string" && Number.isSafeInteger(createdAt) && isRevision(revision) && typeof base === "string" && /^base(-[0-9a-f]{16})?$/.test(base);
}

/**
 * The machine that runs the agent. Each copy has two folders with the same content: `work`, which the
 * agent may change freely, and `base`, which it never sees. The host never runs Git on `work`, whose
 * config is hostile; an offline sandbox reads it and returns plain data.
 */
/** The last change of each copy, by folder. */
const changing = new Map<string, Promise<unknown>>();

export class IsolatedCopies {
  constructor(private readonly directory: string) {}

  /** Builds a copy from a package made by `ProjectSnapshots.create`. It keeps no remote. */
  async create(packageFile: string): Promise<IsolatedCopy> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const { bavail, bsize } = await statfs(this.directory);
    if (bavail * bsize < MIN_FREE_BYTES) throw new IsolatedCopyError("Less than 2 GiB of disk space is free. Discard old copies first.");
    const source = openPackage(packageFile, isSnapshotHeader);
    try {
      const { id, commit, files, project, from } = source.header;
      if (existsSync(join(this.directory, id))) throw new IsolatedCopyError("This copy already exists.");
      const temp = await mkdtemp(join(this.directory, ".new-"));
      try {
        const base = join(temp, "base");
        const failure = "Could not build the project copy.";
        const bundle = join(temp, "history");
        source.extractHistory(bundle);
        await runTool(["git", "init", "-q", "--template=", ...(commit.length === 64 ? ["--object-format=sha256"] : []), base], failure);
        await runTool(gitArgs(base, "fetch", "-q", "--no-tags", "--no-recurse-submodules", bundle, "HEAD"), failure);
        await runTool(gitArgs(base, "checkout", "-q", "-b", "work", commit), failure);
        rmSync(bundle);
        rmSync(join(base, ".git", "FETCH_HEAD"), { force: true });
        // A commit, so the agent's own diff shows only its work and `base` lists every file that was sent.
        if (files.length) await this.record(base, files.map(({ path, mode }, index) => ({ path, mode, content: source.content(index) })), "Uncommitted changes from your project");
        await cp(base, join(temp, "work"), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        const copy: IsolatedCopy = { id, project, ...(from && { from }), commit, createdAt: Date.now(), revision: START, base: "base" };
        writePrivateJsonFile(join(temp, "copy.json"), copy);
        renameSync(temp, join(this.directory, id));
        return copy;
      } catch (error) {
        await rm(temp, { recursive: true, force: true });
        if (error instanceof IsolatedCopyError && error.cause) log.warn("could not build an isolated copy", { stderr: String(error.cause) });
        throw error;
      }
    } finally { source.close(); }
  }

  get(id: string): IsolatedCopy {
    const copy = COPY_ID.test(id) ? readValidatedJsonFile(join(this.directory, id, "copy.json"), "isolated copy", isCopy) : undefined;
    if (!copy || copy.id !== id) throw new IsolatedCopyError("This isolated copy no longer exists.");
    return copy;
  }

  /** Newest first. A copy that cannot be read is skipped, not hidden behind an error for the others. */
  list(): IsolatedCopy[] {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory).filter(id => COPY_ID.test(id)).flatMap(id => {
      try { return [this.get(id)]; } catch { return []; }
    }).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** The only folder of a copy that a sandbox may write. */
  workDir(id: string): string { return join(this.directory, this.get(id).id, "work"); }

  /** Renamed first: if deleting fails, the copy is gone from the list and `cleanUp` retries. */
  async discard(id: string): Promise<void> {
    await this.inTurn(id, async () => {
      const gone = join(this.directory, `.discard-${this.get(id).id}`);
      renameSync(join(this.directory, id), gone);
      await removeTree(gone);
    });
  }

  /** Removes what a crash or a failed discard left. Only for server start. */
  async cleanUp(): Promise<void> {
    await removeLeftovers(this.directory, /^\.(new|incoming|discard)-/);
    for (const { id } of this.list()) await removeLeftovers(join(this.directory, id), /^\.(freeze|result|stage)-/);
  }

  /** Captures the current result. Later changes in the copy do not affect it. */
  async freeze(id: string): Promise<FrozenChange> {
    const { base, revision } = this.get(id);
    const root = join(this.directory, id);
    const out = await mkdtemp(join(root, ".freeze-"));
    try {
      const command = (base: string, work: string, out: string, bin: string) =>
        [`${bin}/python3`, "-I", "-S", "-B", "-c", freezeScript, JSON.stringify(COPY_LIMITS), base, work, out, `${bin}/git`];
      const failure = "Could not read the result from the copy. It may be too large, or contain folders that cannot be read.";
      if (process.platform === "darwin") {
        const [from, work, to] = [join(root, base), join(root, "work"), out].map(path => realpathSync(path)) as [string, string, string];
        await runTool(macTool({ read: [from, work], write: [to] }, { PATH: "/usr/bin:/bin", HOME: to },
          // In blocks of 512 bytes.
          ["/bin/sh", "-c", `ulimit -f ${COPY_LIMITS.totalBytes * 4 / 512}; exec "$@"`, "sh", ...command(from, work, to, macDeveloperBin())]), failure, FREEZE_TIMEOUT_MS);
      } else await runTool(["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--new-session", "--die-with-parent", "--clearenv",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--ro-bind", join(root, base), "/base", "--ro-bind", join(root, "work"), "/work",
        "--bind", out, "/out", "--remount-ro", "/", "--chdir", "/",
        "--", "/usr/bin/prlimit", `--fsize=${COPY_LIMITS.totalBytes * 4}`, "--as=2147483648", "--nproc=256", "--",
        ...command("/base", "/work", "/out", "/usr/bin")], failure, FREEZE_TIMEOUT_MS);
      const raw: unknown = JSON.parse(this.regularFile(join(out, "change.json"), MAX_HEADER_BYTES).toString("utf8"));
      const header = { ...(raw as object), kind: "result", snapshot: id, base: revision };
      if (!isResultHeader(header)) throw new IsolatedCopyError("The copy produced an invalid result.");
      const { changes, unsupported } = header;
      // Trust the bytes, not the sandbox's claims about them.
      const contents = changes.flatMap((change, index) => {
        if (change.after === undefined) return [];
        const bytes = this.regularFile(join(out, "files", String(index)));
        if (sha256(bytes) !== change.after || bytes.length !== change.size) throw new IsolatedCopyError("The result changed while it was read. Try again.");
        return [bytes];
      });
      const frozen: ResultHeader = { kind: "result", snapshot: id, base: revision, changes, unsupported };
      const digest = resultDigest(frozen);
      const target = join(root, "results", digest);
      if (!existsSync(target)) {
        const temp = await mkdtemp(join(root, ".result-"));
        writePackage(join(temp, "result"), frozen, contents);
        // One byte more than is shown, so the page knows that it is cut.
        writePrivateFile(join(temp, "diff.patch"), this.start(join(out, "diff.patch"), MAX_DIFF_BYTES + 1), true);
        mkdirSync(join(root, "results"), { recursive: true, mode: 0o700 });
        renameSync(temp, target);
        await this.forgetOldResults(join(root, "results"));
      }
      return { ...frozen, digest };
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  }

  /**
   * The project now has this result: later reviews show only what is new since. The new starting point is
   * built beside the old one and takes effect with one write, so a crash leaves one or the other.
   */
  async accept(id: string, digest: string): Promise<void> {
    // Apply can be confirmed from two tabs.
    await this.inTurn(id, () => this.acceptNext(id, digest));
  }

  /** One change of a copy's own folder at a time; each request has its own instance of this class. */
  private async inTurn(id: string, change: () => Promise<void>): Promise<void> {
    const folder = join(this.directory, id);
    const mine = (changing.get(folder) ?? Promise.resolve()).then(change);
    const settled = mine.catch(() => undefined);
    changing.set(folder, settled);
    try { await mine; } finally { if (changing.get(folder) === settled) changing.delete(folder); }
  }

  private async acceptNext(id: string, digest: string): Promise<void> {
    const copy = this.get(id);
    if (copy.revision === digest) return;
    const result = openPackage(join(this.result(id, digest), "result"), isResultHeader);
    try {
      const { base: from, changes, unsupported } = result.header;
      if (from !== copy.revision || unsupported.length) throw new IsolatedCopyError("This result does not follow the last one that was applied.");
      const root = join(this.directory, id);
      const name = `base-${digest.slice(0, 16)}`;
      const base = join(root, name);
      await rm(base, { recursive: true, force: true });
      await cp(join(root, copy.base), base, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      // Bytes as they were applied: attributes from the result could make Git refuse or convert them. This base never becomes a work folder.
      mkdirSync(join(base, ".git", "info"), { recursive: true });
      writeFileSync(join(base, ".git", "info", "attributes"), "* !text !eol !crlf !ident !filter !working-tree-encoding\n");
      await this.record(base, changes.map(({ path, mode }, index) => ({ path, mode, content: result.content(index) })), "Applied to your project");
      writePrivateJsonFile(join(root, "copy.json"), { ...copy, revision: digest, base: name } satisfies IsolatedCopy);
      await rm(join(root, copy.base), { recursive: true, force: true });
      // Results from before this one can no longer be applied.
      for (const old of readdirSync(join(root, "results"))) if (old !== digest) await rm(join(root, "results", old), { recursive: true, force: true });
    } finally { result.close(); }
  }

  /** Untrusted text for review. Render it as text only. */
  diff(id: string, digest: string): { text: string; truncated: boolean } {
    const bytes = readFileSync(join(this.result(id, digest), "diff.patch"));
    return { text: bytes.subarray(0, MAX_DIFF_BYTES).toString("utf8"), truncated: bytes.length > MAX_DIFF_BYTES };
  }

  /** The package that `ProjectSnapshots.apply` takes on the project's own machine. */
  resultFile(id: string, digest: string): string {
    const folder = this.result(id, digest);
    // It may be applied now, and `accept` needs it then, however much later that is heard here.
    writeFileSync(join(folder, HANDED_OUT), "");
    return join(folder, "result");
  }

  private result(id: string, digest: string): string {
    const path = join(this.directory, this.get(id).id, "results", digest);
    if (!/^[0-9a-f]{64}$/.test(digest) || !existsSync(path)) throw new IsolatedCopyError("This result no longer exists. Review the copy again.");
    return path;
  }

  /** Writes files into a `base` folder and commits them there. Its repository is ours alone. */
  private async record(base: string, files: readonly { path: string; mode?: number; content: Buffer | undefined }[], message: string): Promise<void> {
    if (!files.length) return;
    // Deletions first: a new folder may need the name of a deleted file.
    for (const { path, content } of [...files].sort((a, b) => Number(!!a.content) - Number(!!b.content))) {
      requireRealParents(base, path);
      const full = join(base, path);
      rmSync(full, { force: true });
      if (!content) continue;
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, { flag: "wx" });
    }
    for (const { path, mode, content } of files) if (content) chmodSync(join(base, path), mode!);
    const paths = join(base, ".git", "wolfpack-paths");
    writeFileSync(paths, files.map(file => file.path).join("\0"));
    const failure = "Could not build the project copy.";
    const identity = { GIT_LITERAL_PATHSPECS: "1", GIT_AUTHOR_NAME: "Wolfpack", GIT_AUTHOR_EMAIL: "wolfpack@localhost", GIT_COMMITTER_NAME: "Wolfpack", GIT_COMMITTER_EMAIL: "wolfpack@localhost" };
    await runTool(gitArgs(base, "add", "-A", "-f", `--pathspec-from-file=${paths}`, "--pathspec-file-nul"), failure, undefined, identity);
    rmSync(paths);
    await runTool(gitArgs(base, "commit", "-q", "--allow-empty", "--no-verify", "-m", message), failure, undefined, identity);
  }

  /** Reviews in other tabs may still name a recent result; older ones only take space. */
  private async forgetOldResults(results: string): Promise<void> {
    const age = (name: string) => lstatSync(join(results, name)).mtimeMs;
    for (const name of readdirSync(results).filter(name => !existsSync(join(results, name, HANDED_OUT))).sort((a, b) => age(b) - age(a)).slice(KEPT_RESULTS)) await rm(join(results, name), { recursive: true, force: true });
  }

  private start(path: string, length: number): Buffer {
    if (!lstatSync(path).isFile()) throw new IsolatedCopyError("The copy produced an invalid result.");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const bytes = Buffer.alloc(length); return bytes.subarray(0, readSync(fd, bytes, 0, length, 0)); } finally { closeSync(fd); }
  }

  private regularFile(path: string, limit = COPY_LIMITS.fileBytes): Buffer {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > limit) throw new IsolatedCopyError("The copy produced an invalid result.");
    return readFileSync(path);
  }
}
