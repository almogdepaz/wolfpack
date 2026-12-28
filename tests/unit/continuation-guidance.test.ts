import { expect, test } from "bun:test";
import { compactPlanPrompt } from "../../src/session-plan-contract";

test("continuation guidance explains integrated delegation and human decisions", async () => {
  const skill = await Bun.file("skills/wolfpack-tailnet-control/SKILL.md").text();
  expect(skill).toMatch(/^description: .*Plans/m);
  expect(skill).toContain("without the Tasks plugin");
  expect(skill).toContain("wolfpack autonomy");
  expect(skill).not.toContain("Start an `approach` per ready gate");
  expect(skill).toMatch(/delegated items.*future deadline/i);
  expect(skill).toContain('"backgrounds"');
  for (const text of ["agent_task_send.continuation", "withdraw", "background", "--state abandoned", "--question", "GitHub review", "do not add duplicate steps", "dashboard", "<verb> --help", "human caller may pre-approve"]) expect(skill).toContain(text);
});

test("wolfpack autonomy prints the same self-contained skill without a server or installed skills", async () => {
  const result = Bun.spawnSync([process.execPath, "src/cli/index.ts", "autonomy"], { stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  const skill = await Bun.file("skills/wolfpack-autonomy/SKILL.md").text();
  expect(result.stdout.toString().trim()).toBe(skill.trim());
  expect(skill).toContain("not a finished objective");
  expect(skill).toContain("wolfpack session current-context --json");
  expect(skill).toContain("verified: true");
  expect(skill).toContain("wolfpack continuation show --owner --json");
  expect(skill).toContain("--expect-revision");
  expect(skill).toContain("does not grant");
});

test("plan startup preserves approval boundaries and points owners at continuation state", () => {
  const prompt = compactPlanPrompt(".plans/approved.md");
  expect(prompt).toContain("wolfpack continuation show --owner --json");
  expect(prompt).toContain("approved multi-step work");
  expect(prompt).toContain("does not grant approval");
  expect(prompt).toContain("unless the plan restricts writes");
});
