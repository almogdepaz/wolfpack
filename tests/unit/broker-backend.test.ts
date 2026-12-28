/**
 * BrokerBackend unit tests.
 *
 * Drives BrokerBackend against a fake broker client that records RPC calls
 * and produces canned ControlResponse values. No real socket, no real broker.
 */
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROKER_UNAVAILABLE_GRACE_MS,
  RECONCILED_KILL_LIMIT,
  BrokerBackend,
  SESSION_SUBMIT_SETTLE_MS,
  type BrokerClientApi,
} from "../../src/server/broker-backend";
import type { ControlResponse, OutputBinaryFrame, EventBody } from "../../src/broker/codec";
import {
  bindBrokerOutput,
  BrokerNotConnectedError,
  BrokerSubscribeError,
} from "../../src/broker/client";
import type { BrokerSnapshotSubscription, OutputSubscriber } from "../../src/broker/client";
import {
  DuplicateSessionError,
  UnsupportedTerminalKeyError,
  type SessionLifecycleEvent,
} from "../../src/server/backend";
import { createServerContext } from "../../src/server/context";
import { FakeWs } from "../fixtures/broker-viewer-socket";
import type { WebSocket as ViewerSocket } from "ws";
import { MockBackend } from "../../src/server/mock-backend";
import { SessionIdentityStore, sessionIdentityStorePath } from "../../src/server/session-identity";
import { SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS } from "../../src/session-prompt-contract";
import { SHELL } from "../../src/server/shell";
import { claudeChannelDropInContent } from "../../src/claude-integration";
import { renderSnapshotToAnsi } from "../../src/broker/snapshot-render";
import { EventBus } from "../../src/event-bus";
import type { WolfpackEvent } from "../../src/events-contract";
import { onProgramStatusChanged, onSessionTable } from "../../src/server/program-status-signal";

const SESSION_UUID_1 = "550e8400-e29b-41d4-a716-446655440000";
const SESSION_UUID_2 = "11111111-1111-1111-1111-111111111111";
const PRIOR_SESSION_IDENTITY_PATH = process.env.WOLFPACK_SESSION_IDENTITY_PATH;
const SUITE_ROOT = mkdtempSync(join(tmpdir(), "wolfpack-broker-backend-test-"));
const TEST_SESSION_IDENTITY_PATH = join(SUITE_ROOT, "session-identities.json");

interface RecordedRequest {
  method: string;
  params: unknown;
}

interface RecordedInput {
  sessionId: string;
  data: Uint8Array;
}

class FakeBrokerClient implements BrokerClientApi {
  requests: RecordedRequest[] = [];
  inputs: RecordedInput[] = [];
  /** Sessions currently in the active subscribe set on this fake. */
  activeSubscriptions = new Set<string>();
  /** Number of distinct subscribe RPCs observed (independent of the active set). */
  subscribeCallCount = 0;
  /** Last sinceSeq passed to subscribe, per sessionId. */
  subscribeSeqs = new Map<string, bigint | undefined>();
  /** Number of distinct unsubscribe RPCs observed. */
  unsubscribeCallCount = 0;
  /** Number of forced subscription cancellations observed. */
  cancelSubscriptionCallCount = 0;
  snapshotSubscriptionOwners = new Map<string, symbol>();
  /** Models a client whose transport is disconnected before subscribe mutates state. */
  disconnected = false;
  /** When set, the next subscribe() call rejects with this error then resets to null. */
  nextSubscribeError: Error | null = null;
  /** Per-session output subscribers registered via subscribeOutput. */
  outputSubs = new Map<string, Set<OutputSubscriber>>();
  /** Keyed by method name; return null/undefined to fall through to default. */
  handlers = new Map<string, (params: unknown) => ControlResponse | Promise<ControlResponse>>();
  /** When set, every request rejects with this error. */
  requestError: Error | null = null;
  /** When set, writeInput throws this error. */
  inputError: Error | null = null;
  /** Optional hook for output emitted synchronously with input. */
  onWriteInput: ((sessionId: string, data: Uint8Array) => void) | null = null;
  /** Optional gate used to prove input waits for subscribe readiness. */
  subscribeGate: Promise<void> | null = null;
  /** Optional gate used to prove unsubscribe completion barriers. */
  unsubscribeGate: Promise<void> | null = null;
  /** Last output sequence observed by the fake subscription. */
  outputSeqs = new Map<string, bigint>();
  /** Retained output frames replayed by a subsequent sinceSeq subscription. */
  outputHistory = new Map<string, OutputBinaryFrame[]>();

  readonly outputPeers = new Set<FakeBrokerClient>();
  openOutputConnection(id: string) {
    if (this.disconnected) throw new BrokerNotConnectedError();
    const peer = new FakeBrokerClient();
    peer.handlers = this.handlers;
    peer.outputHistory = this.outputHistory;
    peer.subscribeGate = this.subscribeGate;
    peer.nextSubscribeError = this.nextSubscribeError;
    this.nextSubscribeError = null;
    this.outputPeers.add(peer);
    return { ready: Promise.resolve(bindBrokerOutput(peer, id)), close: (notify?: () => void) => { this.outputPeers.delete(peer); notify?.(); } };
  }

  setHandler(method: string, h: (params: unknown) => ControlResponse | Promise<ControlResponse>): void {
    this.handlers.set(method, h);
  }

  async request(method: string, params: unknown = {}): Promise<ControlResponse> {
    this.requests.push({ method, params });
    if (this.requestError) throw this.requestError;
    const h = this.handlers.get(method);
    if (h) return await h(params);
    return okResp({ kind: method });
  }

  async snapshotSubscribe(
    sessionId: string,
    params: { scrollbackLines?: number; targetCols?: number } = {},
  ): Promise<BrokerSnapshotSubscription> {
    const rpcParams = {
      session_id: sessionId,
      scrollback_lines: params.scrollbackLines,
      ...(params.targetCols !== undefined && { target_cols: params.targetCols }),
    };
    return this.atomicSubscribe(sessionId, "snapshot_subscribe", rpcParams, async () => {
      const handler = this.handlers.get("snapshot_subscribe") ?? this.handlers.get("snapshot");
      return handler ? await handler(rpcParams) : okResp({ kind: "snapshot_subscribe" });
    });
  }

  /** Without a handler this models a broker that predates the method. */
  async snapshotSubscribeAnsi(
    sessionId: string,
    params: { scrollbackLines?: number; targetCols?: number; maxBytes: number },
  ): Promise<BrokerSnapshotSubscription> {
    const rpcParams = {
      session_id: sessionId,
      scrollback_lines: params.scrollbackLines,
      ...(params.targetCols !== undefined && { target_cols: params.targetCols }),
      max_bytes: params.maxBytes,
    };
    return this.atomicSubscribe(sessionId, "snapshot_subscribe_ansi", rpcParams, async () => {
      const handler = this.handlers.get("snapshot_subscribe_ansi");
      const response = handler ? await handler(rpcParams) : errResp("unknown_method", "unknown method: snapshot_subscribe_ansi");
      // Mirrors BrokerClient: a non-ok atomic response rejects.
      if (response.status !== "ok") {
        throw new BrokerSubscribeError(response.error?.code ?? "internal_error", response.error?.message ?? "failed");
      }
      return response;
    });
  }

  private async atomicSubscribe(
    sessionId: string,
    method: string,
    rpcParams: Record<string, unknown>,
    respond: () => Promise<ControlResponse>,
  ): Promise<BrokerSnapshotSubscription> {
    const owner = Symbol("snapshot subscription owner");
    this.snapshotSubscriptionOwners.set(sessionId, owner);
    this.activeSubscriptions.add(sessionId);
    this.requests.push({ method, params: rpcParams });
    try {
      if (this.requestError) throw this.requestError;
      const response = await respond();
      return {
        response,
        pending: true,
        discard: () => {},
        canReplayFrom: () => false,
        shareFrom: () => { throw new Error("fake has no retained cut"); },
        adopt: cb => this.subscribeOutput(sessionId, cb),
        cancel: async () => {
          if (this.snapshotSubscriptionOwners.get(sessionId) !== owner) return;
          this.snapshotSubscriptionOwners.delete(sessionId);
          await this.cancelSubscription(sessionId);
        },
      };
    } catch (error: unknown) {
      if (this.snapshotSubscriptionOwners.get(sessionId) === owner) {
        this.snapshotSubscriptionOwners.delete(sessionId);
        this.activeSubscriptions.delete(sessionId);
      }
      throw error;
    }
  }

  private readonly attempt = Symbol("fake wire attempt");
  liveAttempt(): symbol | undefined { return this.disconnected ? undefined : this.attempt; }

  isSubscribed(sessionId: string): boolean {
    return this.activeSubscriptions.has(sessionId);
  }

  writeInput(sessionId: string, data: Uint8Array): void {
    if (this.inputError) throw this.inputError;
    // Detach so callers can compare without aliasing concerns.
    const copy = new Uint8Array(data.length);
    copy.set(data);
    this.inputs.push({ sessionId, data: copy });
    this.onWriteInput?.(sessionId, copy);
  }

  subscribeOutput(sessionId: string, cb: OutputSubscriber): () => void {
    let set = this.outputSubs.get(sessionId);
    if (!set) {
      set = new Set();
      this.outputSubs.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      const s = this.outputSubs.get(sessionId);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) this.outputSubs.delete(sessionId);
    };
  }

  async subscribe(sessionId: string, opts?: { sinceSeq?: bigint; cancelOnFailure?: boolean }): Promise<ControlResponse> {
    if (this.disconnected) {
      if (opts?.cancelOnFailure) await this.cancelSubscription(sessionId);
      throw new BrokerNotConnectedError("broker disconnected");
    }
    this.snapshotSubscriptionOwners.delete(sessionId);
    this.subscribeCallCount++;
    this.subscribeSeqs.set(sessionId, opts?.sinceSeq);
    if (opts?.sinceSeq !== undefined) this.outputSeqs.set(sessionId, opts.sinceSeq);
    await this.subscribeGate;
    if (this.nextSubscribeError) {
      const err = this.nextSubscribeError;
      this.nextSubscribeError = null;
      if (opts?.cancelOnFailure) await this.cancelSubscription(sessionId);
      throw err;
    }
    this.activeSubscriptions.add(sessionId);
    if (opts?.sinceSeq !== undefined) {
      for (const frame of this.outputHistory.get(sessionId) ?? []) {
        if (frame.seq > opts.sinceSeq) this.deliver(frame);
      }
    }
    return okResp({ kind: "subscribe", ok: true, current_seq: 17 });
  }

  outputSequence(sessionId: string): bigint | undefined {
    return this.outputSeqs.get(sessionId);
  }

  async unsubscribe(sessionId: string): Promise<void> {
    this.snapshotSubscriptionOwners.delete(sessionId);
    this.unsubscribeCallCount++;
    await this.unsubscribeGate;
    this.activeSubscriptions.delete(sessionId);
  }

  async cancelSubscription(sessionId: string): Promise<void> {
    this.snapshotSubscriptionOwners.delete(sessionId);
    this.cancelSubscriptionCallCount++;
    this.activeSubscriptions.delete(sessionId);
  }

  async reconnect(): Promise<void> {
    this.disconnected = false;
    await Promise.all(Array.from(this.activeSubscriptions, (sessionId) => this.subscribe(sessionId)));
  }

  /** Push an output_binary frame to every subscriber for `sessionId`. */
  emit(sessionId: string, data: Uint8Array, seq = 1n): void {
    this.outputSeqs.set(sessionId, seq);
    const frame: OutputBinaryFrame = { sessionId, seq, data };
    const history = this.outputHistory.get(sessionId) ?? [];
    history.push(frame);
    this.outputHistory.set(sessionId, history);
    this.deliver(frame);
    for (const peer of this.outputPeers) {
      peer.outputSeqs.set(sessionId, seq);
      peer.deliver(frame);
    }
  }

  private deliver(frame: OutputBinaryFrame): void {
    const set = this.outputSubs.get(frame.sessionId);
    if (!set) return;
    for (const cb of set) cb(frame);
  }
}

function okResp(payload: Record<string, unknown>): ControlResponse {
  return { id: 0, status: "ok", payload: { kind: "ok", ...payload } };
}

function errResp(code: string, message = "boom"): ControlResponse {
  return { id: 0, status: "error", error: { code, message } };
}

function sessionInfo(overrides: Partial<{
  id: string;
  name: string;
  cwd: string;
  alive: boolean;
  env: Array<[string, string]>;
}> = {}) {
  return {
    id: overrides.id ?? SESSION_UUID_1,
    name: overrides.name ?? "agent",
    cwd: overrides.cwd ?? "/tmp/work",
    alive: overrides.alive ?? true,
    cols: 120,
    rows: 40,
    pid: 1234,
    started_at_ms: 1700000000000,
    exit_code: null,
    command: ["bash", "-l"],
    env: overrides.env ?? [],
  };
}

function styledSnapshot(lines: string[], scrollback: string[] = []) {
  return {
    snapshot: {
      session_id: SESSION_UUID_1,
      seq: 0,
      cols: 120,
      rows: 40,
      visible_screen: lines.map((l) => ({
        cells: l.split("").map((ch) => ({ ch, attrs: {} })),
      })),
      scrollback: scrollback.map((l) => ({
        cells: l.split("").map((ch) => ({ ch, attrs: {} })),
      })),
      cursor: { row: 0, col: 0, visible: true, shape: "block" as const },
      modes: {},
      scroll_region: { top: 0, bottom: 39 },
      title: null,
      captured_at_ms: 1700000000000,
    },
  };
}

const loadSettings = () => ({ agentCmd: "shell" });

let client: FakeBrokerClient;
let backend: BrokerBackend;

beforeEach(() => {
  process.env.WOLFPACK_SESSION_IDENTITY_PATH = TEST_SESSION_IDENTITY_PATH;
  rmSync(sessionIdentityStorePath(), { force: true });
  client = new FakeBrokerClient();
  backend = new BrokerBackend(client);
});

afterAll(() => {
  rmSync(SUITE_ROOT, { recursive: true, force: true });
  if (PRIOR_SESSION_IDENTITY_PATH === undefined) delete process.env.WOLFPACK_SESSION_IDENTITY_PATH;
  else process.env.WOLFPACK_SESSION_IDENTITY_PATH = PRIOR_SESSION_IDENTITY_PATH;
});

test.each(["input", "resize", "queued input", "pending takeover"])("viewer %s never follows a reused name when the exit frame is lost", async kind => {
  let id = SESSION_UUID_1;
  client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ id })] }));
  client.setHandler("resize", () => okResp({}));
  const context = createServerContext({ backend, config: null });
  const ws = new FakeWs();
  const gate = Promise.withResolvers<void>();
  if (kind === "queued input") client.subscribeGate = gate.promise;
  try {
    await backend.list();
    context.terminals.handlePtyWs(ws as unknown as ViewerSocket, "agent");
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    if (kind === "queued input") {
      expect(ws.hasJsonType("attach_ack")).toBe(true);
      ws.pushBinary(Buffer.from("a"));
    } else {
      await waitForReplies(ws.frames, 2);
      expect(ws.hasJsonType("pty_ready")).toBe(true);
      if (kind === "resize") ws.pushJson({ type: "resize", cols: 90, rows: 29, resizeId: 1 });
    }
    const challenger = new FakeWs();
    if (kind === "pending takeover") {
      context.terminals.handlePtyWs(challenger as unknown as ViewerSocket, "agent");
      challenger.pushJson({ type: "attach", cols: 90, rows: 29, prefillMode: "none" });
      expect(challenger.hasJsonType("attach_ack")).toBe(true);
    }
    id = SESSION_UUID_2;
    await backend.list();
    gate.resolve();
    if (kind === "pending takeover") {
      challenger.pushJson({ type: "take_control" });
      expect(challenger.hasJsonType("control_granted")).toBe(false);
      expect(challenger.readyState).not.toBe(1);
      return;
    }
    if (kind === "input") ws.pushBinary(Buffer.from("b"));
    const deadline = Date.now() + 1000;
    while (ws.readyState === 1 && Date.now() < deadline && !client.inputs.length && !ws.hasJsonType("resize_ack")) await Bun.sleep(5);
    expect(client.inputs).toEqual([]);
    expect(client.requests).not.toContainEqual({ method: "resize", params: { session_id: SESSION_UUID_2, cols: 90, rows: 29 } });
    expect(ws.readyState).not.toBe(1);
  } finally {
    gate.resolve();
    await context.close();
  }
});

test("replacement backends retain their context's memory identity store without sharing another context", async () => {
  const first = createServerContext({
    backend: new MockBackend(), config: null,
    sessionIdentityStore: new SessionIdentityStore(join(SUITE_ROOT, "first"), "memory"),
  });
  const second = createServerContext({
    backend: new MockBackend(), config: null,
    sessionIdentityStore: new SessionIdentityStore(join(SUITE_ROOT, "second"), "memory"),
  });
  const createdAt = "2026-01-01T00:00:00.000Z";
  first.sessionIdentityStore.capture({
    wolfpackSessionId: SESSION_UUID_1, wolfpackSessionName: "alpha",
    projectPath: "/tmp/work", agentKind: "shell", now: new Date(createdAt),
  });
  client.setHandler("list_sessions", () => okResp({
    sessions: [sessionInfo({ name: "alpha", id: SESSION_UUID_1 })],
  }));
  try {
    for (let connection = 0; connection < 2; connection++) {
      const replacement = new BrokerBackend(client, undefined, {
        sessionIdentityStore: () => first.sessionIdentityStore,
      });
      expect((await replacement.listSessionFacts())[0]?.identity?.createdAt).toBe(createdAt);
      expect(second.sessionIdentityStore.list()).toEqual([]);
    }
  } finally {
    await first.close();
    await second.close();
  }
});

