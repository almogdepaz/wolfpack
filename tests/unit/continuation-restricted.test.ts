import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContinuationGateway, type ContinuationSession } from "../../src/continuation/gateway.js";
import { ContinuationRuntime } from "../../src/continuation/runtime.js";
import { ContinuationStore } from "../../src/continuation/store.js";
import { projectSessionContinuations } from "../../src/server/continuation-routes.js";
import { nextSessionFactMark, notifySessionTable } from "../../src/server/program-status-signal.js";
import { createSessionDeath } from "../../src/server/session-death.js";

// A restricted session, in an isolated copy or on live files, is hostile. A Plan must never belong to it,
// follow it, wake it, take its word, or read what it wrote.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const step of cleanup.splice(0)) step(); });
const RESTRICTED = { status: 403, code: "CONTINUATION_RESTRICTED_SESSION" };

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "continuation-restricted-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "dev");
  mkdirSync(project);
  const [owner, child, pi] = [Bun.randomUUIDv7(), Bun.randomUUIDv7(), Bun.randomUUIDv7()];
  const sessions = new Map<string, ContinuationSession>([owner, child].map(id => [id, { sessionId: id, projectPath: project, alive: true }]));
  sessions.set(pi, { sessionId: pi, projectPath: project, alive: true, restricted: true });
  const death = createSessionDeath();
  const store = new ContinuationStore(join(root, "records"));
  let now = 1_800_000_000_000;
  const flushed: string[] = [];
  const runtime = new ContinuationRuntime({ store, sessions, sessionDeath: death, now: () => now, typedNotes: () => true, lastViewerInputAt: () => undefined,
    seed: async id => ({ sessionId: id, name: "s", projectPath: project, alive: true, ...(id === pi && { restricted: true as const }), programStatus: { id: "", state: "idle", updatedAtMs: now } }),
    flush: async id => { flushed.push(id); return { kind: "busy" }; } });
  cleanup.push(() => runtime.dispose());
  await runtime.initialize();
  const gateway = new ContinuationGateway({ store, session: id => sessions.get(id), dead: id => runtime.dead.has(id), now: () => now, committed: (id, seed) => runtime.mutated(id, seed) });
  const invoke = async (verb: string, body: Record<string, unknown>) => {
    try { return await gateway.execute(verb, { callerSession: owner, opId: Bun.randomUUIDv7(), ...body }); } finally { await runtime.idle(); }
  };
  const table = (id: string, restricted: boolean) => notifySessionTable([{ name: "s", alive: true, programStatus: { id: "", state: "idle", updatedAtMs: now },
    identity: { wolfpackSessionId: id, wolfpackSessionName: "s", projectPath: project, agentKind: "pi", ...(restricted && { restricted: true as const }), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" } }], nextSessionFactMark(), death);
  return { root, project, owner, child, pi, sessions, store, runtime, gateway, invoke, table, flushed, advance: async (ms: number) => { now += ms; await runtime.idle(); }, now: () => now };
}
const step = { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "plan" };

test("a restricted session cannot own a Plan, whoever asks, and none is stored", async () => {
  const f = await fixture();
  for (const callerSession of [f.pi, undefined]) {
    await expect(f.invoke("create", { callerSession, ownerSessionId: f.pi, goal: "g" })).rejects.toMatchObject(RESTRICTED);
  }
  expect((await f.store.list()).records).toEqual([]);
});

test("a restricted session cannot be a child, at creation or later", async () => {
  const f = await fixture();
  await expect(f.invoke("create", { goal: "g", items: [{ id: "x", childSessionId: f.pi }] })).rejects.toMatchObject(RESTRICTED);
  const { record } = await f.invoke("create", { goal: "g", items: [{ id: "x", childSessionId: f.child }] });
  await expect(f.invoke("add", { id: record.id, items: [{ id: "y", childSessionId: f.pi }] })).rejects.toMatchObject(RESTRICTED);
  expect((await f.store.get(record.id)).items.map(item => item.id)).toEqual(["x"]);
});

test("a restricted caller is refused for every operation, also one that names it and one it repeats", async () => {
  const f = await fixture();
  const opId = Bun.randomUUIDv7();
  const { record } = await f.invoke("create", { opId, goal: "g", items: [{ id: "x", childSessionId: f.child }], steps: [step] });
  // Even if a session it already trusted turns out to be restricted.
  f.sessions.set(f.child, { ...f.sessions.get(f.child)!, restricted: true });
  const before = await f.store.get(record.id);
  for (const [verb, body] of [["report", { itemId: "x", status: "completed" }], ["add", { items: [{ id: "z" }] }], ["start", { stepId: "check" }], ["escalate", { reason: "r", question: "Q?", scope: { kind: "record" } }], ["set-state", { state: "paused" }], ["complete", { status: "succeeded" }]] as const) {
    for (const callerSession of [f.pi, f.child]) await expect(f.invoke(verb, { id: record.id, callerSession, ...body })).rejects.toMatchObject(RESTRICTED);
  }
  await expect(f.invoke("add", { id: record.id, callerSession: f.pi, opId, items: [] })).rejects.toMatchObject(RESTRICTED);
  expect(await f.store.get(record.id)).toEqual(before);
});

test("a Plan is never handed to a restricted session", async () => {
  const f = await fixture();
  const { record } = await f.invoke("create", { goal: "g" });
  f.runtime.dead.add(f.owner);
  f.runtime.evaluate(record.id);
  await f.runtime.idle();
  const decision = (await f.store.get(record.id)).decisions.find(candidate => !candidate.resolution)!;
  expect(decision.reason).toBe("owner_gone");
  await expect(f.invoke("decide", { id: record.id, callerSession: undefined, decisionId: decision.id, action: "replace_owner", newSessionId: f.pi })).rejects.toMatchObject(RESTRICTED);
  expect((await f.store.get(record.id)).owner.sessionId).toBe(f.owner);
  expect((await f.invoke("decide", { id: record.id, callerSession: undefined, decisionId: decision.id, action: "replace_owner", newSessionId: f.child })).record.owner.sessionId).toBe(f.child);
});

test("results from inside an isolated copy are refused, also through a link and also when promised in advance", async () => {
  const f = await fixture();
  // The usual projects folder is an ordinary project here, and copies live below it.
  const work = join(f.project, ".wolfpack-copies", crypto.randomUUID(), "work");
  mkdirSync(work, { recursive: true });
  const inside = join(work, "result.json");
  writeFileSync(inside, "hostile");
  symlinkSync(work, join(f.project, "linked"));
  writeFileSync(join(f.project, "result.json"), "fine");
  const { record } = await f.invoke("create", { goal: "g", items: [{ id: "x" }] });
  const promised = join(f.project, ".wolfpack-copies/not-yet/work/result.json");
  await expect(f.invoke("add", { id: record.id, items: [{ id: "y", resultRef: promised }] })).rejects.toMatchObject({ code: "CONTINUATION_ARTIFACT_INVALID" });
  for (const resultRef of [inside, join(f.project, "linked/result.json")]) {
    await expect(f.invoke("report", { id: record.id, itemId: "x", status: "completed", resultRef })).rejects.toMatchObject({ status: 400, code: "CONTINUATION_ARTIFACT_INVALID" });
    await expect(f.invoke("add", { id: record.id, items: [{ id: "y", resultRef }] })).rejects.toMatchObject({ status: 400, code: "CONTINUATION_ARTIFACT_INVALID" });
  }
  await expect(f.invoke("create", { goal: "h", items: [{ id: "y", resultRef: inside }] })).rejects.toMatchObject({ code: "CONTINUATION_ARTIFACT_INVALID" });
  expect((await f.invoke("report", { id: record.id, itemId: "x", status: "completed", resultRef: join(f.project, "result.json") })).record.items[0]!.outcome?.status).toBe("completed");
  // A path that does not exist yet may still be promised, as before.
  expect((await f.invoke("add", { id: record.id, items: [{ id: "later", resultRef: join(f.project, "not/yet.json") }] })).record.items).toHaveLength(2);
});

test("an owner that turns out to be restricted is never woken or offered as a parent", async () => {
  const f = await fixture();
  const { record } = await f.invoke("create", { goal: "g", steps: [step] });
  await f.advance(61_000);
  f.runtime.evaluate(record.id);
  await f.runtime.idle();
  const pointers = await f.runtime.take(f.owner, f.now());
  expect(pointers.map(pointer => pointer.recordId)).toEqual([record.id]);
  expect(f.runtime.parent(f.owner)?.sessionId).toBe(f.owner);
  f.flushed.length = 0;
  f.table(f.owner, true);
  await f.runtime.idle();
  // A later read that lacks the mark does not lift it.
  f.table(f.owner, false);
  await f.runtime.idle();
  expect(f.sessions.get(f.owner)?.restricted).toBe(true);
  expect(await f.runtime.allows(f.owner, pointers)).toBe(false);
  await f.advance(700_000);
  f.runtime.evaluate(record.id);
  await f.runtime.idle();
  expect([f.runtime.parent(f.owner), await f.runtime.take(f.owner, f.now()), f.flushed]).toEqual([undefined, [], []]);
  // The human hears about it instead.
  expect((await f.store.get(record.id)).decisions.map(decision => decision.reason)).toContain("wake_undelivered");
});

test("what the broker says about a session keeps it restricted in both ways it is read", async () => {
  const f = await fixture();
  f.sessions.delete(f.pi);
  f.table(f.pi, true);
  await f.runtime.idle();
  expect(f.sessions.get(f.pi)).toEqual({ sessionId: f.pi, projectPath: f.project, alive: true, restricted: true });
  f.sessions.delete(f.pi);
  f.runtime.mutated((await f.invoke("create", { goal: "g" })).record.id, f.pi);
  await f.runtime.idle();
  expect(f.sessions.get(f.pi)?.restricted).toBe(true);
});

test("session lists carry no Plan summary for restricted sessions", async () => {
  const f = await fixture();
  const projected = await projectSessionContinuations({ continuationGateway: f.gateway }, [{ wolfpackSessionId: f.owner }, { wolfpackSessionId: f.pi, restricted: true }]);
  expect([...projected.keys()]).toEqual([f.owner]);
});
