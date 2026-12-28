import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, lstatSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isInsideCopies } from "../server/copy-location.js";

export const MAX_CONTINUATION_ARTIFACT_BYTES = 16 * 1024 * 1024;

function contained(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== "" && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function canonicalContinuationArtifactPath(path: string): string {
  if (!isAbsolute(path)) throw new Error("continuation artifact must be an absolute path");
  return resolve(realpathSync(dirname(path)), relative(dirname(path), path));
}
/** An agent in the sandbox wrote everything there. The file may not exist yet, so a path is also taken literally. */
export function referencesIsolatedCopy(path: string): boolean {
  if (isInsideCopies(path)) return true;
  try { return isInsideCopies(canonicalContinuationArtifactPath(path)); } catch { return false; }
}
export function digestContinuationArtifact(path: string, projectDirectories: readonly string[]): string {
  return inspectContinuationArtifact(path, projectDirectories).digest;
}
/** Return the opened file reference with its byte digest; never follow a final symlink. */
export function inspectContinuationArtifact(path: string, projectDirectories: readonly string[]): { digest: string; resultRef: string } {
  return inspect(path, projectDirectories);
}

export const MAX_REPORT_BYTES = 256 * 1024;

/** Keep the exact bytes hashed on the open descriptor. Never reopen a verified path. */
export function readContinuationReport(path: string, roots: readonly string[], digest: string): Buffer {
  const chunks: Buffer[] = [];
  const inspected = inspect(path, roots, chunks);
  if (inspected.digest !== digest || inspected.resultRef !== path) throw new Error("report changed");
  const bytes = Buffer.concat(chunks);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (/[^\t\n\r\P{Cc}]/u.test(text)) throw new Error("binary report");
  return bytes;
}

function inspect(path: string, projectDirectories: readonly string[], chunks?: Buffer[]) {
  const limit = chunks ? MAX_REPORT_BYTES : MAX_CONTINUATION_ARTIFACT_BYTES;
  const canonicalPath = canonicalContinuationArtifactPath(path);
  // The projects folder itself can be an authorized project, and copies live below it.
  if (isInsideCopies(canonicalPath)) throw new Error("continuation artifact must not be inside an isolated copy");
  if (!projectDirectories.some(project => contained(realpathSync(project), canonicalPath))) {
    throw new Error("continuation artifact must be inside an authorized project");
  }
  const fd = openSync(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > limit) {
      throw new Error("continuation artifact must be a regular file of at most 16 MiB");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      total += count;
      if (total > limit) throw new Error("continuation artifact exceeds size limit");
      chunks?.push(Buffer.from(buffer.subarray(0, count)));
      hash.update(buffer.subarray(0, count));
    }
    const after = fstatSync(fd);
    if (chunks) {
      const current = lstatSync(canonicalPath);
      if (canonicalContinuationArtifactPath(path) !== canonicalPath || current.dev !== before.dev || current.ino !== before.ino) {
        throw new Error("report replaced");
      }
    }
    if (total !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("continuation artifact changed while being read");
    }
    return { digest: hash.digest("hex"), resultRef: canonicalPath };
  } finally {
    closeSync(fd);
  }
}