describe("BrokerBackend.list", () => {
  test("continuation table hook reports only successful reads without extra requests", async () => {
    const tables: unknown[] = [];
    const stop = onSessionTable(facts => { tables.push(facts); });
    try {
      client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ id: SESSION_UUID_1 })] }));
      const facts = await backend.listSessionFacts();
      expect(tables).toEqual([facts]);
      expect(client.requests.map(request => request.method)).toEqual(["list_sessions"]);
      client.requestError = new Error("offline");
      await expect(backend.listSessionFacts()).rejects.toThrow("offline");
      expect(tables).toHaveLength(1);
    } finally { stop(); }
  });

  test("explicit continuation seed uses exactly one exact-ID session_info", async () => {
    client.setHandler("session_info", () => okResp({ session: { ...sessionInfo({ id: SESSION_UUID_1 }), program_status: { id: "", state: "idle", updated_at_ms: 123 } } }));
    expect(await backend.seedContinuationSession(SESSION_UUID_1)).toMatchObject({ sessionId: SESSION_UUID_1, alive: true, programStatus: { state: "idle", updatedAtMs: 123 } });
    expect(client.requests).toEqual([{ method: "session_info", params: { session_id: SESSION_UUID_1 } }]);
  });
  test("a continuation seed marks restricted sessions, and only those", async () => {
    for (const [value, restricted] of [["1", true], ["0", undefined]] as const) {
      client.setHandler("session_info", () => okResp({ session: sessionInfo({ id: SESSION_UUID_1, env: [["WOLFPACK_RESTRICTED_PI", value]] }) }));
      expect((await backend.seedContinuationSession(SESSION_UUID_1)).restricted).toBe(restricted);
    }
  });
  test("returns names from list_sessions and populates name→id index", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "alpha", id: SESSION_UUID_1 }),
                 sessionInfo({ name: "beta", id: SESSION_UUID_2 })],
    }));
    const names = await backend.list();
    expect(names).toEqual(["alpha", "beta"]);
    // Cached for sync sessionDir lookup
    expect(backend.sessionDir("alpha")).toBe("/tmp/work");
    expect(backend.sessionDir("beta")).toBe("/tmp/work");
    expect(backend.sessionDir("ghost")).toBeUndefined();
  });

  test("authoritative session facts retain broker-dead rows while list stays live-only", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [
        sessionInfo({ name: "alive-one", id: SESSION_UUID_1, alive: true }),
        sessionInfo({ name: "dead-one", id: SESSION_UUID_2, alive: false }),
      ],
    }));

    const facts = await backend.listSessionFacts();

    expect(facts).toEqual([
      expect.objectContaining({ name: "alive-one", alive: true, identity: expect.objectContaining({ wolfpackSessionId: SESSION_UUID_1 }) }),
      expect.objectContaining({ name: "dead-one", alive: false, identity: expect.objectContaining({ wolfpackSessionId: SESSION_UUID_2 }) }),
    ]);
    expect(await backend.list()).toEqual(["alive-one"]);
    expect(facts[0]).not.toHaveProperty("outputSequence");
    expect(backend.isSessionAlive("alive-one")).toBe(true);
    expect(backend.isSessionAlive("dead-one")).toBe(false);
  });

  test("projects the broker output sequence without requesting a snapshot", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [{ ...sessionInfo({ name: "sequenced", id: SESSION_UUID_1 }), output_seq: "42" }],
    }));

    const facts = await backend.listSessionFacts();

    expect(facts).toEqual([
      expect.objectContaining({ name: "sequenced", alive: true, outputSequence: "42" }),
    ]);
    expect(client.requests.map(request => request.method)).toEqual(["list_sessions"]);
  });

  test("projects the broker's root program status record and drops malformed ones", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [
        {
          ...sessionInfo({ name: "blocked", id: SESSION_UUID_1 }),
          program_status: { id: "", state: "blocked", kind: "permission", message: "Apply?", updated_at_ms: 5 },
        },
        {
          ...sessionInfo({ name: "garbled", id: SESSION_UUID_2 }),
          program_status: { id: "", state: "needs-input", updated_at_ms: 5 },
        },
      ],
    }));

    const facts = await backend.listSessionFacts();

    expect(facts.find((fact) => fact.name === "blocked")?.programStatus).toEqual({
      id: "",
      state: "blocked",
      kind: "permission",
      message: "Apply?",
      updatedAtMs: 5,
    });
    expect(facts.find((fact) => fact.name === "garbled")).not.toHaveProperty("programStatus");
  });

  test("prunes stale entries when broker drops a session", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "alpha", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    expect(backend.sessionDir("alpha")).toBe("/tmp/work");

    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    const names = await backend.list();
    expect(names).toEqual([]);
    expect(backend.sessionDir("alpha")).toBeUndefined();
    expect(backend.isSessionAlive("alpha")).toBe(false);
  });

  describe("restored parent inboxes", () => {
    let root: string;
    let restored: BrokerBackend;

    function reopen() {
      restored.childEvents.inbox.close();
      restored = new BrokerBackend(client);
      restored.childEvents.inbox.open({ root, storage: "sqlite" });
      return restored.childEvents.inbox;
    }

    beforeEach(() => {
      root = mkdtempSync(join(SUITE_ROOT, "inbox-"));
      restored = backend;
      restored.childEvents.inbox.open({ root, storage: "sqlite" });
      restored.childEvents.inbox.append(SESSION_UUID_1, { message: "before restart" });
      reopen();
    });

    afterEach(() => {
      restored.childEvents.inbox.close();
      rmSync(root, { recursive: true, force: true });
    });

    test("the first authoritative broker table retains a live parent's persisted rows", async () => {
      client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "parent", id: SESSION_UUID_1 })] }));
      expect(await restored.list()).toEqual(["parent"]);
      const inbox = reopen();
      expect(inbox.list(SESSION_UUID_1)).toMatchObject([{ seq: 1, message: "before restart" }]);
      expect(inbox.append(SESSION_UUID_1, { message: "after restart" }).seq).toBe(2);
    });

    test("an empty first table after a reboot durably removes the absent parent's rows", async () => {
      client.setHandler("list_sessions", () => okResp({ sessions: [] }));
      expect(await restored.listSessionFacts()).toEqual([]);
      expect(reopen().list(SESSION_UUID_1)).toEqual([]);
    });

    test("opening, waiting for the first table and a failed read leave persisted rows intact", async () => {
      const table = Promise.withResolvers<ControlResponse>();
      client.setHandler("list_sessions", () => table.promise);
      const retained = [{ seq: 1, message: "before restart" }];
      expect(restored.childEvents.inbox.list(SESSION_UUID_1)).toMatchObject(retained);
      const cleanup = restored.cleanupOrphans();
      await Promise.resolve();
      expect(client.requests.some(request => request.method === "list_sessions")).toBe(true);
      expect(restored.childEvents.inbox.list(SESSION_UUID_1)).toMatchObject(retained);
      table.resolve(errResp("internal_error", "broker not ready"));
      await cleanup;
      expect(reopen().list(SESSION_UUID_1)).toMatchObject(retained);
    });

    test("a parent exit frame removes persisted rows without waiting for a broker table", () => {
      restored.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
      expect(reopen().list(SESSION_UUID_1)).toEqual([]);
    });
  });

  test("authoritative lists reconcile inboxes after missed exits and backend replacement", async () => {
    backend.childEvents.inbox.clear(SESSION_UUID_1); backend.childEvents.inbox.clear(SESSION_UUID_2);
    try {
      client.setHandler("list_sessions", () => okResp({ sessions: [
        sessionInfo({ name: "parent", id: SESSION_UUID_1 }),
        sessionInfo({ name: "other", id: SESSION_UUID_2 }),
      ] }));
      expect((await backend.inspectSession(SESSION_UUID_1)).ok).toBe(true);
      backend.childEvents.inbox.append(SESSION_UUID_1, { message: "missed exit" });
      backend.childEvents.inbox.append(SESSION_UUID_2, { message: "still live" });
      client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "other", id: SESSION_UUID_2 })] }));
      // A replacement backend has no old name/id cache and receives no exit frame.
      const replacement = new BrokerBackend(client, undefined, { childEvents: backend.childEvents });
      expect(await replacement.list()).toEqual(["other"]);
      expect(backend.childEvents.inbox.list(SESSION_UUID_1)).toEqual([]);
      expect(backend.childEvents.inbox.list(SESSION_UUID_2)).toEqual([expect.objectContaining({ message: "still live" })]);
      client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "other", id: SESSION_UUID_2, alive: false })] }));
      await replacement.listSessionFacts();
      expect(backend.childEvents.inbox.list(SESSION_UUID_2)).toEqual([]);
    } finally { backend.childEvents.inbox.clear(SESSION_UUID_1); backend.childEvents.inbox.clear(SESSION_UUID_2); }
  });

  test("failed lists and unavailable inspections preserve parent inboxes", async () => {
    backend.childEvents.inbox.clear(SESSION_UUID_1);
    try {
      backend.childEvents.inbox.append(SESSION_UUID_1, { message: "keep while unavailable" });
      client.setHandler("list_sessions", () => errResp("internal_error", "offline"));
      await expect(backend.list()).rejects.toThrow(/internal_error/);
      await expect(backend.inspectSession(SESSION_UUID_1)).rejects.toThrow(/internal_error/);
      expect(backend.childEvents.inbox.list(SESSION_UUID_1)).toHaveLength(1);
      client.requestError = new BrokerNotConnectedError();
      await expect(backend.listSessionFacts()).rejects.toThrow();
      expect(backend.childEvents.inbox.list(SESSION_UUID_1)).toHaveLength(1);
    } finally { backend.childEvents.inbox.clear(SESSION_UUID_1); }
  });

  test("propagates broker errors", async () => {
    client.setHandler("list_sessions", () => errResp("internal_error", "broker exploded"));
    await expect(backend.list()).rejects.toThrow(/internal_error/);
  });
});

test("raw UUID lifecycle facts and inbox cleanup precede deferred public kill classification", async () => {
  const publicReasons: string[] = [];
  const observed: SessionLifecycleEvent[] = [];
  const exactBackend = new BrokerBackend(client, event => {
    if (event.kind === "session.exited") publicReasons.push(event.reason);
  });
  let settleKill!: (response: ControlResponse) => void;
  client.setHandler("kill_session", () => new Promise(resolve => { settleKill = resolve; }));
  const unsubscribe = exactBackend.onSessionLifecycleById(SESSION_UUID_1, event => observed.push(event));
  const kill = exactBackend.killSessionById(SESSION_UUID_1);
  try {
    exactBackend.childEvents.inbox.append(SESSION_UUID_1, { message: "before exit" });
    exactBackend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_2, exit_code: 0 });
    expect(observed).toEqual([]);
    publicReasons.length = 0;
    exactBackend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
    expect(exactBackend.childEvents.inbox.list(SESSION_UUID_1)).toEqual([]);
    expect(observed).toEqual([{ kind: "exited", exitCode: 0, signal: undefined }]);
    expect(publicReasons).toEqual([]);
    unsubscribe(); unsubscribe();
    exactBackend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
    expect(observed).toHaveLength(1);
    settleKill(okResp({ kind: "kill_session" }));
    await kill;
    expect(publicReasons).toEqual(["killed"]);
  } finally {
    unsubscribe(); settleKill(okResp({ kind: "kill_session" })); await kill.catch(() => {});
    exactBackend.childEvents.inbox.clear(SESSION_UUID_1);
  }
});

describe("child exits from the lifecycle and the session table", () => {
  const parentId = "22222222-2222-4222-8222-222222222222";
  const parentSession = { wolfpackSessionId: parentId, wolfpackSessionName: "lead" };
  let kinds: string[] = [];
  let childEvents: Array<Record<string, unknown>> = [];
  let exactBackend: BrokerBackend;

  function track(id = SESSION_UUID_1, name = "worker"): void {
    exactBackend.childEvents.observeChildSession({
      sessionId: id,
      name,
      parentSession,
      alive: true,
      runtimeState: {
        state: "working", authority: "program", freshness: "fresh", source: "program-status", label: "working",
        stale: false, observedAt: "t", changedAt: "t", transitionSequence: 1, unseen: false,
      },
      rendered: "compiling\nfailed: 2 tests",
    }, () => {});
  }

  /** The parent stays live in every table, so its inbox is kept. */
  function table(...sessions: Array<{ id: string; name: string; alive: boolean }>): void {
    const rows = [{ id: parentId, name: "lead", alive: true }, ...sessions];
    client.setHandler("list_sessions", () => okResp({ sessions: rows.map(session => sessionInfo(session)) }));
  }

  beforeEach(() => {
    kinds = [];
    childEvents = [];
    exactBackend = new BrokerBackend(client, event => {
      kinds.push(event.kind);
      if (event.kind === "child_event") childEvents.push(event.childEvent as unknown as Record<string, unknown>);
    });
  });

  test("lifecycle before the table read: one exited with the exit code, then the dead and absent table add nothing", async () => {
    track();
    exactBackend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 3 });
    table({ id: SESSION_UUID_1, name: "worker", alive: false });
    await exactBackend.listSessionFacts();
    table();
    await exactBackend.listSessionFacts();
    expect(kinds.filter(kind => kind !== "session.created")).toEqual(["child_event", "session.exited"]);
    expect(childEvents).toEqual([expect.objectContaining({
      event: "exited", reason: "exit", exitCode: 3, state: "working", childSessionId: SESSION_UUID_1,
      parentSessionId: parentId, lastLines: ["compiling", "failed: 2 tests"],
    })]);
    expect(exactBackend.childEvents.inbox.list(parentId)).toEqual([expect.objectContaining({ message: "exited (exit code 3)", from: "worker" })]);
  });

  test("table read before the lifecycle: a confirmed dead child is exited once; the late exit frame adds only the public event", async () => {
    track();
    table({ id: SESSION_UUID_1, name: "worker", alive: false });
    await exactBackend.listSessionFacts();
    await exactBackend.listSessionFacts();
    exactBackend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 3 });
    expect(kinds.filter(kind => kind !== "session.created")).toEqual(["child_event", "session.exited"]);
    expect(childEvents).toEqual([expect.objectContaining({
      event: "exited", reason: "exit", state: "working", lastLines: ["compiling", "failed: 2 tests"],
    })]);
    expect(childEvents[0]).not.toHaveProperty("exitCode");
  });

  test("an exit missed during a disconnect is recovered from the dead table, and a child gone from the table is exited too", async () => {
    track(SESSION_UUID_1, "worker");
    track(SESSION_UUID_2, "helper");
    // The broker client was disconnected: no exit frame ever arrives.
    client.requestError = new Error("broker disconnected");
    await expect(exactBackend.listSessionFacts()).rejects.toThrow("broker disconnected");
    client.requestError = null;
    // Unavailable facts are not terminal: nothing was reported.
    expect(childEvents).toEqual([]);
    table({ id: SESSION_UUID_1, name: "worker", alive: false });
    await exactBackend.listSessionFacts();
    expect(childEvents.map(event => [event.childName, event.event, event.reason])).toEqual([
      ["worker", "exited", "exit"],
      ["helper", "exited", "exit"],
    ]);
    table();
    await exactBackend.listSessionFacts();
    expect(childEvents).toHaveLength(2);
  });

  test("a child listed dead while its kill reply is outstanding waits for the reply and reports killed", async () => {
    track();
    let settleKill!: (response: ControlResponse) => void;
    client.setHandler("kill_session", () => new Promise<ControlResponse>(resolve => { settleKill = resolve; }));
    const kill = exactBackend.killSessionById(SESSION_UUID_1);
    table({ id: SESSION_UUID_1, name: "worker", alive: false });
    await exactBackend.listSessionFacts();
    expect(childEvents).toEqual([]);
    settleKill(okResp({ kind: "kill_session" }));
    await kill;
    // The exit frame was lost; the next table read reports the kill.
    await exactBackend.listSessionFacts();
    expect(childEvents.map(event => [event.event, event.reason])).toEqual([["exited", "killed"]]);
    exactBackend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, signal: 1 });
    expect(childEvents).toHaveLength(1);
    expect(kinds).toEqual(["child_event", "session.exited"]);
  });

  test("a table read that started before a child was created does not report it as gone", async () => {
    let releaseList!: () => void;
    const listGate = new Promise<void>(resolve => { releaseList = resolve; });
    client.setHandler("list_sessions", async () => { await listGate; return okResp({ sessions: [] }); });
    const listing = exactBackend.listSessionFacts();
    await Promise.resolve();
    client.setHandler("create_session", () => okResp({ session: sessionInfo({ name: "fresh-child", id: SESSION_UUID_1 }) }));
    await exactBackend.createSession("fresh-child", "/tmp/proj", "claude", loadSettings, { agentKind: "claude", parentSession });
    releaseList();
    await listing;
    expect(childEvents).toEqual([]);
  });
});

test("a child created through the backend reports its first event state, but a restored child does not", async () => {
  const parentId = "22222222-2222-4222-8222-222222222222";
  backend.childEvents.inbox.clear(parentId);
  const parentSession = { wolfpackSessionId: parentId, wolfpackSessionName: "lead" };
  const blocked = {
    state: "needs-input", authority: "program", freshness: "fresh", source: "program-status", label: "needs input",
    stale: false, observedAt: "t", changedAt: "t", transitionSequence: 1, unseen: false,
  } as const;
  try {
    client.setHandler("create_session", () => okResp({ session: sessionInfo({ name: "fresh-child", id: SESSION_UUID_1 }) }));
    await backend.createSession("fresh-child", "/tmp/proj", "claude", loadSettings, { agentKind: "claude", parentSession });
    backend.childEvents.observeChildSession({ sessionId: SESSION_UUID_1, name: "fresh-child", parentSession, alive: true, runtimeState: blocked }, () => {});
    // Not created by this process (restart recovery): the first sight is a baseline.
    backend.childEvents.observeChildSession({ sessionId: SESSION_UUID_2, name: "restored-child", parentSession, alive: true, runtimeState: blocked }, () => {});
    expect(backend.childEvents.inbox.list(parentId)).toEqual([expect.objectContaining({ from: "fresh-child", message: expect.stringContaining("blocked") })]);
  } finally {
    backend.childEvents.inbox.clear(parentId);
    }
});

describe("BrokerBackend.inspectSession", () => {
  test("pinned inspection ignores another session named after the original UUID", async () => {
    const collision = sessionInfo({ name: SESSION_UUID_1, id: SESSION_UUID_2 });
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "parent", id: SESSION_UUID_1 }), collision] }));
    expect(await backend.inspectSession(SESSION_UUID_1)).toEqual({ ok: false, code: "AMBIGUOUS" });
    expect(await backend.inspectSession(SESSION_UUID_1, { exactId: true })).toMatchObject({ ok: true, session: "parent", sessionId: SESSION_UUID_1 });
    client.setHandler("list_sessions", () => okResp({ sessions: [collision] }));
    expect(await backend.inspectSession(SESSION_UUID_1, { exactId: true })).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  test("resolves a dead session from the broker-authoritative table before active-list filtering", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({
        name: "dead-agent",
        id: SESSION_UUID_1,
        alive: false,
        cwd: "/tmp/dead-project",
        env: [["WOLFPACK_AGENT_KIND", "pi"]],
      })],
    }));

    expect(await backend.inspectSession(SESSION_UUID_1)).toEqual({
      ok: true,
      session: "dead-agent",
      sessionId: SESSION_UUID_1,
      projectPath: "/tmp/dead-project",
      harness: "pi",
      alive: false,
    });
  });
});

