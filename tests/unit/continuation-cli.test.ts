import { expect, test } from "bun:test";
import { parseContinuationCommand } from "../../src/cli/continuation.js";
const owner = Bun.randomUUIDv7(), opId = Bun.randomUUIDv7();
test("show --owner uses session identity and requires it", () => {
  expect(parseContinuationCommand(["show", "--owner", "--json"], owner)).toMatchObject({ path: `/api/continuations/v1/list?owner=${owner}`, method: "GET", json: true });
  expect(() => parseContinuationCommand(["show", "--owner"], undefined)).toThrow();
});
test("report sends result path, identity and a reusable operation UUID", () => {
  const parsed = parseContinuationCommand(["report", "record", "--item", "review", "--status", "completed", "--result-ref", "/project/review.json", "--op-id", opId], owner);
  expect(parsed.body).toEqual({ id: "record", itemId: "review", status: "completed", resultRef: "/project/review.json", callerSession: owner, opId });
});
test("human creation and JSON add support the full declared graph without identity overrides", () => {
  const parsed = parseContinuationCommand(["create", "--owner-session", owner, "--goal", "goal", "--op-id", opId], undefined);
  expect(parsed.body).toMatchObject({ ownerSessionId: owner, goal: "goal", opId });
  expect(parsed.body).not.toHaveProperty("callerSession");
  expect(() => parseContinuationCommand(["add", "record", "--data", '{"callerSession":null}'], owner)).toThrow();
  expect(() => parseContinuationCommand(["report", "record", "--unknown", "value"], owner)).toThrow();
  expect(() => parseContinuationCommand(["show", "--machine", "peer"], owner)).toThrow();
});
