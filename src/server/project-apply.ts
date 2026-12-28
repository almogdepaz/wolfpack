import { chmodSync, closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger, errMsg } from "../log.js";
import { readValidatedJsonFile, writePrivateJsonFile } from "../persistence.js";
import { COPY_ID, isFileChange, IsolatedCopyError, requireRealParents, sha256, type FileChange } from "./copy-package.js";

const log = createLogger("server");

interface ApplyRecord {
  /**
   * `applying`: undo what `pending` lists. `applied`: final; `pending` still has leftovers beside the
   * project's files. `undone`: final. Rewriting this one file from the first to the second is the commit.
   */
  readonly state: "applying" | "applied" | "undone";
  /** Names this Apply's own files beside the project's. */
  readonly tag: string;
  readonly digest: string;
  readonly changes: readonly FileChange[];
  /** Folders this Apply creates, parents first. */
  readonly folders: readonly string[];
  /** Every new file is beside its target, so one that is missing later was moved away with its folder. */
  readonly staged: boolean;
  /** Indexes of changes not at rest yet. */
  readonly pending: readonly number[];
  /** What undoing it left for the owner to look at. */
  readonly checks?: readonly Check[];
}

/** A file the owner should look at. Only `unreachable` ones are tried again. */
export interface Check { readonly path: string; readonly why: "yours" | "missing" | "unreachable" }

export interface ApplySteps { readonly rename: typeof renameSync; readonly link: typeof linkSync; readonly unlink: typeof unlinkSync }
const STEPS: ApplySteps = { rename: renameSync, link: linkSync, unlink: unlinkSync };

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
/** Undefined when nothing has this name, also because a parent is not a folder. */
const find = (path: string) => {
  try { return lstatSync(path, { bigint: true }); } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(code(error) ?? "")) return undefined;
    throw error;
  }
};
const sameFile = (a: string, b: string) => {
  const [x, y] = [find(a), find(b)];
  return !!x && !!y && x.ino === y.ino && x.dev === y.dev;
};

/** A folder's identity that survives a restart and a remount: the inode. */
export const folderIdentity = (path: string) => { const stat = find(path); return stat?.isDirectory() ? String(stat.ino) : undefined; };

/** Whether `full` has exactly this content and executable flag; null means it does not exist. */
function holds(full: string, hash: string | null, mode: number | null): boolean {
  const stat = find(full);
  if (!stat || hash === null) return !stat && hash === null;
  return stat.isFile() && ((stat.mode & 0o100n) !== 0n) === (mode === 0o755) && sha256(readFileSync(full)) === hash;
}

function writeNew(path: string, content: Uint8Array): void {
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
}

const isCheck = (value: unknown): value is Check => {
  const { path, why } = (value ?? {}) as Record<string, unknown>;
  return typeof path === "string" && (why === "yours" || why === "missing" || why === "unreachable");
};

function isRecord(value: unknown): value is ApplyRecord {
  const { state, tag, digest, changes, folders, staged, pending, checks } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return (state === "applying" || state === "applied" || state === "undone") && typeof tag === "string" && COPY_ID.test(tag) && typeof digest === "string"
    && Array.isArray(changes) && changes.every(isFileChange) && typeof staged === "boolean"
    && Array.isArray(folders) && folders.every(folder => typeof folder === "string")
    && (checks === undefined || (Array.isArray(checks) && checks.every(isCheck)))
    && Array.isArray(pending) && pending.every(index => Number.isSafeInteger(index) && index >= 0 && index < changes.length);
}

/**
 * Puts one result into a project: every file, or none. The owner may save, move or delete files at any
 * moment, so it never overwrites anything, and **no version of an owner's file is ever deleted unless
 * the same content is in `original/` or `later/` of this Apply's own folder**:
 *
 * 1. Copy every original to `original/`. Nothing in the project has changed yet.
 * 2. Write each new file beside its target (`.new`). A full disk fails here at the latest.
 * 3. Move the original aside (`.old`), then check it. A save made just before the move is caught there.
 * 4. Link `.new` to the target, which fails if anything has that name. A save made since the move wins.
 *
 * Undo makes one pass and is then final: whatever it cannot put back is reported, and the saved originals
 * remain. A target is Apply's own only while it is the same file (inode) as `.new`; equal content proves nothing.
 */