describe("BrokerBackend.createSession", () => {
  test("a ChatGPT approval cannot be attached to a host session", async () => {
    client.setHandler("create_session", () => okResp({ session: sessionInfo() }));
    await expect(backend.createSession("test", "/tmp/work", "pi", loadSettings, {
      chatgptApproval: "321afaae-5741-474a-864c-b972fb3b0459",
    })).rejects.toThrow();
    expect(client.requests.some(r => r.method === "create_session")).toBe(false);
  });

  test("restricted Pi cannot fall through to the host shell when configuration is absent", async () => {
    const previous = process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    delete process.env.WOLFPACK_RESTRICTED_PI_CONFIG;
    try {
      client.setHandler("create_session", () => okResp({ session: sessionInfo() }));
      await expect(backend.createSession("test", "/tmp/work", "pi", loadSettings, { restricted: true })).rejects.toThrow();
      await expect(backend.createSession("test", "/tmp/work", "pi", loadSettings, { restricted: true, autonomous: true })).rejects.toThrow("interactive top-level Pi");
      expect(client.requests.some(r => r.method === "create_session")).toBe(false);
    } finally {
      if (previous !== undefined) process.env.WOLFPACK_RESTRICTED_PI_CONFIG = previous;
    }
  });

  test.each(["exit", "table", "disconnect", "kill"])("model trial loses authority on %s, never on an unrelated UUID", async reason => {
    let closed = false;
    const trial = {
      sessionId: SESSION_UUID_1, model: "gpt-test", profile: "personal", working: true,
      get closed() { return closed; },
      claim(): never { throw Error("already active"); },
      activate(): never { throw Error("already active"); },
      close() { closed = true; },
    };
    const bound = new BrokerBackend(client, undefined, { restrictedPlanTrial: trial });
    bound.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_2 });
    await bound.killSessionById(SESSION_UUID_2);
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo()] }));
    await bound.list();
    expect(closed).toBe(false);
    if (reason === "table") {
      client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ id: SESSION_UUID_2 })] }));
      await bound.list();
    } else if (reason === "disconnect") {
      bound.handleBrokerDisconnected();
      bound.handleBrokerConnected();
    } else if (reason === "exit") {
      bound.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1 });
    } else {
      client.requestError = new Error("lost kill response");
      await expect(bound.killSessionById(SESSION_UUID_1)).rejects.toThrow("lost kill response");
    }
    expect(closed).toBe(true);
  });

  test("Settings sees the session with model access and can stop only that one", () => {
    let closed = false;
    let graceful: boolean | undefined;
    const trial = {
      sessionId: SESSION_UUID_1, model: "gpt-test", profile: "personal", working: true,
      get closed() { return closed; },
      claim(): never { throw Error("already active"); },
      activate(): never { throw Error("already active"); },
      close(gracefully?: boolean) { closed = true; graceful = gracefully; },
    };
    const bound = new BrokerBackend(client, undefined, { restrictedPlanTrial: trial });
    expect(bound.restrictedPlanAccess()).toEqual({ sessionId: SESSION_UUID_1, model: "gpt-test", profile: "personal", working: true });
    expect(bound.stopRestrictedPlan(SESSION_UUID_2)).toBe(false);
    expect(closed).toBe(false);
    expect(bound.stopRestrictedPlan(SESSION_UUID_1)).toBe(true);
    expect([closed, graceful]).toEqual([true, false]);
    expect(bound.restrictedPlanAccess()).toBeUndefined();
    expect(bound.stopRestrictedPlan(SESSION_UUID_1)).toBe(false);
  });

  test("restricted Pi identity follows broker UUIDs across server recovery and name reuse", async () => {
    const env: Array<[string, string]> = [["WOLFPACK_AGENT_KIND", "pi"], ["WOLFPACK_RESTRICTED_PI", "1"]];
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ env })] }));
    expect((await backend.listSessionFacts())[0]?.identity).toMatchObject({ restricted: true, agentKind: "pi" });
    expect((await backend.listIdentities()).agent?.restricted).toBe(true);
    expect(await backend.inspectSession(SESSION_UUID_1)).toMatchObject({ restricted: true, harness: "pi" });
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ id: SESSION_UUID_2 })] }));
    expect((await backend.listSessionFacts())[0]?.identity?.restricted).toBeUndefined();
  });

  test("issues create_session with shell command for 'shell' agent and caches id", async () => {
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "newone", id: SESSION_UUID_1 }),
    }));
    await backend.createSession("newone", "/tmp/proj", "shell", loadSettings);
    const create = client.requests.find((r) => r.method === "create_session");
    expect(create).toBeDefined();
    const params = create!.params as { name: string; cwd: string; command: string[]; env: Array<[string, string]>; cols: number; rows: number };
    expect(params.name).toBe("newone");
    expect(params.cwd).toBe("/tmp/proj");
    expect(params.command[0]).toMatch(/sh|bash|zsh/);
    expect(params.command[1]).toBe("-lic");
    expect(params.cols).toBeGreaterThan(0);
    expect(params.rows).toBeGreaterThan(0);
    const envKeys = params.env.map(([k]) => k);
    expect(params.env).toContainEqual(["TERM", "xterm-256color"]);
    expect(params.env).toContainEqual(["COLORTERM", "truecolor"]);
    expect(params.env).toContainEqual(["WOLFPACK_PROJECT_DIR", "/tmp/proj"]);
    expect(params.env).toContainEqual(["WOLFPACK_SESSION_NAME", "newone"]);
    expect(envKeys).toContain("WOLFPACK_AGENT_KIND");
    // sessionDir is now resolvable without another list call
    expect(backend.sessionDir("newone")).toBe("/tmp/work");
  });

  test("launches the cursor harness through agent while preserving cursor identity and custom commands", async () => {
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "cursor-one", id: SESSION_UUID_1 }),
    }));
    await backend.createSession("cursor-one", "/tmp/proj", "cursor", loadSettings);

    const cursorCreate = client.requests.find((request) => request.method === "create_session");
    const cursorParams = cursorCreate?.params as { command: string[]; env: Array<[string, string]> };
    expect(cursorParams.command[2]).toContain("; agent; exec");
    expect(cursorParams.command[2]).not.toContain("; cursor; exec");
    expect(cursorParams.env).toContainEqual(["WOLFPACK_AGENT_KIND", "cursor"]);

    client.requests = [];
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "custom-one", id: SESSION_UUID_2 }),
    }));
    await backend.createSession("custom-one", "/tmp/proj", "cursor-custom", loadSettings);

    const customCreate = client.requests.find((request) => request.method === "create_session");
    const customParams = customCreate?.params as { command: string[]; env: Array<[string, string]> };
    expect(customParams.command[2]).toContain("; cursor-custom; exec");
    expect(customParams.env).toContainEqual(["WOLFPACK_AGENT_KIND", "custom"]);
  });

  test("captures launch identity without terminal prose scraping", async () => {
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "codex-one", id: SESSION_UUID_1 }),
    }));
    await backend.createSession("codex-one", "/tmp/proj", "codex", loadSettings);

    const identities = await backend.listIdentities();
    expect(identities["codex-one"]).toMatchObject({
      wolfpackSessionId: SESSION_UUID_1,
      wolfpackSessionName: "codex-one",
      projectPath: "/tmp/proj",
      agentKind: "codex",
    });
    expect(identities["codex-one"]).not.toHaveProperty("alive");
    expect(identities["codex-one"]).not.toHaveProperty("lastLine");
  });

  test("passes an initial instruction as an opaque harness argv value", async () => {
    const initialPrompt = "review '$(touch /tmp/not-executed)' \"$HOME\"; done";
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "prompted", id: SESSION_UUID_1 }),
    }));

    await backend.createSession(
      "prompted",
      "/tmp/proj",
      "pi",
      loadSettings,
      { agentKind: "pi", initialPrompt },
    );

    const create = client.requests.find((request) => request.method === "create_session");
    const params = create?.params as { command: string[]; env: Array<[string, string]> };
    expect(params.command.slice(3)).toEqual(["wolfpack-agent", initialPrompt]);
    expect(params.command[2]).toContain('pi "$1"');
    expect(params.command[2]).not.toContain(initialPrompt);
    expect(params.env.flat()).not.toContain(initialPrompt);
  });

  test("passes pi model selection as an opaque native --model argv value", async () => {
    const model = "openrouter/$(touch /tmp/not-executed); echo $HOME";
    const initialPrompt = "review the diff";
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "modeled", id: SESSION_UUID_1 }),
    }));

    await backend.createSession(
      "modeled",
      "/tmp/proj",
      "pi",
      loadSettings,
      { agentKind: "pi", model, initialPrompt },
    );

    const create = client.requests.find((request) => request.method === "create_session");
    const params = create?.params as { command: string[]; env: Array<[string, string]> };
    expect(params.command.slice(3)).toEqual(["wolfpack-agent", model, initialPrompt]);
    expect(params.command[2]).toContain('pi --model "$1" "$2"');
    expect(params.command[2]).not.toContain(model);
    expect(params.env.flat()).not.toContain(model);
  });

  test.each([
    [undefined, false],
    ["inherit", false],
    ["isolated", true],
  ] as const)("launches task workers with explicit %s extension policy argv and no initial prompt", async (extensionPolicy, expectsNoExtensions) => {
    const executable = "/opt/homebrew/bin/pi";
    const extension = "/Users/home/.pi/agent/npm/node_modules/@sgtbeatdown/wolfpack-tasks/src/extension.ts";
    const model = "openai-codex/gpt-5.6-terra";
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "worker", id: SESSION_UUID_1 }),
    }));

    await backend.createSession("worker", "/tmp/worktree", "pi", loadSettings, {
      agentKind: "pi",
      model,
      taskWorker: { executable, extension, ...(extensionPolicy === undefined ? {} : { extensionPolicy }) },
    });

    const create = client.requests.find((request) => request.method === "create_session");
    const params = create?.params as { command: string[]; env: Array<[string, string]> };
    const workerArgs = [
      "wolfpack-agent",
      executable,
      ...(expectsNoExtensions ? ["--no-extensions"] : []),
      "--extension",
      extension,
      "--model",
      model,
    ];
    const shellCommand = params.command[2];
    expect(params.command).toEqual([SHELL, "-lic", shellCommand, ...workerArgs]);
    expect(shellCommand).toContain('exec "$@"');
    expect(params.command.includes("--no-extensions")).toBe(expectsNoExtensions);
    expect(shellCommand).not.toContain(executable);
    expect(shellCommand).not.toContain(extension);
    expect(params.env.filter(([key]) => key.endsWith("_TASK_WORKER"))).toEqual([["WOLFPACK_TASK_WORKER", "1"]]);
  });

  describe("Claude task integration", () => {
    const channelSpec = "plugin:wolfpack-tasks@wolfpack-tasks";
    const priorPort = process.env.WOLFPACK_PORT;
    beforeEach(() => {
      process.env.WOLFPACK_PORT = "18790";
      client.setHandler("create_session", () => okResp({
        session: sessionInfo({ name: "claude-one", id: SESSION_UUID_1 }),
      }));
    });
    afterEach(() => {
      if (priorPort === undefined) delete process.env.WOLFPACK_PORT;
      else process.env.WOLFPACK_PORT = priorPort;
    });

    function backendWithIntegration(enabled: boolean): BrokerBackend {
      return new BrokerBackend(client, undefined, { claudeTaskIntegration: () => enabled });
    }

    function createParams(): { command: string[]; env: Array<[string, string]> } {
      return client.requests.find((request) => request.method === "create_session")?.params as {
        command: string[]; env: Array<[string, string]>;
      };
    }

    describe("default gate: config flag and current managed drop-in", () => {
      const configPath = join(process.env.WOLFPACK_DIR!, "config.json");
      let dropInRoot = "";
      beforeEach(() => {
        dropInRoot = mkdtempSync(join(tmpdir(), "wolfpack-claude-dropin-"));
        writeFileSync(configPath, JSON.stringify({ devDir: "/tmp", port: 18790, claudeTaskIntegration: true }));
      });
      afterEach(() => {
        rmSync(configPath, { force: true });
        rmSync(dropInRoot, { recursive: true, force: true });
      });

      test("a valid drop-in adds --channels", async () => {
        writeFileSync(join(dropInRoot, "wolfpack.json"), claudeChannelDropInContent());
        await new BrokerBackend(client, undefined, { claudeManagedSettingsDropIn: { directory: dropInRoot } }).createSession("claude-one", "/tmp/proj", "claude", loadSettings);
        expect(createParams().command.slice(3)).toEqual(["wolfpack-agent", channelSpec]);
        expect(createParams().env).toContainEqual(["WOLFPACK_PORT", "18790"]);
      });

      for (const [name, content] of [
        ["absent", undefined],
        ["malformed", "{not json"],
        ["channels disabled", JSON.stringify({ channelsEnabled: false, allowedChannelPlugins: [{ plugin: "wolfpack-tasks", marketplace: "wolfpack-tasks" }] })],
        ["wrong allowlist", JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [] })],
      ] as const) {
        test(`a ${name} drop-in launches claude without --channels`, async () => {
          if (content !== undefined) writeFileSync(join(dropInRoot, "wolfpack.json"), content);
          await new BrokerBackend(client, undefined, { claudeManagedSettingsDropIn: { directory: dropInRoot } }).createSession("claude-one", "/tmp/proj", "claude", loadSettings);
          const params = createParams();
          expect(params.command).toHaveLength(3);
          expect(params.command[2]).toContain("; claude; exec");
          expect(params.env.map(([key]) => key)).not.toContain("WOLFPACK_PORT");
        });
      }
    });

    test("off: the stock claude launch is unchanged", async () => {
      await backendWithIntegration(false).createSession("claude-one", "/tmp/proj", "claude", loadSettings);
      const params = createParams();
      expect(params.command).toHaveLength(3);
      expect(params.command[2]).toContain("; claude; exec");
      expect(params.env.map(([key]) => key)).not.toContain("WOLFPACK_PORT");
    });

    test("off: a stock claude prompt stays one positional argument", async () => {
      await backendWithIntegration(false).createSession("claude-one", "/tmp/proj", "claude", loadSettings, {
        agentKind: "claude", initialPrompt: "review the diff",
      });
      const params = createParams();
      expect(params.command[2]).toContain('; clear; claude "$1"; exec');
      expect(params.command.slice(3)).toEqual(["wolfpack-agent", "review the diff"]);
    });

    test.each(["pi", "claude", "codex"] as const)("requests the autonomy skill lazily in one %s user prompt", async harness => {
      const prompt = "review the \"diff\"; $(echo no)\n--config";
      await backendWithIntegration(true).createSession("owner", "/tmp/proj", harness, loadSettings, {
        agentKind: harness, autonomous: true, initialPrompt: prompt,
      });
      const { command, env } = createParams();
      expect(command[2]).toContain(harness === "claude"
        ? 'claude --channels "$1" -- "$2";' : `${harness} "$1";`);
      const input = command.at(-1)!;
      expect(command.slice(3)).toEqual(["wolfpack-agent", ...(harness === "claude" ? [channelSpec] : []), input]);
      expect(input).toContain("wolfpack-autonomy");
      expect(input).toContain("wolfpack autonomy");
      expect(input.endsWith("\n\n" + prompt)).toBe(true);
      expect(input.length).toBeLessThan(prompt.length + 256);
      expect(env.flat()).not.toContain(input);
      expect(command[2]).not.toContain(prompt);
    });

    test("autonomy without an objective asks the agent to wait", async () => {
      await backendWithIntegration(false).createSession("owner", "/tmp/proj", "claude", loadSettings, {
        agentKind: "claude", autonomous: true,
      });
      const { command } = createParams();
      expect(command[2]).toContain('claude "$1"; exec');
      expect(command).toHaveLength(5);
      expect(command[4]).toContain("wolfpack-autonomy");
      expect(command[4]).toContain("Wait for my objective");
    });

    test("on: the stock claude launch without a prompt adds only --channels", async () => {
      await backendWithIntegration(true).createSession("claude-one", "/tmp/proj", "claude", loadSettings);
      const params = createParams();
      expect(params.command[2]).toContain('; clear; claude --channels "$1"; exec');
      expect(params.command.slice(3)).toEqual(["wolfpack-agent", channelSpec]);
    });

    test("on: the stock claude launch adds --channels as argv and WOLFPACK_PORT", async () => {
      // --channels takes several values, so `--` stops it from consuming the prompt.
      await backendWithIntegration(true).createSession("claude-one", "/tmp/proj", "claude", loadSettings, {
        agentKind: "claude", initialPrompt: "review the diff",
      });
      const params = createParams();
      expect(params.command[2]).toContain('; clear; claude --channels "$1" -- "$2"; exec');
      expect(params.command.slice(3)).toEqual(["wolfpack-agent", channelSpec, "review the diff"]);
      expect(params.env).toContainEqual(["WOLFPACK_PORT", "18790"]);
      expect(params.env.map(([key]) => key)).not.toContain("WOLFPACK_TASK_WORKER");
    });

    test("on: wrapper commands and other harnesses launch unchanged", async () => {
      const enabled = backendWithIntegration(true);
      await enabled.createSession("claude-one", "/tmp/proj", "claude-wrapper", loadSettings);
      await enabled.createSession("claude-one", "/tmp/proj", "pi", loadSettings);
      const creates = client.requests.filter((request) => request.method === "create_session")
        .map((request) => request.params as { command: string[]; env: Array<[string, string]> });
      expect(creates.map((params) => params.command.length)).toEqual([3, 3]);
      expect(creates[0]!.command[2]).toContain("; claude-wrapper; exec");
      expect(creates[1]!.command[2]).toContain("; pi; exec");
      for (const params of creates) expect(params.env.map(([key]) => key)).not.toContain("WOLFPACK_PORT");
    });

    test("claude task workers get --channels, worker env and no prompt", async () => {
      const executable = "/opt/homebrew/bin/claude";
      await backendWithIntegration(true).createSession("claude-one", "/tmp/worktree", "claude", loadSettings, {
        agentKind: "claude",
        taskWorker: { harness: "claude", executable },
      });
      const params = createParams();
      expect(params.command).toEqual([SHELL, "-lic", params.command[2], "wolfpack-agent", executable, "--channels", channelSpec]);
      expect(params.command[2]).toContain('exec "$@"');
      expect(params.env.filter(([key]) => key.endsWith("_TASK_WORKER"))).toEqual([["WOLFPACK_TASK_WORKER", "1"]]);
      expect(params.env).toContainEqual(["WOLFPACK_PORT", "18790"]);
    });

    test("on: claude model selection is native argv before --channels", async () => {
      const model = "claude-opus-5-5; echo $HOME";
      await backendWithIntegration(true).createSession("claude-one", "/tmp/proj", "claude", loadSettings, {
        agentKind: "claude", model, initialPrompt: "review the diff",
      });
      const params = createParams();
      expect(params.command[2]).toContain('; clear; claude --model "$1" --channels "$2" -- "$3"; exec');
      expect(params.command.slice(3)).toEqual(["wolfpack-agent", model, channelSpec, "review the diff"]);
      expect(params.command[2]).not.toContain(model);
    });

    test("claude task workers pass the selected model as argv", async () => {
      const executable = "/opt/homebrew/bin/claude";
      await backendWithIntegration(true).createSession("claude-one", "/tmp/worktree", "claude", loadSettings, {
        agentKind: "claude",
        model: "claude-opus-5-5",
        taskWorker: { harness: "claude", executable },
      });
      const params = createParams();
      expect(params.command).toEqual([
        SHELL, "-lic", params.command[2], "wolfpack-agent", executable, "--model", "claude-opus-5-5", "--channels", channelSpec,
      ]);
    });

    test("model selection still rejects harnesses without model support", async () => {
      await expect(backendWithIntegration(true).createSession("codex-one", "/tmp/proj", "codex", loadSettings, {
        agentKind: "codex", model: "gpt-5",
      })).rejects.toThrow("model selection requires the pi or claude harness");
      expect(client.requests.filter((request) => request.method === "create_session")).toEqual([]);
    });

    test("claude task workers require the integration and the claude harness", async () => {
      const claudeWorker = { harness: "claude" as const, executable: "/opt/homebrew/bin/claude" };
      await expect(backendWithIntegration(false).createSession("claude-one", "/tmp/worktree", "claude", loadSettings, {
        agentKind: "claude", taskWorker: claudeWorker,
      })).rejects.toThrow("Claude task integration");
      await expect(backendWithIntegration(true).createSession("claude-one", "/tmp/worktree", "pi", loadSettings, {
        agentKind: "pi", taskWorker: claudeWorker,
      })).rejects.toThrow("task worker");
      await expect(backendWithIntegration(true).createSession("claude-one", "/tmp/worktree", "claude", loadSettings, {
        agentKind: "claude", taskWorker: { executable: "/opt/homebrew/bin/pi", extension: "/tmp/extension.ts" },
      })).rejects.toThrow("task worker");
      expect(client.requests.filter((request) => request.method === "create_session")).toEqual([]);
    });
  });

  test("persists parent identity in broker env and public session identity", async () => {
    const parentSession = {
      wolfpackSessionId: SESSION_UUID_2,
      wolfpackSessionName: "wolfpack",
    };
    client.setHandler("create_session", () => okResp({
      session: sessionInfo({ name: "wolfpack-sub-agent", id: SESSION_UUID_1 }),
    }));

    await backend.createSession(
      "wolfpack-sub-agent",
      "/tmp/proj",
      "pi",
      loadSettings,
      { agentKind: "pi", parentSession },
    );

    const create = client.requests.find((request) => request.method === "create_session");
    const env = (create?.params as { env: Array<[string, string]> }).env;
    expect(env).toContainEqual(["WOLFPACK_PARENT_SESSION_ID", SESSION_UUID_2]);
    expect(env).toContainEqual(["WOLFPACK_PARENT_SESSION_NAME", "wolfpack"]);
    expect((await backend.listIdentities())["wolfpack-sub-agent"]?.parentSession)
      .toEqual(parentSession);
  });

  test("restores parent identity from structured broker env", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({
        name: "wolfpack-sub-agent",
        id: SESSION_UUID_1,
        env: [
          ["WOLFPACK_AGENT_KIND", "pi"],
          ["WOLFPACK_PARENT_SESSION_ID", SESSION_UUID_2],
          ["WOLFPACK_PARENT_SESSION_NAME", "wolfpack"],
        ],
      })],
    }));

    await backend.list();

    expect((await backend.listIdentities())["wolfpack-sub-agent"]?.parentSession).toEqual({
      wolfpackSessionId: SESSION_UUID_2,
      wolfpackSessionName: "wolfpack",
    });
  });

  test("translates duplicate_session_name into typed DuplicateSessionError", async () => {
    client.setHandler("create_session", () => errResp("duplicate_session_name", "in use"));
    let caught: unknown;
    try {
      await backend.createSession("dup", "/tmp", "shell", loadSettings);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DuplicateSessionError);
    expect((caught as DuplicateSessionError).code).toBe("DUPLICATE_SESSION");
  });

  test("rejects invalid commands before reaching broker", async () => {
    let calledBroker = false;
    client.setHandler("create_session", () => { calledBroker = true; return okResp({ session: sessionInfo() }); });
    await expect(
      backend.createSession("bad", "/tmp", "rm -rf /; echo pwned", loadSettings),
    ).rejects.toThrow(/invalid command/);
    expect(calledBroker).toBe(false);
  });
});

describe("BrokerBackend.killSession", () => {
  test("kills an exact stable id without resolving a reused name", async () => {
    let killParams: { session_id: string; signal: number } | undefined;
    client.setHandler("kill_session", (params) => {
      killParams = params as { session_id: string; signal: number };
      return okResp({ killed: true });
    });

    await backend.killSessionById(SESSION_UUID_2);

    expect(killParams).toEqual({ session_id: SESSION_UUID_2, signal: 1 });
  });

  test("resolves name→id then calls kill_session and drops cache", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "doomed", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    expect((await backend.listIdentities()).doomed).toBeDefined();
    let killParams: { session_id: string } | undefined;
    client.setHandler("kill_session", (p) => { killParams = p as { session_id: string }; return okResp({ killed: true }); });
    await backend.killSession("doomed");
    expect(killParams?.session_id).toBe(SESSION_UUID_1);
    expect(backend.sessionDir("doomed")).toBeUndefined();
    expect(backend.isSessionAlive("doomed")).toBe(false);
    expect((await backend.listIdentities()).doomed).toBeUndefined();
  });

  test("no-op when session unknown to broker", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    await backend.killSession("ghost");
    const calledKill = client.requests.some((r) => r.method === "kill_session");
    expect(calledKill).toBe(false);
  });

  test("swallows unknown_session from broker (concurrent kill is fine)", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "racy", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.setHandler("kill_session", () => errResp("unknown_session", "gone"));
    await backend.killSession("racy"); // no throw
    expect(backend.sessionDir("racy")).toBeUndefined();
  });

  test("swallows session_not_alive from broker (already-dead is fine)", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "stiff", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.setHandler("kill_session", () => errResp("session_not_alive", "exited"));
    await backend.killSession("stiff"); // no throw
    expect(backend.sessionDir("stiff")).toBeUndefined();
    expect(backend.isSessionAlive("stiff")).toBe(false);
  });

  test("broker kill errors preserve cached session and identity truth", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "survivor", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.setHandler("kill_session", () => errResp("internal_error", "kill rejected"));

    await expect(backend.killSession("survivor")).rejects.toThrow("kill rejected");

    expect(backend.sessionDir("survivor")).toBe("/tmp/work");
    expect(backend.isSessionAlive("survivor")).toBe(true);
    expect((await backend.listIdentities()).survivor).toBeDefined();
  });

  test("kill transport failures preserve cached session and identity truth", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "survivor", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.requestError = new Error("broker disconnected");

    await expect(backend.killSession("survivor")).rejects.toThrow("broker disconnected");

    expect(backend.sessionDir("survivor")).toBe("/tmp/work");
    expect(backend.isSessionAlive("survivor")).toBe(true);
    expect((await backend.listIdentities()).survivor).toBeDefined();
  });
});

