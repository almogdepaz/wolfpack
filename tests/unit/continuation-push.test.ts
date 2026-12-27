import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContinuationRuntime } from "../../src/continuation/runtime";
import { ContinuationGateway } from "../../src/continuation/gateway";
import { ContinuationStore } from "../../src/continuation/store";
import { createSessionDeath } from "../../src/server/session-death";
import { createPushService, type PushPayload } from "../../src/server/push";
import { createECDH, randomBytes } from "node:crypto";
import { notifyDecisions, type ContinuationPush } from "../../src/continuation/notifications";
import { openDecision } from "../../src/continuation/domain";
import { notifyProgramStatusChanged } from "../../src/server/program-status-signal";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
async function fixture(endpoints = 0, sent = 0, provider?: ContinuationPush) {
  const root = mkdtempSync(join(tmpdir(), "continuation-push-")), owner = crypto.randomUUID();
  const store = new ContinuationStore(root), calls: PushPayload[] = [];
  let now = Date.now();
  const push = { getSubscriptionCount: () => endpoints, sendPush: async (payload: PushPayload) => { calls.push(payload); return { sent, failed: sent ? 0 : 1, pruned: 0 }; } };
  const previous = process.env.WOLFPACK_TEST; process.env.WOLFPACK_TEST = "1";
  let runtime = new ContinuationRuntime({ store, sessions: new Map(), sessionDeath: createSessionDeath(), push: provider ?? push,
    seed: async id => ({ sessionId: id, name: "owner", alive: true, projectPath: root, programStatus: { id: "", state: "working", updatedAtMs: now } }),
    now: () => now, typedNotes: () => true, lastViewerInputAt: () => undefined, flush: async () => ({ kind: "busy" }) });
  if (previous === undefined) delete process.env.WOLFPACK_TEST; else process.env.WOLFPACK_TEST = previous;
  cleanup.push(() => { runtime.dispose(); rmSync(root, { recursive: true, force: true }); });
  await runtime.initialize();
  const gateway = new ContinuationGateway({ store, session: id => ({ sessionId: id, projectPath: root, alive: true }), now: () => now, committed: (id, owner) => runtime.mutated(id, owner) });
  const created = await gateway.execute("create", { opId: crypto.randomUUID(), callerSession: owner, goal: "publish", steps: [{ id: "publish", title: "publish", gate: "human", rerun: "never" }] });
  await runtime.idle();
  return { get runtime() { return runtime; }, gateway, calls, store, id: created.record.id, owner,
    restart: async () => {
      runtime.dispose(); const previous = process.env.WOLFPACK_TEST; process.env.WOLFPACK_TEST = "1";
      runtime = new ContinuationRuntime(runtime.options);
      if (previous === undefined) delete process.env.WOLFPACK_TEST; else process.env.WOLFPACK_TEST = previous;
      await runtime.initialize();
    }, notify: async () => (await store.get(created.record.id)).decisions[0]!.notify,
    advance: async (ms: number) => { now += ms; await runtime.testHooks!.advance(0); }, endpoints: (n: number) => { endpoints = n; } };
}
test("superseded delivery decisions do not send or retry and retain sent notification audit", async () => {
  for (const sent of [false, true]) {
    const f = await fixture(1, 1); f.runtime.dispose();
    let deliveryId = "", ownerGoneId = "";
    await f.store.transact(f.id, record => {
      const now = new Date().toISOString();
      const delivery = openDecision(record, "wake_undelivered", { kind: "record" }, now, crypto.randomUUID());
      deliveryId = delivery.id;
      delivery.notify = { state: sent ? "sent" : "pending", attempts: sent ? 1 : 0 };
      ownerGoneId = openDecision(record, "owner_gone", { kind: "record" }, now, crypto.randomUUID()).id;
    });
    const calls: PushPayload[] = [];
    const record = await notifyDecisions(f.store, f.id, { getSubscriptionCount: () => 1,
      sendPush: async payload => { calls.push(payload); return { sent: 1, failed: 0, pruned: 0 }; } }, Date.now);
    expect(calls.map(call => call.tag)).toEqual([`wolfpack-continuation-${f.id}-${ownerGoneId}`]);
    expect(record.decisions.find(d => d.id === deliveryId)!.notify).toEqual({ state: sent ? "sent" : "pending", attempts: sent ? 1 : 0 });
  }
});