export class ProjectApply {
  private readonly recordFile: string;

  constructor(private readonly projectDir: string, private readonly root: string | undefined, private readonly directory: string, private readonly steps: ApplySteps = STEPS) {
    this.recordFile = join(directory, "apply.json");
  }

  get originals(): string { return join(this.directory, "original"); }

  record(): ApplyRecord | null { return readValidatedJsonFile(this.recordFile, "isolated apply", isRecord); }

  run(digest: string, changes: readonly FileChange[], contents: readonly (Buffer | undefined)[]): void {
    this.requireProject();
    this.saveOriginals(changes);
    const folders = [...new Set(changes.filter(change => change.after !== undefined).flatMap(({ path }) => {
      const parts = path.split("/").slice(0, -1);
      return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    }))].filter(folder => !existsSync(join(this.projectDir, folder))).sort();
    let record: ApplyRecord = { state: "applying", tag: crypto.randomUUID(), digest, changes, folders, staged: false, pending: changes.map((_, index) => index) };
    const save = (next: Partial<ApplyRecord>) => { record = { ...record, ...next }; writePrivateJsonFile(this.recordFile, record); };
    save({});
    try {
      changes.forEach((change, index) => {
        const content = contents[index];
        if (!content) return;
        requireRealParents(this.projectDir, change.path);
        const { staged } = this.at(record, index);
        // One level at a time: a project folder that disappeared must not be created again.
        for (const folder of folders) if (change.path.startsWith(`${folder}/`) && !existsSync(join(this.projectDir, folder))) mkdirSync(join(this.projectDir, folder));
        writeNew(staged, content);
      });
      save({ staged: true });
      changes.forEach((_, index) => this.swap(record, index));
      this.sync(record);
      save({ state: "applied" });
    } catch (error) {
      const reason = error instanceof IsolatedCopyError ? error.message : `writing to the project failed (${errMsg(error)})`;
      let checks: Check[];
      try { checks = this.settle(); } catch (failure) {
        log.error("could not undo an Apply", { projectDir: this.projectDir, error: errMsg(failure) });
        throw new IsolatedCopyError(`Apply stopped: ${reason}. It could not be undone yet: ${errMsg(failure)}. Your original files are saved in ${this.originals}.`);
      }
      throw new IsolatedCopyError(checks.length ? `Apply stopped: ${reason}. ${this.describe(checks)}` : `Nothing was applied: ${reason}.`);
    }
    // Final from here on: a leftover file is worth a log line and another try later, not a failed Apply.
    try {
      if (this.settle().length) return;
      // Git tracks no empty folders; remove those a deletion emptied. Only now: later they are the owner's.
      for (const { path, after } of changes) if (after === undefined) for (let dir = dirname(path); dir !== "." && this.removeEmpty(dir); dir = dirname(dir));
    } catch (error) { log.warn("could not remove leftovers of a finished Apply", { projectDir: this.projectDir, error: errMsg(error) }); }
  }

