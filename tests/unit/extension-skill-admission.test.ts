import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionRuntime } from "../../src/extensions/runtime.ts";
import { deployBundledPiSkills } from "../../src/extensions/pi-skill-deployment.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(skill: "missing" | "invalid" | "valid") {
  const root = mkdtempSync(join(tmpdir(), "wolfpack-skill-admission-")); roots.push(root);
  const source = join(root, "package"); mkdirSync(join(source, "dist"), { recursive: true });
  writeFileSync(join(source, "dist", "ui.js"), "export default null;\n");
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "skill-admission", version: "1.0.0", wolfpack: { manifestVersion: 1, apiVersion: 1, id: "skill-admission", ui: "dist/ui.js", documents: [], skills: ["skills/admission-skill"] } }));
  if (skill !== "missing") {
    const directory = join(source, "skills", "admission-skill");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "SKILL.md"), skill === "invalid" ? "invalid frontmatter\n" : "---\nname: admission-skill\ndescription: fixture\n---\noriginal\n");
  }
  return { source, runtime: new ExtensionRuntime({ root: join(root, "runtime"), installationId: "11111111-1111-4111-8111-111111111111" }), skillsRoot: join(root, "skills-root") };
}

test.each(["original", "edited"])("explicit removal checks an %s skill omitted by an update", async state => {
  const edited = state === "edited";
  const { source, runtime, skillsRoot } = fixture("valid");
  const name = "admission-skill";
  const install = { source, trustBrowserCode: true, skillsRoot } as const;
  expect((await runtime.install(install)).skills).toEqual([{ name, status: "installed" }]);
  const deployed = join(skillsRoot, name, "SKILL.md");
  if (edited) writeFileSync(deployed, "user edits");
  const path = join(source, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.version = "2.0.0";
  manifest.wolfpack.skills = [];
  writeFileSync(path, JSON.stringify(manifest));
  rmSync(join(source, "skills"), { recursive: true });
  await runtime.install(install);
  expect(existsSync(deployed)).toBe(true);
  expect(runtime.remove("skill-admission", skillsRoot)).toMatchObject([{ name, status: edited ? "modified" : "removed" }]);
  if (edited) expect(readFileSync(deployed, "utf8")).toBe("user edits");
  else expect(existsSync(deployed)).toBe(false);
});

test("explicit cleanup visits a current skill once and leaves other extensions' skills alone", async () => {
  const { source, runtime, skillsRoot } = fixture("valid");
  await runtime.install({ source, trustBrowserCode: true, skillsRoot });
  const content = "---\nname: other-skill\ndescription: other\n---\nunchanged\n";
  expect(deployBundledPiSkills({
    skillsRoot, extensionId: "other", skills: [{ name: "other-skill", files: [{ path: "SKILL.md", content }] }],
  })).toEqual([{ name: "other-skill", status: "installed" }]);
  expect(runtime.remove("skill-admission", skillsRoot)).toEqual([{ name: "admission-skill", status: "removed" }]);
  expect(readFileSync(join(skillsRoot, "other-skill", "SKILL.md"), "utf8")).toBe(content);
});

test("explicit cleanup still reports a current skill colliding with an unowned tree", async () => {
  const { source, runtime, skillsRoot } = fixture("valid");
  const name = "admission-skill";
  await runtime.install({ source, trustBrowserCode: true });
  mkdirSync(join(skillsRoot, name), { recursive: true });
  const file = join(skillsRoot, name, "SKILL.md");
  writeFileSync(file, "unowned");
  expect(runtime.remove("skill-admission", skillsRoot)).toEqual([{ name, status: "collision" }]);
  expect(readFileSync(file, "utf8")).toBe("unowned");
});

test("missing declared skills reject admission before an extension becomes active", async () => {
  const value = fixture("missing");
  await expect(value.runtime.install({ source: value.source, trustBrowserCode: true })).rejects.toThrow();
  expect(value.runtime.catalog().installations).toEqual([]);
});
test("invalid declared skills reject explicit deployment before registry or discovery effects", async () => {
  const value = fixture("invalid");
  await expect(value.runtime.install({ source: value.source, trustBrowserCode: true, skillsRoot: value.skillsRoot })).rejects.toThrow();
  expect(value.runtime.catalog().installations).toEqual([]);
  expect(existsSync(value.skillsRoot)).toBe(false);
});
