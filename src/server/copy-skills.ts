import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { readValidatedJsonFile, writePrivateJsonFile } from "../persistence.js";
import { isCopyWork } from "./copy-location.js";
import { IsolatedCopyError } from "./copy-package.js";
import { resolveWolfpackDir } from "../wolfpack-dir.js";

/** A skill on this machine that Pi can be given a read-only copy of. */
export interface Skill { readonly name: string; readonly description: string; readonly path: string; /** On the operator's list, so chosen unless the owner says otherwise. */ readonly usual: boolean }

const MAX_SKILLS = 200;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isList = (value: unknown): value is { skills: string[] } => {
  const { skills } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return Array.isArray(skills) && skills.length <= MAX_SKILLS && skills.every(path => typeof path === "string" && isAbsolute(path));
};
/** Beside the copy's `work` folder, where its agent cannot reach. */
const choiceFile = (workDir: string) => join(dirname(workDir), "skills.json");

/** The first lines of SKILL.md name and describe it. */
function describe(folder: string): string | undefined {
  try {
    if (!statSync(join(folder, "SKILL.md")).isFile()) return undefined;
    const head = readFileSync(join(folder, "SKILL.md"), "utf8").slice(0, 8192);
    const text = /^---\n[\s\S]*?^description:[ \t]*(.*(?:\n[ \t]+.*)*)/m.exec(head)?.[1] ?? "";
    return text.replace(/^[>|][+-]?\s*/, "").replace(/\s+/g, " ").replace(/^(["'])(.*)\1$/, "$2").trim().slice(0, 300);
  } catch { return undefined; }
}

function usualSkills(): string[] {
  try { return (readValidatedJsonFile(join(resolveWolfpackDir(), "restricted-pi-skills.json"), "skill list", isList)?.skills ?? []).filter(path => existsSync(path)).map(path => realpathSync(path)); } catch { return []; }
}

/** Skills Pi itself uses on this machine, plus the operator's list. One per name; the list wins. */
export function availableSkills(folder = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"), "skills")): Skill[] {
  const usual = usualSkills();
  const installed = existsSync(folder) ? readdirSync(folder).flatMap(name => { try { return [realpathSync(join(folder, name))]; } catch { return []; } }) : [];
  const skills = new Map<string, Skill>();
  for (const path of [...usual, ...installed]) {
    const name = basename(path);
    if (skills.has(name) || !NAME.test(name)) continue;
    const description = describe(path);
    if (description !== undefined) skills.set(name, { name, description, path, usual: usual.includes(path) });
  }
  return [...skills.values()].sort((a, b) => Number(b.usual) - Number(a.usual) || a.name.localeCompare(b.name)).slice(0, MAX_SKILLS);
}

/** Remembers which skills this copy's sessions get. Names only come from `available`, so a page cannot name a folder. */
export function chooseSkills(workDir: string, names: readonly string[], available = availableSkills()): void {
  const paths = [...new Set(names)].map(name => {
    const skill = available.find(candidate => candidate.name === name);
    if (!skill) throw new IsolatedCopyError(`The skill ${name.slice(0, 64)} is not on this machine.`);
    return skill.path;
  });
  writePrivateJsonFile(choiceFile(workDir), { skills: paths });
}

/** Names chosen for this copy; undefined when the owner never chose, so the usual ones apply. */
export function chosenSkills(workDir: string): string[] | undefined {
  try { return readValidatedJsonFile(choiceFile(workDir), "copy skills", isList)?.skills.map(path => basename(path)); } catch { return undefined; }
}

/** The list a launch in `projectDir` uses: the copy's own choice, or else the operator's. */
export const skillListFile = (projectDir: string): string =>
  isCopyWork(projectDir) && existsSync(choiceFile(projectDir)) ? choiceFile(projectDir) : join(resolveWolfpackDir(), "restricted-pi-skills.json");