describe("BrokerBackend.hasSession", () => {
  test("true for live cached session, false for dead one", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [
        sessionInfo({ name: "alive-one", id: SESSION_UUID_1, alive: true }),
        sessionInfo({ name: "dead-one", id: SESSION_UUID_2, alive: false }),
      ],
    }));
    await backend.list();
    expect(await backend.hasSession("alive-one")).toBe(true);
    expect(await backend.hasSession("dead-one")).toBe(false);
    expect(await backend.hasSession("ghost")).toBe(false);
  });
});

describe("BrokerBackend.capturePane", () => {
  test("renders snapshot styled cells into plain text (scrollback first, then visible)", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "tui", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.setHandler("snapshot", () => okResp(styledSnapshot(["hello", "world"], ["older"])));
    const text = await backend.capturePane("tui");
    expect(text).toBe("older\nhello\nworld");
  });

  test("can limit a snapshot to the visible screen", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "tui", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.setHandler("snapshot", () => okResp(styledSnapshot(["visible"], ["older"])));

    await backend.capturePane("tui", { scrollbackLines: 0 });

    expect(client.requests.at(-1)).toEqual({
      method: "snapshot",
      params: { session_id: SESSION_UUID_1, scrollback_lines: 0 },
    });
  });

  test("rejects when the broker snapshot RPC fails", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "tui", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.setHandler("snapshot", () => errResp("internal_error"));
    await expect(backend.capturePane("tui")).rejects.toThrow("internal_error");
  });

  test("returns empty when session unknown", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    expect(await backend.capturePane("ghost")).toBe("");
  });

});

describe("BrokerBackend.captureSessionSnapshotById", () => {
  test("uses exact session_info authority before requesting a visible-screen snapshot", async () => {
    client.setHandler("session_info", (params) => {
      expect(params).toEqual({ session_id: SESSION_UUID_1 });
      return okResp({ session: sessionInfo({ id: SESSION_UUID_1, name: "exact" }) });
    });
    client.setHandler("snapshot", (params) => {
      expect(params).toEqual({ session_id: SESSION_UUID_1, scrollback_lines: 0 });
      return okResp(styledSnapshot(["visible"]));
    });

    await expect(backend.captureSessionSnapshotById(SESSION_UUID_1)).resolves.toMatchObject({
      session: "exact",
      sessionId: SESSION_UUID_1,
      text: "visible",
    });
    expect(client.requests.map((request) => request.method)).toEqual(["session_info", "snapshot"]);
  });

  test("classifies an exact dead tombstone without requesting a snapshot", async () => {
    client.setHandler("session_info", () => okResp({
      session: sessionInfo({ id: SESSION_UUID_1, alive: false }),
    }));

    await expect(backend.captureSessionSnapshotById(SESSION_UUID_1)).rejects.toThrow("session_not_alive");
    expect(client.requests.map((request) => request.method)).toEqual(["session_info"]);
  });

  test("classifies a target that dies between exact lookup and capture as not alive", async () => {
    client.setHandler("session_info", () => okResp({ session: sessionInfo({ id: SESSION_UUID_1 }) }));
    client.setHandler("snapshot", () => errResp("unknown_session", "session reaped during capture"));

    await expect(backend.captureSessionSnapshotById(SESSION_UUID_1)).rejects.toThrow("session_not_alive");
    expect(client.requests.map((request) => request.method)).toEqual(["session_info", "snapshot"]);
  });
});

describe("BrokerBackend.resize", () => {
  test("forwards to broker resize RPC", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "tui", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    let resizeParams: { session_id: string; cols: number; rows: number } | undefined;
    client.setHandler("resize", (p) => {
      resizeParams = p as { session_id: string; cols: number; rows: number };
      return okResp({ ok: true });
    });
    await backend.resize("tui", 100, 30);
    expect(resizeParams).toEqual({ session_id: SESSION_UUID_1, cols: 100, rows: 30 });
  });

  test("no-op for unknown session", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    await backend.resize("ghost", 80, 24);
    const called = client.requests.some((r) => r.method === "resize");
    expect(called).toBe(false);
  });

  test("propagates broker resize errors", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "tui", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.setHandler("resize", () => errResp("unsupported", "resize not implemented"));
    await expect(backend.resize("tui", 100, 30)).rejects.toThrow("resize not implemented");
    const resizeCalled = client.requests.some((r) => r.method === "resize");
    expect(resizeCalled).toBe(true);
  });
});

describe("BrokerBackend send/sendKey/writeToTerminal route through input_binary", () => {
  beforeEach(async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })],
    }));
    await backend.list();
  });

  test("send appends \\r by default", async () => {
    await backend.send("live", "ls");
    expect(client.inputs.length).toBe(1);
    expect(client.inputs[0].sessionId).toBe(SESSION_UUID_1);
    expect(new TextDecoder().decode(client.inputs[0].data)).toBe("ls\r");
  });

  test("send to a pi session keeps text and Enter in one write", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "pi-live", id: SESSION_UUID_2, env: [["WOLFPACK_AGENT_KIND", "pi"]] })],
    }));
    await backend.list();
    await backend.send("pi-live", "a prompt that is longer than fifty-one characters in total");
    expect(client.inputs.map((input) => new TextDecoder().decode(input.data)))
      .toEqual(["a prompt that is longer than fifty-one characters in total\r"]);
  });

  test("send to a claude session writes the text, then Enter in its own write after the settle gap", async () => {
    // Claude Code reads one chunk of text plus Enter as a paste and keeps the Enter as a newline.
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "claude-live", id: SESSION_UUID_2, env: [["WOLFPACK_AGENT_KIND", "claude"]] })],
    }));
    await backend.list();
    const writtenAt: number[] = [];
    client.onWriteInput = () => { writtenAt.push(Date.now()); };
    await backend.send("claude-live", "ls");
    expect(client.inputs.map((input) => input.sessionId)).toEqual([SESSION_UUID_2, SESSION_UUID_2]);
    expect(client.inputs.map((input) => new TextDecoder().decode(input.data))).toEqual(["ls", "\r"]);
    expect(writtenAt[1]! - writtenAt[0]!).toBeGreaterThanOrEqual(SESSION_SUBMIT_SETTLE_MS - 1);

    client.inputs.length = 0;
    await backend.send("claude-live", "");
    expect(client.inputs.map((input) => new TextDecoder().decode(input.data))).toEqual(["\r"]);
  });

  test("send with noEnter omits the trailing CR", async () => {
    await backend.send("live", "partial", true);
    expect(new TextDecoder().decode(client.inputs[0].data)).toBe("partial");
  });

  test("sendKey maps named key to control sequence", async () => {
    await backend.sendKey("live", "C-c");
    expect(client.inputs[0].data[0]).toBe(0x03);
    expect(client.inputs[0].data.length).toBe(1);
  });

  test("sendKey passes single-char key through verbatim", async () => {
    await backend.sendKey("live", "q");
    expect(new TextDecoder().decode(client.inputs[0].data)).toBe("q");
  });

  test("sendKey rejects unknown named keys with a typed error", async () => {
    let failure: unknown;
    try {
      await backend.sendKey("live", "F99");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(UnsupportedTerminalKeyError);
    expect((failure as UnsupportedTerminalKeyError).key).toBe("F99");
    expect(client.inputs.length).toBe(0);
  });

  test("send propagates broker input transport failures", async () => {
    client.inputError = new Error("input plane down");
    await expect(backend.send("live", "echo hi")).rejects.toThrow("input plane down");
    expect(client.inputs.length).toBe(0);
  });

  test("sendKey propagates broker input transport failures", async () => {
    client.inputError = new Error("input plane down");
    await expect(backend.sendKey("live", "Enter")).rejects.toThrow("input plane down");
    expect(client.inputs.length).toBe(0);
  });

  test("writeToTerminal forwards raw bytes for cached session", () => {
    expect(backend.writeToTerminal("live", Buffer.from([0x01, 0x02, 0x03]))).toBe(true);
    expect(client.inputs[0].sessionId).toBe(SESSION_UUID_1);
    expect(Array.from(client.inputs[0].data)).toEqual([0x01, 0x02, 0x03]);
  });

  test("writeToTerminal records viewer input for the session id; a failed write records nothing", () => {
    const before = Date.now();
    client.inputError = new Error("input plane down");
    expect(backend.writeToTerminal("live", "x")).toBe(false);
    expect(backend.viewerInput.lastViewerInputAt(SESSION_UUID_1)).toBeUndefined();
    client.inputError = null;
    expect(backend.writeToTerminal("live", "x")).toBe(true);
    expect(backend.viewerInput.lastViewerInputAt(SESSION_UUID_1)).toBeGreaterThanOrEqual(before);
    expect(backend.writeToTerminal("ghost", "x")).toBe(false);
  });

  test.each(["send", "sendKey", "failed write", "new viewer"])("viewer draft cannot cross %s", async boundary => {
    const submissions: string[] = [];
    const stop = backend.viewerInput.onViewerSubmission(id => submissions.push(id));
    expect(backend.writeToTerminal("live", "draft")).toBe(true);
    if (boundary === "new viewer") {
      client.setHandler("resize", () => okResp({}));
      const context = createServerContext({ backend, config: null });
      const ws = new FakeWs();
      try {
        context.terminals.handlePtyWs(ws as unknown as ViewerSocket, "live");
        ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
        ws.pushBinary(Buffer.from("\r"));
        await waitForReplies(ws.frames, 2);
        expect(ws.hasJsonType("pty_ready")).toBe(true);
        expect(client.inputs).toHaveLength(2);
      } finally { await context.close(); }
    } else {
      if (boundary === "send") await backend.send("live", "go");
      if (boundary === "sendKey") await backend.sendKey("live", "Enter");
      if (boundary === "failed write") {
        client.inputError = new Error("input plane down");
        expect(backend.writeToTerminal("live", "\r")).toBe(false);
        client.inputError = null;
      }
      expect(backend.writeToTerminal("live", "\r")).toBe(true);
    }
    expect(submissions).toEqual([]);
    expect(backend.writeToTerminal("live", "go\r")).toBe(true);
    expect(submissions).toEqual([SESSION_UUID_1]);
    stop();
  });

  test("writeToTerminal reports false for unknown sessions", () => {
    expect(backend.writeToTerminal("ghost", "hi")).toBe(false);
    expect(client.inputs.length).toBe(0);
  });

  test("writeToTerminal reports false when broker input write throws", () => {
    client.inputError = new Error("input plane down");
    expect(backend.writeToTerminal("live", "hi")).toBe(false);
    expect(client.inputs.length).toBe(0);
  });

  test("send is a no-op for unknown sessions (no broker chatter beyond list refresh)", async () => {
    const before = client.inputs.length;
    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    await backend.send("ghost", "hi");
    expect(client.inputs.length).toBe(before);
  });
});

describe("BrokerBackend.cleanupOrphans", () => {
  test("refreshes the local index from broker truth", async () => {
    let listCalls = 0;
    client.setHandler("list_sessions", () => { listCalls++; return okResp({ sessions: [] }); });
    await backend.cleanupOrphans();
    expect(listCalls).toBe(1);
  });

  test("swallows broker errors", async () => {
    client.setHandler("list_sessions", () => errResp("internal_error"));
    await backend.cleanupOrphans(); // no throw
  });
});

describe("BrokerBackend.isSessionAlive", () => {
  test("reflects cached liveness", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1, alive: true })],
    }));
    await backend.list();
    expect(backend.isSessionAlive("live")).toBe(true);
    expect(backend.isSessionAlive("ghost")).toBe(false);
  });
});

interface PromptWaitBackend {
  promptAndWaitForOutput(
    sessionId: string,
    options: {
      readonly prompt: string;
      readonly outputContains: string;
      readonly noEnter: boolean;
      readonly timeoutMs: number;
      readonly sessionName?: string;
    },
  ): Promise<{ readonly outcome: string; readonly outputBoundarySeq: string | null }>;
}

describe("BrokerBackend.promptAndWaitForOutput", () => {
  beforeEach(async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })],
    }));
    await backend.list();
  });

  test("pins the stable id, waits for subscription readiness, and catches immediate output", async () => {
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, new TextEncoder().encode("instant READY output"), 18n);
    };

    const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run now", outputContains: "READY", noEnter: false, timeoutMs: 100 },
    );
    await Promise.resolve();
    expect(client.inputs).toEqual([]);

    releaseSubscribe();
    expect(await operation).toEqual({ outcome: "matched", outputBoundarySeq: "17" });
    expect(client.inputs).toHaveLength(1);
    expect(client.inputs[0]?.sessionId).toBe(SESSION_UUID_1);
    expect(new TextDecoder().decode(client.inputs[0]?.data)).toBe("run now\r");
  });

  test("writes a claude prompt's Enter separately after the settle gap", async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1, env: [["WOLFPACK_AGENT_KIND", "claude"]] })],
    }));
    await backend.list();
    const writtenAt: number[] = [];
    client.onWriteInput = (sessionId, data) => {
      writtenAt.push(Date.now());
      if (new TextDecoder().decode(data) === "\r") client.emit(sessionId, new TextEncoder().encode("READY"), 18n);
    };
    const result = await (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run now", outputContains: "READY", noEnter: false, timeoutMs: 1_000 },
    );
    expect(result).toEqual({ outcome: "matched", outputBoundarySeq: "17" });
    expect(client.inputs.map((input) => new TextDecoder().decode(input.data))).toEqual(["run now", "\r"]);
    expect(writtenAt[1]! - writtenAt[0]!).toBeGreaterThanOrEqual(SESSION_SUBMIT_SETTLE_MS - 1);
  });

  test("matches UTF-8 output split across post-boundary frames", async () => {
    client.onWriteInput = (sessionId) => {
      const output = new TextEncoder().encode("café READY");
      client.emit(sessionId, output.slice(0, 4), 18n);
      client.emit(sessionId, output.slice(4), 19n);
    };

    expect(await (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: "café READY", noEnter: false, timeoutMs: 100 },
    )).toEqual({ outcome: "matched", outputBoundarySeq: "17" });
  });

  test("matches an astral needle larger than 32,768 UTF-16 pairs", async () => {
    const needle = "🚀".repeat(32_769);
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, new TextEncoder().encode(needle), 18n);
    };

    expect(await (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: needle, noEnter: false, timeoutMs: 20 },
    )).toEqual({ outcome: "matched", outputBoundarySeq: "17" });
  });

  test("retains a multibyte needle larger than 65,536 bytes until readiness", async () => {
    const needle = "é".repeat(40_000);
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });

    const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: needle, noEnter: false, timeoutMs: 20 },
    );
    await Promise.resolve();
    client.emit(SESSION_UUID_1, new TextEncoder().encode(needle), 18n);
    releaseSubscribe();

    expect(await operation).toEqual({ outcome: "matched", outputBoundarySeq: "17" });
  });

  test("retains a worst-case UTF-8 needle after trimming at decoder alignment", async () => {
    const needle = "🚀".repeat(SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS);
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });

    const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: needle, noEnter: false, timeoutMs: 20 },
    );
    await Promise.resolve();
    client.emit(SESSION_UUID_1, new TextEncoder().encode("🚀"), 18n);
    client.emit(SESSION_UUID_1, new TextEncoder().encode(needle), 19n);
    releaseSubscribe();

    expect(await operation).toEqual({ outcome: "matched", outputBoundarySeq: "17" });
  });

  test("pending shared replay at the subscribe watermark cannot satisfy the prompt", async () => {
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });
    backend.onSessionData("live", () => {}, {
      sinceSeq: 10n,
      onSubscribeError: () => {},
    });
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, new TextEncoder().encode("old READY replay"), 17n);
    };

    const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: "READY", noEnter: false, timeoutMs: 10 },
    );
    releaseSubscribe();

    expect(await operation).toEqual({ outcome: "timed_out", outputBoundarySeq: "17" });
    expect(client.subscribeCallCount).toBe(1);
  });

  test("freezes an existing subscription boundary when the callback is registered", async () => {
    backend.onSessionData("live", () => {}, { onSubscribeError: () => {} });
    await Promise.resolve();
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, new TextEncoder().encode("READY"), 24n);
    };

    const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: "READY", noEnter: false, timeoutMs: 100 },
    );
    client.emit(SESSION_UUID_1, new TextEncoder().encode("pre-send output"), 23n);

    expect(await operation).toEqual({ outcome: "matched", outputBoundarySeq: "17" });
  });

  test("does not retarget input when a visible name is reused", async () => {
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, new TextEncoder().encode("done"), 18n);
    };
    const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: "done", noEnter: true, timeoutMs: 100 },
    );
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_2 })],
    }));
    await backend.list();

    expect((await operation).outcome).toBe("matched");
    expect(client.inputs[0]?.sessionId).toBe(SESSION_UUID_1);
  });

  test("reports target_replaced when the pinned id disappears and its name now maps to another id", async () => {
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });
    const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: "never", noEnter: false, timeoutMs: 20 },
    );
    await Promise.resolve();

    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_2 })],
    }));
    await backend.list();
    client.nextSubscribeError = new BrokerSubscribeError("unknown_session", "old session is gone");
    releaseSubscribe();

    expect(await operation).toEqual({ outcome: "target_replaced", outputBoundarySeq: null });
    expect(client.inputs).toHaveLength(0);
  });

  for (const [code, outcome] of [
    ["unknown_session", "target_unavailable"],
    ["session_not_alive", "target_exited"],
  ] as const) {
    test(`maps reconnect ${code} failure instead of timing out`, async () => {
      const operation = (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
        SESSION_UUID_1,
        { prompt: "run", outputContains: "never", noEnter: false, timeoutMs: 20 },
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(client.inputs).toHaveLength(1);

      backend.handleResubscribeError(
        SESSION_UUID_1,
        new BrokerSubscribeError(code, "session is gone"),
      );

      expect(await operation).toEqual({ outcome, outputBoundarySeq: "17" });
      expect(client.outputSubs.has(SESSION_UUID_1)).toBe(false);
    });
  }

  test("returns bounded typed outcomes for timeout, exit, replay gap, unavailable, replaced, and input failure", async () => {
    const invoke = () => (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      SESSION_UUID_1,
      { prompt: "run", outputContains: "never", noEnter: false, timeoutMs: 5, sessionName: "live" },
    );

    expect((await invoke()).outcome).toBe("timed_out");

    const exit = invoke();
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
    expect((await exit).outcome).toBe("target_exited");
    await backend.list();

    const gap = invoke();
    backend.handleReplayTruncated(SESSION_UUID_1);
    expect((await gap).outcome).toBe("replay_gap");

    client.nextSubscribeError = new BrokerSubscribeError("unknown_session", "unknown session");
    expect((await invoke()).outcome).toBe("target_unavailable");

    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_2 })],
    }));
    await backend.list();
    expect((await invoke()).outcome).toBe("target_replaced");

    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })],
    }));
    await backend.list();
    client.inputError = new BrokerNotConnectedError("broker disconnected");
    expect((await invoke()).outcome).toBe("backend_unavailable");
  });
});

