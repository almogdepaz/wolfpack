import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContinuation, mutateContinuation } from "../../src/continuation/domain.js";
import { ContinuationStore } from "../../src/continuation/store.js";
import { writePrivateFile } from "../../src/persistence.js";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function directory() { const root = mkdtempSync(join(tmpdir(), "continuation-store-")); roots.push(root); return root; }
const now = "2026-11-29T00:00:00Z";
function record() { return createContinuation({ id: "record", owner: "owner", goal: "goal", now }); }

test("store persists private records and reloads them", async () => {
  const root = directory();
  const store = new ContinuationStore(root);
  await store.create(record());
  expect(statSync(join(root, "record.json")).mode & 0o777).toBe(0o600);
  expect(await new ContinuationStore(root).get("record")).toEqual(record());
});

test("per-record transactions serialize and persist mutations", async () => {
  const root = directory();
  const store = new ContinuationStore(root);
  await store.create(record());
  await Promise.all(Array.from({ length: 5 }, (_, i) => store.transact("record", async r => {
    await Promise.resolve();
    mutateContinuation(r, { verb: "add", opId: `op-${i}`, items: [{ id: `item-${i}` }] }, "owner", now);
  })));
  expect((await store.get("record")).items).toHaveLength(5);
  expect(JSON.parse(readFileSync(join(root, "record.json"), "utf8")).items).toHaveLength(5);
});

test("failed transaction does not persist partial writes", async () => {
  const root = directory();
  const store = new ContinuationStore(root);
  await store.create(record());
  await expect(store.transact("record", r => { r.goal = "partial"; throw new Error("failed callback"); })).rejects.toThrow();
  expect((await store.get("record")).goal).toBe("goal");
});

test("conflict decisions survive the error response and restart", async () => {
  const root = directory();
  const store = new ContinuationStore(root);
  await store.create(record());
  for (const command of [
    { verb: "add", opId: "add", items: [{ id: "item" }] },
    { verb: "report", opId: "report", itemId: "item", status: "completed" },
  ]) await store.transact("record", r => mutateContinuation(r, command, "owner", now));
  await expect(store.transact("record", r => mutateContinuation(r, { verb: "report", opId: "conflict", itemId: "item", status: "failed" }, "owner", now))).rejects.toThrow();
  expect((await new ContinuationStore(root).get("record")).decisions[0]?.reason).toBe("conflicting_outcome");
});

test("post-rename failure fences the result and recovers committed op on access", async () => {
  const root = directory();
  let fail = false;
  const store = new ContinuationStore(root, { write(path, bytes) {
    writePrivateFile(path, bytes, true);
    if (fail) { fail = false; throw new Error("post-rename directory fsync failure"); }
  } });
  await store.create(record());
  fail = true;
  const command = { verb: "add", opId: "add-item", items: [{ id: "item" }] };
  await expect(store.transact("record", r => mutateContinuation(r, command, "owner", now))).rejects.toThrow("uncertain");
  const result = await store.transact("record", r => mutateContinuation(r, command, "owner", now));
  expect(result.revision).toBe(2);
  expect((await new ContinuationStore(root).get("record")).items).toHaveLength(1);
});

test("owner has at most eight nonterminal records", async () => {
  const store = new ContinuationStore(directory());
  for (let n = 0; n < 8; n++) await store.create({ ...record(), id: `record-${n}` });
  await expect(store.create(record())).rejects.toThrow("limit");
});

test("startup removes only exact private-writer temporary leftovers", async () => {
  const root = directory();
  const temporary = "record.json.tmp-123-abcdef012345";
  const unrelated = "record.json.tmp-not-ours";
  writeFileSync(join(root, temporary), "partial");
  writeFileSync(join(root, unrelated), "preserve");
  new ContinuationStore(root);
  expect(readdirSync(root)).not.toContain(temporary);
  expect(readdirSync(root)).toContain(unrelated);
});

test("terminal records expire after seven days on access", async () => {
  const root = directory();
  let time = Date.parse(now);
  const store = new ContinuationStore(root, { now: () => time });
  await store.create(record());
  await store.transact("record", r => mutateContinuation(r, { verb: "complete", opId: "complete" }, "owner", now));
  time += 7 * 86400_000 + 1;
  expect((await store.list()).records).toHaveLength(0);
  expect(readdirSync(root)).not.toContain("record.json");
});

test("invalid persisted records are quarantined, never replaced with empty records", async () => {
  const root = directory();
  writeFileSync(join(root, "bad.json"), '{"format":"wolfpack.continuation/v1","items":[]}');
  const store = new ContinuationStore(root);
  expect((await store.list()).quarantined).toHaveLength(1);
  expect(readdirSync(join(root, "quarantine"))).toHaveLength(1);
  await expect(store.get("bad")).rejects.toThrow();
});
