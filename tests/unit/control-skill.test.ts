import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlSkillPath, inspectControlSkill, installControlSkill } from "../../src/cli/control-skill.ts";

const roots: string[] = [];
function freshAgent(): string {
  const agent = mkdtempSync(join(tmpdir(), "wolfpack-skill-test-"));
  roots.push(agent);
  return agent;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const original = readFileSync("tests/fixtures/control-skill-v1.6.12.txt");

test("never follows a linked skill root, bundle or file when installing or upgrading", () => {
  const agent = freshAgent();
  const external = freshAgent();
  const root = join(agent, "skills");
  const dest = controlSkillPath(agent);
  const file = join(external, "SKILL.md");
  writeFileSync(file, original);
  for (const link of [root, dest, join(dest, "SKILL.md")]) {
    symlinkSync(link === join(dest, "SKILL.md") ? file : external, link);
    expect(inspectControlSkill(agent)).toBe("linked");
    for (const state of ["missing", "outdated"] as const) {
      expect(installControlSkill(agent, state).status).toBe("skill_exists");
    }
    rmSync(link);
    mkdirSync(link);
  }
  expect(readdirSync(external)).toEqual(["SKILL.md"]);
  expect(readFileSync(file)).toEqual(original);
});

test("a customization made after the offer invalidates upgrade consent", () => {
  const agent = freshAgent();
  const dest = controlSkillPath(agent);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "SKILL.md"), original);
  expect(inspectControlSkill(agent)).toBe("outdated");
  const local = join(dest, "references.md");
  writeFileSync(local, "local reference");
  expect(installControlSkill(agent, "outdated").status).toBe("skill_exists");
  expect(readFileSync(local, "utf8")).toBe("local reference");
  expect(readFileSync(join(dest, "SKILL.md"))).toEqual(original);
});

// Inject only the filesystem fault in a subprocess; Bun module mocks are global.
test.each(["publish", "competing writer", "cleanup"])("skill installation handles a failed %s", (fault) => {
  const agent = freshAgent();
  const dest = controlSkillPath(agent);
  if (fault !== "cleanup") {
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), original);
  }
  const result = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    const { renameSync, rmdirSync } = fs;
    const { AGENT, DEST, FAULT } = process.env;
    mock.module("node:fs", () => ({
      ...fs,
      renameSync(from, to) {
        if (from.endsWith("/wolfpack-tailnet-control") && to === DEST) {
          if (FAULT === "competing writer") {
            fs.mkdirSync(DEST);
            fs.writeFileSync(DEST + "/local", "other");
          }
          if (FAULT !== "cleanup") throw new Error("publish failed");
        }
        renameSync(from, to);
      },
      rmdirSync(path) {
        if (FAULT === "cleanup") throw new Error("cleanup failed");
        rmdirSync(path);
      },
    }));
    const { installControlSkill } = await import("./src/cli/control-skill.ts");
    console.log(JSON.stringify(installControlSkill(AGENT, FAULT === "cleanup" ? "missing" : "outdated")));
  `], { env: { ...process.env, WOLFPACK_LOG_LEVEL: "warn", AGENT: agent, DEST: dest, FAULT: fault } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const records = result.stdout.toString().trim().split("\n").map(line => JSON.parse(line));
  const outcome = records.pop();
  if (fault === "cleanup") {
    expect(outcome.status).toBe("installed");
    expect(inspectControlSkill(agent)).toBe("current");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ component: "setup", level: "warn" });
    expect(records[0].path).toContain(".wolfpack-skill-");
  } else if (fault === "publish") {
    expect(outcome.status).toBe("skill_write_failed");
    expect(readFileSync(join(dest, "SKILL.md"))).toEqual(original);
    expect(readdirSync(agent)).toEqual(["skills"]);
  } else {
    expect(outcome.status).toBe("skill_write_failed");
    expect(readFileSync(join(dest, "local"), "utf8")).toBe("other");
    expect(existsSync(join(dest, "SKILL.md"))).toBe(false);
    expect(readFileSync(join(outcome.recoveryPath, "previous/SKILL.md"))).toEqual(original);
  }
});