describe("BrokerBackend.sendAndObserveSubmission", () => {
  const encoder = new TextEncoder();
  let rootStatus: Record<string, unknown> | undefined;

  function status(state: string, updatedAtMs: number): Record<string, unknown> {
    return { id: "", state, updated_at_ms: updatedAtMs };
  }

  /** A record the broker stamped after the write; `order` keeps successive ones distinct. */
  function afterWrite(state: string, order = 1): Record<string, unknown> {
    return status(state, Date.now() + order);
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function sessionInfoResponse(): ControlResponse {
    return okResp({
      session: { ...sessionInfo({ name: "live", id: SESSION_UUID_1 }), ...(rootStatus && { program_status: rootStatus }) },
    });
  }

  function pushStatus(record: Record<string, unknown> | undefined): void {
    rootStatus = record;
    backend.ingestEvent({
      event: "program_status_changed",
      session_id: SESSION_UUID_1,
      ...(record && { program_status: record }),
    });
  }

  function inputs(): string[] {
    return client.inputs.map((input) => new TextDecoder().decode(input.data));
  }

  beforeEach(async () => {
    rootStatus = undefined;
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })],
    }));
    client.setHandler("session_info", () => sessionInfoResponse());
    await backend.list();
  });

  test("viewer draft cannot cross a server-typed note", async () => {
    rootStatus = status("idle", 1);
    const submissions: string[] = [];
    const stop = backend.viewerInput.onViewerSubmission(id => submissions.push(id));
    backend.writeToTerminal("live", "draft");
    client.onWriteInput = () => pushStatus(afterWrite("working"));
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "automated note", noEnter: false, observeMs: 1000, ensureSubmitted: false,
    });
    expect(result.outcome).toBe("submitted");
    backend.writeToTerminal("live", "\r");
    expect(inputs()).toEqual(["draft", "automated note\r", "\r"]);
    expect(submissions).toEqual([]);
    stop();
  });

  test("reports submitted as soon as program status leaves idle after the write", async () => {
    rootStatus = status("idle", 1);
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, encoder.encode("run tests"), 18n);
      pushStatus(afterWrite("working"));
    };
    const started = Date.now();
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "run tests", noEnter: false, observeMs: 5_000, ensureSubmitted: false,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result).toMatchObject({ delivery: "delivered", outcome: "submitted" });
    expect(result.retried).toBeUndefined();
    expect(inputs()).toEqual(["run tests\r"]);
  });

  async function observeSwallowedPaste(state: "idle" | "done", ensureSubmitted: boolean) {
    jest.useFakeTimers();
    try {
      rootStatus = status(state, 1);
      client.onWriteInput = (sessionId, data) => {
        if (new TextDecoder().decode(data) !== "\r") client.emit(sessionId, encoder.encode("run tests"), 18n);
        // End each observation after its write, leaving the final status read inside the deadline.
        queueMicrotask(() => jest.advanceTimersToNextTimer());
      };
      return await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "run tests", noEnter: false, observeMs: 30, ensureSubmitted,
      });
    } finally {
      jest.useRealTimers();
    }
  }

  test("reports pasted_not_submitted when output arrives but an idle status stays untouched", async () => {
    const result = await observeSwallowedPaste("idle", false);
    expect(result).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted" });
    expect(result.observedMs).toBeGreaterThanOrEqual(0);
    expect(inputs()).toEqual(["run tests\r"]);
  });

  test("a program resting at done that starts working after the write took the input", async () => {
    // Claude Code and Pi report `done` between turns instead of `idle`.
    rootStatus = status("done", 1);
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, encoder.encode("run tests"), 18n);
      pushStatus(afterWrite("working"));
    };
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "run tests", noEnter: false, observeMs: 1_000, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "submitted" });
  });

  test("reports pasted_not_submitted when output arrives but a done status stays untouched", async () => {
    const result = await observeSwallowedPaste("done", false);
    expect(result).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted" });
  });

  test("a done baseline that moves to another waiting state is not submission", async () => {
    for (const next of ["idle", "done"]) {
      rootStatus = status("done", 1);
      client.onWriteInput = (sessionId) => {
        client.emit(sessionId, encoder.encode("hello"), 18n);
        pushStatus(afterWrite(next));
      };
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
      }), next).toMatchObject({ delivery: "delivered", outcome: "unverified" });
    }
  });

  test("ensureSubmitted re-sends one carriage return after a paste onto a done status", async () => {
    rootStatus = status("done", 1);
    client.onWriteInput = (sessionId, data) => {
      if (new TextDecoder().decode(data) === "\r") pushStatus(afterWrite("working"));
      else client.emit(sessionId, encoder.encode("run tests"), 18n);
    };
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "run tests", noEnter: false, observeMs: 30, ensureSubmitted: true,
    })).toMatchObject({ delivery: "delivered", outcome: "submitted", retried: true });
    expect(inputs()).toEqual(["run tests\r", "\r"]);
  });

  test("events before the write move the baseline instead of counting as evidence", async () => {
    rootStatus = status("working", 1);
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });
    client.onWriteInput = (sessionId) => client.emit(sessionId, encoder.encode("next"), 18n);
    const operation = backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next", noEnter: false, observeMs: 60, ensureSubmitted: false,
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    pushStatus(status("idle", 2));
    releaseSubscribe();
    expect(await operation).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted" });
  });

  test("a transition stamped before the write is not submission even when its paced event arrives after it", async () => {
    rootStatus = status("idle", 1);
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });
    const operation = backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next", noEnter: false, observeMs: 200, ensureSubmitted: false,
    });
    await sleep(5);
    // The broker moved to working while subscribe was pending; pacing holds the event.
    const preWrite = status("working", Date.now());
    rootStatus = preWrite;
    client.onWriteInput = (sessionId) => {
      // A frame at the subscribe boundary predates the write as well.
      client.emit(sessionId, encoder.encode("in flight"), 17n);
      pushStatus(preWrite);
    };
    releaseSubscribe();
    expect(await operation).toMatchObject({ delivery: "unverified", outcome: "unverified" });
  });

  test("a busy program finishing an earlier turn is not submission", async () => {
    for (const next of ["done", "blocked"]) {
      rootStatus = status("working", 1);
      client.onWriteInput = () => pushStatus(afterWrite(next));
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "next task", noEnter: false, observeMs: 30, ensureSubmitted: false,
      }), next).toMatchObject({ delivery: "delivered", outcome: "unverified" });
    }
  });

  test("a busy program that goes idle and then busy again took the input", async () => {
    rootStatus = status("working", 1);
    client.onWriteInput = () => {
      pushStatus(afterWrite("idle", 1));
      pushStatus(afterWrite("working", 2));
    };
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next task", noEnter: false, observeMs: 1_000, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "submitted" });
  });

  test("without a baseline record, submission needs an observed idle first", async () => {
    client.onWriteInput = () => pushStatus(afterWrite("working"));
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next task", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });

    rootStatus = undefined;
    client.onWriteInput = () => {
      pushStatus(afterWrite("idle", 1));
      pushStatus(afterWrite("working", 2));
    };
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next task", noEnter: false, observeMs: 1_000, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "submitted" });
  });

  test("a status change after the observation window is not evidence, and the window bounds the call", async () => {
    rootStatus = status("idle", 1);
    let reads = 0;
    let slowRead: Promise<void> = Promise.resolve();
    client.setHandler("session_info", async () => {
      reads++;
      if (reads === 2) {
        // The final read stalls; the program only moves well after the window.
        slowRead = (async () => {
          await sleep(80);
          pushStatus(status("working", Date.now()));
          await sleep(120);
        })();
        await slowRead;
      }
      return sessionInfoResponse();
    });
    const started = Date.now();
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 40, ensureSubmitted: false,
    });
    const elapsed = Date.now() - started;
    await slowRead;
    expect(result).toMatchObject({ delivery: "unverified", outcome: "unverified" });
    expect(result.observedMs).toBeLessThanOrEqual(40);
    expect(elapsed).toBeLessThan(150);
  });

  test("a final snapshot older than a pushed record cannot create an idle edge", async () => {
    rootStatus = status("working", 1);
    // An earlier turn reports progress after the write; pacing holds that event.
    client.onWriteInput = () => { rootStatus = { ...afterWrite("working", 4), progress: 50 }; };
    let reads = 0;
    client.setHandler("session_info", async () => {
      if (++reads !== 2) return sessionInfoResponse();
      // The final read captures that record, then the turn ends before the response lands.
      const captured = sessionInfoResponse();
      await sleep(10);
      pushStatus(status("idle", Date.now() + 10));
      return captured;
    });
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next task", noEnter: false, observeMs: 200, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
  });

  test("records with the same stamp and different states leave the order unknown", async () => {
    rootStatus = status("working", 1);
    let stamp = 0;
    client.onWriteInput = () => {
      stamp = Date.now() + 5;
      pushStatus(status("idle", stamp));
    };
    let reads = 0;
    client.setHandler("session_info", () => (++reads === 2
      ? okResp({ session: { ...sessionInfo({ name: "live", id: SESSION_UUID_1 }), program_status: status("working", stamp) } })
      : sessionInfoResponse()));
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next task", noEnter: false, observeMs: 200, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
  });

  test("a baseline whose state is unknown at one stamp cannot anchor an idle edge", async () => {
    const stamp = Date.now() - 5;
    rootStatus = status("working", stamp);
    let reads = 0;
    client.setHandler("session_info", () => {
      // The pushed idle and the read's working share a stamp; either may be the later state.
      if (++reads === 1) pushStatus(status("idle", stamp));
      return okResp({ session: { ...sessionInfo({ name: "live", id: SESSION_UUID_1 }), program_status: status("working", stamp) } });
    });
    const writes: Array<(sessionId: string) => void> = [
      () => pushStatus(afterWrite("working")),
      // Nor can it prove the text sat unsubmitted.
      (sessionId) => client.emit(sessionId, encoder.encode("next task"), 18n),
    ];
    for (const write of writes) {
      reads = 0;
      client.onWriteInput = write;
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "next task", noEnter: false, observeMs: 100, ensureSubmitted: false,
      })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
    }
  });

  test("a final read that completes after the deadline is not evidence, even before its timer runs", async () => {
    rootStatus = status("idle", 1);
    let reads = 0;
    client.setHandler("session_info", () => {
      if (++reads === 2) {
        // A busy turn blocks response dispatch past the deadline.
        const until = Date.now() + 50;
        while (Date.now() < until) { /* stall the event loop */ }
        rootStatus = status("working", Date.now());
      }
      return sessionInfoResponse();
    });
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 80, ensureSubmitted: false,
    });
    expect(result).toMatchObject({ delivery: "unverified", outcome: "unverified" });
    expect(result.observedMs).toBeLessThanOrEqual(80);
  });

  test("a baseline read that predates an observed clear cannot restore an idle anchor", async () => {
    rootStatus = status("idle", 1);
    let reads = 0;
    client.setHandler("session_info", () => {
      if (++reads !== 1) return sessionInfoResponse();
      // The read captured idle; the record is cleared before its response lands.
      const captured = sessionInfoResponse();
      pushStatus(undefined);
      return captured;
    });
    client.onWriteInput = () => pushStatus(afterWrite("working"));
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "next task", noEnter: false, observeMs: 100, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
  });

  test("an attempt whose window ran out before the write writes nothing", async () => {
    rootStatus = status("idle", 1);
    client.setHandler("session_info", () => {
      // A busy turn holds the baseline response past the whole window.
      const until = Date.now() + 60;
      while (Date.now() < until) { /* stall the event loop */ }
      return sessionInfoResponse();
    });
    const subscribes = client.subscribeCallCount;
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 20, ensureSubmitted: false,
    })).toEqual({ delivery: "not_delivered", outcome: "not_delivered", reason: "timed_out", observedMs: 0 });
    expect(client.subscribeCallCount).toBe(subscribes);
    expect(client.inputs).toEqual([]);
  });

  test("a subscription ready only after the window does not write, even before its timer runs", async () => {
    rootStatus = status("idle", 1);
    let releaseSubscribe!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });
    setTimeout(() => {
      releaseSubscribe();
      // The same busy turn runs past the window before the timeout callback can.
      const until = Date.now() + 60;
      while (Date.now() < until) { /* stall the event loop */ }
    }, 5);
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 40, ensureSubmitted: false,
    })).toEqual({ delivery: "not_delivered", outcome: "not_delivered", reason: "timed_out", observedMs: 0 });
    expect(client.inputs).toEqual([]);
  });

  test("a stalled baseline read counts against the observation window", async () => {
    rootStatus = status("idle", 1);
    let reads = 0;
    let slowRead: Promise<void> = Promise.resolve();
    client.setHandler("session_info", async () => {
      if (++reads === 1) {
        slowRead = sleep(200);
        await slowRead;
      }
      return sessionInfoResponse();
    });
    const started = Date.now();
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 40, ensureSubmitted: false,
    });
    const elapsed = Date.now() - started;
    await slowRead;
    expect(elapsed).toBeLessThan(150);
    expect(result.observedMs).toBeLessThanOrEqual(40);
    expect(inputs()).toEqual(["hello\r"]);
  });

  test("is unverified when nothing observable follows the write", async () => {
    rootStatus = status("idle", 1);
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toMatchObject({ delivery: "unverified", outcome: "unverified" });
    expect(inputs()).toEqual(["hello\r"]);
  });

  test("is unverified without a program status record even when output arrives", async () => {
    client.onWriteInput = (sessionId) => client.emit(sessionId, encoder.encode("hello"), 18n);
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
  });

  test("is unverified when a busy baseline stays busy", async () => {
    rootStatus = status("working", 1);
    client.onWriteInput = (sessionId) => client.emit(sessionId, encoder.encode("hello"), 18n);
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
  });

  test("is unverified when the record changed but every observation reads idle", async () => {
    rootStatus = status("idle", 1);
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, encoder.encode("hello"), 18n);
      pushStatus(afterWrite("idle"));
    };
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
  });

  test("is unverified when the record is cleared after the write", async () => {
    rootStatus = status("idle", 1);
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, encoder.encode("hello"), 18n);
      pushStatus(undefined);
    };
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toMatchObject({ delivery: "delivered", outcome: "unverified" });
  });

  test("reports not_delivered without writing for an id the backend does not know", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_2, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toEqual({ delivery: "not_delivered", outcome: "not_delivered", reason: "target_unavailable", observedMs: 0 });
    expect(client.inputs).toEqual([]);
  });

  test("reports not_delivered when the input write throws", async () => {
    rootStatus = status("idle", 1);
    client.inputError = new Error("input plane down");
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: false,
    })).toEqual({ delivery: "not_delivered", outcome: "not_delivered", reason: "backend_unavailable", observedMs: 0 });
  });

  test("noEnter mirrors delivery and stops at the first output", async () => {
    rootStatus = status("idle", 1);
    client.onWriteInput = (sessionId) => client.emit(sessionId, encoder.encode("draft"), 18n);
    const started = Date.now();
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "draft", noEnter: true, observeMs: 5_000, ensureSubmitted: true,
    })).toMatchObject({ delivery: "delivered", outcome: "delivered" });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(inputs()).toEqual(["draft"]);
  });

  test("noEnter without evidence is unverified", async () => {
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "draft", noEnter: true, observeMs: 30, ensureSubmitted: false,
    })).toMatchObject({ delivery: "unverified", outcome: "unverified" });
  });

  test("ensureSubmitted re-sends one carriage return after a paste and reports the retry", async () => {
    rootStatus = status("idle", 1);
    client.onWriteInput = (sessionId, data) => {
      if (new TextDecoder().decode(data) === "\r") pushStatus(afterWrite("working"));
      else client.emit(sessionId, encoder.encode("run tests"), 18n);
    };
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "run tests", noEnter: false, observeMs: 30, ensureSubmitted: true,
    });
    expect(result).toMatchObject({ delivery: "delivered", outcome: "submitted", retried: true });
    expect(inputs()).toEqual(["run tests\r", "\r"]);
  });

  test("ensureSubmitted retries exactly once when the retry is swallowed too", async () => {
    const result = await observeSwallowedPaste("idle", true);
    expect(result).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted", retried: true });
    expect(inputs()).toEqual(["run tests\r", "\r"]);
  });

  test("ensureSubmitted keeps the first verdict and claims no retry when Enter could not be re-sent", async () => {
    rootStatus = status("idle", 1);
    client.onWriteInput = (sessionId) => {
      client.emit(sessionId, encoder.encode("go"), 18n);
      client.nextSubscribeError = new BrokerSubscribeError("session_not_alive", "target exited before retry");
    };
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "go", noEnter: false, observeMs: 30, ensureSubmitted: true,
    });
    expect(result).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted" });
    expect(result.retried).toBeUndefined();
    expect(result.reason).toBeUndefined();
    expect(inputs()).toEqual(["go\r"]);
  });

  test("ensureSubmitted does not retry a submitted or unverified send", async () => {
    expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 30, ensureSubmitted: true,
    })).toMatchObject({ outcome: "unverified" });
    expect(inputs()).toEqual(["hello\r"]);
  });

  test("reports a written submit before the observation returns, and never for noEnter or a failed write", async () => {
    rootStatus = status("idle", 1);
    const marks: string[] = [];
    client.onWriteInput = () => { marks.push("write"); };
    const onSubmitWritten = () => { marks.push("submit-written"); };
    // Nothing reaches the program status, so the observation waits out its window.
    const submitted = backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "run tests", noEnter: false, observeMs: 60, ensureSubmitted: false, onSubmitWritten,
    }).then(result => { marks.push("returned"); return result; });
    await submitted;
    expect(marks).toEqual(["write", "submit-written", "returned"]);

    marks.length = 0;
    await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "draft", noEnter: true, observeMs: 30, ensureSubmitted: false, onSubmitWritten,
    });
    expect(marks).toEqual(["write"]);

    marks.length = 0;
    client.inputError = new Error("broker gone");
    try {
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "run tests", noEnter: false, observeMs: 30, ensureSubmitted: false, onSubmitWritten,
      })).toMatchObject({ delivery: "not_delivered" });
    } finally {
      client.inputError = null;
    }
    expect(marks).toEqual([]);
  });

  describe("claude sessions", () => {
    beforeEach(async () => {
      client.setHandler("list_sessions", () => okResp({
        sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1, env: [["WOLFPACK_AGENT_KIND", "claude"]] })],
      }));
      await backend.list();
    });

    test("writes Enter separately after the settle gap and observes the window after it", async () => {
      // Regression: claude 2.1.319 kept a same-write Enter as a newline for text over ~51 characters.
      rootStatus = status("idle", 1);
      const text = "reply with just the word PONGA and nothing else, do not use tools ok";
      const writtenAt: number[] = [];
      client.onWriteInput = (sessionId, data) => {
        writtenAt.push(Date.now());
        if (new TextDecoder().decode(data) === "\r") pushStatus(afterWrite("working"));
        else client.emit(sessionId, data, 18n);
      };
      const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text, noEnter: false, observeMs: 30, ensureSubmitted: false,
      });
      expect(inputs()).toEqual([text, "\r"]);
      expect(writtenAt[1]! - writtenAt[0]!).toBeGreaterThanOrEqual(SESSION_SUBMIT_SETTLE_MS - 1);
      expect(result).toMatchObject({ delivery: "delivered", outcome: "submitted" });
    });

    test("a separate Enter reports the written submit only after the Enter write", async () => {
      rootStatus = status("idle", 1);
      const marks: string[] = [];
      client.onWriteInput = (_sessionId, data) => { marks.push(new TextDecoder().decode(data) === "\r" ? "enter" : "text"); };
      await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "run tests", noEnter: false, observeMs: 30, ensureSubmitted: false,
        onSubmitWritten: () => { marks.push("submit-written"); },
      });
      expect(marks).toEqual(["text", "enter", "submit-written"]);
    });

    test("a status record between the text and its Enter is baseline, not submission", async () => {
      rootStatus = status("idle", 1);
      client.onWriteInput = (sessionId, data) => {
        if (new TextDecoder().decode(data) !== "\r") {
          client.emit(sessionId, data, 18n);
          pushStatus(afterWrite("working"));
          pushStatus(afterWrite("idle", 2));
        }
      };
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "draft", noEnter: false, observeMs: 30, ensureSubmitted: false,
      })).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted" });
      expect(inputs()).toEqual(["draft", "\r"]);
    });

    test("judges submission from program status, not from input-like screen text", async () => {
      // Claude shows a dim suggestion (for example "❯ say Q3") in an empty input after a turn.
      rootStatus = status("idle", 1);
      client.onWriteInput = (sessionId, data) => {
        if (new TextDecoder().decode(data) !== "\r") return;
        pushStatus(afterWrite("working"));
        client.emit(sessionId, encoder.encode("\n❯ say Q3\n"), 18n);
      };
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "say Q2", noEnter: false, observeMs: 200, ensureSubmitted: false,
      })).toMatchObject({ delivery: "delivered", outcome: "submitted" });

      client.inputs.length = 0;
      rootStatus = status("idle", Date.now());
      client.onWriteInput = (sessionId) => client.emit(sessionId, encoder.encode("❯ say Q4"), 19n);
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "say Q4", noEnter: false, observeMs: 30, ensureSubmitted: false,
      })).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted" });
    });

    test("a done baseline that starts working after the separate Enter took the input", async () => {
      // P0-2: Claude Code rests at `done` between turns; every submitted send read `unverified`.
      rootStatus = status("done", 1);
      client.onWriteInput = (sessionId, data) => {
        if (new TextDecoder().decode(data) === "\r") pushStatus(afterWrite("working"));
        else client.emit(sessionId, data, 18n);
      };
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "reply with just the word PONG", noEnter: false, observeMs: 200, ensureSubmitted: false,
      })).toMatchObject({ delivery: "delivered", outcome: "submitted" });
      expect(inputs()).toEqual(["reply with just the word PONG", "\r"]);

      client.inputs.length = 0;
      rootStatus = status("done", Date.now());
      client.onWriteInput = (sessionId, data) => {
        if (new TextDecoder().decode(data) !== "\r") client.emit(sessionId, data, 19n);
      };
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "draft", noEnter: false, observeMs: 30, ensureSubmitted: false,
      })).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted" });
    });

    test("an empty text with Enter is one write with no settle gap", async () => {
      rootStatus = status("idle", 1);
      client.onWriteInput = () => pushStatus(afterWrite("working"));
      const started = Date.now();
      expect(await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "", noEnter: false, observeMs: 5_000, ensureSubmitted: false,
      })).toMatchObject({ outcome: "submitted" });
      expect(inputs()).toEqual(["\r"]);
      expect(Date.now() - started).toBeLessThan(SESSION_SUBMIT_SETTLE_MS);
    });

    test("ensureSubmitted re-sends one carriage return after a swallowed Enter", async () => {
      rootStatus = status("idle", 1);
      let enters = 0;
      client.onWriteInput = (sessionId, data) => {
        // The first Enter is swallowed; the re-sent one submits.
        if (new TextDecoder().decode(data) !== "\r") client.emit(sessionId, encoder.encode("run tests"), 18n);
        else if (++enters === 2) pushStatus(afterWrite("working"));
      };
      const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "run tests", noEnter: false, observeMs: 30, ensureSubmitted: true,
      });
      expect(result).toMatchObject({ delivery: "delivered", outcome: "submitted", retried: true });
      expect(inputs()).toEqual(["run tests", "\r", "\r"]);
    });

    test("a failed Enter after a written text still reports the text as delivered", async () => {
      rootStatus = status("idle", 1);
      client.onWriteInput = (sessionId) => {
        client.emit(sessionId, encoder.encode("run tests"), 18n);
        client.inputError = new Error("input plane down");
      };
      const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "run tests", noEnter: false, observeMs: 30, ensureSubmitted: false,
      });
      expect(result.delivery).toBe("delivered");
      expect(inputs()).toEqual(["run tests"]);
    });

    describe("write guard (typed child-event notes, review A2-1)", () => {
      let allowed: boolean;
      let guardStates: (string | undefined)[];
      const writeGuard = (root: { readonly state: string } | undefined): boolean => {
        guardStates.push(root?.state);
        return allowed && (root?.state === "idle" || root?.state === "done");
      };

      beforeEach(() => {
        allowed = true;
        guardStates = [];
      });

      test("a guard that holds is checked with a fresh root status before the text and before its Enter", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (sessionId, data) => {
          if (new TextDecoder().decode(data) === "\r") pushStatus(afterWrite("working"));
          else client.emit(sessionId, data, 18n);
        };
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 200, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual(["note", "\r"]);
        expect(guardStates).toEqual(["idle", "idle"]);
        expect(result).toMatchObject({ delivery: "delivered", outcome: "submitted" });
        expect(result.writeRefused).toBeUndefined();
      });

      test("a parent that starts working after the baseline read gets nothing", async () => {
        let reads = 0;
        client.setHandler("session_info", () => okResp({
          session: { ...sessionInfo({ name: "live", id: SESSION_UUID_1 }), program_status: status(++reads === 1 ? "idle" : "working", reads) },
        }));
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 200, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual([]);
        expect(result).toMatchObject({ delivery: "not_delivered", writeRefused: true });
      });

      test("a guard that fails while the note waits behind another write gets nothing", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (_sessionId, data) => {
          if (new TextDecoder().decode(data) === "\r") pushStatus(afterWrite("working"));
        };
        const [, result] = await Promise.all([
          backend.send("live", "viewer text"),
          backend.sendAndObserveSubmission(SESSION_UUID_1, {
            text: "note", noEnter: false, observeMs: 1_000, ensureSubmitted: true, writeGuard,
          }),
        ]);
        expect(inputs()).toEqual(["viewer text", "\r"]);
        expect(result).toMatchObject({ delivery: "not_delivered", writeRefused: true });
      });

      test("a guard that fails between the text and its Enter writes no Enter", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (sessionId, data) => {
          if (new TextDecoder().decode(data) === "\r") return;
          client.emit(sessionId, data, 18n);
          allowed = false;
        };
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 200, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual(["note"]);
        expect(result.writeRefused).toBe(true);
        expect(result.delivery).not.toBe("not_delivered");
      });

      test("a status that leaves idle between the text and its Enter writes no Enter", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (sessionId, data) => {
          if (new TextDecoder().decode(data) === "\r") return;
          client.emit(sessionId, data, 18n);
          pushStatus(afterWrite("blocked"));
        };
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 200, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual(["note"]);
        expect(result.writeRefused).toBe(true);
      });

      test("a guard that fails before the ensureSubmitted retry writes no retry Enter", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (sessionId, data) => {
          if (new TextDecoder().decode(data) !== "\r") client.emit(sessionId, data, 18n);
          // The Enter is swallowed, then a viewer types before the retry.
          else allowed = false;
        };
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 30, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual(["note", "\r"]);
        expect(result).toMatchObject({ delivery: "delivered", outcome: "pasted_not_submitted", writeRefused: true });
        expect(result.retried).toBeUndefined();
      });

      /**
       * A guard read that captures one state while a push with another state
       * lands before its response returns (review A4-1). `readNumber` picks the read.
       */
      function racedGuardRead(
        readNumber: number,
        captured: string,
        pushed: { readonly state: string; readonly stamp: (capturedStamp: number) => number },
      ): () => number {
        let reads = 0;
        client.setHandler("session_info", async () => {
          if (++reads !== readNumber) return sessionInfoResponse();
          const capturedStamp = Date.now();
          rootStatus = status(captured, capturedStamp);
          const response = sessionInfoResponse();
          await sleep(5);
          pushStatus(status(pushed.state, pushed.stamp(capturedStamp)));
          return response;
        });
        return () => reads;
      }
      const staleGuardRead = (readNumber: number): () => number =>
        racedGuardRead(readNumber, "idle", { state: "blocked", stamp: captured => captured + 10 });

      test("a guard read older than a pushed blocked status writes no Enter (review A4-1)", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (sessionId, data) => {
          if (new TextDecoder().decode(data) !== "\r") client.emit(sessionId, data, 18n);
        };
        // Read 1 is the baseline, read 2 guards the text, read 3 guards the Enter.
        staleGuardRead(3);
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 200, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual(["note"]);
        expect(result.writeRefused).toBe(true);
      });

      test("a guard read and a push with the same stamp and different states write no Enter (review A4-1)", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (sessionId, data) => {
          if (new TextDecoder().decode(data) !== "\r") client.emit(sessionId, data, 18n);
        };
        // The order of blocked and idle with one stamp is unknown, so neither authorizes.
        racedGuardRead(3, "blocked", { state: "idle", stamp: captured => captured });
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 200, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual(["note"]);
        expect(result.writeRefused).toBe(true);
      });

      test("a guard read older than a pushed blocked status writes no retry Enter (review A4-1)", async () => {
        rootStatus = status("idle", 1);
        client.onWriteInput = (sessionId, data) => {
          // The first Enter is swallowed: the status stays idle.
          if (new TextDecoder().decode(data) !== "\r") client.emit(sessionId, data, 18n);
        };
        // Attempt 1: baseline, text guard, Enter guard, final. Attempt 2: baseline, retry Enter guard.
        const reads = staleGuardRead(6);
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 30, ensureSubmitted: true, writeGuard,
        });
        expect(reads()).toBeGreaterThanOrEqual(6);
        expect(inputs()).toEqual(["note", "\r"]);
        expect(result.writeRefused).toBe(true);
      });

      test("a fresh exact-ID read that reports the parent dead writes nothing, also with a live cache (review A4-1)", async () => {
        rootStatus = status("idle", 1);
        client.setHandler("session_info", () => okResp({
          session: { ...sessionInfo({ name: "live", id: SESSION_UUID_1, alive: false }), program_status: rootStatus },
        }));
        client.onWriteInput = (sessionId, data) => {
          if (new TextDecoder().decode(data) === "\r") pushStatus(afterWrite("working"));
          else client.emit(sessionId, data, 18n);
        };
        const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
          text: "note", noEnter: false, observeMs: 30, ensureSubmitted: true, writeGuard,
        });
        expect(inputs()).toEqual([]);
        expect(result).toMatchObject({ delivery: "not_delivered", writeRefused: true });
        expect(result.retried).toBeUndefined();
      });
    });
  });

  test("releases its output subscription and status listener", async () => {
    rootStatus = status("idle", 1);
    await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "hello", noEnter: false, observeMs: 20, ensureSubmitted: false,
    });
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(false);
    pushStatus(status("working", 3));
  });
});

