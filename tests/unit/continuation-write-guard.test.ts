import { expect, test } from "bun:test";
import { MockBackend } from "../../src/server/mock-backend.js";
test("backend contract awaits a continuation's durable authorization guard", async () => {
  const backend = new MockBackend();
  const identity = await backend.createSession("guard-owner", "/tmp", undefined, () => ({ agentCmd: "sh" }));
  const result = await backend.sendAndObserveSubmission(identity.wolfpackSessionId, { text: "must not write", noEnter: false, observeMs: 0, ensureSubmitted: true, writeGuard: async () => false });
  expect(result.writeRefused).toBe(true);
  expect(result.delivery).toBe("not_delivered");
});
