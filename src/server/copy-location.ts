import { existsSync } from "node:fs";
import { join } from "node:path";

/** Beside the owner's projects, on the disk meant for them; hidden from the project list. */
const FOLDER = ".wolfpack-copies";
const WORK = new RegExp(`/${FOLDER.replace(".", "\\.")}/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/work$`);

/** Systems with a sandbox for copies: Bubblewrap on Linux, sandbox-exec on macOS. */
export const canHoldCopies = process.platform === "linux" || process.platform === "darwin";

export const copiesRoot = (devDir: string) => join(devDir, FOLDER);

/** Any path among the copies: an agent wrote it, so the host must not run Git or a normal session there. */
export const isInsideCopies = (path: string) => `${path}/`.includes(`/${FOLDER}/`);

/** Exactly the folder of a finished copy that its agent may write. */
export const isCopyWork = (path: string) => WORK.test(path) && existsSync(join(path, "../copy.json"));