  /**
   * Brings an Apply to rest after success, failure or a crash. Undoes one that is not final, file by file,
   * so one problem never stops the others. Files it has dealt with are never looked at again.
   */
  settle(): Check[] {
    const record = this.record();
    if (!record?.pending.length) return [];
    this.requireProject();
    const checks: Check[] = [];
    const pending = record.pending.filter(index => {
      const { path } = record.changes[index]!;
      try {
        requireRealParents(this.projectDir, path);
        const why = record.state === "applied" ? this.tidy(record, index) : this.undo(record, index);
        if (why) checks.push({ path, why });
        return false;
      } catch (error) {
        log.warn("an Apply could not reach a file", { projectDir: this.projectDir, path, error: errMsg(error) });
        checks.push({ path, why: "unreachable" });
        return true;
      }
    });
    if (record.state !== "applied") for (const folder of [...record.folders].reverse()) this.removeEmpty(folder);
    this.sync(record);
    // Earlier findings stay, except files that were only out of reach: this pass has looked at them again.
    const known = [...(record.checks ?? []).filter(({ path, why }) => why !== "unreachable" && !checks.some(check => check.path === path)), ...checks];
    writePrivateJsonFile(this.recordFile, { ...record, pending, checks: record.state !== "applied" && known.length ? known : undefined, ...(record.state === "applying" && !pending.length && { state: "undone" as const }) } satisfies ApplyRecord);
    if (checks.length) log.warn("an Apply left files to check", { projectDir: this.projectDir, state: record.state, originals: this.originals, checks: checks.slice(0, 100) });
    return checks;
  }

  describe(checks: readonly Check[]): string {
    const say = { yours: "has your latest edit", missing: "is not where it was", unreachable: "could not be reached; Wolfpack tries again when it restarts" };
    return `Everything else was put back. Please check: ${checks.slice(0, 10).map(({ path, why }) => `${path} (${say[why]})`).join(", ")}${checks.length > 10 ? ` and ${checks.length - 10} more` : ""}. Your original files are saved in ${this.originals}.`;
  }

  private requireProject(): void {
    const now = folderIdentity(this.projectDir);
    if (!now || (this.root !== undefined && now !== this.root)) {
      throw new IsolatedCopyError(`The project folder ${this.projectDir} is missing or was replaced since the copy was made. Put it back, or start a new copy`);
    }
  }

  /** Also the check that every touched file is still as the copy knows it. */
  private saveOriginals(changes: readonly FileChange[]): void {
    const conflicts: string[] = [];
    for (const { path, before, beforeMode } of changes) {
      requireRealParents(this.projectDir, path);
      const full = join(this.projectDir, path);
      if (before === null || !holds(full, before, beforeMode)) {
        if (before !== null || find(full)) conflicts.push(path);
        continue;
      }
      const content = this.read(full);
      if (sha256(content) !== before) { conflicts.push(path); continue; }
      const saved = join(this.originals, path);
      mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
      writeNew(saved, content);
    }
    if (conflicts.length) throw new IsolatedCopyError(`These files changed in your project since the copy was made: ${conflicts.slice(0, 10).join(", ")}${conflicts.length > 10 ? ` and ${conflicts.length - 10} more` : ""}. Nothing was applied.`);
  }