describe("BrokerBackend Claude submit serialization", () => {
  // Regression: a second submit to one Claude session wrote its text in the first one's settle gap,
  // so the first Enter submitted both texts together and the second Enter submitted nothing.
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const writes = (): Array<[string, string]> =>
    client.inputs.map((input) => [input.sessionId, decoder.decode(input.data)]);
  const texts = (): string[] => writes().map(([, text]) => text);
  const prompt = (sessionId: string, text: string, timeoutMs: number) =>
    (backend as unknown as PromptWaitBackend).promptAndWaitForOutput(
      sessionId,
      { prompt: text, outputContains: `${text} done`, noEnter: false, timeoutMs },
    );

  beforeEach(async () => {
    const claudeEnv: Array<[string, string]> = [["WOLFPACK_AGENT_KIND", "claude"]];
    client.setHandler("list_sessions", () => okResp({
      sessions: [
        sessionInfo({ name: "a", id: SESSION_UUID_1, env: claudeEnv }),
        sessionInfo({ name: "b", id: SESSION_UUID_2, env: claudeEnv }),
      ],
    }));
    client.setHandler("session_info", (params) => okResp({
      session: sessionInfo({ name: "a", id: (params as { session_id: string }).session_id, env: claudeEnv }),
    }));
    await backend.list();
  });

  test("two overlapping sends to one session write each text with its own Enter", async () => {
    await Promise.all([backend.send("a", "text1"), backend.send("a", "text2")]);
    expect(texts()).toEqual(["text1", "\r", "text2", "\r"]);
  });

  test("a prompt that overlaps a send waits for the send's Enter", async () => {
    let enters = 0;
    client.onWriteInput = (sessionId, data) => {
      if (decoder.decode(data) === "\r" && ++enters === 2) client.emit(sessionId, encoder.encode("text2 done"), 18n);
    };
    const [, result] = await Promise.all([backend.send("a", "text1"), prompt(SESSION_UUID_1, "text2", 2_000)]);
    expect(texts()).toEqual(["text1", "\r", "text2", "\r"]);
    expect(result.outcome).toBe("matched");
  });

  test("an observed send that overlaps a send waits for the send's Enter", async () => {
    await Promise.all([
      backend.send("a", "text1"),
      backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "text2", noEnter: false, observeMs: 1_000, ensureSubmitted: false,
      }),
    ]);
    expect(texts()).toEqual(["text1", "\r", "text2", "\r"]);
  });

  test("a no-Enter text does not land in another submit's settle gap", async () => {
    await Promise.all([backend.send("a", "text1"), backend.send("a", "draft", true)]);
    expect(texts()).toEqual(["text1", "\r", "draft"]);
  });

  test("submits to two different sessions do not wait for each other", async () => {
    await Promise.all([backend.send("a", "text1"), backend.send("b", "text2")]);
    expect(writes()).toEqual([
      [SESSION_UUID_1, "text1"],
      [SESSION_UUID_2, "text2"],
      [SESSION_UUID_1, "\r"],
      [SESSION_UUID_2, "\r"],
    ]);
  });

  test("a failed first submit releases the session for the next one", async () => {
    const writeInput = client.writeInput.bind(client);
    let failed = false;
    client.writeInput = (sessionId, data) => {
      if (!failed) {
        failed = true;
        throw new Error("input plane down");
      }
      writeInput(sessionId, data);
    };
    const settled = await Promise.allSettled([backend.send("a", "text1"), backend.send("a", "text2")]);
    expect(settled.map((entry) => entry.status)).toEqual(["rejected", "fulfilled"]);
    expect(texts()).toEqual(["text2", "\r"]);
  });

  test("a failed Enter releases the session for the next submit", async () => {
    let calls = 0;
    const writeInput = client.writeInput.bind(client);
    client.writeInput = (sessionId, data) => {
      if (++calls === 2) throw new Error("input plane down");
      writeInput(sessionId, data);
    };
    const settled = await Promise.allSettled([backend.send("a", "text1"), backend.send("a", "text2")]);
    expect(settled.map((entry) => entry.status)).toEqual(["rejected", "fulfilled"]);
    expect(texts()).toEqual(["text1", "text2", "\r"]);
  });

  test("an observed send whose deadline expires in the queue reports timed_out and writes nothing", async () => {
    // Three earlier submits hold the queue ~300 ms; the observed send's timer (~115 ms) fires while it waits.
    const [, , , result] = await Promise.all([
      backend.send("a", "text1"),
      backend.send("a", "text2"),
      backend.send("a", "text3"),
      backend.sendAndObserveSubmission(SESSION_UUID_1, {
        text: "late", noEnter: false, observeMs: 20, ensureSubmitted: false,
      }),
    ]);
    expect(result).toMatchObject({ delivery: "not_delivered", reason: "timed_out" });
    expect(texts()).toEqual(["text1", "\r", "text2", "\r", "text3", "\r"]);
  });

  test("an observed send whose subscribe never becomes ready stays backend_unavailable", async () => {
    client.subscribeGate = new Promise<void>(() => {});
    const result = await backend.sendAndObserveSubmission(SESSION_UUID_1, {
      text: "late", noEnter: false, observeMs: 20, ensureSubmitted: false,
    });
    expect(result).toMatchObject({ delivery: "not_delivered", reason: "backend_unavailable" });
    expect(client.inputs).toEqual([]);
  });

  test("a prompt whose deadline expires in the queue writes nothing", async () => {
    const [, result] = await Promise.all([backend.send("a", "text1"), prompt(SESSION_UUID_1, "text2", 30)]);
    expect(result.outcome).toBe("timed_out");
    expect(texts()).toEqual(["text1", "\r"]);
  });
});

