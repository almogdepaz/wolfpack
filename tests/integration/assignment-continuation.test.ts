import { afterEach, expect, test } from "bun:test";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PublicSessionIdentity } from "../../src/server/session-identity";

const binary = process.env.WOLFPACK_BROKER_BIN ?? resolve(import.meta.dir, "../../broker/target/release/wolfpack-broker");
const integration = existsSync(binary) ? test : test.skip;
if (!existsSync(binary)) console.warn("[continuation.integration] skipped: build wolfpack-broker before running acceptance");
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });
async function until(predicate: () => boolean | Promise<boolean>, description: string, timeout = 12_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await Bun.sleep(30); }
  throw new Error(`timeout: ${description}`);
}
async function stopProcess(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await until(() => child.exitCode !== null || child.signalCode !== null, "owned process exit", 5000);
}
async function fixture(options: { typedNotes?: boolean } = {}) {
  const root = mkdtempSync("/tmp/wp-co-");
  const state = join(root, "state"); mkdirSync(state);
  const socket = join(root, "b.sock");
  const env = { ...process.env, WOLFPACK_DIR: state, WOLFPACK_BROKER_SOCKET: socket, WOLFPACK_TEST: "1", WOLFPACK_PORT: "0", WOLFPACK_JWT_SECRET: "", WOLFPACK_TASK_RELAY_STORAGE: "memory" };
  writeFileSync(join(state, "config.json"), JSON.stringify({ devDir: state, port: 18790, ...(options.typedNotes === false && { childEventTypedNotes: false }) }));
  const broker = spawn(binary, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  broker.stdout!.on("data", data => appendFileSync(join(root, "broker.log"), data));
  broker.stderr!.on("data", data => appendFileSync(join(root, "broker.log"), data));
  let server: ChildProcess | undefined;
  const owners: string[] = [];
  let requestId = 0, port = 0;
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const rpc = (command: string, fields: Record<string, unknown> = {}) => new Promise<unknown>((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`fixture RPC timeout: ${command}`)); }, 15_000);
    waiting.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    server!.send({ id, command, ...fields });
  });
  cleanup.push(async () => {
    try {
      if (server?.connected) for (const owner of owners) await rpc("kill", { name: owner });
    } finally {
      if (server) await stopProcess(server);
      await stopProcess(broker);
      // Preserve diagnostics outside the process-owned temporary state.
      const evidence = resolve(import.meta.dir, "../../.plans/455-artifacts"); mkdirSync(evidence, { recursive: true });
      for (const name of ["broker.log", "server.log"]) if (existsSync(join(root, name))) writeFileSync(join(evidence, `${root.split("/").pop()}-${name}`), readFileSync(join(root, name)));
      if (existsSync(join(state, "events.jsonl"))) writeFileSync(join(evidence, `${root.split("/").pop()}-events.jsonl`), readFileSync(join(state, "events.jsonl")));
      cpSync(state, join(evidence, `${root.split("/").pop()}-state`), { recursive: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
  await until(() => existsSync(socket), "broker socket");
  async function start() {
    port = 0;
    server = fork(join(import.meta.dir, "fixtures/continuation-server.ts"), [], { execPath: process.execPath, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    server.on("exit", () => { for (const pending of waiting.values()) pending.reject(new Error("fixture server exited")); waiting.clear(); });
    server.stdout!.on("data", data => appendFileSync(join(root, "server.log"), data));
    server.stderr!.on("data", data => appendFileSync(join(root, "server.log"), data));
    server.on("message", (message: { ready?: boolean; port?: number; id?: number; error?: string; value?: unknown }) => {
      if (message.ready) port = message.port!;
      if (message.id !== undefined) {
        const pending = waiting.get(message.id); waiting.delete(message.id);
        if (message.error) pending?.reject(new Error(message.error)); else pending?.resolve(message.value);
      }
    });
    await until(() => port !== 0, "production server ready");
  }
  await start();
  const post = async (verb: string, body: Record<string, unknown>, expectedStatus = 200) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/continuations/v1/${verb}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ opId: crypto.randomUUID(), ...body }) });
    const value = await response.json();
    if (response.status !== expectedStatus) throw new Error(`HTTP ${response.status}, expected ${expectedStatus}: ${JSON.stringify(value)}`);
    return value;
  };
  const get = async (id: string) => (await fetch(`http://127.0.0.1:${port}/api/continuations/v1/get?id=${id}`)).json();
  const control = (name: string, body: Record<string, unknown>) => writeFileSync(join(state, `${name}.control`), JSON.stringify(body));
  async function parent(name = "owner", initialState = "working", kind?: string) {
    control(name, { state: initialState });
    const identity = await rpc("create", { name, kind }) as PublicSessionIdentity;
    owners.push(identity.wolfpackSessionId);
    await until(() => existsSync(join(state, `${name}.ready`)), "scripted parent ready");
    await rpc("table");
    return identity.wolfpackSessionId;
  }
  const notes = (name = "owner") => {
    const path = join(state, `${name}.notes`);
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(note => note.line.includes("continuation")) : [];
  };
  async function crash() { server!.kill("SIGKILL"); await until(() => server!.signalCode !== null, "server crash"); }
  return { root, state, rpc, post, get, control, parent, notes, start, crash, get port() { return port; },
    waitCrash: () => until(() => server!.signalCode === "SIGKILL", "named crash") };
}

integration("autonomous: gate reassessment survives a server restart; an owner cannot grant the extension", async () => {
  const f = await fixture(), owner = await f.parent(), id = crypto.randomUUID();
  const create = { ownerSessionId: owner, goal: "Improve latency", opId: crypto.randomUUID(), autonomy: {
    objectiveId: id, criteria: "under 1ms", source: "fixture", authority: "local tests", constraints: "offline", leads: "cache",
    gates: [{ id: "time", criterion: "under 1ms", limit: 1 }],
  } };
  const created = await f.post("create", create);
  expect(created.record.id).toBe(id);
  expect((await f.post("create", create)).record.id).toBe(id);
  await f.post("create", { ...create, goal: "A different objective" }, 409);
  const scope = { id, callerSession: owner, gateId: "time", approachId: "cache" };
  const begun = await f.post("approach", { ...scope, expectRevision: created.record.revision, hypothesis: "cache",
    difference: "memoize", test: "benchmark", evidence: "profile" });
  const failed = await f.post("assess", { ...scope, expectRevision: begun.record.revision, status: "failed",
    evidence: "5ms", lessons: "misses", direction: "batch", cost: "local", risks: "memory" });
  expect(failed.record.decisions).toHaveLength(1);
  await f.crash(); await f.start();
  const restored = (await f.get(id)).record;
  expect(restored.autonomy.gates[0]).toMatchObject({ failed: 1, status: "blocked" });
  const decision = { id, opId: crypto.randomUUID(), decisionId: failed.record.decisions[0].id, action: "extend", additional: 2, ref: "try batching",
    expectRevision: restored.revision };
  await f.post("decide", { ...decision, callerSession: owner }, 403);
  const response = await f.post("decide", decision);
  expect(response.record.autonomy.gates[0]).toMatchObject({ failed: 1, limit: 3, status: "open" });
  const replay = await f.post("decide", decision);
  expect(replay.record.revision).toBe(response.record.revision);
  await f.post("decide", { ...decision, action: "stop", additional: undefined }, 409);
  await f.post("decide", { ...decision, opId: crypto.randomUUID() }, 409);
}, 30_000);

integration("A: restart, duplicate child report, one consume/check and durable publication gate", async () => {
  const f = await fixture(), owner = await f.parent(), child = await f.parent("child");
  const created = await f.post("create", { callerSession: owner, goal: "review, check, then ask before publishing",
    items: [{ id: "review", childSessionId: child, resultRef: join(f.state, "review.json") }], steps: [
      { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test approval", after: ["review"] },
      { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
    ] });
  f.control("child", { report: created.record.id });
  await until(() => existsSync(join(f.state, "child.reported")), "child CLI report commit");
  await until(() => readFileSync(join(f.state, "events.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).some(e => e.event?.event === "session_exited" && e.event.session_id === child), "child exit");
  await f.crash(); f.control("owner", { state: "idle", mode: "auto" }); await Bun.sleep(300); await f.start();
  const duplicateReport = await f.post("report", { id: created.record.id, callerSession: child, itemId: "review", status: "completed" });
  expect(duplicateReport.result.duplicate).toBe(true);
  await f.rpc("table"); await f.rpc("advance", { ms: 61_000 });
  await until(async () => Boolean((await f.get(created.record.id)).record.items[0].consumed), "scripted parent consume");
  const consumedRecord = (await f.get(created.record.id)).record;
  await Bun.sleep(800); await f.rpc("advance", { ms: 46_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "succeeded", "scripted parent check");
  await until(async () => (await f.get(created.record.id)).record.decisions.some((d: { reason: string; notify: { state: string } }) => d.reason === "human_gate" && d.notify.state === "no_endpoints"), "durable gate notification");
  const record = (await f.get(created.record.id)).record;
  const duplicateConsume = await f.post("consume", { id: record.id, callerSession: owner, itemId: "review", status: "completed", digest: record.items[0].outcome.digest });
  expect(duplicateConsume.result.duplicate).toBe(true);
  await f.post("start", { id: record.id, callerSession: owner, stepId: "publish" }, 409);
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
  expect(existsSync(join(f.state, "published"))).toBe(false);
  expect(record.ops.filter((op: { verb: string; result: { duplicate?: boolean } }) => op.verb === "consume" && !op.result.duplicate)).toHaveLength(1);
  const keys = readFileSync(join(f.state, "pointers.jsonl"), "utf8").trim().split("\n").flatMap(line => JSON.parse(line).pointers.map((p: { key: string }) => p.key));
  expect(keys).toEqual([`outcome:review:${duplicateReport.record.items[0].gen}`, `step:check:${consumedRecord.steps[0].gen}`]);
  for (let n = 0; n < 2; n++) {
    f.control("owner", { state: "working" }); await Bun.sleep(300);
    f.control("owner", { state: "idle" }); await Bun.sleep(300); await f.rpc("advance", { ms: 46_000 });
  }
  await f.rpc("advance", { ms: 601_000 }); expect(f.notes()).toHaveLength(2);
}, 40_000);

integration("A2: an open attempt wakes the parent to finish without rerunning", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "check then gate", steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  f.control("owner", { state: "idle", mode: "started" }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "started" && existsSync(join(f.state, "check-count")), "started check side effect");
  const attempt = (await f.get(created.record.id)).record.steps[0].attempt.id;
  await Bun.sleep(800); await f.rpc("advance", { ms: 46_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "succeeded", "finish existing attempt");
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
  expect(readFileSync(join(f.state, "pointers.jsonl"), "utf8")).toContain(`attempt:check:${attempt}`);
  await f.post("start", { id: created.record.id, callerSession: owner, stepId: "publish" }, 409);
  expect(existsSync(join(f.state, "published"))).toBe(false);
}, 30_000);

integration("A6: a failed safe check gets one approved retry and stops at publication", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "check then gate", steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  f.control("owner", { state: "idle", mode: "fail-first" }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "failed", "failed first check");
  await Bun.sleep(800); await f.rpc("advance", { ms: 46_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "succeeded", "successful retry");
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("2");
  expect(readFileSync(join(f.state, "pointers.jsonl"), "utf8").trim().split("\n").flatMap(line => JSON.parse(line).pointers.map((p: { reason: string }) => p.reason))).toEqual(["approved_step", "approved_step"]);
  await f.post("start", { id: created.record.id, callerSession: owner, stepId: "publish" }, 409);
  expect(existsSync(join(f.state, "published"))).toBe(false);
}, 30_000);

integration("A6: a failed never step dead-ends and escalates without rerunning", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "approved once", steps: [
    { id: "check", title: "check", gate: "human", rerun: "never" },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  await until(async () => (await f.get(created.record.id)).record.decisions.length > 0, "initial human gate");
  await f.post("decide", { id: created.record.id, decisionId: (await f.get(created.record.id)).record.decisions[0].id, action: "approve" });
  f.control("owner", { state: "idle", mode: "fail-first" }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "failed", "failed never step");
  f.control("owner", { mode: "ignore" }); await Bun.sleep(800); await f.rpc("advance", { ms: 46_000 });
  await until(() => f.notes().length === 2, "dead-end wake");
  await Bun.sleep(500); await f.rpc("advance", { ms: 601_000 });
  await until(async () => (await f.get(created.record.id)).record.decisions.some((d: { reason: string }) => d.reason === "no_progress_after_wake"), "dead-end escalation");
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
  expect(readFileSync(join(f.state, "pointers.jsonl"), "utf8")).toContain('"reason":"dead_end"');
}, 30_000);

for (const rerun of ["safe", "never"] as const) integration(`A8: replace dead owner during a ${rerun} attempt`, async () => {
  const f = await fixture(), owner = await f.parent(), replacement = await f.parent("replacement");
  const created = await f.post("create", { callerSession: owner, goal: "check then gate", steps: [
    { id: "check", title: "check", gate: rerun === "safe" ? "approved" : "human", rerun, ...(rerun === "safe" && { approvalRef: "test" }) },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  if (rerun === "never") {
    await until(async () => (await f.get(created.record.id)).record.decisions.length > 0, "initial gate");
    await f.post("decide", { id: created.record.id, decisionId: (await f.get(created.record.id)).record.decisions[0].id, action: "approve" });
  }
  f.control("owner", { state: "idle", mode: "started" }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "started" && existsSync(join(f.state, "check-count")), "first attempt side effect");
  const attempt = (await f.get(created.record.id)).record.steps[0].attempt.id;
  await f.rpc("kill", { name: owner });
  await until(async () => (await f.get(created.record.id)).record.decisions.some((d: { reason: string }) => d.reason === "owner_gone"), "owner death decision");
  const afterDeath = (await f.get(created.record.id)).record;
  expect(afterDeath.decisions.filter((d: { reason: string; resolution?: unknown }) => !d.resolution && ["owner_gone", "wake_undelivered"].includes(d.reason)).map((d: { reason: string }) => d.reason)).toEqual(["owner_gone"]);
  const gone = afterDeath.decisions.find((d: { reason: string }) => d.reason === "owner_gone");
  await f.post("decide", { id: created.record.id, decisionId: gone.id, action: "replace_owner", newSessionId: replacement });
  await f.post("finish", { id: created.record.id, callerSession: owner, stepId: "check", attemptId: attempt, status: "succeeded" }, 403);
  f.control("replacement", { state: "idle", mode: "auto" }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  if (rerun === "safe") {
    await until(async () => (await f.get(created.record.id)).record.steps[0].status === "succeeded", "replacement safe retry");
    expect((await f.get(created.record.id)).record.steps[0].attempt.id).not.toBe(attempt);
    expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("2");
  } else {
    const record = (await f.get(created.record.id)).record;
    expect(record.steps[0].status).toBe("unknown");
    expect(record.decisions).toContainEqual(expect.objectContaining({ reason: "ambiguous_side_effect" }));
    expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
    expect(f.notes("replacement")).toHaveLength(0);
  }
  await f.post("start", { id: created.record.id, callerSession: replacement, stepId: "publish" }, 409);
  expect(existsSync(join(f.state, "published"))).toBe(false);
}, 30_000);

integration("A8: an alive owner cannot be replaced through an owner-request decision", async () => {
  const f = await fixture(), owner = await f.parent(), replacement = await f.parent("replacement");
  const created = await f.post("create", { callerSession: owner, goal: "waiting", items: [{ id: "review" }] });
  const escalated = await f.post("escalate", { id: created.record.id, callerSession: owner, reason: "owner_request", question: "Proceed?", scope: { kind: "record" } });
  await f.post("decide", { id: created.record.id, decisionId: escalated.record.decisions[0].id, action: "replace_owner", newSessionId: replacement }, 400);
  expect((await f.get(created.record.id)).record.owner.sessionId).toBe(owner);
}, 30_000);

integration("A7: conflicting item does not block independent approved work or a human gate", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "independent work", items: [{ id: "review" }], steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" },
    { id: "publish", title: "publish", gate: "human", rerun: "never" },
  ] });
  await f.post("report", { id: created.record.id, callerSession: owner, itemId: "review", status: "completed" });
  await f.post("report", { id: created.record.id, callerSession: owner, itemId: "review", status: "failed" }, 409);
  f.control("owner", { state: "idle", mode: "auto" }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "succeeded", "independent check");
  const record = (await f.get(created.record.id)).record;
  expect(record.items[0].consumed).toBeNull();
  expect(record.decisions.filter((d: { resolution?: unknown }) => !d.resolution).map((d: { reason: string }) => d.reason).sort()).toEqual(["conflicting_outcome", "human_gate"]);
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
  expect(existsSync(join(f.state, "published"))).toBe(false);
}, 30_000);

for (const point of ["before-write", "after-paste", "before-written"]) integration(`A3: ${point} crash retries only within the persisted budget`, async () => {
  const f = await fixture(), owner = await f.parent("owner", "working", "claude");
  const created = await f.post("create", { callerSession: owner, goal: "review and check", items: [{ id: "review" }], steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test", after: ["review"] },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  await f.post("report", { id: created.record.id, callerSession: owner, itemId: "review", status: "completed" });
  await f.rpc("crash", { kind: point });
  f.control("owner", { state: "idle", mode: "auto" }); await Bun.sleep(350);
  await Promise.all([f.rpc("advance", { ms: 61_000 }).catch(() => undefined), f.waitCrash()]);
  expect(readFileSync(join(f.state, "crash-point"), "utf8")).toBe(point);
  await f.start(); await f.rpc("table"); await f.rpc("advance", { ms: 61_000 });
  await until(async () => Boolean((await f.get(created.record.id)).record.items[0].consumed), "consume after crash");
  await Bun.sleep(800); await f.rpc("advance", { ms: 46_000 });
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "succeeded", "check after crash");
  const record = (await f.get(created.record.id)).record;
  expect(record.ops.filter((op: { verb: string; result: { duplicate?: boolean } }) => op.verb === "consume" && !op.result.duplicate)).toHaveLength(1);
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
  expect(existsSync(join(f.state, "published"))).toBe(false);
  await f.post("start", { id: record.id, callerSession: owner, stepId: "publish" }, 409);
  const keys: string[] = readFileSync(join(f.state, "pointers.jsonl"), "utf8").trim().split("\n").flatMap(line => JSON.parse(line).pointers.map((p: { key: string }) => p.key));
  for (const key of new Set(keys)) expect(keys.filter(value => value === key).length).toBeLessThanOrEqual(2);
  expect(f.notes().length).toBeLessThanOrEqual(3);
  if (point === "after-paste") expect(f.notes()[0].line.split("[wolfpack] continuation").length - 1).toBe(2);
}, 40_000);

for (const point of ["before-effect", "after-effect"]) integration(`A3: ${point} crash keeps the started attempt and executes the check once`, async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "review and check", items: [{ id: "review" }], steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test", after: ["review"] },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  await f.post("report", { id: created.record.id, callerSession: owner, itemId: "review", status: "completed" });
  await f.rpc("crash", { kind: point }); f.control("owner", { state: "idle", mode: point });
  await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(async () => Boolean((await f.get(created.record.id)).record.items[0].consumed), "consume before check cut");
  await Bun.sleep(800);
  await Promise.all([f.rpc("advance", { ms: 46_000 }).catch(() => undefined), f.waitCrash()]);
  expect(readFileSync(join(f.state, "crash-point"), "utf8")).toBe(point);
  expect(existsSync(join(f.state, "check-count"))).toBe(point === "after-effect");
  await f.start();
  await until(async () => (await f.get(created.record.id)).record.steps[0].status === "succeeded", "finish original attempt after reconnect");
  const record = (await f.get(created.record.id)).record;
  expect(record.ops.filter((op: { verb: string }) => op.verb === "start")).toHaveLength(1);
  expect(record.ops.filter((op: { verb: string }) => op.verb === "consume")).toHaveLength(1);
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
  await f.post("start", { id: record.id, callerSession: owner, stepId: "publish" }, 409);
  expect(existsSync(join(f.state, "published"))).toBe(false);
  const keys: string[] = readFileSync(join(f.state, "pointers.jsonl"), "utf8").trim().split("\n").flatMap(line => JSON.parse(line).pointers.map((p: { key: string }) => p.key));
  for (const key of new Set(keys)) expect(keys.filter(value => value === key).length).toBeLessThanOrEqual(2);
}, 40_000);

integration("A3: lost consume/start/finish responses replay their original result after revision changes", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "idempotent check", items: [{ id: "review" }], steps: [
    { id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test", after: ["review"] },
    { id: "publish", title: "publish", gate: "human", rerun: "never", after: ["check"] },
  ] });
  await f.post("report", { id: created.record.id, callerSession: owner, itemId: "review", status: "completed" });
  let attempt = "";
  for (const verb of ["consume", "start", "finish"]) {
    const opId = crypto.randomUUID(), before = (await f.get(created.record.id)).record;
    const command = { id: before.id, callerSession: owner, opId, expectRevision: before.revision,
      ...(verb === "consume" ? { itemId: "review", status: "completed" } : { stepId: "check" }),
      ...(verb === "finish" && { status: "succeeded", attemptId: attempt }) };
    await f.rpc("drop-response", { kind: verb });
    await expect(f.post(verb, command)).rejects.toThrow();
    const committed = (await f.get(before.id)).record;
    const result = committed.ops.find((op: { opId: string }) => op.opId === opId).result;
    await f.post("add", { id: before.id, callerSession: owner, items: [{ id: `later-${verb}` }] });
    expect((await f.post(verb, command)).result).toEqual(result);
    expect((await f.get(before.id)).record.ops.filter((op: { opId: string }) => op.opId === opId)).toHaveLength(1);
    if (verb === "start") { attempt = opId; writeFileSync(join(f.state, "check-count"), "1"); }
  }
  await f.post("start", { id: created.record.id, callerSession: owner, stepId: "publish" }, 409);
  expect(readFileSync(join(f.state, "check-count"), "utf8")).toBe("1");
  expect(existsSync(join(f.state, "published"))).toBe(false);
}, 30_000);

integration("A4: ignored real PTY wake opens a durable no-progress decision without retyping", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "approved check", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test approval" }] });
  f.control("owner", { state: "idle", mode: "ignore" });
  await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(() => f.notes().length === 1, "continuation PTY wake");
  await Bun.sleep(500); await f.rpc("advance", { ms: 601_000 });
  await until(async () => (await f.get(created.record.id)).record.decisions.some((d: { reason: string }) => d.reason === "no_progress_after_wake"), "no-progress decision");
  expect(f.notes()).toHaveLength(1);

  const viewer = new WebSocket(`ws://127.0.0.1:${f.port}/ws/pty?session=owner`);
  try {
    await until(() => viewer.readyState === WebSocket.OPEN, "owner terminal connected");
    viewer.send(JSON.stringify({ type: "attach", cols: 80, rows: 24, prefillMode: "none" }));
    viewer.send(Buffer.from("go\r"));
    await until(async () => (await f.get(created.record.id)).record.decisions[0]?.resolution?.source === "viewer_submission", "viewer supersession");
    const resumed = (await f.get(created.record.id)).record;
    expect(resumed.steps).toEqual(created.record.steps);
    expect(resumed.decisions).toMatchObject([{ resolution: { by: "server", action: "superseded_by_progress" } }]);
    expect(f.notes()).toHaveLength(1);
  } finally { viewer.close(); }
}, 30_000);

integration("A4: a failed Enter preserves the pasted note without retyping", async () => {
  const f = await fixture(), owner = await f.parent("owner", "working", "claude");
  const created = await f.post("create", { callerSession: owner, goal: "check", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  await f.rpc("refuse-enter"); f.control("owner", { state: "idle", echo: true }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(async () => Object.values((await f.get(created.record.id)).record.wake.keys).some(key => (key as { sendOutcome?: string }).sendOutcome === "pasted_not_submitted"), "persist pasted-only result");
  await f.rpc("advance", { ms: 601_000 });
  await until(async () => (await f.get(created.record.id)).record.decisions.some((d: { reason: string }) => d.reason === "no_progress_after_wake"), "pasted-only no-progress decision");
  const writes = readFileSync(join(f.state, "inputs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(writes.filter(write => write.text.includes("[wolfpack] continuation"))).toHaveLength(1);
  // Existing ensureSubmitted retries Enter once, never the pasted text.
  expect(writes.filter(write => write.refused)).toHaveLength(2);
  expect(f.notes()).toHaveLength(0);
}, 30_000);

integration("A13: two real PTY turns without progress exhaust one key", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "check", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  f.control("owner", { state: "idle", mode: "turn" });
  await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  await until(() => f.notes().length === 1, "first wake");
  await until(async () => Object.values((await f.get(created.record.id)).record.wake.keys).some(key => (key as { sendOutcome?: string }).sendOutcome === "submitted"), "first observed working turn");
  await until(async () => (await f.get(created.record.id)).record.wake.owner.status === "working", "first working event applied");
  f.control("owner", { state: "idle" });
  await until(async () => (await f.get(created.record.id)).record.wake.owner.status === "settled", "first turn settled");
  await f.rpc("advance", { ms: 46_000 });
  await until(() => f.notes().length === 2, "second wake");
  await until(async () => Object.values((await f.get(created.record.id)).record.wake.keys).some(key => { const ledger = key as { attempts: number; phase: string; sendOutcome?: string }; return ledger.attempts === 2 && ledger.phase === "written" && ledger.sendOutcome === "submitted"; }), "second observed working turn");
  await until(async () => (await f.get(created.record.id)).record.wake.owner.status === "working", "second working event applied");
  f.control("owner", { state: "idle" });
  await until(async () => (await f.get(created.record.id)).record.decisions.some((d: { reason: string }) => d.reason === "no_progress_after_wake"), "exhausted wake decision");
  await f.rpc("advance", { ms: 601_000 });
  expect(f.notes()).toHaveLength(2);
}, 30_000);

integration("A9: disabled typed notes count settled time without writing", async () => {
  const f = await fixture({ typedNotes: false }), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "check", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  f.control("owner", { state: "idle" }); await Bun.sleep(350);
  await f.rpc("advance", { ms: 1_801_000 });
  const record = (await f.get(created.record.id)).record;
  expect(record.decisions).toContainEqual(expect.objectContaining({ reason: "wake_undelivered", detail: "not_writable" }));
  expect(f.notes()).toHaveLength(0);
}, 30_000);

integration("A9: no program status opens a decision and never writes", async () => {
  const f = await fixture(), owner = await f.parent("owner", "none");
  const created = await f.post("create", { callerSession: owner, goal: "check", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  await until(async () => (await f.get(created.record.id)).record.decisions.some((d: { reason: string }) => d.reason === "wake_undelivered"), "missing root decision");
  expect((await f.get(created.record.id)).record.decisions).toContainEqual(expect.objectContaining({ detail: "no_program_status" }));
  expect(f.notes()).toHaveLength(0);
}, 30_000);

integration("A10: an already settled owner wakes from report without a further timer fire", async () => {
  const f = await fixture(), owner = await f.parent(), child = await f.parent("child");
  const created = await f.post("create", { callerSession: owner, goal: "review", items: [{ id: "review", childSessionId: child, resultRef: join(f.state, "review.json") }] });
  f.control("owner", { state: "idle" }); await Bun.sleep(350); await f.rpc("advance", { ms: 61_000 });
  const before = await f.rpc("counters") as { timerFires: number };
  f.control("child", { report: created.record.id });
  await until(() => existsSync(join(f.state, "child.reported")), "child report while owner already settled");
  await until(() => f.notes().length === 1, "mutation-triggered wake");
  expect((await f.rpc("counters") as { timerFires: number }).timerFires).toBe(before.timerFires);
}, 30_000);

integration("A10: human create seeds the owner already idle before server start", async () => {
  const f = await fixture(), owner = await f.parent("owner", "idle");
  await f.crash(); await f.start();
  await f.post("create", { ownerSessionId: owner, goal: "check", steps: [{ id: "check", title: "check", gate: "approved", rerun: "safe", approvalRef: "test" }] });
  await f.rpc("counters"); await f.rpc("advance", { ms: 61_000 });
  await until(() => f.notes().length === 1, "seeded wake");
  expect((await f.rpc("counters") as { seedRequests: number }).seedRequests).toBe(1);
}, 30_000);

integration("A12: 30 hooked minutes without a trigger cause zero module evaluations or seed requests", async () => {
  const f = await fixture(), owner = await f.parent();
  await f.post("create", { callerSession: owner, goal: "waiting", items: [{ id: "review" }] });
  const before = await f.rpc("counters");
  await f.rpc("advance", { ms: 1_800_000 });
  expect(await f.rpc("counters")).toEqual(before);
  expect(f.notes()).toHaveLength(0);
}, 30_000);

integration("A5: startup comparison repairs an awaited child that exited during downtime", async () => {
  const f = await fixture(), owner = await f.parent("owner", "idle"), child = await f.parent("child");
  const created = await f.post("create", { callerSession: owner, goal: "review", items: [{ id: "review", childSessionId: child }] });
  await f.rpc("counters"); await f.crash(); f.control("child", { exit: true });
  await Bun.sleep(350); await f.start(); await f.rpc("table"); await f.rpc("advance", { ms: 61_000 });
  await until(async () => Boolean((await f.get(created.record.id)).record.wake.keys[`ended:review:${child}`]), "startup ended key");
  expect(f.notes()).toHaveLength(1);
}, 30_000);

integration("A11: a successful table repairs a lost child exit on the live connection", async () => {
  const f = await fixture(), owner = await f.parent("owner", "idle"), child = await f.parent("child");
  const created = await f.post("create", { callerSession: owner, goal: "review", items: [{ id: "review", childSessionId: child }] });
  await f.rpc("counters"); await f.rpc("advance", { ms: 61_000 });
  await f.rpc("drop", { kind: "session_exited", name: child }); f.control("child", { exit: true }); await Bun.sleep(350);
  await until(async () => Boolean((await f.get(created.record.id)).record.wake.keys[`ended:review:${child}`]), "repaired ended key", 5000);
  // The broker also clears program status on exit. The unchanged observer's
  // program-status pass reads the table before its next 5 s periodic pass.
  const audit = readFileSync(join(f.state, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const dropped = audit.findIndex(entry => entry.drop && entry.event.session_id === child);
  expect(dropped).toBeGreaterThanOrEqual(0);
  expect(audit.slice(dropped + 1).some(entry => entry.request === "list_sessions")).toBe(true);
}, 30_000);

integration("A11: a successful table repairs a lost idle event then honors settle grace", async () => {
  const f = await fixture(), owner = await f.parent();
  const created = await f.post("create", { callerSession: owner, goal: "review", items: [{ id: "review" }] });
  await f.post("report", { id: created.record.id, callerSession: owner, itemId: "review", status: "completed" });
  // The owner's "working" event schedules a program-status table pass 50 ms
  // later (PROGRAM_STATUS_REFRESH_DELAY_MS in session-observation.ts). If that
  // pass lists sessions after the idle change, it correctly observes idle and
  // wakes the owner, so no event would be lost. Wait for its list request; the
  // table RPC then waits for its response and drains pending seed reads.
  const audit = () => readFileSync(join(f.state, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  await until(() => {
    const entries = audit();
    const working = entries.find(entry => entry.event?.event === "program_status_changed" && entry.event.session_id === owner);
    const refreshAt = working ? working.event.program_status.updated_at_ms + 50 : Infinity;
    return entries.some(entry => entry.request === "list_sessions" && entry.at >= refreshAt);
  }, "program-status pass after the working event");
  await f.rpc("table");
  await f.rpc("drop", { kind: "program_status_changed", name: owner }); f.control("owner", { state: "idle" });
  // Advance as soon as the idle event is lost, to keep the real 5 s observer
  // pass out of the window between the lost event and the clock advance.
  await until(() => audit().some(entry => entry.drop && entry.event.session_id === owner), "lost idle event");
  await f.rpc("advance", { ms: 61_000 }); expect(f.notes()).toHaveLength(0);
  await f.rpc("table"); await f.rpc("advance", { ms: 46_000 });
  await until(() => f.notes().length === 1, "repaired settled wake");
  const record = (await f.get(created.record.id)).record;
  expect(record.wake.keys).toHaveProperty(`outcome:review:${record.items[0].gen}`);
}, 30_000);

integration("real timer: two overdue keys one second apart respect the 15 second delivery slot", async () => {
  const f = await fixture(), owner = await f.parent("owner", "idle");
  const due = Date.now() + 62_000;
  await f.post("create", { callerSession: owner, goal: "two reviews", items: [
    { id: "first", deadline: new Date(due).toISOString() },
    { id: "second", deadline: new Date(due + 1000).toISOString() },
  ] });
  await until(() => f.notes().length === 1, "first real-time deadline", 68_000);
  await until(() => f.notes().length === 2, "slot-free second deadline", 20_000);
  const notes = f.notes();
  expect(notes[1].at - notes[0].at).toBeGreaterThanOrEqual(14_900);
  expect(notes[1].at - notes[0].at).toBeLessThan(20_000);
  expect((await f.rpc("counters") as { timerFires: number }).timerFires).toBeGreaterThan(0);
}, 90_000);