  private read(path: string): Buffer {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return readFileSync(fd); } finally { closeSync(fd); }
  }

  private at({ tag, changes }: ApplyRecord, index: number) {
    const { path } = changes[index]!;
    const beside = (kind: string) => join(this.projectDir, dirname(path), `.wolfpack-${tag}-${index}.${kind}`);
    return { target: join(this.projectDir, path), staged: beside("new"), old: beside("old"), taken: beside("undo") };
  }

  private swap(record: ApplyRecord, index: number): void {
    const { path, before, beforeMode, after, mode } = record.changes[index]!;
    requireRealParents(this.projectDir, path);
    const { target, staged, old } = this.at(record, index);
    const changed = () => new IsolatedCopyError(`${path} changed just now`);
    let permissions = 0o666 & ~process.umask();
    if (before !== null) {
      try { this.steps.rename(target, old); } catch (error) { throw code(error) === "ENOENT" ? changed() : error; }
      if (!holds(old, before, beforeMode)) throw changed();
      permissions = lstatSync(old).mode & 0o777;
    }
    if (after === undefined) { if (find(target)) throw changed(); return; }
    // The owner's own permissions stay; only a changed executable flag is part of the result.
    if (mode !== (beforeMode ?? 0o644)) permissions = mode === 0o755 ? permissions | ((permissions & 0o444) >> 2) : permissions & ~0o111;
    chmodSync(staged, permissions);
    try { this.steps.link(staged, target); } catch (error) { throw code(error) === "EEXIST" ? changed() : error; }
  }

  /** After the commit. */
  private tidy(record: ApplyRecord, index: number): undefined {
    const { staged, old } = this.at(record, index);
    rmSync(staged, { force: true });
    if (find(old)) this.release(record, index, old);
    return undefined;
  }

  private undo(record: ApplyRecord, index: number): Check["why"] | undefined {
    const { before, beforeMode, after, mode } = record.changes[index]!;
    const { target, staged, old, taken } = this.at(record, index);
    const lost = record.staged && after !== undefined && !find(staged);
    let yours = false;
    // Move it aside before looking, for the same reason as in `swap`. `taken` exists here after a crash.
    if (after !== undefined && !find(taken) && sameFile(target, staged)) {
      // Gone in between: the owner deleted it, so there is nothing of ours left to remove.
      try { this.steps.rename(target, taken); } catch (error) { if (code(error) !== "ENOENT") throw error; }
    }
    if (find(taken)) {
      if (sameFile(taken, staged) && holds(taken, after ?? null, mode ?? null)) this.steps.unlink(taken);
      else {
        // The owner edited the new file. The edit stays in place.
        yours = true;
        if (!this.putBack(taken, target)) this.release(record, index, taken);
      }
    }
    // When the owner saved a newer version meanwhile, that stays and the one before it is kept in `later/`.
    if (find(old) && !this.putBack(old, target)) {
      this.release(record, index, old);
      // It may be an edit of what Apply had written, so the owner has to look at it.
      yours = true;
    }
    rmSync(staged, { force: true });
    // Nothing was there before, so what is there now came after Apply's own file, perhaps from it.
    if (yours || (before === null && after !== undefined && find(target))) return "yours";
    // Its folder was moved away, and took what Apply had put there along.
    if (lost && !(before !== null && holds(target, before, beforeMode))) return "missing";
    return before !== null && !find(target) ? "missing" : undefined;
  }

  /** Removes a version from beside the project's files, once its content is certainly saved. */
  private release(record: ApplyRecord, index: number, file: string): void {
    const { path, before, beforeMode } = record.changes[index]!;
    if (!holds(file, before, beforeMode)) {
      const stat = find(file);
      if (!stat?.isFile()) throw new IsolatedCopyError(`${path} was replaced by something that is not a file`);
      const saved = join(this.directory, "later", `${path}.${crypto.randomUUID().slice(0, 8)}`);
      mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
      writeNew(saved, this.read(file));
    }
    this.steps.unlink(file);
  }

  /** Moves a file back to its name unless something is there now. */
  private putBack(from: string, target: string): boolean {
    // A crash can come between the link and the unlink below.
    if (sameFile(from, target)) { this.steps.unlink(from); return true; }
    if (!find(from)!.isFile()) {
      // Folders and links cannot be linked back; they got here only by appearing during Apply.
      if (find(target)) return false;
      this.steps.rename(from, target);
      return true;
    }
    try { this.steps.link(from, target); } catch (error) { if (code(error) === "EEXIST") return false; throw error; }
    this.steps.unlink(from);
    return true;
  }

  private removeEmpty(folder: string): boolean {
    try { requireRealParents(this.projectDir, `${folder}/x`); rmdirSync(join(this.projectDir, folder)); return true; } catch { return false; }
  }

  /** Makes renames durable before the record changes. */
  private sync({ changes }: ApplyRecord): void {
    const folders = new Set([this.projectDir]);
    for (const { path } of changes) for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) folders.add(join(this.projectDir, dir));
    for (const folder of folders) {
      let fd: number | undefined;
      try { fd = openSync(folder, "r"); fsyncSync(fd); } catch (error) {
        // Gone, not ours to open, or a filesystem that cannot sync folders. Anything else is a real write failure.
        if (!["ENOENT", "ENOTDIR", "EACCES", "EINVAL", "ENOTSUP", "EISDIR"].includes(code(error) ?? "")) throw error;
      } finally { if (fd !== undefined) closeSync(fd); }
    }
  }
}