describe("BrokerBackend.onSessionData (refcounted broker subscribe)", () => {
  // Tests below that don't care about subscribe-error semantics still need
  // to satisfy the now-required onSubscribeError contract. This noop is
  // fine because these tests exercise the success path or assert on the
  // FakeBrokerClient state directly, not the callback.
  const noopErr = { onSubscribeError: () => {} };

  beforeEach(async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })],
    }));
    await backend.list();
  });

  test("returns null for unknown session", () => {
    expect(backend.onSessionData("ghost", () => {}, noopErr)).toBeNull();
  });

  test("first onSessionData call issues exactly one subscribe RPC", async () => {
    backend.onSessionData("live", () => {}, noopErr);
    await Promise.resolve(); // let the fire-and-forget subscribe settle
    expect(client.subscribeCallCount).toBe(1);
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(true);
  });

  test("a second subscriber for the same session reuses the broker subscribe", async () => {
    backend.onSessionData("live", () => {}, noopErr);
    backend.onSessionData("live", () => {}, noopErr);
    await Promise.resolve();
    expect(client.subscribeCallCount).toBe(1);
    expect(client.unsubscribeCallCount).toBe(0);
  });

  test("releases the broker subscribe only when the last subscriber detaches", async () => {
    const unsubA = backend.onSessionData("live", () => {}, noopErr)!;
    const unsubB = backend.onSessionData("live", () => {}, noopErr)!;
    await Promise.resolve();
    expect(client.subscribeCallCount).toBe(1);

    unsubA();
    await Promise.resolve();
    expect(client.unsubscribeCallCount).toBe(0);
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(true);

    unsubB();
    await Promise.resolve();
    expect(client.unsubscribeCallCount).toBe(1);
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(false);
  });

  test("subscribers see broker output frames as raw Uint8Array data", async () => {
    const seenA: number[] = [];
    const seenB: number[] = [];
    backend.onSessionData("live", (d) => seenA.push(d[0]), noopErr);
    backend.onSessionData("live", (d) => seenB.push(d[0]), noopErr);
    await Promise.resolve();
    client.emit(SESSION_UUID_1, new Uint8Array([0x41]), 1n);
    client.emit(SESSION_UUID_1, new Uint8Array([0x42]), 2n);
    expect(seenA).toEqual([0x41, 0x42]);
    expect(seenB).toEqual([0x41, 0x42]);
  });

  test("calling the returned unsubscribe twice is a no-op (idempotent)", async () => {
    const unsub = backend.onSessionData("live", () => {}, noopErr)!;
    await Promise.resolve();
    unsub();
    unsub();
    await unsub.closed;
    expect(client.unsubscribeCallCount).toBe(1);
  });

  test("unsubscribe.closed waits for the final broker detach", async () => {
    let releaseBrokerDetach!: () => void;
    client.unsubscribeGate = new Promise<void>((resolve) => { releaseBrokerDetach = resolve; });
    const unsub = backend.onSessionData("live", () => {}, noopErr)!;
    await unsub.ready;

    unsub();
    let closed = false;
    void unsub.closed!.then(() => { closed = true; });
    await Promise.resolve();
    expect(client.unsubscribeCallCount).toBe(1);
    expect(closed).toBe(false);

    releaseBrokerDetach();
    await unsub.closed;
    expect(closed).toBe(true);
  });

  test("unsubscribe stops further frames reaching the callback", async () => {
    const seen: number[] = [];
    const unsub = backend.onSessionData("live", (d) => seen.push(d[0]), noopErr)!;
    await Promise.resolve();
    client.emit(SESSION_UUID_1, new Uint8Array([1]));
    unsub();
    client.emit(SESSION_UUID_1, new Uint8Array([2]));
    expect(seen).toEqual([1]);
  });

  test("onSessionData suppresses stale frames at the snapshot boundary after a prior detach", async () => {
    const observation = backend.onSessionData("live", () => {}, noopErr)!;
    await Promise.resolve();
    observation();
    await observation.closed;

    const seen: number[] = [];
    backend.onSessionData("live", (data) => seen.push(data[0]), {
      sinceSeq: 10n,
      onSubscribeError: () => {},
    });
    await Promise.resolve();

    client.emit(SESSION_UUID_1, new Uint8Array([9]), 9n);
    client.emit(SESSION_UUID_1, new Uint8Array([10]), 10n);
    client.emit(SESSION_UUID_1, new Uint8Array([11]), 11n);

    expect(seen).toEqual([11]);
  });

  test("onSessionData without sinceSeq forwards every frame", async () => {
    const seen: number[] = [];
    backend.onSessionData("live", (data) => seen.push(data[0]), noopErr);
    await Promise.resolve();

    client.emit(SESSION_UUID_1, new Uint8Array([1]), 1n);
    expect(seen).toEqual([1]);
  });

  test("sinceSeq replays the snapshot gap when another logical subscriber retains the broker stream", async () => {
    const seenA: number[] = [];
    backend.onSessionData("live", (data) => seenA.push(data[0]), noopErr);
    await Promise.resolve();
    client.emit(SESSION_UUID_1, new Uint8Array([11]), 11n);

    const seenB: number[] = [];
    const subscriptionB = backend.onSessionData("live", (data) => seenB.push(data[0]), {
      sinceSeq: 10n,
      onSubscribeError: () => {},
    })!;
    await subscriptionB.ready;

    expect(client.outputPeers.size).toBe(1);
    expect(seenA).toEqual([11]);
    expect(seenB).toEqual([11]);
  });

  test("replay does not duplicate a live frame delivered before its subscribe response", async () => {
    const seenA: number[] = [];
    backend.onSessionData("live", (data) => seenA.push(data[0]), noopErr);
    await Promise.resolve();

    let releaseReplay!: () => void;
    client.subscribeGate = new Promise<void>((resolve) => { releaseReplay = resolve; });
    const seenB: number[] = [];
    const subscriptionB = backend.onSessionData("live", (data) => seenB.push(data[0]), {
      sinceSeq: 10n,
      onSubscribeError: () => {},
    })!;
    await Promise.resolve();
    client.emit(SESSION_UUID_1, new Uint8Array([11]), 11n);
    releaseReplay();
    await subscriptionB.ready;

    expect(seenA).toEqual([11]);
    expect(seenB).toEqual([11]);
  });

  test("concurrent replay registrations preserve each distinct snapshot floor", async () => {
    const seenA: number[] = [];
    backend.onSessionData("live", (data) => seenA.push(data[0]), noopErr);
    await Promise.resolve();
    client.emit(SESSION_UUID_1, new Uint8Array([9]), 9n);
    client.emit(SESSION_UUID_1, new Uint8Array([10]), 10n);
    client.emit(SESSION_UUID_1, new Uint8Array([11]), 11n);

    const seenB: number[] = [];
    const subscriptionB = backend.onSessionData("live", (data) => seenB.push(data[0]), {
      sinceSeq: 10n,
      onSubscribeError: () => {},
    })!;
    const seenC: number[] = [];
    const subscriptionC = backend.onSessionData("live", (data) => seenC.push(data[0]), {
      sinceSeq: 8n,
      onSubscribeError: () => {},
    })!;
    await Promise.all([subscriptionB.ready, subscriptionC.ready]);

    expect(client.outputPeers.size).toBe(2);
    expect(seenA).toEqual([9, 10, 11]);
    expect(seenB).toEqual([11]);
    expect(seenC).toEqual([9, 10, 11]);
  });

  test("sinceSeq is forwarded to the broker subscribe RPC", async () => {
    backend.onSessionData("live", () => {}, { sinceSeq: 42n, onSubscribeError: () => {} });
    await Promise.resolve();
    expect(client.subscribeSeqs.get(SESSION_UUID_1)).toBe(42n);
  });

  test("no sinceSeq option passes undefined to broker subscribe", async () => {
    backend.onSessionData("live", () => {}, noopErr);
    await Promise.resolve();
    expect(client.subscribeSeqs.get(SESSION_UUID_1)).toBeUndefined();
  });

  test("failed conflict acquisition while disconnected preserves the original reconnect state", async () => {
    backend.onSessionData("live", () => {}, noopErr);
    await Promise.resolve();
    client.disconnected = true;

    const replay = backend.onSessionData("live", () => {}, {
      sinceSeq: 10n,
      onSubscribeError: () => {},
    })!;
    expect(await replay.ready).toBe(false);
    await Promise.resolve();

    expect(client.cancelSubscriptionCallCount).toBe(0);
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(true);
    await client.reconnect();
    expect(client.subscribeCallCount).toBe(2);
  });

  test("failed isolated replay leaves the original forwarder established", async () => {
    const errorsA: unknown[] = [];
    const errorsB: unknown[] = [];
    backend.onSessionData("live", () => {}, { onSubscribeError: (error) => errorsA.push(error) });
    await Promise.resolve();
    client.nextSubscribeError = new Error("replay rejected");

    const replay = backend.onSessionData("live", () => {}, {
      sinceSeq: 10n,
      onSubscribeError: (error) => errorsB.push(error),
    })!;
    expect(await replay.ready).toBe(false);
    await Promise.resolve();

    expect(client.cancelSubscriptionCallCount).toBe(0);
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(true);
    expect(client.outputSubs.has(SESSION_UUID_1)).toBe(true);
    expect(client.outputPeers.size).toBe(0);
    expect(errorsA).toHaveLength(0);
    expect(errorsB).toHaveLength(1);
  });

  test("stale failed-ref cleanup cannot cancel a replacement subscription", async () => {
    const old = backend.onSessionData("live", () => {}, noopErr)!;
    await old.ready;
    const internal = backend as unknown as {
      subscriberRefs: Map<string, unknown>;
      failOutputSubscribers(id: string, name: string, error: unknown, expectedRef: unknown): void;
    };
    const oldRef = internal.subscriberRefs.get(SESSION_UUID_1);
    if (!oldRef) throw new Error("missing old subscriber ref");

    backend.handleResubscribeError(SESSION_UUID_1, new Error("old replay failed"));
    await Promise.resolve();
    expect(client.cancelSubscriptionCallCount).toBe(0); // notification cannot detach a newer wire owner

    const seen: number[] = [];
    const replacement = backend.onSessionData("live", (data) => seen.push(data[0]), noopErr)!;
    await replacement.ready;
    internal.failOutputSubscribers(SESSION_UUID_1, "live", new Error("stale cleanup"), oldRef);
    client.emit(SESSION_UUID_1, new Uint8Array([1]), 1n);

    expect(client.cancelSubscriptionCallCount).toBe(0);
    expect(seen).toEqual([1]);
  });

  test("subscribe RPC failure unwinds local subscriber and refcount (no leak)", async () => {
    client.nextSubscribeError = new Error("transport error");
    backend.onSessionData("live", () => {}, noopErr);
    // Allow the fire-and-forget promise to settle through the rejection
    await new Promise((r) => setTimeout(r, 0));
    // Output subscriber must have been removed
    expect(client.outputSubs.has(SESSION_UUID_1)).toBe(false);
    // The session must no longer be in the active broker subscription set
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(false);
    // A second onSessionData call must re-issue the subscribe RPC (refcount was cleaned up)
    backend.onSessionData("live", () => {}, noopErr);
    await new Promise((r) => setTimeout(r, 0));
    expect(client.subscribeCallCount).toBe(2);
  });

  // Regression: subscribe-RPC failure must not leave the WS open with no
  // data stream. broker-backend invokes opts.onSubscribeError so the WS
  // layer can tear down the viewer instead of leaving it idle.
  test("subscribe RPC failure invokes opts.onSubscribeError exactly once", async () => {
    const errors: unknown[] = [];
    client.nextSubscribeError = new Error("broker exploded");
    backend.onSessionData("live", () => {}, {
      onSubscribeError: (e) => errors.push(e),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("broker exploded");
  });

  test("onSubscribeError is NOT invoked on successful subscribe", async () => {
    const errors: unknown[] = [];
    backend.onSessionData("live", () => {}, {
      onSubscribeError: (e) => errors.push(e),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toEqual([]);
  });

  test("subscribe failure notifies and removes every viewer waiting on the shared RPC", async () => {
    client.nextSubscribeError = new Error("broker exploded");
    const firstErrors: unknown[] = [];
    const secondErrors: unknown[] = [];
    backend.onSessionData("live", () => {}, {
      onSubscribeError: (e) => firstErrors.push(e),
    });
    backend.onSessionData("live", () => {}, {
      onSubscribeError: (e) => secondErrors.push(e),
    });

    await new Promise((r) => setTimeout(r, 0));

    expect(firstErrors).toHaveLength(1);
    expect(secondErrors).toHaveLength(1);
    expect(client.outputSubs.has(SESSION_UUID_1)).toBe(false);
    expect(client.activeSubscriptions.has(SESSION_UUID_1)).toBe(false);

    backend.onSessionData("live", () => {}, noopErr);
    await new Promise((r) => setTimeout(r, 0));
    expect(client.subscribeCallCount).toBe(2);
  });

  test("resubscribe failure notifies shared subscribers once and releases the ref", async () => {
    const firstErrors: unknown[] = [];
    const secondErrors: unknown[] = [];
    backend.onSessionData("live", () => {}, {
      onSubscribeError: (error) => firstErrors.push(error),
    });
    backend.onSessionData("live", () => {}, {
      onSubscribeError: (error) => secondErrors.push(error),
    });
    await Promise.resolve();
    const error = new BrokerSubscribeError("unknown_session", "gone");
    // BrokerClient clears reconnect state before invoking this router callback.
    client.activeSubscriptions.delete(SESSION_UUID_1);

    backend.handleResubscribeError(SESSION_UUID_1, error);
    backend.handleResubscribeError(SESSION_UUID_1, error);

    expect(firstErrors).toEqual([error]);
    expect(secondErrors).toEqual([error]);
    expect(client.outputSubs.has(SESSION_UUID_1)).toBe(false);
    backend.onSessionData("live", () => {}, noopErr);
    await Promise.resolve();
    expect(client.subscribeCallCount).toBe(2);
  });

  test("a throwing onSubscribeError callback does not crash the unwind path", async () => {
    client.nextSubscribeError = new Error("transport error");
    expect(() => {
      backend.onSessionData("live", () => {}, {
        onSubscribeError: () => { throw new Error("callback threw"); },
      });
    }).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    // Real refcount probe: FakeBrokerClient.subscribe rejects BEFORE
    // activeSubscriptions.add runs, so checking that set is tautological.
    // Instead, verify the BrokerBackend.subscriberRefs map was unwound by
    // issuing a follow-up subscribe — if the prior ref leaked, this call
    // would reuse it and subscribeCallCount would stay at 1. A clean
    // unwind => fresh RPC.
    expect(client.subscribeCallCount).toBe(1);
    backend.onSessionData("live", () => {}, noopErr);
    await new Promise((r) => setTimeout(r, 0));
    expect(client.subscribeCallCount).toBe(2);
  });
});

describe("BrokerBackend.ingestEvent + onSessionLifecycle", () => {
  beforeEach(async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1, alive: true })],
    }));
    await backend.list();
  });

  function exitedEvent(id: string, exitCode?: number, signal?: number): EventBody {
    const ev: EventBody = { event: "session_exited", session_id: id };
    if (exitCode !== undefined) ev.exit_code = exitCode;
    if (signal !== undefined) ev.signal = signal;
    return ev;
  }

  test("session_exited flips cached alive=false and fires registered lifecycle callbacks", () => {
    const seen: SessionLifecycleEvent[] = [];
    const unsub = backend.onSessionLifecycle("live", (e) => seen.push(e));
    expect(unsub).not.toBeNull();
    expect(backend.isSessionAlive("live")).toBe(true);

    backend.ingestEvent(exitedEvent(SESSION_UUID_1, 0));

    expect(backend.isSessionAlive("live")).toBe(false);
    expect(seen).toEqual([{ kind: "exited", exitCode: 0, signal: undefined }]);
  });

  test("session_exited carries signal field when present, exit_code absent", () => {
    const seen: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", (e) => seen.push(e));
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, signal: 15 });
    expect(seen).toEqual([{ kind: "exited", exitCode: undefined, signal: 15 }]);
  });

  test("session_exited for unknown id is a no-op (no throw, no callback fires)", () => {
    const seen: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", (e) => seen.push(e));
    backend.ingestEvent(exitedEvent(SESSION_UUID_2));
    expect(seen).toEqual([]);
    expect(backend.isSessionAlive("live")).toBe(true);
  });

  test("snapshot_invalidated does not mutate cached liveness", () => {
    backend.ingestEvent({ event: "snapshot_invalidated", session_id: SESSION_UUID_1 });
    expect(backend.isSessionAlive("live")).toBe(true);
  });

  test("session_resized is a no-op (does not mutate liveness or fire lifecycle)", () => {
    const seen: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", (e) => seen.push(e));
    backend.ingestEvent({ event: "session_resized", session_id: SESSION_UUID_1, cols: 200, rows: 60 });
    expect(seen).toEqual([]);
    expect(backend.isSessionAlive("live")).toBe(true);
  });

  test("program_status_changed signals a status refresh for that session only", () => {
    const signalled: string[] = [];
    const stop = onProgramStatusChanged((sessionId) => signalled.push(sessionId));
    try {
      backend.ingestEvent({ event: "program_status_changed", session_id: SESSION_UUID_1, program_status: { id: "", state: "working", updated_at_ms: 1 } });
      backend.ingestEvent({ event: "program_status_changed", session_id: SESSION_UUID_1 });
      backend.ingestEvent({ event: "program_status_changed", session_id: 7 });
      backend.ingestEvent({ event: "program_status_changed" });
    } finally {
      stop();
    }
    expect(signalled).toEqual([SESSION_UUID_1, SESSION_UUID_1]);
    expect(backend.isSessionAlive("live")).toBe(true);
  });

  test("unknown event names are silently ignored (additive protocol)", () => {
    const seen: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", (e) => seen.push(e));
    backend.ingestEvent({ event: "session_started", session: sessionInfo({ name: "live", id: SESSION_UUID_1 }) });
    backend.ingestEvent({ event: "v2_only_event", session_id: SESSION_UUID_1 });
    expect(seen).toEqual([]);
    expect(backend.isSessionAlive("live")).toBe(true);
  });

  test("onSessionLifecycle returns null for unknown sessions", () => {
    expect(backend.onSessionLifecycle("ghost", () => {})).toBeNull();
  });

  test("unsubscribed callback does not fire on subsequent session_exited", () => {
    const seen: SessionLifecycleEvent[] = [];
    const unsub = backend.onSessionLifecycle("live", (e) => seen.push(e))!;
    unsub();
    backend.ingestEvent(exitedEvent(SESSION_UUID_1, 0));
    expect(seen).toEqual([]);
  });

  test("unsubscribe is idempotent", () => {
    const seen: SessionLifecycleEvent[] = [];
    const unsub = backend.onSessionLifecycle("live", (e) => seen.push(e))!;
    unsub();
    unsub();
    backend.ingestEvent(exitedEvent(SESSION_UUID_1));
    expect(seen).toEqual([]);
  });

  test("multiple subscribers all receive the exit event", () => {
    const a: SessionLifecycleEvent[] = [];
    const b: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", (e) => a.push(e));
    backend.onSessionLifecycle("live", (e) => b.push(e));
    backend.ingestEvent(exitedEvent(SESSION_UUID_1, 137, 9));
    expect(a).toEqual([{ kind: "exited", exitCode: 137, signal: 9 }]);
    expect(b).toEqual([{ kind: "exited", exitCode: 137, signal: 9 }]);
  });

  test("a callback that throws does not block other subscribers", () => {
    const seen: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", () => { throw new Error("boom"); });
    backend.onSessionLifecycle("live", (e) => seen.push(e));
    backend.ingestEvent(exitedEvent(SESSION_UUID_1, 0));
    expect(seen).toEqual([{ kind: "exited", exitCode: 0, signal: undefined }]);
  });

  test("a callback that detaches itself during dispatch does not skip others", () => {
    const seen: string[] = [];
    let unsubA: (() => void) | null = null;
    unsubA = backend.onSessionLifecycle("live", () => {
      seen.push("a");
      unsubA?.();
    });
    backend.onSessionLifecycle("live", () => seen.push("b"));
    backend.ingestEvent(exitedEvent(SESSION_UUID_1));
    expect(seen.sort()).toEqual(["a", "b"]);
  });

  // Regression: onReplayTruncated must reach lifecycle subscribers as a
  // `replay_truncated` event so the WS layer can force a viewer reconnect
  // for fresh prefill.
  test("handleReplayTruncated fires a replay_truncated event to subscribers", () => {
    const seen: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", (e) => seen.push(e));
    backend.handleReplayTruncated(SESSION_UUID_1);
    expect(seen).toEqual([{ kind: "replay_truncated" }]);
  });

  test("handleReplayTruncated for unknown id is a silent no-op", () => {
    const seen: SessionLifecycleEvent[] = [];
    backend.onSessionLifecycle("live", (e) => seen.push(e));
    backend.handleReplayTruncated(SESSION_UUID_2);
    expect(seen).toEqual([]);
  });

  test("handleReplayTruncated does NOT touch alive state (cache stays valid)", () => {
    expect(backend.isSessionAlive("live")).toBe(true);
    backend.handleReplayTruncated(SESSION_UUID_1);
    // The session is still alive in the broker — only its replay window
    // overran. Liveness must not flip; only the WS reconnect is forced.
    expect(backend.isSessionAlive("live")).toBe(true);
  });
});