test("a reminder is not a decision and acknowledgement prevents repeat pushes after restart", async () => {
  const f = await fixture(1, 1);
  const reminder = crypto.randomUUID();
  await f.store.transact(f.id, record => {
    openDecision(record, "no_progress_after_wake", { kind: "record" }, new Date().toISOString(), reminder);
  });
  const calls: PushPayload[] = [];
  const pending = await notifyDecisions(f.store, f.id, { getSubscriptionCount: () => 1,
    sendPush: async payload => { calls.push(payload); return { sent: 0, failed: 1, pruned: 0 }; } }, Date.now);
  expect(calls.map(p => p.body)).toEqual([expect.stringContaining("Agent stalled")]);
  await f.gateway.execute("decide", { id: f.id, opId: crypto.randomUUID(), decisionId: reminder,
    action: "acknowledge", expectRevision: pending.revision });
  await f.runtime.idle();
  await f.restart();
  await f.advance(600_001);
  expect(f.calls).toHaveLength(1);
  expect((await f.store.get(f.id)).decisions.every(d => !d.resolution)).toBeTrue();
});

test("a late push receipt for a stalled attempt does not hide its subsequent failure", async () => {
  const f = await fixture(1, 1);
  const command = (verb: string, fields: Record<string, unknown>) => f.gateway.execute(verb, {
    id: f.id, callerSession: f.owner, opId: crypto.randomUUID(), ...fields,
  });
  await command("add", { steps: [{ id: "check", title: "Check", rerun: "safe", gate: "approved", approvalRef: "approved" }] });
  const { record } = await command("start", { stepId: "check" });
  await f.runtime.idle();
  f.runtime.dispose();
  const stale = crypto.randomUUID();
  await f.store.transact(f.id, value => {
    openDecision(value, "no_progress_after_wake", { kind: "step", id: "check" }, new Date().toISOString(), stale);
  });
  const messages: PushPayload[] = [];
  const push = { getSubscriptionCount: () => 1, sendPush: async (payload: PushPayload) => {
    messages.push(payload);
    if (messages.length === 1) await command("finish", { stepId: "check", attemptId: record.steps[1]!.attempt!.id, status: "failed" });
    return { sent: 1, failed: 0, pruned: 0 };
  } };
  const after = await notifyDecisions(f.store, f.id, push, Date.now);
  expect(after.decisions.at(-1)?.notify).toEqual({ state: "pending", attempts: 0 });
  await notifyDecisions(f.store, f.id, push, Date.now);
  expect(messages.map(p => p.body)).toEqual([expect.stringContaining("Agent stalled"), expect.stringContaining("Plan blocked")]);
  expect(messages[1]!.tag).not.toBe(messages[0]!.tag);
});

test("an escalation push includes the owner's question", async () => {
  const f = await fixture(1, 1), question = "Which target should receive the release?";
  await f.gateway.execute("escalate", { id: f.id, callerSession: f.owner, opId: crypto.randomUUID(), reason: "owner_request", scope: { kind: "record" }, question });
  await f.runtime.idle();
  expect(f.calls.at(-1)!.body).toContain(question);
});

test("owner abandon retires a pending notification retry across restart", async () => {
  const f = await fixture(1);
  const history = (await f.store.get(f.id)).decisions;
  expect(history[0]!.notify).toMatchObject({ state: "pending", attempts: 1 });
  await f.gateway.execute("set-state", { id: f.id, callerSession: f.owner, opId: crypto.randomUUID(), state: "abandoned" });
  await f.runtime.idle();
  const deadline = f.runtime.testHooks!.snapshot().timerAt;
  await f.restart();
  const restored = f.runtime.testHooks!.snapshot().timerAt;
  await f.advance(60_000);
  expect(f.calls).toHaveLength(1);
  expect(deadline).toBeUndefined();
  expect(restored).toBeUndefined();
  expect((await f.store.get(f.id)).decisions).toEqual(history);
});

