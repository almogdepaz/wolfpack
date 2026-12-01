import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_CONTINUATION_ARTIFACT_BYTES = 16 * 1024 * 1024;

function contained(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== "" && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function canonicalContinuationArtifactPath(path: string): string {
  if (!isAbsolute(path)) throw new Error("continuation artifact must be an absolute path");
  return resolve(realpathSync(dirname(path)), relative(dirname(path), path));
}
export function digestContinuationArtifact(path: string, projectDirectories: readonly string[]): string {
  return inspectContinuationArtifact(path, projectDirectories).digest;
}
/** Return the opened file reference with its byte digest; never follow a final symlink. */
export function inspectContinuationArtifact(path: string, projectDirectories: readonly string[]): { digest: string; resultRef: string } {
  const canonicalPath = canonicalContinuationArtifactPath(path);
  if (!projectDirectories.some(project => contained(realpathSync(project), canonicalPath))) {
    throw new Error("continuation artifact must be inside an authorized project");
  }
  const fd = openSync(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > MAX_CONTINUATION_ARTIFACT_BYTES) {
      throw new Error("continuation artifact must be a regular file of at most 16 MiB");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      total += count;
      if (total > MAX_CONTINUATION_ARTIFACT_BYTES) throw new Error("continuation artifact exceeds 16 MiB");
      hash.update(buffer.subarray(0, count));
    }
    const after = fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("continuation artifact changed while being read");
    }
    return { digest: hash.digest("hex"), resultRef: canonicalPath };
  } finally {
    closeSync(fd);
  }
}
