import { expect, test } from "bun:test";
import { continuationNoteText, createChildEventDelivery, type ContinuationPointer, type ParentObservation } from "../../src/server/child-event-delivery.js";
const parent: ParentObservation = { sessionId: "owner", name: "owner", alive: true,
  runtimeState: { state: "idle", authority: "program", freshness: "fresh", stale: false } };
const pointer: ContinuationPointer = { recordId: "01900000-0000-7000-8000-000000000001", revision: 7, key: "outcome:review:1", reason: "outcome_ready", nodeId: "review" };

test("wake pointers stay bounded and tell a running owner how to retire obsolete work", () => {
  const note = continuationNoteText(Array.from({ length: 32 }, () => ({ ...pointer, nodeId: pointer.recordId, revision: Number.MAX_SAFE_INTEGER })));
  expect(note).toContain("+30 more");
  expect(note).toContain("automated, not user input");
  expect(note).toContain("Verify digests");
  expect(note).toContain("Reassess the objective");
  expect(note).toContain("add authorized follow-ups");
  expect(note).toContain("Withdraw obsolete pending steps");
  expect(note).toContain("Complete finished records");
  expect(note).toContain("Do not escalate to block");
  expect(note.length).toBeLessThan(512);
});

test("only an autonomous Plan wake reminds the owner to recover missing guidance", () => {
  expect(continuationNoteText([pointer])).not.toContain("wolfpack-autonomy");
  const note = continuationNoteText(Array.from({ length: 32 }, () => ({
    ...pointer, autonomous: true, nodeId: "x".repeat(64), revision: Number.MAX_SAFE_INTEGER,
  })));
  expect(note).toContain("wolfpack-autonomy");
  expect(note).toContain("wolfpack autonomy");
  expect(note).toContain("automated, not user input");
  expect(note.length).toBeLessThan(512);
});

test("direct flush synchronously owns admission before async provider preparation", async () => {
  let release!: () => void;
  let takes = 0, sends = 0, commits = 0;
  const service = createChildEventDelivery({
    hostEnvelope: async () => ({ kind: "unsupported" }),
    send: async () => { sends++; return { delivery: "delivered", outcome: "submitted", observedMs: 0 }; },
    typedNotesEnabled: () => true, lastViewerInputAt: () => undefined, childEventConsumed: () => false, now: () => 100_000,
    resolveParent: () => parent,
    continuation: { take: async () => { takes++; await new Promise<void>(resolve => { release = resolve; }); return [pointer]; }, commit: async () => { commits++; } },
  });
  const first = service.flush("owner");
  expect(await service.flush("owner")).toEqual({ kind: "busy" });
  expect(takes).toBe(1);
  release();
  expect(await first).toEqual({ kind: "sent" });
  expect(sends).toBe(1); expect(commits).toBe(1);
  expect(service.hasPending()).toBe(false);
  expect(await service.flush("owner")).toEqual({ kind: "rate_limited", untilMs: 115_000 });
  service.dispose();
});

test("direct flush refuses working or disabled parents without provider take", async () => {
  let takes = 0;
  const service = createChildEventDelivery({
    hostEnvelope: async () => ({ kind: "unsupported" }), send: async () => { throw new Error("must not send"); },
    typedNotesEnabled: () => false, lastViewerInputAt: () => undefined, childEventConsumed: () => false, now: Date.now, resolveParent: () => parent,
    continuation: { take: async () => { takes++; return [pointer]; }, commit: async () => {} },
  });
  expect((await service.flush("owner")).kind).toBe("refused");
  expect(takes).toBe(0); service.dispose();
});
