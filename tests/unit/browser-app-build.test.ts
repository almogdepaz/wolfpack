import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as appBuilder from "../../scripts/bundle-app.ts";
import { planNotes } from "../plan-notes.ts";

test("the Plan module keeps its public exports under the lazy bundle budget", async () => {
  const code = await appBuilder.buildPlanBundle();
  const plan = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  expect(plan.showPlan).toBeFunction();
  expect(plan.planView).toBeFunction();
  expect(planNotes().get("do-acknowledge")).toBe("Continue in terminal");
  expect(code).toBe(readFileSync(join(import.meta.dirname, "../../public/plan.bundle.js"), "utf8"));
});

const output = join(import.meta.dirname, "../../public/app.bundle.js");

test("canonical app builder supplies owned browser fixtures without writing public files", async () => {
  const before = readFileSync(output, "utf8");
  const modifiedBefore = statSync(output, { bigint: true }).mtimeNs;
  const build: unknown = Reflect.get(appBuilder, "buildAppBundle");
  expect(build).toBeTypeOf("function");
  if (typeof build !== "function") throw new Error("canonical app builder is not exported");
  expect(await build()).toBe(before);
  expect(readFileSync(output, "utf8")).toBe(before);
  expect(statSync(output, { bigint: true }).mtimeNs).toBe(modifiedBefore);
}, 15000);