test("abandon during a send prevents paging for another decision in the same batch", async () => {
  const f = await fixture(); f.runtime.dispose();
  await f.store.transact(f.id, record => {
    record.decisions[0]!.notify.state = "pending";
    openDecision(record, "owner_request", { kind: "record" }, new Date().toISOString(), crypto.randomUUID());
  });
  const sent: string[] = [];
  const record = await notifyDecisions(f.store, f.id, { getSubscriptionCount: () => 1, sendPush: async payload => {
    sent.push(payload.body);
    if (sent.length === 1) await f.gateway.execute("set-state", { id: f.id, callerSession: f.owner, opId: crypto.randomUUID(), state: "abandoned" });
    return { sent: 1, failed: 0, pruned: 0 };
  } }, Date.now);
  expect(sent).toHaveLength(1);
  expect(record.decisions.map(d => d.notify.state)).toEqual(["sent", "pending"]);
});

test("no subscriptions produce durable no_endpoints, zero attempts and no timer", async () => {
  const f = await fixture();
  expect(await f.notify()).toEqual({ state: "no_endpoints", attempts: 0 });
  expect(f.calls).toHaveLength(0); expect(f.runtime.testHooks!.snapshot().timerAt).toBeUndefined();
  const before = f.runtime.testHooks!.snapshot(); await f.advance(3_600_000);
  expect(f.runtime.testHooks!.snapshot()).toEqual(before);
  await f.restart();
  expect(await f.notify()).toEqual({ state: "no_endpoints", attempts: 0 });
  expect(f.runtime.testHooks!.snapshot().timerAt).toBeUndefined();
});
test("provider failures retry at 1, 10 and 60 minutes then fail after four attempts", async () => {
  const f = await fixture(1);
  expect(f.calls).toHaveLength(1);
  for (const delay of [60_000, 600_000, 3_600_000]) {
    const count = f.calls.length; await f.advance(delay - 1); expect(f.calls).toHaveLength(count);
    await f.advance(1); expect(f.calls).toHaveLength(count + 1);
  }
  expect(await f.notify()).toMatchObject({ state: "failed", attempts: 4 });
  expect(new Set(f.calls.map(call => call.tag)).size).toBe(1);
  expect(f.calls[0]!.tag).toStartWith(`wolfpack-continuation-${f.id}-`);
  expect(f.calls[0]!.url).toContain(`sessionId=${f.owner}`);
  expect(f.runtime.testHooks!.snapshot().timerAt).toBeUndefined();
});
test("acceptance marks sent and stops retries; disappearing endpoints stop without consuming an attempt", async () => {
  const sent = await fixture(1, 1);
  expect(await sent.notify()).toMatchObject({ state: "sent", attempts: 1 });
  await sent.advance(3_600_000); expect(sent.calls).toHaveLength(1);
  const gone = await fixture(1); gone.endpoints(0); await gone.advance(60_000);
  expect(await gone.notify()).toMatchObject({ state: "no_endpoints", attempts: 1 });
  expect(gone.calls).toHaveLength(1); expect(gone.runtime.testHooks!.snapshot().timerAt).toBeUndefined();
});
test("restart rebuilds retry deadlines and resolving a decision cancels its retry", async () => {
  const f = await fixture(1); await f.restart();
  await f.advance(59_999); expect(f.calls).toHaveLength(1);
  await f.advance(1); expect(f.calls).toHaveLength(2);
  notifyProgramStatusChanged(f.owner, { id: "", state: "working", updatedAtMs: Date.now() }, f.runtime.options.sessionDeath);
  await f.runtime.idle();
  const decision = (await f.store.get(f.id)).decisions[0]!;
  await f.gateway.execute("decide", { id: f.id, opId: crypto.randomUUID(), decisionId: decision.id, action: "approve" });
  await f.runtime.idle(); await f.advance(600_000);
  expect(f.calls).toHaveLength(2); expect(f.runtime.testHooks!.snapshot().timerAt).toBeUndefined();
});
test("real push service with injected fetch makes four bounded provider attempts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "continuation-web-push-"));
  let requests = 0;
  const push = createPushService({ directory, fetch: async () => { requests++; return new Response(null, { status: 503 }); } });
  cleanup.push(() => { push.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const key = createECDH("prime256v1"); key.generateKeys();
  push.addSubscription({ endpoint: "https://fcm.googleapis.com/continuation-test", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } });
  const f = await fixture(1, 0, push);
  for (const delay of [60_000, 600_000, 3_600_000]) await f.advance(delay);
  expect(requests).toBe(4); expect(await f.notify()).toMatchObject({ state: "failed", attempts: 4 });
}, 15_000);
