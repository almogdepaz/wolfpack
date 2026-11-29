import { expect, test } from "bun:test";
import { compactPlanPrompt } from "../../src/session-plan-contract";

test("plan startup preserves approval boundaries and points owners at continuation state", () => {
  const prompt = compactPlanPrompt(".plans/approved.md");
  expect(prompt).toContain("wolfpack continuation show --owner --json");
  expect(prompt).toContain("approved multi-step work");
  expect(prompt).toContain("does not grant approval");
  expect(prompt).toContain("unless the plan restricts writes");
});
