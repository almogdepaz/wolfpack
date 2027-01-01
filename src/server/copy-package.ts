import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";

/** Curated messages; safe to show the owner. */
export class IsolatedCopyError extends Error {}

export const COPY_LIMITS = { files: 5_000, fileBytes: 16 * 1024 * 1024, totalBytes: 128 * 1024 * 1024, historyBytes: 1024 ** 3, /** Unsupported files listed by name. */ named: 100 };
export const MAX_HEADER_BYTES = 8 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
export const COPY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface FileChange {
  readonly path: string;
  /** SHA-256 and mode as sent to the copy; null when the file is new. */
  readonly before: string | null;
  readonly beforeMode: number | null;
  /** Absent when the file is deleted. */
  readonly after?: string;
  readonly mode?: number;
  readonly size?: number;
  /** The diff cannot show this file's content. For display; not part of the digest. */
  readonly hidden?: true;
}

/** An uncommitted change sent along with the commit; without `hash` the file was deleted. */
export interface LocalFile { readonly path: string; readonly hash?: string; readonly mode?: number; readonly size?: number }

/** For display, and for the page to know which machine to ask for Apply. Never used as a path. */
export interface CopyLabel { readonly project: string; readonly from?: string }

/** Origin to copy host: the current commit's history (`history` bytes of Git bundle), then each file's content. */
export interface SnapshotHeader extends CopyLabel { readonly kind: "snapshot"; readonly id: string; readonly commit: string; readonly history: number; readonly files: readonly LocalFile[] }

export const START = "start";
export const isRevision = (value: unknown): value is string => value === START || isHash(value);

/** Copy host to origin: one immutable result, then each changed file's content. */
export interface ResultHeader {
  readonly kind: "result";
  readonly snapshot: string;
  /** What `before` refers to: the digest of the last applied result, or `start` for the files that were sent. */
  readonly base: string;
  readonly changes: readonly FileChange[];
  /** Changed links, special or oversized files: shown, and they block Apply. Never dropped silently. */
  readonly unsupported: readonly string[];
}

export const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const isMode = (value: unknown) => value === 0o644 || value === 0o755;
const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isHash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);
const record = (value: unknown) => (value && typeof value === "object" ? value : {}) as Record<string, unknown>;

/** Names from another machine: a path must stay inside the project and out of Git metadata. */
export function safeRelativePath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && Buffer.byteLength(path) <= 4096 && path.isWellFormed()
    && !path.includes("\0") && !path.includes("\\")
    // Git's own rule, also covering names that macOS and Windows treat as .git.
    && path.split("/").every(part => part !== "" && part !== "." && part !== ".." && !/^(\.git|git~1)[\s.:]*$/i.test(part.replace(/\p{Cf}/gu, "")));
}

export function isFileChange(value: unknown): value is FileChange {
  const { path, before, beforeMode, after, mode, size, hidden } = record(value);
  const existed = isHash(before) && isMode(beforeMode);
  const created = before === null && beforeMode === null;
  const deleted = after === undefined && mode === undefined && size === undefined;
  return safeRelativePath(path) && (hidden === undefined || hidden === true) && (existed || created) && ((isHash(after) && isMode(mode) && isSize(size)) || (deleted && existed));
}

function isLocalFile(value: unknown): value is LocalFile {
  const { path, hash, mode, size } = record(value);
  return safeRelativePath(path) && ((isHash(hash) && isMode(mode) && isSize(size)) || (hash === undefined && mode === undefined && size === undefined));
}

/** macOS treats names that differ only in case or accent encoding as one file. */
const distinct = (files: readonly { path: string }[]) => new Set(files.map(file => file.path)).size === files.length;
export const collide = (paths: readonly string[]) => new Set(paths.map(path => path.normalize("NFC").toLowerCase())).size !== paths.length;

/** Lowercase Tailscale machine name, the first label of its address. */
export const MACHINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function isCopyLabel(value: unknown): value is CopyLabel {
  const { project, from } = record(value);
  return typeof project === "string" && project.length > 0 && project.length <= 255 && !/[\p{Cc}\p{Cf}/]/u.test(project)
    && (from === undefined || (typeof from === "string" && MACHINE_NAME.test(from)));
}

export function isSnapshotHeader(value: unknown): value is SnapshotHeader {
  const { kind, id, commit, history, files } = record(value);
  return kind === "snapshot" && isCopyLabel(value) && typeof id === "string" && COPY_ID.test(id) && typeof commit === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)
    && isSize(history) && history <= COPY_LIMITS.historyBytes && Array.isArray(files) && files.length <= COPY_LIMITS.files && files.every(isLocalFile) && distinct(files);
}

