import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChildEvents } from "../../src/server/child-events.ts";
import { childEventsSince, waitForChildren } from "../../src/server/child-wait.ts";
import { createChildEventDelivery } from "../../src/server/child-event-delivery.ts";

const parent = "parent-id";
let root: string;
let service: ReturnType<typeof createChildEvents>;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "parent-inbox-")); });
afterEach(() => {
  service?.inbox?.close();
  rmSync(root, { recursive: true, force: true });
});

function start(storage: "sqlite" | "memory" = "sqlite") {
  service = createChildEvents();
  service.inbox.open({ root, storage });
  service.noteChildCreated("worker-id", "worker", { wolfpackSessionId: parent, wolfpackSessionName: "parent" });
  return service.inbox;
}

function report(message: string) {
  return service.childMessageEvent(parent, "worker", message, () => {})!;
}

test("a cursor resumes after restart across plain notifications and child events", async () => {
  const first = start();
  first.append(parent, { message: "plain", from: "other" });
  report("one");
  const cursor = childEventsSince(first, parent);
  expect(cursor.cursor).toBe(2);
  first.close();
  const next = start();
  const event = report("two");
  expect(next.list(parent)[0]).toMatchObject({ seq: 1, message: "plain", from: "other" });
  expect(event.seq).toBe(3);
  expect(await waitForChildren({ parentSessionId: parent, mode: "any", since: cursor.cursor, bootId: cursor.bootId,
    timeoutMs: 100, listChildren: async () => [] }, service)).toMatchObject({
    bootId: cursor.bootId, since: 2, cursor: 3, events: [event], outcome: "events",
  });
});

test("consumed events survive restart and cannot be pushed again", async () => {
  const first = start();
  const event = report("seen");
  first.consume(parent, [event]);
  first.close();
  const next = start();
  const replay = next.list(parent)[0]!.childEvent!;
  expect(next.isConsumed(replay)).toBe(true);
  const attempts: string[] = [];
  const delivery = createChildEventDelivery({
    hostEnvelope: async input => { attempts.push(input.envelopeId); return { kind: "unsupported" }; },
    typedNotesEnabled: () => true, lastViewerInputAt: () => undefined,
    send: async () => { throw new Error("unexpected note"); }, now: Date.now,
    childEventConsumed: payload => next.isConsumed(payload),
  });
  await delivery.deliver({ parentSessionName: "parent", childEvent: replay });
  expect(attempts).toEqual([]);
  expect(delivery.hasPending()).toBe(false);
});

test("eviction preserves 100 consecutive sequences and drops consumed markers across restart", () => {
  const first = start();
  const early = report("early");
  first.consume(parent, [early]);
  for (let i = 0; i < 99; i++) first.append(parent, { message: String(i) });
  first.close();
  const second = start();
  expect(report("later").seq).toBe(101);
  second.close();
  const next = start();
  expect(next.list(parent).map(entry => entry.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 2));
  expect(next.isConsumed(early)).toBe(false);
  expect(childEventsSince(next, parent, 0, next.storeId).truncated).toBe(true);
});

test("exit and authoritative startup reconciliation durably remove only absent parents", () => {
  const first = start();
  for (const id of ["dead", "absent", parent]) first.append(id, { message: id });
  first.clear("dead");
  first.close();
  const recovered = start();
  expect(recovered.list("dead")).toEqual([]);
  recovered.reconcile(new Set([parent]));
  recovered.close();
  const next = start();
  expect(next.list("absent")).toEqual([]);
  expect(next.list(parent)).toHaveLength(1);
});

test("corruption leaves the inbox unavailable, including wait, without resetting its identity", async () => {
  const first = start();
  report("not replaceable");
  first.close();
  writeFileSync(join(root, "parent-inbox-v1.sqlite"), "corrupt");
  expect(() => start()).toThrow("PARENT_INBOX_STORAGE_INVALID");
  expect(() => service.inbox.list(parent)).toThrow("PARENT_INBOX_STORAGE_INVALID");
  expect(() => service.inbox.append(parent, { message: "lost" })).toThrow("PARENT_INBOX_STORAGE_INVALID");
  await expect(waitForChildren({ parentSessionId: parent, mode: "any", timeoutMs: 25, listChildren: async () => [] }, service))
    .rejects.toMatchObject({ code: "PARENT_INBOX_STORAGE_INVALID" });
});

test("explicit memory mode resets the cursor without touching disk", () => {
  const first = start("memory");
  const event = report("one");
  first.close();
  const next = start("memory");
  expect(next.storeId).not.toBe(event.bootId);
  expect(next.list(parent)).toEqual([]);
  expect(report("two").seq).toBe(1);
  expect(readdirSync(root)).toEqual([]);
});
