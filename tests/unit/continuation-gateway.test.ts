import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContinuationGateway } from "../../src/continuation/gateway.js";
import { ContinuationStore } from "../../src/continuation/store.js";
import { writePrivateFile } from "../../src/persistence.js";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const owner = Bun.randomUUIDv7(), child = Bun.randomUUIDv7();
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "continuation-gateway-")); roots.push(root);
  const sessions = new Map([[owner, { sessionId: owner, projectPath: root, alive: true }], [child, { sessionId: child, projectPath: root, alive: true }]]);
  const gateway = new ContinuationGateway({ store: new ContinuationStore(join(root, "records")), session: id => sessions.get(id) });
  const invoke = (verb: string, body: Record<string, unknown>) => gateway.execute(verb, { callerSession: owner, opId: Bun.randomUUIDv7(), ...body });
  return { root, gateway, invoke };
}
for (const afterRename of [false, true]) test(`uncertain create ${afterRename ? "after" : "before"} rename replays one identity before timer recovery and after restart`, async () => {
  const root = mkdtempSync(join(tmpdir(), "continuation-create-")); roots.push(root);
  const writes: string[] = []; let fail = true;
  const store = new ContinuationStore(root, { write: (path, bytes) => {
    writes.push(path);
    if (!fail || afterRename) writePrivateFile(path, bytes, true);
    if (fail) { fail = false; throw new Error("injected create failure"); }
  } });
  const session = (id: string) => ({ sessionId: id, projectPath: root, alive: true });
  const gateway = new ContinuationGateway({ store, session });
  const command = { callerSession: owner, opId: Bun.randomUUIDv7(), goal: "one assignment" };
  await expect(gateway.execute("create", command)).rejects.toMatchObject({ status: 503, code: "CONTINUATION_UNCERTAIN" });
  const retried = await gateway.execute("create", command);
  expect(new Set(writes).size).toBe(1);
  expect((await store.list()).uncertain).toEqual([]);
  expect((await store.list()).records).toHaveLength(1);
  const restarted = new ContinuationStore(root);
  const replay = await new ContinuationGateway({ store: restarted, session }).execute("create", command);
  expect(replay).toEqual(retried);
  const records = (await restarted.list()).records;
  expect(records).toHaveLength(1);
  expect(records.flatMap(record => record.ops).filter(op => op.verb === "create")).toHaveLength(1);
});

test("repeated undurable creates return 503 without allocating another identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "continuation-create-unavailable-")); roots.push(root);
  const writes: string[] = [];
  const store = new ContinuationStore(root, { write: path => { writes.push(path); throw new Error("storage unavailable"); } });
  const gateway = new ContinuationGateway({ store, session: id => ({ sessionId: id, projectPath: root, alive: true }) });
  const command = { callerSession: owner, opId: Bun.randomUUIDv7(), goal: "one assignment" };
  for (let n = 0; n < 3; n++) await expect(gateway.execute("create", command)).rejects.toMatchObject({ status: 503 });
  expect(new Set(writes).size).toBe(1);
  expect((await store.list()).uncertain).toHaveLength(1);
  expect((await new ContinuationStore(root).list()).records).toHaveLength(0);
});

test("due work is server-derived, read-only and excludes conflicted items", async () => {
  const f = fixture();
  const created = await f.invoke("create", { goal: "independent work", items: [{ id: "review" }], steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  await f.invoke("report", { id: created.record.id, itemId: "review", status: "completed" });
  expect((await f.gateway.get(created.record.id)).due).toContainEqual(expect.objectContaining({ nodeId: "review", reason: "outcome_ready" }));
  await expect(f.invoke("report", { id: created.record.id, itemId: "review", status: "failed" })).rejects.toThrow();
  const before = await f.gateway.options.store.get(created.record.id), view = await f.gateway.get(created.record.id);
  expect(view.due.map(pointer => pointer.nodeId)).toEqual(["check"]);
  expect(await f.gateway.options.store.get(created.record.id)).toEqual(before);
});

test("session projections expose decisions without changing durable records", async () => {
  const f = fixture();
  const { record } = await f.invoke("create", { ownerSessionId: owner, goal: "goal" });
  await f.invoke("escalate", { id: record.id, reason: "owner_request", scope: { kind: "record" } });
  const before = await f.gateway.get(record.id);
  const projected = await f.gateway.projectOwners([owner, child]);
  expect(projected.get(owner)?.state).toBe("needs_decision");
  expect(projected.get(child)?.state).toBe("none");
  expect(await f.gateway.get(record.id)).toEqual(before);
});

test("gateway creates idempotently and computes report digest, never accepting caller digest", async () => {
  const f = fixture();
  const command = { ownerSessionId: owner, goal: "goal", opId: Bun.randomUUIDv7() };
  const created = await f.invoke("create", command);
  expect((await f.invoke("create", command)).record.id).toBe(created.record.id);
  const id = created.record.id;
  await f.invoke("add", { id, items: [{ id: "review", childSessionId: child }] });
  const resultRef = join(f.root, "result.json"); writeFileSync(resultRef, "result");
  await expect(f.invoke("report", { id, itemId: "review", status: "completed", digest: "a".repeat(64) })).rejects.toThrow();
  const reported = await f.invoke("report", { id, callerSession: child, itemId: "review", status: "completed", resultRef });
  expect(reported.record.items[0]!.outcome!.digest).toHaveLength(64);
});
test("gateway refuses foreign create, dead child and stale revision with latest record", async () => {
  const f = fixture();
  await expect(f.invoke("create", { ownerSessionId: child, goal: "goal" })).rejects.toThrow();
  const { record } = await f.invoke("create", { ownerSessionId: owner, goal: "goal" });
  await expect(f.invoke("add", { id: record.id, items: [{ id: "missing", childSessionId: Bun.randomUUIDv7() }] })).rejects.toThrow();
  await expect(f.invoke("add", { id: record.id, items: [], expectRevision: 0 })).rejects.toThrow("stale");
});