export function isResultHeader(value: unknown): value is ResultHeader {
  const { kind, snapshot, base, changes, unsupported } = record(value);
  return kind === "result" && isRevision(base) && typeof snapshot === "string" && COPY_ID.test(snapshot)
    && Array.isArray(changes) && changes.length <= COPY_LIMITS.files && changes.every(isFileChange) && distinct(changes)
    && Array.isArray(unsupported) && unsupported.every(path => typeof path === "string");
}

/** Covers the copy's origin and every path, mode and content. The owner's approval names it. */
export const resultDigest = ({ snapshot, base, changes, unsupported }: ResultHeader) =>
  sha256(JSON.stringify([snapshot, base, changes.map(c => [c.path, c.before, c.beforeMode, c.after ?? null, c.mode ?? null]), unsupported]));

/** One JSON line, then the parts back to back. A part is bytes or a whole file. */
export function writePackage(file: string, header: SnapshotHeader | ResultHeader, parts: readonly (Uint8Array | { file: string })[]): void {
  const out = openSync(file, "wx", 0o600);
  try {
    const write = (bytes: Uint8Array) => { for (let at = 0; at < bytes.length;) at += writeSync(out, bytes, at); };
    write(Buffer.from(`${JSON.stringify(header)}\n`));
    for (const part of parts) {
      if (part instanceof Uint8Array) { write(part); continue; }
      const from = openSync(part.file, "r");
      try { for (let chunk = Buffer.alloc(CHUNK), n; (n = readSync(from, chunk, 0, CHUNK, null)) > 0;) write(chunk.subarray(0, n)); } finally { closeSync(from); }
    }
  } finally { closeSync(out); }
}

/** Reads a package written by `writePackage`, refusing any whose length does not match its header. */
export function openPackage<T extends SnapshotHeader | ResultHeader>(file: string, valid: (value: unknown) => value is T) {
  const damaged = () => new IsolatedCopyError("The transferred files are damaged or incomplete. Try again.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = fstatSync(fd);
    const read = (at: number, length: number): Buffer => {
      const bytes = Buffer.alloc(length);
      for (let done = 0; done < length;) {
        const n = readSync(fd, bytes, done, length - done, at + done);
        if (!n) throw damaged();
        done += n;
      }
      return bytes;
    };
    const head = read(0, Math.min(size, MAX_HEADER_BYTES));
    const end = head.indexOf(10);
    let header: unknown;
    try { header = JSON.parse(head.subarray(0, Math.max(end, 0)).toString("utf8")); } catch { throw damaged(); }
    if (!valid(header)) throw damaged();
    const known: SnapshotHeader | ResultHeader = header;
    const history = known.kind === "snapshot" ? known.history : 0;
    const contents = known.kind === "snapshot" ? known.files.map(f => ({ hash: f.hash, size: f.size ?? 0 })) : known.changes.map(c => ({ hash: c.after, size: c.size ?? 0 }));
    const total = contents.reduce((sum, c) => sum + c.size, 0);
    if (contents.some(c => c.size > COPY_LIMITS.fileBytes) || total > COPY_LIMITS.totalBytes || end + 1 + history + total !== size) throw damaged();
    let at = end + 1 + history;
    const offsets = contents.map(c => (at += c.size) - c.size);
    return {
      header,
      /** Content of one entry, checked against its hash; undefined for a deletion. */
      content(index: number): Buffer | undefined {
        const { hash, size: length } = contents[index]!;
        if (hash === undefined) return undefined;
        const bytes = read(offsets[index]!, length);
        if (sha256(bytes) !== hash) throw damaged();
        return bytes;
      },
      extractHistory(to: string): void {
        const out = openSync(to, "wx", 0o600);
        try { for (let done = 0; done < history;) done += writeSync(out, read(end + 1 + done, Math.min(CHUNK, history - done))); } finally { closeSync(out); }
      },
      close: () => closeSync(fd),
    };
  } catch (error) { closeSync(fd); throw error; }
}

/** Refuses a path below a link or file: it could lead outside `root`. Missing folders are fine. */
export function requireRealParents(root: string, path: string): void {
  let current = root;
  for (const part of path.split("/").slice(0, -1)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw new IsolatedCopyError(`${path} is below something that is not a folder in the project`);
  }
}

/** Fixed argv, no shell, no user or system Git configuration. Git never fetches: that would run commands from the repository's config. */
export async function runTool(argv: string[], failure: string, timeout = 5 * 60_000, env: Record<string, string> = {}): Promise<string> {
  const proc = Bun.spawn(argv, {
    cwd: "/", stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", ...env },
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code === 0) return stdout;
  throw new IsolatedCopyError(failure, { cause: stderr.slice(0, 500) });
}

export const gitArgs = (cwd: string, ...args: string[]) =>
  ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "commit.gpgSign=false", "-C", cwd, ...args];
