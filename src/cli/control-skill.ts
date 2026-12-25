import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, openSync,
  readSync, renameSync, rmSync, rmdirSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "../log.js";
import { WOLFPACK_PI_CONTROL_SKILL_FILES as files } from "./pi-skill.js";

const NAME = "wolfpack-tailnet-control";
const MAX_FILE_BYTES = 64 * 1024;

// Exact released bundles, not version strings or user-writable ownership markers.
// SHA-256 over SKILL.md, then (when shipped) NUL and references.md. Add the
// previous bundle here when changing either file; unknown copies stay manual.
const previousBundles = new Set([
  "58a8c9aa588d83b9c039ed822ae03efde08282241bca8a8c2ee35b907ccce87f", // 1.6.12–17
  "ba9b5025930f40ff3c246c83290550b1052589ed0bd557ea83a24bbc3eabe110", // 1.6.19–20
  "6483b2b22ea0f24b51406c1f78b1f1a050205fbbb3dd4b87e7369cd74243c6fd", // 1.6.21
  "875b18d0f36df01cbf0d6dd9872a44007a81491a7f05d008eb94c380139f4903", // 1.6.22
  "87a5945bff52507d21b19c39beddef3be18a8bf89331b5e323216c46298ff056", // 1.6.23–25
  "ad4ed75bdf920c6c19f63c5e380485c1f51c3883e641a5577824fb44243ad7e8", // 1.6.26–28
  "41be7b94b5ad40ca8d143cf5f348d345378d35fcbb79bf753740dba0a2ea02fd", // 1.6.29
  "60bbd68e14d4141d7fd67f2f33a6d7775676a7d53aa57c52e8f1a7b82cb88eca", // 1.7.0
  "1d74a3a6bd0bf072578f189da38cee57ebd2dc9d264cc3faefbb3d68f01e7978", // #497 before skill setup
]);

const current = createHash("sha256").update(files.map(file => file.content).join("\0")).digest("hex");
export type ControlSkillState = "missing" | "current" | "outdated" | "custom" | "linked" | "unreadable";

export function controlSkillPath(agentDirectory: string): string {
  return join(agentDirectory, "skills", NAME);
}

function inspectDirectory(directory: string): ControlSkillState {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return "missing";
  if (stat.isSymbolicLink()) return "linked";
  if (!stat.isDirectory()) return "custom";
  const entries = opendirSync(directory);
  const names: string[] = [];
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      if (names.length === files.length) return "custom";
      names.push(entry.name);
    }
  } finally {
    entries.closeSync();
  }
  if (!names.length || names.sort().some((name, i) => name !== files[i]?.filename)) return "custom";
  const hash = createHash("sha256");
  for (const [index, name] of names.entries()) {
    const path = join(directory, name);
    const entry = lstatSync(path);
    if (entry.isSymbolicLink() || entry.nlink !== 1) return "linked";
    if (!entry.isFile() || entry.size > MAX_FILE_BYTES) return "custom";
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== entry.dev || opened.ino !== entry.ino) return "unreadable";
      const data = Buffer.alloc(entry.size + 1);
      if (readSync(fd, data, 0, data.length, 0) !== entry.size) return "unreadable";
      const bytes = data.subarray(0, entry.size);
      if (bytes.includes(0)) return "custom";
      if (index) hash.update("\0");
      hash.update(bytes);
    } finally {
      closeSync(fd);
    }
  }
  const digest = hash.digest("hex");
  if (digest === current) return "current";
  return previousBundles.has(digest) ? "outdated" : "custom";
}

export function inspectControlSkill(agentDirectory: string): ControlSkillState {
  const path = controlSkillPath(agentDirectory);
  try {
    for (const parent of [agentDirectory, dirname(path)]) {
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) return "linked";
      if (stat && !stat.isDirectory()) return "unreadable";
    }
    return inspectDirectory(path);
  } catch {
    return "unreadable";
  }
}

export type ControlSkillFailure =
  | { status: "skill_exists"; skillPath: string }
  | { status: "skill_write_failed"; skillPath: string; recoveryPath?: string };

// Stage outside skill discovery. Never delete the directory moved from the
// public path, even if another writer changes it between inspection and rename.
export function installControlSkill(
  agentDirectory: string,
  expected: "missing" | "outdated",
): { status: "installed"; backup?: string } | ControlSkillFailure {
  const skillPath = controlSkillPath(agentDirectory);
  if (inspectControlSkill(agentDirectory) !== expected) return { status: "skill_exists", skillPath };

  let work: string | undefined;
  let backup: string | undefined;
  try {
    mkdirSync(dirname(skillPath), { recursive: true });
    work = mkdtempSync(join(agentDirectory, ".wolfpack-skill-"));
    const staged = join(work, NAME);
    mkdirSync(staged);
    for (const { filename, content } of files) {
      writeFileSync(join(staged, filename), content, { flag: "wx" });
    }
    if (inspectDirectory(staged) !== "current" || inspectControlSkill(agentDirectory) !== expected) {
      throw new Error("control skill changed during setup");
    }
    if (expected === "outdated") {
      const previous = join(work, "previous");
      renameSync(skillPath, previous);
      backup = previous;
      if (inspectDirectory(previous) !== "outdated") throw new Error("control skill changed during upgrade");
    }
    if (inspectControlSkill(agentDirectory) !== "missing") throw new Error("control skill destination occupied");
    renameSync(staged, skillPath);
  } catch {
    if (!work) return { status: "skill_write_failed", skillPath };
    try {
      if (backup) {
        if (inspectControlSkill(agentDirectory) !== "missing") {
          return { status: "skill_write_failed", skillPath, recoveryPath: work };
        }
        renameSync(backup, skillPath);
      }
      rmSync(join(work, NAME), { recursive: true, force: true });
      rmdirSync(work);
    } catch {
      return { status: "skill_write_failed", skillPath, recoveryPath: work };
    }
    return { status: "skill_write_failed", skillPath };
  }
  if (backup) return { status: "installed", backup };
  try {
    rmdirSync(work);
  } catch (error) {
    // The public rename succeeded. Do not turn a cleanup issue into a retry.
    createLogger("setup").warn("could not remove empty skill staging directory", { path: work, error: String(error) });
  }
  return { status: "installed" };
}