describe("BrokerBackend.beginSessionAttach (broker-rendered ANSI prefill)", () => {
  const BUDGET = 256 * 1024;
  const ANSI = Buffer.from("\x1b[2J\x1b[3J\x1b[H\x1b[0mbroker-rendered\x1b[0;1mbold\x1b[0m\x1b[1;1H\x1b[?25h");

  function ansiResp(overrides: Record<string, unknown> = {}): ControlResponse {
    return okResp({
      kind: "snapshot_subscribe_ansi",
      seq: 42,
      current_seq: 43,
      replay_truncated: false,
      cols: 120,
      rows: 40,
      cursor: { row: 0, col: 0, visible: true, shape: "block" },
      modes: {},
      title: null,
      ansi_base64: ANSI.toString("base64"),
      trimmed_lines: 3,
      ...overrides,
    });
  }

  beforeEach(async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })],
    }));
    await backend.list();
  });

  test.each(["full", "viewport"])("%s attach drops queued input if the name changes during capture", async prefillMode => {
    const context = createServerContext({ backend, config: null });
    const ws = new FakeWs();
    let captured = false;
    client.setHandler("snapshot_subscribe_ansi", async () => {
      client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "live", id: SESSION_UUID_2 })] }));
      await backend.list();
      captured = true;
      return ansiResp();
    });
    try {
      context.terminals.handlePtyWs(ws as unknown as ViewerSocket, "live");
      ws.pushJson({ type: "attach", cols: 120, rows: 40, prefillMode });
      ws.pushBinary(Buffer.from("queued"));
      const deadline = Date.now() + 2500;
      while (ws.readyState === 1 && !ws.hasJsonType("pty_ready") && Date.now() < deadline) await Bun.sleep(5);
      expect(captured).toBe(true);
      expect(client.inputs).toEqual([]);
      expect(ws.readyState).not.toBe(1);
      expect(ws.hasJsonType("pty_ready")).toBe(false);
    } finally {
      await context.close();
    }
  });

  test("a displaced challenger cannot take control while its close handshake is pending", async () => {
    const context = createServerContext({ backend, config: null });
    const owner = new FakeWs();
    const stale = new FakeWs();
    stale.close = () => { stale.readyState = 2; };
    const next = new FakeWs();
    const attach = { type: "attach", cols: 90, rows: 24, prefillMode: "none" };
    try {
      context.terminals.handlePtyWs(owner as unknown as ViewerSocket, "live");
      context.terminals.handlePtyWs(stale as unknown as ViewerSocket, "live");
      stale.pushJson(attach);
      expect(stale.hasJsonType("attach_ack")).toBe(true);
      context.terminals.handlePtyWs(next as unknown as ViewerSocket, "live");
      expect(stale.readyState).toBe(2);
      stale.pushJson({ type: "take_control" });
      expect(owner.readyState).toBe(1);
      expect(next.readyState).toBe(1);
      next.pushJson({ ...attach, takeControl: true });
      expect(next.hasJsonType("control_granted")).toBe(true);
    } finally {
      stale.emit("close");
      await context.close();
    }
  });

  test("teardown for the previous UUID leaves the replacement viewer connected", async () => {
    const context = createServerContext({ backend, config: null });
    const ws = new FakeWs();
    try {
      context.terminals.handlePtyWs(ws as unknown as ViewerSocket, "live");
      context.terminals.teardownPtyById("live", SESSION_UUID_2);
      expect(ws.readyState).toBe(1);
      context.terminals.teardownPtyById("live", SESSION_UUID_1);
      expect(ws.readyState).not.toBe(1);
    } finally {
      await context.close();
    }
  });

  test("requests the ANSI cut with the byte budget and delivers the broker's bytes unchanged", async () => {
    client.setHandler("snapshot_subscribe_ansi", () => ansiResp());

    const lease = await backend.beginSessionAttach("live", 120, { scrollbackLines: 200, maxBytes: BUDGET });

    expect(client.requests.map(request => request.method)).toEqual(["list_sessions", "snapshot_subscribe_ansi"]);
    expect(client.requests[1]?.params).toEqual({
      session_id: SESSION_UUID_1,
      scrollback_lines: 200,
      target_cols: 120,
      max_bytes: BUDGET,
    });
    expect(Buffer.compare(lease.prefill.data, ANSI)).toBe(0);
    expect(lease.prefill.seq).toBe(42n);
    await lease.cancel();
  });

  test("binds the viewer to the cut's exact incarnation before an ANSI response can publish exit", async () => {
    const seen: string[] = [];
    let stop: (() => void) | undefined;
    client.setHandler("snapshot_subscribe_ansi", () => {
      backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1 });
      return ansiResp();
    });
    const lease = await backend.beginSessionAttach("live", 120, { maxBytes: BUDGET }, id => {
      expect(id).toBe(SESSION_UUID_1);
      stop = backend.onSessionLifecycleById(id, event => seen.push(event.kind));
    });
    try {
      expect(seen).toEqual(["exited"]);
      expect(lease.kind).toBe("atomic");
      expect(lease.prefill.data).toEqual(ANSI);
    } finally {
      stop?.();
      await lease.cancel();
    }
  });

  test("activation adopts the ANSI cut's stream without another subscribe RPC", async () => {
    client.setHandler("snapshot_subscribe_ansi", () => ansiResp({ seq: 12, current_seq: 12 }));
    const lease = await backend.beginSessionAttach("live", 120, { maxBytes: BUDGET });
    const seen: number[] = [];

    const unsubscribe = lease.activate(data => seen.push(data[0]), { onSubscribeError: () => {} });
    expect(await unsubscribe?.ready).toBe(true);
    client.emit(SESSION_UUID_1, new Uint8Array([13]), 13n);

    expect(client.subscribeCallCount).toBe(0);
    expect(client.cancelSubscriptionCallCount).toBe(0);
    expect(seen).toEqual([13]);
    unsubscribe?.();
    await unsubscribe?.closed;
  });

  test("cancelling an unactivated ANSI lease releases its provisional subscription", async () => {
    client.setHandler("snapshot_subscribe_ansi", () => ansiResp());
    const lease = await backend.beginSessionAttach("live", 120, { maxBytes: BUDGET });

    await lease.cancel();
    await lease.cancel();

    expect(client.cancelSubscriptionCallCount).toBe(1);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);
  });

  test("falls back to the JSON atomic cut when the broker lacks snapshot_subscribe_ansi", async () => {
    const snap = styledSnapshot(["json"], ["older"]);
    snap.snapshot.seq = 7;
    client.setHandler("snapshot_subscribe", () => okResp({ ...snap, current_seq: 7 }));

    const lease = await backend.beginSessionAttach("live", 120, { maxBytes: BUDGET });

    expect(client.requests.map(request => request.method)).toEqual([
      "list_sessions",
      "snapshot_subscribe_ansi",
      "snapshot_subscribe",
    ]);
    expect(Buffer.compare(lease.prefill.data, renderSnapshotToAnsi(snap.snapshot))).toBe(0);
    expect(lease.prefill.seq).toBe(7n);
    const unsubscribe = lease.activate(() => {}, { onSubscribeError: () => {} });
    expect(await unsubscribe?.ready).toBe(true);
    expect(client.subscribeCallCount).toBe(0);
    unsubscribe?.();
    await unsubscribe?.closed;
  });

  test("falls back to the JSON atomic cut when the visible screen exceeds the broker's prefill limit", async () => {
    client.setHandler("snapshot_subscribe_ansi", () => errResp("prefill_too_large", "rendered visible screen exceeds the prefill limit"));
    const snap = styledSnapshot(["huge screen"]);
    snap.snapshot.seq = 9;
    client.setHandler("snapshot_subscribe", () => okResp({ ...snap, current_seq: 9 }));

    const lease = await backend.beginSessionAttach("live", 120, { maxBytes: BUDGET });

    expect(client.requests.map(request => request.method)).toEqual([
      "list_sessions",
      "snapshot_subscribe_ansi",
      "snapshot_subscribe",
    ]);
    expect(Buffer.compare(lease.prefill.data, renderSnapshotToAnsi(snap.snapshot))).toBe(0);
    expect(lease.prefill.seq).toBe(9n);
    await lease.cancel();
  });

  test("falls back through to the legacy snapshot for a broker without either atomic method", async () => {
    client.setHandler("snapshot_subscribe", () => {
      throw new BrokerSubscribeError("unknown_method", "unknown method: snapshot_subscribe");
    });
    const snap = styledSnapshot(["legacy"]);
    snap.snapshot.seq = 42;
    client.setHandler("snapshot", () => okResp(snap));

    const lease = await backend.beginSessionAttach("live", 120, { maxBytes: BUDGET });

    expect(client.requests.map(request => request.method)).toEqual([
      "list_sessions",
      "snapshot_subscribe_ansi",
      "snapshot_subscribe",
      "snapshot",
    ]);
    expect(lease.prefill.seq).toBe(42n);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);
  });

  test("fallback rendering keeps the legacy line-aligned tail budget", async () => {
    const history = Array.from({ length: 40 }, (_, index) => `history-${String(index).padStart(2, "0")}`);
    const snap = styledSnapshot(["screen"], history);
    client.setHandler("snapshot_subscribe", () => okResp({ ...snap, current_seq: 0 }));

    const lease = await backend.beginSessionAttach("live", 120, { maxBytes: 100 });

    const text = lease.prefill.data.toString("utf8");
    expect(lease.prefill.data.length).toBeLessThanOrEqual(100);
    expect(text.startsWith("history-")).toBe(true);
    expect(text).toContain("history-39\r\nscreen");
    await lease.cancel();
  });

  test("without a byte budget the attach keeps the JSON snapshot path", async () => {
    client.setHandler("snapshot_subscribe", () => okResp(styledSnapshot(["json-only"])));

    const lease = await backend.beginSessionAttach("live", 120);

    expect(client.requests.map(request => request.method)).toEqual(["list_sessions", "snapshot_subscribe"]);
    await lease.cancel();
  });

  test("other ANSI errors reject without falling back", async () => {
    client.setHandler("snapshot_subscribe_ansi", () => errResp("internal_error", "snapshot concurrency limit reached; retry"));

    await expect(backend.beginSessionAttach("live", 120, { maxBytes: BUDGET })).rejects.toThrow("internal_error");

    expect(client.requests.map(request => request.method)).toEqual(["list_sessions", "snapshot_subscribe_ansi"]);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);
  });

  test("a malformed ANSI payload releases the provisional subscription", async () => {
    client.setHandler("snapshot_subscribe_ansi", () => ansiResp({ ansi_base64: undefined }));

    await expect(backend.beginSessionAttach("live", 120, { maxBytes: BUDGET })).rejects.toThrow("invalid_snapshot");

    expect(client.cancelSubscriptionCallCount).toBe(1);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);
  });
});

describe("BrokerBackend.getSessionPrefill (snapshot → ANSI bytes)", () => {
  beforeEach(async () => {
    client.setHandler("list_sessions", () => okResp({
      sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })],
    }));
    await backend.list();
  });

  test("rejects prefill for an unknown session", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    await expect(backend.getSessionPrefill("ghost")).rejects.toThrow("unknown_session");
  });

  test("rejects prefill when the broker rejects the snapshot RPC", async () => {
    client.setHandler("snapshot", () => errResp("internal_error"));
    await expect(backend.getSessionPrefill("live")).rejects.toThrow("internal_error");
  });

  test("applies the line-aligned tail budget when maxBytes is passed", async () => {
    const history = Array.from({ length: 40 }, (_, index) => `history-${String(index).padStart(2, "0")}`);
    const snap = styledSnapshot(["screen"], history);
    client.setHandler("snapshot", () => okResp(snap));

    const budgeted = await backend.getSessionPrefill("live", 120, { maxBytes: 100 });
    const unbudgeted = await backend.getSessionPrefill("live", 120);

    expect(budgeted.data.length).toBeLessThanOrEqual(100);
    expect(budgeted.data.toString("utf8").startsWith("history-")).toBe(true);
    expect(budgeted.data.toString("utf8")).toContain("history-39\r\nscreen");
    expect(Buffer.compare(unbudgeted.data, renderSnapshotToAnsi(snap.snapshot))).toBe(0);
  });

  test("snapshot-only prefill does not create a broker subscription", async () => {
    client.setHandler("snapshot", () => okResp(styledSnapshot(["snapshot-only"])));

    await backend.getSessionPrefill("live");

    expect(client.requests.map(request => request.method)).toEqual([
      "list_sessions",
      "snapshot",
    ]);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);
  });

  test("cancelled atomic attach releases its provisional broker subscription", async () => {
    client.setHandler("snapshot_subscribe", () => okResp(styledSnapshot(["atomic"])));
    const lease = await backend.beginSessionAttach("live");

    await lease.cancel();
    await lease.cancel();

    expect(client.cancelSubscriptionCallCount).toBe(1);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);
  });

  test("failed atomic prefill rendering releases its provisional subscription", async () => {
    client.setHandler("snapshot_subscribe", () => okResp({
      snapshot: { visible_screen: [], scrollback: 1, seq: 12 },
      current_seq: 12,
    }));

    await expect(backend.beginSessionAttach("live")).rejects.toThrow();

    expect(client.cancelSubscriptionCallCount).toBe(1);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);
  });

  test("activating atomic attach adopts its stream without another subscribe RPC", async () => {
    const snap = styledSnapshot(["atomic"]);
    snap.snapshot.seq = 12;
    client.setHandler("snapshot_subscribe", () => okResp({
      ...snap,
      current_seq: 12,
    }));
    const lease = await backend.beginSessionAttach("live");
    const seen: number[] = [];

    const unsubscribe = lease.activate(
      data => seen.push(data[0]),
      { onSubscribeError: () => {} },
    );
    expect(unsubscribe).not.toBeNull();
    expect(await unsubscribe?.ready).toBe(true);
    client.emit(SESSION_UUID_1, new Uint8Array([13]), 13n);
    await lease.cancel();

    expect(client.subscribeCallCount).toBe(0);
    expect(client.cancelSubscriptionCallCount).toBe(0);
    expect(seen).toEqual([13]);
    unsubscribe?.();
    await unsubscribe?.closed;
    expect(client.unsubscribeCallCount).toBe(1);
  });

  test("falls back to legacy snapshot and replay-safe subscribe for an older protocol-v2 broker", async () => {
    client.setHandler("snapshot_subscribe", () => {
      throw new BrokerSubscribeError("unknown_method", "unknown method: snapshot_subscribe");
    });
    const snap = styledSnapshot(["legacy"]);
    snap.snapshot.seq = 42;
    client.setHandler("snapshot", () => okResp(snap));

    const lease = await backend.beginSessionAttach("live");
    expect(lease.kind).toBe("legacy");
    expect(lease.prefill.seq).toBe(42n);
    expect(client.requests.map(request => request.method)).toEqual([
      "list_sessions",
      "snapshot_subscribe",
      "snapshot",
    ]);
    expect(client.isSubscribed(SESSION_UUID_1)).toBe(false);

    const unsubscribe = lease.activate(() => {}, { onSubscribeError: () => {} });
    expect(unsubscribe).not.toBeNull();
    await Promise.resolve();
    expect(client.subscribeCallCount).toBe(1);
    expect(client.subscribeSeqs.get(SESSION_UUID_1)).toBe(42n);
    unsubscribe?.();
  });

  test("renders snapshot to ANSI: clear + scrollback + visible + cursor", async () => {
    client.setHandler("snapshot", () => okResp(styledSnapshot(["hello"], ["older"])));
    const prefill = await backend.getSessionPrefill("live");
    const text = prefill.data.toString("utf8");
    expect(text.startsWith("\x1b[2J\x1b[3J\x1b[H\x1b[0m")).toBe(true);
    expect(text).toContain("older\r\n");
    expect(text).toContain("hello");
    // Cursor positioning lands at the end (1-based).
    expect(text).toMatch(/\x1b\[1;1H\x1b\[\?25h$/);
  });

  test("seq from snapshot is returned as bigint", async () => {
    const snap = styledSnapshot(["line"]);
    snap.snapshot.seq = 9001;
    client.setHandler("snapshot", () => okResp(snap));
    const prefill = await backend.getSessionPrefill("live");
    expect(prefill.seq).toBe(9001n);
  });

  test("seq is undefined when snapshot has no seq field", async () => {
    const snap = styledSnapshot(["line"]);
    delete (snap.snapshot as { seq?: number }).seq;
    client.setHandler("snapshot", () => okResp(snap));
    const prefill = await backend.getSessionPrefill("live");
    expect(prefill.seq).toBeUndefined();
  });
});

async function waitForReplies(replies: readonly unknown[], count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && replies.length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(replies).toHaveLength(count);
}

describe("BrokerBackend lifecycle → event bus", () => {
  let seen: WolfpackEvent[];
  let unsubscribe: () => void;

  beforeEach(() => {
    const events = new EventBus();
    backend = new BrokerBackend(client, body => events.publishEvent(body));
    seen = [];
    unsubscribe = events.subscribeEvents({}, (event) => seen.push(event));
  });

  afterEach(() => unsubscribe());

  test("session_started publishes session.created from the broker payload", () => {
    backend.ingestEvent({ event: "session_started", session: sessionInfo({ name: "fresh", id: SESSION_UUID_2, cwd: "/tmp/fresh" }) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "session.created", sessionId: SESSION_UUID_2, session: "fresh", cwd: "/tmp/fresh" });
  });

  test("session_started with a malformed payload publishes nothing", () => {
    backend.ingestEvent({ event: "session_started", session: { id: 7 } });
    backend.ingestEvent({ event: "session_started" });
    expect(seen).toEqual([]);
  });

  test("session exit clears only that stable parent's inbox", async () => {
    backend.childEvents.inbox.clear(SESSION_UUID_1); backend.childEvents.inbox.clear(SESSION_UUID_2);
    backend.childEvents.inbox.append(SESSION_UUID_1, { message: "one" });
    backend.childEvents.inbox.append(SESSION_UUID_2, { message: "two" });
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
    expect(backend.childEvents.inbox.list(SESSION_UUID_1)).toEqual([]);
    expect(backend.childEvents.inbox.list(SESSION_UUID_2)).toHaveLength(1);
    backend.childEvents.inbox.clear(SESSION_UUID_2);
  });

  test("natural exit publishes session.exited with reason exit and the cached name", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "live", id: SESSION_UUID_1 })] }));
    await backend.list();
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "session.exited", sessionId: SESSION_UUID_1, session: "live", reason: "exit", exitCode: 0 });
  });

  test("an exit after killSession is tagged killed with the pre-kill name and consumes the kill marker", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "doomed", id: SESSION_UUID_1 })] }));
    await backend.list();
    client.setHandler("kill_session", () => okResp({ killed: true }));
    await backend.killSession("doomed");
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, signal: 1 });
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, signal: 1 });
    const exits = seen.filter((event) => event.kind === "session.exited");
    expect(exits).toHaveLength(2);
    expect(exits[0]).toMatchObject({ sessionId: SESSION_UUID_1, session: "doomed", reason: "killed", signal: 1 });
    // The kill marker is consumed by the first exit.
    expect(exits[1]).toMatchObject({ sessionId: SESSION_UUID_1, reason: "exit" });
  });

  test("missed exits retain only recent kill reasons after reconciliation, never evicting pending or live kills", async () => {
    const reply = Promise.withResolvers<ControlResponse>();
    client.setHandler("kill_session", () => reply.promise);
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "live", id: SESSION_UUID_2 })] }));
    await backend.list();
    const pending = backend.killSessionById(SESSION_UUID_1);
    client.setHandler("kill_session", () => okResp({ killed: true }));
    await backend.killSessionById(SESSION_UUID_2);
    const missed = Array.from({ length: RECONCILED_KILL_LIMIT + 1 }, () => crypto.randomUUID());
    for (const id of missed) await backend.killSessionById(id);
    await backend.list();
    for (const id of [SESSION_UUID_1, SESSION_UUID_2, missed[0], missed.at(-1)!]) {
      backend.ingestEvent({ event: "session_exited", session_id: id });
    }
    expect(seen).toHaveLength(3);
    reply.resolve(okResp({ killed: true }));
    await pending;
    expect(seen).toMatchObject([
      { sessionId: SESSION_UUID_2, reason: "killed" },
      { sessionId: missed[0], reason: "exit" },
      { sessionId: missed.at(-1), reason: "killed" },
      { sessionId: SESSION_UUID_1, reason: "killed" },
    ]);
  });

  test("an older table cannot retire newer kills", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "first", id: SESSION_UUID_1 })] }));
    await backend.list();
    const table = Promise.withResolvers<ControlResponse>();
    client.setHandler("list_sessions", () => table.promise);
    const listing = backend.list();
    client.setHandler("kill_session", () => okResp({ killed: true }));
    await backend.killSessionById(SESSION_UUID_1);
    for (let i = 0; i < RECONCILED_KILL_LIMIT; i++) await backend.killSessionById(crypto.randomUUID());
    table.resolve(okResp({ sessions: [] }));
    await listing;
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1 });
    expect(seen[0]).toMatchObject({ session: "first", reason: "killed" });
  });

  test("a retry after table reconciliation preserves the first kill's name and reason", async () => {
    client.setHandler("kill_session", () => okResp({ killed: true }));
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "second", id: SESSION_UUID_2 })] }));
    await backend.list();
    await backend.killSessionById(SESSION_UUID_2);
    client.setHandler("list_sessions", () => okResp({ sessions: [] }));
    await backend.list();
    client.setHandler("kill_session", () => errResp("unknown_session", "gone"));
    await backend.killSessionById(SESSION_UUID_2);
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_2 });
    expect(seen[0]).toMatchObject({ session: "second", reason: "killed" });
  });

  test("an exit that overtakes the kill response is still tagged killed", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "racy", id: SESSION_UUID_1 })] }));
    await backend.list();
    client.setHandler("kill_session", () => {
      backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, signal: 1 });
      return okResp({ killed: true });
    });
    await backend.killSession("racy");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "session.exited", session: "racy", reason: "killed" });
  });

  test("a rejected kill does not tag a later natural exit as killed", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "survivor", id: SESSION_UUID_1 })] }));
    await backend.list();
    client.setHandler("kill_session", () => errResp("internal_error", "kill rejected"));
    await expect(backend.killSession("survivor")).rejects.toThrow("kill rejected");
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
    expect(seen[0]).toMatchObject({ kind: "session.exited", session: "survivor", reason: "exit" });
  });

  test("a natural exit while a kill is pending is not tagged killed when the kill is then rejected", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "finisher", id: SESSION_UUID_1 })] }));
    await backend.list();
    client.setHandler("kill_session", () => {
      backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, exit_code: 0 });
      return errResp("session_not_alive", "already exited");
    });
    await backend.killSession("finisher");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "session.exited", session: "finisher", reason: "exit", exitCode: 0 });
  });

  test("a rejected overlapping kill does not erase a successful kill's reason or name", async () => {
    client.setHandler("list_sessions", () => okResp({ sessions: [sessionInfo({ name: "double", id: SESSION_UUID_1 })] }));
    await backend.list();
    const replies: Array<(response: ControlResponse) => void> = [];
    client.setHandler("kill_session", () => new Promise<ControlResponse>((resolve) => replies.push(resolve)));
    const first = backend.killSessionById(SESSION_UUID_1);
    const second = backend.killSessionById(SESSION_UUID_1);
    await waitForReplies(replies, 2);
    replies[0]!(okResp({ killed: true }));
    await first;
    replies[1]!(errResp("session_not_alive", "already dying"));
    await second;
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_1, signal: 1 });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "session.exited", session: "double", reason: "killed", signal: 1 });
  });

  test("an exit for a session unknown to this backend still carries its stable id", () => {
    backend.ingestEvent({ event: "session_exited", session_id: SESSION_UUID_2, exit_code: 3 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "session.exited", sessionId: SESSION_UUID_2, reason: "exit", exitCode: 3 });
    expect(seen[0]).not.toHaveProperty("session");
  });
});

describe("BrokerBackend broker-unavailable grace", () => {
  let events: Array<{ session: string; kind: string }>;

  beforeEach(async () => {
    jest.useFakeTimers();
    events = [];
    client.setHandler("list_sessions", () => okResp({ sessions: [
      sessionInfo({ name: "one", id: SESSION_UUID_1 }),
      sessionInfo({ name: "two", id: SESSION_UUID_2 }),
    ] }));
    await backend.list();
    for (const name of ["one", "two"]) {
      backend.onSessionLifecycle(name, (event) => events.push({ session: name, kind: event.kind }));
    }
  });

  afterEach(() => jest.useRealTimers());

  test("a reconnect inside the grace window stays invisible to viewers", () => {
    backend.handleBrokerDisconnected();
    jest.advanceTimersByTime(BROKER_UNAVAILABLE_GRACE_MS - 1);
    backend.handleBrokerConnected();
    jest.advanceTimersByTime(BROKER_UNAVAILABLE_GRACE_MS * 2);
    expect(events).toEqual([]);
  });

  test("an outage outlasting the grace window notifies every lifecycle subscriber once", () => {
    backend.handleBrokerDisconnected();
    backend.handleBrokerDisconnected();
    jest.advanceTimersByTime(BROKER_UNAVAILABLE_GRACE_MS);
    expect(events).toEqual([
      { session: "one", kind: "broker_unavailable" },
      { session: "two", kind: "broker_unavailable" },
    ]);
    jest.advanceTimersByTime(BROKER_UNAVAILABLE_GRACE_MS * 2);
    expect(events).toHaveLength(2);
  });

  test("each new outage gets a fresh grace window", () => {
    backend.handleBrokerDisconnected();
    jest.advanceTimersByTime(BROKER_UNAVAILABLE_GRACE_MS - 1);
    backend.handleBrokerConnected();
    backend.handleBrokerDisconnected();
    jest.advanceTimersByTime(BROKER_UNAVAILABLE_GRACE_MS - 1);
    expect(events).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(events).toHaveLength(2);
  });
});
