/**
 * Broker WS attach unit tests.
 *
 * Drives `handlePtyWs` directly with an in-memory FakeWs and a mock
 * BrokerBackend that records resize/writeToTerminal calls and exposes a
 * data-emit hook so we can assert that the snapshot+subscribe attach path
 * (replacing the old broker bail-out) wires the WS to the broker correctly.
 */

import { describe, expect, test, beforeEach, afterEach, jest } from "bun:test";
import type { WebSocket as WsWebSocket } from "ws";
import {
  type SessionBackend,
  type SessionAttachLease,
  type PtyBackendMethods,
  type SessionLifecycleEvent,
} from "../../src/server/backend";
import { SESSION_KILL_DISPOSITION, type SessionKillDisposition } from "../../src/server/backend-contract";
import { createServerContext } from "../../src/server/context";
import { classifyDisconnect } from "../../src/take-control-logic";

const BOUNDED_GRID_SCROLLBACK_ROWS = 200;

import { FakeWs } from "../fixtures/broker-viewer-socket";

class FakeBrokerBackend implements SessionBackend, PtyBackendMethods {
  alive = new Set<string>();
  prefill = new Map<string, Buffer>();
  dataListeners = new Map<string, Set<(data: Uint8Array, seq?: bigint) => void>>();
  lifecycleListeners = new Map<string, Set<(event: SessionLifecycleEvent) => void>>();
  resizeCalls: Array<{ name: string; cols: number; rows: number }> = [];
  prefillCalls: Array<{ name: string; cols?: number; scrollbackLines?: number }> = [];
  attachMaxBytes: Array<number | undefined> = [];
  writeCalls: Array<{ name: string; data: Uint8Array }> = [];
  resizeDelayMs = 0;
  resizePaused = false;
  resizeResolvers: Array<() => void> = [];
  resizeError: Error | null = null;
  resizeOutput: Uint8Array | null = null;
  prefillSeq: bigint | undefined;
  attachLeaseBeginCount = 0;
  attachLeaseActivateCount = 0;
  attachLeaseCancelCount = 0;
  onResizeComplete: ((cols: number, rows: number) => void) | null = null;
  onLiveSubscribe: ((sinceSeq: bigint | undefined) => void) | null = null;
  onWrite: ((name: string, data: Uint8Array) => void) | null = null;
  subscriptionCount = 0;
  deferSubscriptionReadyAt: number | null = null;
  subscriptionReadyResolvers: Array<() => void> = [];
  deferSubscriptionCleanup = false;
  subscriptionCleanupRequested = false;
  subscriptionCleanupResolvers: Array<() => void> = [];
  physicalSubscriptionActive = false;
  physicalSubscriptionSince: bigint | undefined;
  retainedOutput: Array<{ readonly seq: bigint; readonly data: Uint8Array }> = [];
  retainInputOutput = false;
  nextOutputSeq = 2n;

  async promptAndWaitForOutput(): Promise<never> { throw new Error("not implemented in attach tests"); }
  async sendAndObserveSubmission(): Promise<never> { throw new Error("not implemented in attach tests"); }

  // SessionBackend — identity inspection must not be reached by attach tests.
  async listIdentities(): Promise<never> { throw new Error("not implemented in attach tests"); }
  async inspectSession(): Promise<never> { throw new Error("not implemented in attach tests"); }
  onSessionLifecycleById(id: string, cb: (event: SessionLifecycleEvent) => void): () => void {
    const dispose = this.onSessionLifecycle(id, cb);
    if (!dispose) throw new Error("unknown fixture incarnation");
    return dispose;
  }
  async list(): Promise<string[]> { return [...this.alive]; }
  async listSessionFacts(): Promise<Array<{ name: string; alive: boolean }>> { return [...this.alive].map((name) => ({ name, alive: true })); }
  async createSession(): Promise<never> { throw new Error("not implemented in attach tests"); }
  async killSession(name: string): Promise<void> { this.alive.delete(name); }
  async killSessionById(sessionId: string): Promise<SessionKillDisposition> {
    return this.alive.delete(sessionId) ? SESSION_KILL_DISPOSITION.KILLED : SESSION_KILL_DISPOSITION.ALREADY_GONE;
  }
  async hasSession(name: string): Promise<boolean> { return this.alive.has(name); }
  async capturePane(): Promise<string> { return ""; }
  async captureSessionSnapshotById(): Promise<never> { throw new Error("not implemented in attach tests"); }
  async resize(name: string, cols: number, rows: number): Promise<void> {
    if (this.resizeDelayMs > 0) await wait(this.resizeDelayMs);
    if (this.resizeError) throw this.resizeError;
    this.resizeCalls.push({ name, cols, rows });
    if (this.resizePaused) {
      await new Promise<void>((resolve) => this.resizeResolvers.push(resolve));
    }
    this.onResizeComplete?.(cols, rows);
    if (this.resizeOutput) this.emitData(name, this.resizeOutput);
  }
  releaseNextResize(): void {
    const resolve = this.resizeResolvers.shift();
    if (!resolve) throw new Error("no paused resize to release");
    resolve();
  }
  releaseNextSubscriptionReady(): void {
    const resolve = this.subscriptionReadyResolvers.shift();
    if (!resolve) throw new Error("no deferred subscription readiness to release");
    resolve();
  }
  releaseSubscriptionCleanup(): void {
    const resolve = this.subscriptionCleanupResolvers.shift();
    if (!resolve) throw new Error("no deferred subscription cleanup to release");
    resolve();
  }
  async send(): Promise<void> {}
  async sendKey(): Promise<void> {}
  sessionDir(): string | undefined { return undefined; }
  async cleanupOrphans(): Promise<void> {}

  // PtyBackendMethods
  terminalSessionId(name: string): string | undefined { return this.alive.has(name) ? name : undefined; }
  isSessionAlive(name: string): boolean { return this.alive.has(name); }
  getSessionPrefill(name: string, cols?: number, options?: { scrollbackLines?: number }): { data: Buffer; seq?: bigint } | Promise<{ data: Buffer; seq?: bigint }> {
    this.prefillCalls.push({ name, cols, scrollbackLines: options?.scrollbackLines });
    const data = this.prefill.get(name) ?? Buffer.alloc(0);
    return { data, seq: this.prefillSeq };
  }
  async beginSessionAttach(name: string, cols?: number, options?: { scrollbackLines?: number; maxBytes?: number }, onResolved?: (id: string) => void): Promise<SessionAttachLease> {
    onResolved?.(name);
    this.attachLeaseBeginCount += 1;
    this.attachMaxBytes.push(options?.maxBytes);
    const prefill = await this.getSessionPrefill(name, cols, options);
    let state: "pending" | "active" | "cancelled" = "pending";
    return {
      kind: "atomic",
      prefill,
      activate: (cb: (data: Uint8Array, seq?: bigint) => void, opts: { onSubscribeError: (err: unknown) => void }) => {
        if (state !== "pending") return null;
        state = "active";
        this.attachLeaseActivateCount += 1;
        return this.onSessionData(name, cb, { sinceSeq: prefill.seq, ...opts });
      },
      cancel: async () => {
        if (state !== "pending") return;
        state = "cancelled";
        this.attachLeaseCancelCount += 1;
      },
    };
  }
  onSessionData(name: string, cb: (data: Uint8Array, seq?: bigint) => void, opts: { sinceSeq?: bigint; onSubscribeError: (err: unknown) => void }): (() => void) | null {
    if (!this.alive.has(name)) return null;
    let set = this.dataListeners.get(name);
    if (!set) { set = new Set(); this.dataListeners.set(name, set); }
    set.add(cb);
    const startsPhysicalSubscription = !this.physicalSubscriptionActive;
    if (startsPhysicalSubscription) {
      this.physicalSubscriptionActive = true;
      this.physicalSubscriptionSince = opts.sinceSeq;
    }
    this.subscriptionCount += 1;
    this.onLiveSubscribe?.(opts.sinceSeq);
    if (startsPhysicalSubscription && opts.sinceSeq !== undefined) {
      for (const output of this.retainedOutput) {
        if (output.seq > opts.sinceSeq) cb(output.data, output.seq);
      }
    }
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    const unsubscribe = (() => {
      set!.delete(cb);
      if (this.deferSubscriptionCleanup) {
        this.subscriptionCleanupRequested = true;
        this.subscriptionCleanupResolvers.push(() => {
          this.physicalSubscriptionActive = false;
          this.physicalSubscriptionSince = undefined;
          resolveClosed();
        });
        return;
      }
      this.physicalSubscriptionActive = false;
      this.physicalSubscriptionSince = undefined;
      resolveClosed();
    }) as (() => void) & { ready?: Promise<boolean>; closed?: Promise<void> };
    unsubscribe.ready = this.subscriptionCount === this.deferSubscriptionReadyAt
      ? new Promise<boolean>((resolve) => this.subscriptionReadyResolvers.push(() => resolve(true)))
      : Promise.resolve(true);
    unsubscribe.closed = closed;
    return unsubscribe;
  }
  writeToTerminal(name: string, data: Buffer | string): boolean {
    const src = typeof data === "string" ? Buffer.from(data) : data;
    const copy = new Uint8Array(src.length);
    copy.set(src);
    this.writeCalls.push({ name, data: copy });
    this.onWrite?.(name, copy);
    if (this.retainInputOutput) {
      this.retainedOutput.push({ seq: this.nextOutputSeq++, data: copy });
      this.emitData(name, copy);
    }
    return true;
  }
  onSessionLifecycle(name: string, cb: (event: SessionLifecycleEvent) => void): (() => void) | null {
    if (!this.alive.has(name)) return null;
    let set = this.lifecycleListeners.get(name);
    if (!set) { set = new Set(); this.lifecycleListeners.set(name, set); }
    set.add(cb);
    return () => { set!.delete(cb); };
  }

  emitData(name: string, data: Uint8Array, seq?: bigint): void {
    const set = this.dataListeners.get(name);
    if (!set) return;
    for (const cb of [...set]) cb(data, seq);
  }
  emitLifecycle(name: string, event: SessionLifecycleEvent): void {
    const set = this.lifecycleListeners.get(name);
    if (!set) return;
    for (const cb of [...set]) cb(event);
  }
  emitExit(name: string, exitCode?: number, signal?: number): void {
    this.alive.delete(name);
    const set = this.lifecycleListeners.get(name);
    if (!set) return;
    for (const cb of [...set]) cb({ kind: "exited", exitCode, signal });
  }
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await wait(5);
  }
}
const SESSION = "broker-attach-test";

let backend: FakeBrokerBackend;
let context: ReturnType<typeof createServerContext>;

beforeEach(() => {
  backend = new FakeBrokerBackend();
  backend.alive.add(SESSION);
  context = createServerContext({ backend });
});

afterEach(async () => {
  await context.close();
  jest.useRealTimers();
});

function attachWs(ws: FakeWs, session = SESSION): void {
  context.terminals.handlePtyWs(ws as unknown as WsWebSocket, session);
}

describe("broker WS attach: snapshot + subscribe path", () => {
  test("application ping replies pong without attaching or sending broker traffic", () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "ping" });
    expect(ws.jsonFrames()).toContainEqual({ type: "pong" });
    expect(backend.resizeCalls).toEqual([]);
    expect(backend.writeCalls).toEqual([]);
    expect(backend.prefillCalls).toEqual([]);
    expect(backend.subscriptionCount).toBe(0);
  });
  test("pending viewer ping replies only to that viewer without taking control", () => {
    const owner = new FakeWs();
    const pending = new FakeWs();
    attachWs(owner);
    attachWs(pending);
    pending.pushJson({ type: "ping" });
    expect(pending.jsonFrames()).toContainEqual({ type: "pong" });
    expect(owner.hasJsonType("pong")).toBe(false);
    expect(owner.readyState).toBe(1);
    expect(backend.resizeCalls).toEqual([]);
    expect(backend.writeCalls).toEqual([]);
    expect(backend.subscriptionCount).toBe(0);
  });

  test("attach establishes probe and forwarding subscriptions before pty_ready", async () => {
    const attachEvents: string[] = [];
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    backend.onLiveSubscribe = () => attachEvents.push("subscribe");
    const ws = new FakeWs();
    ws.onSend = (data) => {
      if (typeof data === "string" && JSON.parse(data).type === "pty_ready") {
        attachEvents.push("pty_ready");
      }
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 100, rows: 30 });
    // Attach flow waits PRE_SNAPSHOT_RESIZE_INITIAL_WAIT_MS=200ms for first
    // resize to settle, then QUIESCE_MIN_WAIT_MS=80ms floor before snapshot,
    // plus broker IO. 350ms covers the whole flow with margin.
    await wait(350);

    expect(ws.jsonFrames()).toContainEqual({ type: "attach_ack", capabilities: ["ordered-resize-ack"] });
    expect(ws.hasJsonType("prefill_viewport")).toBe(false);
    expect(ws.hasJsonType("prefill_done")).toBe(true);
    expect(ws.hasJsonType("pty_ready")).toBe(true);

    const binary = ws.binaryFrames();
    expect(binary.length).toBeGreaterThan(0);
    expect(binary[0].toString()).toContain("snapshot bytes");

    expect(backend.resizeCalls).toEqual([{ name: SESSION, cols: 100, rows: 30 }]);
    expect(backend.dataListeners.get(SESSION)?.size).toBe(1);
    expect(attachEvents).toEqual(["subscribe", "subscribe", "pty_ready"]);
  });

  test("an explicit prefill delay postpones bytes without changing the default attach contract", async () => {
    context = createServerContext({ backend, terminalPrefillDelayMs: 1000 });
    backend.prefill.set(SESSION, Buffer.from("delayed snapshot"));
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 100, rows: 30 });
    await wait(350);
    expect(ws.hasJsonType("attach_ack")).toBe(true);
    expect(ws.binaryFrames()).toHaveLength(0);
    await waitFor(() => ws.hasJsonType("pty_ready"), 1500);
    expect(Buffer.concat(ws.binaryFrames()).toString()).toContain("delayed snapshot");
  });

  test.each([
    [undefined, 0], [0, 0], [-1, 0], [NaN, 0], [Infinity, 0],
    [1.4, 1], [1.5, 2], [20_000, 10_000],
  ] as const)("prefill delay %s retains production normalization to %s ms", async (delay, expected) => {
    jest.useFakeTimers({ now: 1_000_000 });
    context = createServerContext({ backend, terminalPrefillDelayMs: delay });
    backend.prefill.set(SESSION, Buffer.from("snapshot"));
    let fetchedAt: number | undefined, sentAt: number | undefined;
    const getPrefill = backend.getSessionPrefill.bind(backend);
    backend.getSessionPrefill = (...args) => { fetchedAt = Date.now(); return getPrefill(...args); };
    const ws = new FakeWs();
    ws.onSend = data => { if (typeof data !== "string") sentAt ??= Date.now(); };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 100, rows: 30 });
    await advanceClock(500 + expected);
    expect(fetchedAt).toBeDefined();
    expect(sentAt).toBeDefined();
    expect(sentAt! - fetchedAt!).toBe(expected);
  });

  test("separate contexts own same-named terminals and closing one leaves the other usable", async () => {
    const otherBackend = new FakeBrokerBackend();
    otherBackend.alive.add(SESSION);
    const other = createServerContext({ backend: otherBackend });
    const first = new FakeWs(), second = new FakeWs();
    attachWs(first);
    other.terminals.handlePtyWs(second as unknown as WsWebSocket, SESSION);
    first.pushJson({ type: "attach", cols: 100, rows: 30 });
    second.pushJson({ type: "attach", cols: 100, rows: 30 });
    try {
      await waitFor(() => first.hasJsonType("pty_ready") && second.hasJsonType("pty_ready"));
      backend.emitData(SESSION, Buffer.from("first-only"));
      otherBackend.emitData(SESSION, Buffer.from("second-only"));
      expect(Buffer.concat(first.binaryFrames()).toString()).toContain("first-only");
      expect(Buffer.concat(first.binaryFrames()).toString()).not.toContain("second-only");
      expect(Buffer.concat(second.binaryFrames()).toString()).toContain("second-only");
      expect(Buffer.concat(second.binaryFrames()).toString()).not.toContain("first-only");
      await other.close();
      expect(otherBackend.dataListeners.get(SESSION)?.size).toBe(0);
      backend.emitData(SESSION, Buffer.from("still-live"));
      await waitFor(() => Buffer.concat(first.binaryFrames()).toString().includes("still-live"));
      expect(Buffer.concat(first.binaryFrames()).toString()).toContain("still-live");
      expect(backend.dataListeners.get(SESSION)?.size).toBe(1);
    } finally { await other.close(); }
  });

  test("aborted prefill releases its atomic attach lease before live activation", async () => {
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    const ws = new FakeWs();
    ws.onSend = (data) => {
      if (Buffer.isBuffer(data)) ws.close();
    };

    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 100, rows: 30 });
    await waitFor(() => backend.attachLeaseCancelCount === 1);

    expect(backend.attachLeaseBeginCount).toBe(1);
    expect(backend.attachLeaseActivateCount).toBe(0);
    expect(backend.attachLeaseCancelCount).toBe(1);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
  });

  test("input accepted after attach_ack is forwarded once the replay-backed subscription confirms", async () => {
    const input = Buffer.from("redraw command\n");
    let acceptedInput: Uint8Array | null = null;
    let resolveForwardingSubscribe!: () => void;
    const forwardingSubscribe = new Promise<void>((resolve) => { resolveForwardingSubscribe = resolve; });
    backend.deferSubscriptionReadyAt = 2;
    backend.onWrite = (_name, data) => {
      acceptedInput = data;
      backend.emitData(SESSION, data);
    };
    backend.onLiveSubscribe = () => {
      if (backend.subscriptionCount === 2) resolveForwardingSubscribe();
    };

    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    expect(ws.jsonFrames()).toContainEqual({ type: "attach_ack", capabilities: ["ordered-resize-ack"] });
    let resolvePtyReady!: () => void;
    let resolveForwardedOutput!: () => void;
    const ptyReady = new Promise<void>((resolve) => { resolvePtyReady = resolve; });
    const forwardedOutput = new Promise<void>((resolve) => { resolveForwardedOutput = resolve; });
    ws.onSend = (data) => {
      if (typeof data === "string" && JSON.parse(data).type === "pty_ready") resolvePtyReady();
      if (Buffer.isBuffer(data) && data.equals(input)) resolveForwardedOutput();
    };
    ws.pushBinary(input);

    await forwardingSubscribe;
    await Promise.resolve();
    expect(backend.writeCalls).toHaveLength(0);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
    backend.releaseNextSubscriptionReady();
    await Promise.all([ptyReady, forwardedOutput]);

    expect(backend.writeCalls).toHaveLength(1);
    expect(Buffer.from(acceptedInput ?? []).equals(input)).toBe(true);
    expect(ws.binaryFrames().some((frame) => frame.equals(input))).toBe(true);
  });

  test("queued input is discarded when the viewer closes before subscription readiness", async () => {
    const input = Buffer.from("cancel before live subscription");
    backend.deferSubscriptionReadyAt = 2;
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    ws.pushBinary(input);

    await waitFor(() => backend.subscriptionCount === 2);
    ws.close();
    backend.releaseNextSubscriptionReady();
    await wait(20);

    expect(backend.writeCalls).toEqual([]);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
  });

  test("queued input is bounded while attach waits for subscription readiness", () => {
    const ws = new FakeWs();
    backend.deferSubscriptionReadyAt = 2;
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });

    for (let i = 0; i < 60; i++) ws.pushBinary(Buffer.alloc(16 * 1024));
    ws.pushBinary(Buffer.from([0x61]));

    expect(backend.writeCalls).toEqual([]);
    expect(ws.closeCode).toBe(1008);
    expect(ws.closeReason).toBe("pending input limit exceeded");
  });

  test("output triggered by input after attach_ack replays across the snapshot-to-live boundary", async () => {
    const input = Buffer.from("redraw burst after attach acknowledgement");
    backend.prefillSeq = 1n;
    backend.deferSubscriptionCleanup = true;
    backend.retainInputOutput = true;
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    expect(ws.jsonFrames()).toContainEqual({ type: "attach_ack", capabilities: ["ordered-resize-ack"] });
    ws.pushBinary(input);

    await waitFor(() => backend.subscriptionCleanupRequested);
    expect(ws.binaryFrames().some((frame) => frame.equals(input))).toBe(false);
    backend.releaseSubscriptionCleanup();
    await waitFor(() => ws.hasJsonType("pty_ready"));
    await waitFor(() => ws.binaryFrames().some((frame) => frame.equals(input)));

    expect(ws.binaryFrames().some((frame) => frame.equals(input))).toBe(true);
  });

  async function attachWithClock(outputAck = false): Promise<FakeWs> {
    jest.useFakeTimers({ now: 1000 });
    const ws = new FakeWs();
    const ready = new Promise<void>((resolve) => {
      ws.onSend = (data) => {
        if (typeof data === "string" && JSON.parse(data).type === "pty_ready") resolve();
      };
    });
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none", capabilities: outputAck ? ["output-ack"] : [] });
    await ready;
    ws.frames.length = 0;
    jest.advanceTimersByTime(16);
    return ws;
  }

  test("output ack window releases exactly acknowledged credit in FIFO order", async () => {
    const ws = await attachWithClock(true);
    const chunks = Array.from({ length: 8 }, (_, index) => Buffer.alloc(128 * 1024, index));
    for (const chunk of chunks) backend.emitData(SESSION, chunk);
    jest.advanceTimersByTime(8);
    expect(Buffer.concat(ws.binaryFrames())).toEqual(Buffer.concat(chunks.slice(0, 4)));
    ws.pushBinary(Buffer.from("input remains live"));
    expect(Buffer.from(backend.writeCalls.at(-1)!.data)).toEqual(Buffer.from("input remains live"));
    ws.pushJson({ type: "ack", bytes: 256 * 1024 });
    expect(Buffer.concat(ws.binaryFrames())).toEqual(Buffer.concat(chunks.slice(0, 6)));
    ws.pushJson({ type: "ack", bytes: 512 * 1024 });
    expect(Buffer.concat(ws.binaryFrames())).toEqual(Buffer.concat(chunks));
    expect(ws.closeCode).toBeNull();
  });

  test.each(["ack", "input", "control", "ping"] as const)("heartbeat counts inbound %s as liveness without a pong", async (kind) => {
    const ws = await attachWithClock(true);
    backend.emitData(SESSION, Buffer.alloc(128 * 1024, 1));
    jest.advanceTimersByTime(25_000);
    expect(ws.terminateCalls).toBe(0);
    if (kind === "ack") ws.pushJson({ type: "ack", bytes: 128 * 1024 });
    else if (kind === "input") ws.pushBinary(Buffer.from("echo"));
    else if (kind === "control") ws.pushJson({ type: "layout_stable", cols: 80, rows: 24 });
    else ws.emit("ping", Buffer.from("alive"));
    jest.advanceTimersByTime(25_000);
    expect(ws.terminateCalls).toBe(0);
    expect(ws.readyState).toBe(1);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(true);
  });

  test("pending viewer heartbeat counts inbound attach traffic without a pong", async () => {
    const active = await attachWithClock(true);
    const pending = new FakeWs();
    attachWs(pending);
    jest.advanceTimersByTime(25_000);
    active.pushJson({ type: "layout_stable", cols: 80, rows: 24 });
    pending.pushJson({ type: "attach", cols: 80, rows: 24, capabilities: ["output-ack"] });
    jest.advanceTimersByTime(25_000);
    expect(active.terminateCalls).toBe(0);
    expect(pending.terminateCalls).toBe(0);
    expect(pending.readyState).toBe(1);
  });

  test("heartbeat still terminates a viewer silent for two ticks", async () => {
    const ws = await attachWithClock(true);
    jest.advanceTimersByTime(25_000);
    expect(ws.readyState).toBe(1);
    jest.advanceTimersByTime(25_000);
    expect(ws.terminateCalls).toBe(1);
    expect(ws.readyState).toBe(3);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test.each(["exit", "identity loss"])("%s drains credit-blocked accepted output before the terminal close", async cause => {
    const ws = await attachWithClock(true);
    const stream = Buffer.concat([Buffer.alloc(512 * 1024, 1), Buffer.alloc(512 * 1024, 2)]);
    backend.emitData(SESSION, stream);
    if (cause === "exit") backend.emitExit(SESSION, 0);
    else {
      backend.alive.delete(SESSION);
      ws.pushBinary(Buffer.from("stale"));
    }
    expect(ws.readyState).toBe(1);
    expect(backend.lifecycleListeners.get(SESSION)?.size ?? 0).toBe(0);
    expect(backend.dataListeners.get(SESSION)?.size ?? 0).toBe(0);
    const writesBefore = backend.writeCalls.length;
    const resizesBefore = backend.resizeCalls.length;
    ws.pushBinary(Buffer.from("must not reach exited PTY"));
    ws.pushJson({ type: "resize", cols: 132, rows: 50 });
    backend.emitData(SESSION, Buffer.from("not accepted after exit"));
    jest.advanceTimersByTime(80);
    expect(backend.writeCalls).toHaveLength(writesBefore);
    expect(backend.resizeCalls).toHaveLength(resizesBefore);
    ws.pushJson({ type: "ack", bytes: 256 * 1024 });
    expect(ws.readyState).toBe(1);
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(768 * 1024);
    ws.pushJson({ type: "ack", bytes: 512 * 1024 });
    expect(Buffer.concat(ws.binaryFrames()).equals(stream)).toBe(true);
    expect(ws.closeCode).toBe(4001);
    expect(ws.closeReason).toBe("session unavailable");
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("session exit bounds a non-acking viewer's drain wait to five seconds", async () => {
    const ws = await attachWithClock(true);
    backend.emitData(SESSION, Buffer.alloc(1024 * 1024, 1));
    backend.emitExit(SESSION, 0);
    expect(ws.readyState).toBe(1);
    jest.advanceTimersByTime(4999);
    expect(ws.readyState).toBe(1);
    jest.advanceTimersByTime(1);
    expect(ws.closeCode).toBe(4001);
    expect(ws.closeReason).toBe("session unavailable");
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("broker_unavailable closes the viewer with 4004 and tears down the pty", async () => {
    const ws = await attachWithClock();
    backend.emitLifecycle(SESSION, { kind: "broker_unavailable" });
    expect(ws.closeCode).toBe(4004);
    expect(ws.closeReason).toBe("broker unavailable");
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("broker_unavailable also closes a pending conflict viewer with reconnectable 4004", async () => {
    const owner = await attachWithClock();
    const pending = new FakeWs();
    attachWs(pending);
    backend.emitLifecycle(SESSION, { kind: "broker_unavailable" });
    for (const ws of [owner, pending]) {
      expect({ code: ws.closeCode, reason: ws.closeReason }).toEqual({ code: 4004, reason: "broker unavailable" });
      expect(classifyDisconnect(ws.closeCode!, ws.closeReason!)).toBe("reconnect");
    }
  });

  test("disconnect during exit draining cancels its deadline and discards the detached FIFO", async () => {
    const ws = await attachWithClock(true);
    backend.emitData(SESSION, Buffer.alloc(1024 * 1024, 1));
    backend.emitExit(SESSION, 0);
    expect(ws.readyState).toBe(1);
    ws.close();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(5000);
    expect(ws.closeCode).toBe(1000);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("final progress ack drains output after normal control bucket exhaustion", async () => {
    const ws = await attachWithClock(true);
    for (let index = 0; index < 60; index++) {
      ws.pushJson({ type: "layout_stable", cols: 80, rows: 24 });
    }
    const stream = Buffer.alloc(1024 * 1024, 1);
    backend.emitData(SESSION, stream);
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
    // The final cumulative ack must work even when every resize/layout token
    // is spent. No more producer output, control traffic or reconnect follows.
    ws.pushJson({ type: "ack", bytes: 512 * 1024 });
    jest.advanceTimersByTime(1000);
    expect(Buffer.concat(ws.binaryFrames()).equals(stream)).toBe(true);
    expect(ws.closeCode).toBeNull();
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(true);
  });

  test("non-progress ack traffic cannot consume resize control admission", async () => {
    const ws = await attachWithClock(true);
    for (let index = 0; index < 100; index++) ws.pushJson({ type: "ack", bytes: 0 });
    ws.pushJson({ type: "resize", resizeId: 42, cols: 132, rows: 50 });
    jest.advanceTimersByTime(80);
    await Promise.resolve();
    expect(backend.resizeCalls.at(-1)).toEqual({ name: SESSION, cols: 132, rows: 50 });
    expect(ws.closeCode).toBeNull();
  });

  test("output ack does not shorten an in-window coalescing deadline", async () => {
    const ws = await attachWithClock(true);
    backend.emitData(SESSION, Buffer.from("hello"));
    backend.emitData(SESSION, Buffer.alloc(1025, 1));
    ws.pushJson({ type: "ack", bytes: 5 });
    expect(ws.binaryFrames()).toHaveLength(1);
    jest.advanceTimersByTime(7);
    expect(ws.binaryFrames()).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(ws.binaryFrames()).toHaveLength(2);
  });

  test("output exactly filling remaining credit retains the in-window eight-ms deadline", async () => {
    const ws = await attachWithClock(true);
    backend.emitData(SESSION, Buffer.alloc(512 * 1024 - 5, 1));
    backend.emitData(SESSION, Buffer.from("hello"));
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024 - 5);
    jest.advanceTimersByTime(8);
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
  });

  test("output ack window splits oversized output at the credit boundary", async () => {
    const ws = await attachWithClock(true);
    const chunks = [Buffer.alloc(512 * 1024 - 3, 1), Buffer.alloc(128 * 1024, 2)];
    for (const chunk of chunks) backend.emitData(SESSION, chunk);
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
    expect(ws.binaryFrames().at(-1)?.length).toBe(3);
    ws.pushJson({ type: "ack", bytes: 128 * 1024 });
    expect(Buffer.concat(ws.binaryFrames())).toEqual(Buffer.concat(chunks));
  });

  test("output ack viewer closes only when its single pending queue exceeds one MiB", async () => {
    const ws = await attachWithClock(true);
    for (let index = 0; index < 12; index++) backend.emitData(SESSION, Buffer.alloc(128 * 1024, index));
    jest.advanceTimersByTime(8);
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
    expect(ws.closeCode).toBeNull();
    backend.emitData(SESSION, Buffer.from("x"));
    expect(ws.closeCode).toBe(1011);
    expect(ws.closeReason).toBe("slow viewer");
    backend.emitData(SESSION, Buffer.alloc(128 * 1024));
    ws.pushJson({ type: "ack", bytes: 512 * 1024 });
    jest.advanceTimersByTime(100);
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("output ack overflow during synchronous subscribe activation releases its listener", async () => {
    const ws = new FakeWs();
    backend.onLiveSubscribe = () => {
      backend.onLiveSubscribe = null;
      backend.emitData(SESSION, Buffer.alloc(1536 * 1024 + 1));
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none", capabilities: ["output-ack"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(ws.closeReason).toBe("slow viewer");
    expect(backend.dataListeners.get(SESSION)?.size ?? 0).toBe(0);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
  });

  test("output ack ignores garbage, decreasing and beyond-sent cumulative counters", async () => {
    const ws = await attachWithClock(true);
    const stream = Buffer.alloc(1024 * 1024, 1);
    backend.emitData(SESSION, stream);
    for (const bytes of [undefined, null, "524288", -1, 0.5, Number.MAX_SAFE_INTEGER + 1, 512 * 1024 + 1]) {
      ws.pushJson({ type: "ack", bytes });
    }
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
    expect(ws.closeCode).toBeNull();
    ws.pushJson({ type: "ack", bytes: 256 * 1024 });
    for (const bytes of [128 * 1024, 256 * 1024, 0]) ws.pushJson({ type: "ack", bytes });
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(768 * 1024);
    ws.pushJson({ type: "ack", bytes: 768 * 1024 });
    expect(Buffer.concat(ws.binaryFrames())).toEqual(stream);
  });

  test("prefill debits the same output ack window as live data", async () => {
    const prefill = Buffer.alloc(128 * 1024, 1);
    const live = Buffer.alloc(512 * 1024, 2);
    backend.prefill.set(SESSION, prefill);
    const ws = new FakeWs();
    const ready = new Promise<void>((resolve) => {
      ws.onSend = (data) => {
        if (typeof data === "string" && JSON.parse(data).type === "pty_ready") resolve();
      };
    });
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "viewport", capabilities: ["output-ack"] });
    await ready;
    backend.emitData(SESSION, live);
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(512 * 1024);
    ws.pushJson({ type: "ack", bytes: prefill.length });
    expect(Buffer.concat(ws.binaryFrames())).toEqual(Buffer.concat([prefill, live]));
  });

  test("pending-viewer takeover retains output-ack and negotiates before synchronous live output", async () => {
    const original = await attachWithClock();
    const replacement = new FakeWs();
    const ready = new Promise<void>((resolve) => {
      replacement.onSend = (data) => {
        if (typeof data === "string" && JSON.parse(data).type === "pty_ready") resolve();
      };
    });
    attachWs(replacement);
    const stream = Buffer.alloc(512 * 1024 + 100, 1);
    backend.onLiveSubscribe = () => {
      backend.onLiveSubscribe = null;
      backend.emitData(SESSION, stream);
    };
    replacement.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none", capabilities: ["output-ack"], takeControl: true });
    await ready;
    const ackIndex = replacement.frames.findIndex((frame) => typeof frame === "string" && JSON.parse(frame).type === "attach_ack");
    const outputIndex = replacement.frames.findIndex((frame) => Buffer.isBuffer(frame));
    expect(ackIndex).toBeLessThan(outputIndex);
    expect(replacement.jsonFrames()).toContainEqual({ type: "attach_ack", capabilities: ["ordered-resize-ack", "output-ack"] });
    expect(Buffer.concat(replacement.binaryFrames()).length).toBe(512 * 1024);
    replacement.pushJson({ type: "ack", bytes: 256 * 1024 });
    expect(Buffer.concat(replacement.binaryFrames()).equals(stream)).toBe(true);
    expect(original.closeCode).toBe(4002);
  });

  test("output acknowledgements coexist with normal controls at one MiB per second", async () => {
    const ws = await attachWithClock(true);
    for (let index = 0; index < 16; index++) {
      backend.emitData(SESSION, Buffer.alloc(64 * 1024, index));
      jest.advanceTimersByTime(8);
      ws.pushJson({ type: "ack", bytes: (index + 1) * 64 * 1024 });
      ws.pushJson({ type: "layout_stable", cols: 80, rows: 24 });
      jest.advanceTimersByTime(54);
    }
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(1024 * 1024);
    backend.emitData(SESSION, Buffer.alloc(512 * 1024, 16));
    expect(Buffer.concat(ws.binaryFrames()).length).toBe(1536 * 1024);
    expect(ws.closeCode).toBeNull();
  });

  test("isolated five-byte broker output reaches the viewer without a timer wait", async () => {
    const ws = await attachWithClock();
    const echo = Buffer.from("hello");
    const timersBefore = jest.getTimerCount();
    backend.emitData(SESSION, echo);
    expect(ws.binaryFrames()).toEqual([echo]);
    expect(jest.getTimerCount()).toBe(timersBefore);
  });

  test("continuous output merges per fixed eight-ms window without extending deadlines", async () => {
    const ws = await attachWithClock();
    const leading = Buffer.from("echo!");
    backend.emitData(SESSION, leading);
    const chunks = Array.from({ length: 10 }, (_, index) => Buffer.alloc(64, index));
    const sentAt: number[] = [];
    ws.onSend = (data) => { if (Buffer.isBuffer(data)) sentAt.push(Date.now()); };
    const start = Date.now();

    for (let index = 0; index < chunks.length; index++) {
      jest.advanceTimersByTime(2);
      backend.emitData(SESSION, chunks[index]);
      if (index === 3) expect(ws.binaryFrames()).toEqual([leading]);
      if (index === 4) {
        expect(ws.binaryFrames()).toEqual([leading, Buffer.concat(chunks.slice(0, 4))]);
        expect(sentAt).toEqual([start + 10]);
      }
    }
    jest.advanceTimersByTime(6);

    expect(sentAt).toEqual([start + 10, start + 18, start + 26]);
    expect(ws.binaryFrames()).toEqual([
      leading,
      Buffer.concat(chunks.slice(0, 4)),
      Buffer.concat(chunks.slice(4, 8)),
      Buffer.concat(chunks.slice(8)),
    ]);
    expect(Buffer.concat(ws.binaryFrames())).toEqual(Buffer.concat([leading, ...chunks]));
    jest.advanceTimersByTime(16);
    backend.emitData(SESSION, Buffer.from("idle"));
    expect(ws.binaryFrames().at(-1)).toEqual(Buffer.from("idle"));
  });

  test("large idle redraw buffers its siblings and sends small output only after idle", async () => {
    const ws = await attachWithClock();
    const redraw = Buffer.alloc(1025, 0x41);
    const sibling = Buffer.from("cursor");
    backend.emitData(SESSION, redraw);
    jest.advanceTimersByTime(2);
    backend.emitData(SESSION, sibling);
    expect(ws.binaryFrames()).toEqual([]);
    jest.advanceTimersByTime(6);
    expect(ws.binaryFrames()).toEqual([Buffer.concat([redraw, sibling])]);

    jest.advanceTimersByTime(15);
    backend.emitData(SESSION, Buffer.from("echo"));
    expect(ws.binaryFrames()).toHaveLength(1);
    jest.advanceTimersByTime(8);
    expect(ws.binaryFrames().at(-1)).toEqual(Buffer.from("echo"));
  });

  test("size flush preserves buffered bytes before oversized direct output", async () => {
    const ws = await attachWithClock();
    const queued = Buffer.alloc(127 * 1024, 0x41);
    const next = Buffer.alloc(1024, 0x42);
    const oversized = Buffer.alloc(128 * 1024 + 1, 0x43);
    backend.emitData(SESSION, queued);
    backend.emitData(SESSION, next);
    expect(ws.binaryFrames()).toEqual([queued]);
    backend.emitData(SESSION, oversized);
    expect(ws.binaryFrames()).toEqual([
      queued, next, oversized.subarray(0, 128 * 1024), oversized.subarray(128 * 1024),
    ]);
    backend.emitData(SESSION, Buffer.from("tail"));
    expect(ws.binaryFrames()).toHaveLength(4);
    jest.advanceTimersByTime(8);
    expect(ws.binaryFrames().at(-1)).toEqual(Buffer.from("tail"));
  });

  test("teardown cancels the pending coalescer window and drops buffered output", async () => {
    const ws = await attachWithClock();
    const timersBefore = jest.getTimerCount();
    backend.emitData(SESSION, Buffer.alloc(1025));
    expect(jest.getTimerCount()).toBe(timersBefore + 1);
    ws.close();
    expect(jest.getTimerCount()).toBeLessThanOrEqual(timersBefore);
    jest.advanceTimersByTime(16);
    expect(ws.binaryFrames()).toEqual([]);
    expect(backend.dataListeners.get(SESSION)?.size ?? 0).toBe(0);
  });

  test("binary stdin forwards to broker.writeToTerminal", () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushBinary(Buffer.from([0x01, 0x02, 0x03]));

    expect(backend.writeCalls.length).toBe(1);
    expect(backend.writeCalls[0].name).toBe(SESSION);
    expect(Array.from(backend.writeCalls[0].data)).toEqual([0x01, 0x02, 0x03]);
  });

  test("oversized binary stdin frames are dropped (cap at 16KB)", () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushBinary(Buffer.alloc(16 * 1024 + 1, 0x55));
    expect(backend.writeCalls.length).toBe(0);
  });

  test("binary stdin exceeding the per-viewer byte budget closes the viewer", () => {
    const ws = new FakeWs();
    attachWs(ws);
    const frame = Buffer.alloc(16 * 1024, 0x55);

    for (let i = 0; i < 61; i++) ws.pushBinary(frame);

    expect(backend.writeCalls.length).toBe(60);
    expect(ws.closeCode).toBe(1008);
    expect(ws.closeReason).toBe("input rate limit exceeded");
  });

  for (const prefillMode of ["full", "viewport"] as const) test(`${prefillMode} attach reconciles resizes received while the settling observer detaches`, async () => {
    backend.deferSubscriptionCleanup = true;
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    const ws = new FakeWs();
    const events: string[] = [];
    backend.onResizeComplete = (cols, rows) => events.push(`resize:${cols}x${rows}`);
    ws.onSend = data => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data);
      if (frame.type === "resize_ack") events.push(`ack:${frame.resizeId}`);
      if (frame.type === "pty_ready") events.push("pty_ready");
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode });
    await waitFor(() => backend.subscriptionCleanupRequested);
    // The settle loop has finished but still awaits the broker observer's
    // detach. These requests belong to neither the loop nor the finalizer yet.
    ws.pushJson({ type: "resize", resizeId: 42, cols: 120, rows: 40 });
    ws.pushJson({ type: "resize", resizeId: 43, cols: 132, rows: 50 });
    backend.releaseSubscriptionCleanup();
    await waitFor(() => ws.hasJsonType("pty_ready"));

    expect(backend.resizeCalls.filter(call => call.cols === 132 && call.rows === 50)).toHaveLength(1);
    expect(backend.resizeCalls.some(call => call.cols === 120 && call.rows === 40)).toBe(false);
    expect(ws.jsonFrames()).not.toContainEqual({ type: "resize_ack", resizeId: 42, cols: 120, rows: 40 });
    expect(ws.jsonFrames()).toContainEqual({ type: "resize_ack", resizeId: 43, cols: 132, rows: 50 });
    expect(events.indexOf("resize:132x50")).toBeLessThan(events.indexOf("ack:43"));
    expect(events.indexOf("ack:43")).toBeLessThan(events.indexOf("pty_ready"));
  });

  for (const prefillMode of ["full", "viewport"] as const) test(`${prefillMode} attach preserves legacy resizes received during observer detach`, async () => {
    backend.deferSubscriptionCleanup = true;
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode });
    await waitFor(() => backend.subscriptionCleanupRequested);
    ws.pushJson({ type: "resize", cols: 132, rows: 50 });
    backend.releaseSubscriptionCleanup();
    await waitFor(() => ws.hasJsonType("pty_ready"));
    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 80, rows: 24 },
      { name: SESSION, cols: 132, rows: 50 },
    ]);
    expect(ws.hasJsonType("resize_ack")).toBe(false);
  });

  for (const prefillMode of ["full", "viewport", "none"] as const) test(`final ${prefillMode} attach reconciliation applies and acknowledges a boundary resize exactly once`, async () => {
    const ws = new FakeWs();
    const events: string[] = [];
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    backend.prefillSeq = 1n;
    backend.resizeDelayMs = 20;
    backend.onResizeComplete = (cols, rows) => events.push(`resize:${cols}x${rows}`);
    ws.onSend = (data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as { readonly type?: string; readonly resizeId?: number };
      if (frame.type === "resize_ack") events.push(`ack:${frame.resizeId}`);
    };
    backend.onLiveSubscribe = (sinceSeq) => {
      if (prefillMode === "none" ? sinceSeq !== undefined : sinceSeq === undefined) return;
      backend.onLiveSubscribe = null;
      ws.pushJson({ type: "resize", resizeId: 42, cols: 120, rows: 40 });
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode });
    await wait(500);

    expect(backend.resizeCalls.filter((call) => call.cols === 120 && call.rows === 40)).toHaveLength(1);
    expect(ws.jsonFrames()).toContainEqual({ type: "resize_ack", resizeId: 42, cols: 120, rows: 40 });
    expect(events.indexOf("resize:120x40")).toBeLessThan(events.indexOf("ack:42"));
  });

  for (const prefillMode of ["full", "viewport"] as const) test(`final ${prefillMode} attach acknowledges a forced same-dimension boundary without another backend resize`, async () => {
    const ws = new FakeWs();
    const events: string[] = [];
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    backend.prefillSeq = 1n;
    backend.resizeDelayMs = 20;
    backend.onResizeComplete = (cols, rows) => events.push(`resize:${cols}x${rows}`);
    ws.onSend = (data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as { readonly type?: string; readonly resizeId?: number };
      if (frame.type === "resize_ack") events.push(`ack:${frame.resizeId}`);
      if (frame.type === "pty_ready") events.push("pty_ready");
    };
    backend.onLiveSubscribe = (sinceSeq) => {
      if (sinceSeq === undefined) return;
      backend.onLiveSubscribe = null;
      ws.pushJson({ type: "resize", resizeId: 42, cols: 80, rows: 24 });
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode });
    await wait(500);

    expect(backend.resizeCalls).toEqual([{ name: SESSION, cols: 80, rows: 24 }]);
    expect(ws.jsonFrames()).toContainEqual({ type: "resize_ack", resizeId: 42, cols: 80, rows: 24 });
    expect(events.indexOf("resize:80x24")).toBeLessThan(events.indexOf("ack:42"));
    expect(events.indexOf("ack:42")).toBeLessThan(events.indexOf("pty_ready"));
  });

  for (const prefillMode of ["full", "viewport", "none"] as const) test(`failed ${prefillMode} attach resize closes without acknowledgement or readiness`, async () => {
    const ws = new FakeWs();
    backend.resizeError = new Error("broker unavailable");
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode });
    await wait(500);

    expect(ws.closeCode).toBe(1011);
    expect(ws.closeReason).toBe("resize failed");
    expect(ws.hasJsonType("resize_ack")).toBe(false);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
  });

  test("none attach owns boundary and in-flight ordered resizes through the final acknowledgement", async () => {
    const ws = new FakeWs();
    const events: string[] = [];
    backend.resizePaused = true;
    backend.onResizeComplete = (cols, rows) => events.push(`resize:${cols}x${rows}`);
    ws.onSend = (data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as { readonly type?: string; readonly resizeId?: number };
      if (frame.type === "resize_ack") events.push(`ack:${frame.resizeId}`);
      if (frame.type === "pty_ready") events.push("pty_ready");
    };
    backend.onLiveSubscribe = () => {
      backend.onLiveSubscribe = null;
      ws.pushJson({ type: "resize", resizeId: 42, cols: 120, rows: 40 });
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });

    await wait(20);
    expect(backend.resizeCalls).toEqual([{ name: SESSION, cols: 120, rows: 40 }]);

    ws.pushJson({ type: "resize", resizeId: 43, cols: 132, rows: 50 });
    backend.releaseNextResize();
    await wait(20);
    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 120, rows: 40 },
      { name: SESSION, cols: 132, rows: 50 },
    ]);

    ws.pushJson({ type: "resize", resizeId: 44, cols: 140, rows: 55 });
    backend.releaseNextResize();
    await wait(20);
    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 120, rows: 40 },
      { name: SESSION, cols: 132, rows: 50 },
      { name: SESSION, cols: 140, rows: 55 },
    ]);

    backend.releaseNextResize();
    await wait(120);

    expect(ws.jsonFrames()).not.toContainEqual({ type: "resize_ack", resizeId: 42, cols: 120, rows: 40 });
    expect(ws.jsonFrames()).not.toContainEqual({ type: "resize_ack", resizeId: 43, cols: 132, rows: 50 });
    expect(ws.jsonFrames()).toContainEqual({ type: "resize_ack", resizeId: 44, cols: 140, rows: 55 });
    expect(events.indexOf("resize:140x55")).toBeLessThan(events.indexOf("ack:44"));
    expect(events.indexOf("ack:44")).toBeLessThan(events.indexOf("pty_ready"));
  });

  test("a resize received while the boundary resize awaits becomes the final authoritative dimensions", async () => {
    const ws = new FakeWs();
    const events: string[] = [];
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    backend.prefillSeq = 1n;
    backend.resizeDelayMs = 20;
    backend.onResizeComplete = (cols, rows) => {
      events.push(`resize:${cols}x${rows}`);
      if (cols === 120 && rows === 40) ws.pushJson({ type: "resize", resizeId: 43, cols: 132, rows: 50 });
    };
    ws.onSend = (data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as { readonly type?: string; readonly resizeId?: number };
      if (frame.type === "resize_ack") events.push(`ack:${frame.resizeId}`);
    };
    backend.onLiveSubscribe = (sinceSeq) => {
      if (sinceSeq === undefined) return;
      backend.onLiveSubscribe = null;
      ws.pushJson({ type: "resize", resizeId: 42, cols: 120, rows: 40 });
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await wait(600);

    expect(backend.resizeCalls.filter((call) => call.cols === 120 && call.rows === 40)).toHaveLength(1);
    expect(backend.resizeCalls.filter((call) => call.cols === 132 && call.rows === 50)).toHaveLength(1);
    expect(ws.jsonFrames()).not.toContainEqual({ type: "resize_ack", resizeId: 42, cols: 120, rows: 40 });
    expect(ws.jsonFrames()).toContainEqual({ type: "resize_ack", resizeId: 43, cols: 132, rows: 50 });
    expect(events.indexOf("resize:132x50")).toBeLessThan(events.indexOf("ack:43"));
  });

  test("resize acknowledgement is emitted only after the broker applies dimensions", async () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    await wait(20);
    backend.resizeCalls.length = 0;

    ws.pushJson({ type: "resize", resizeId: 42, cols: 120, rows: 40 });
    expect(ws.hasJsonType("resize_ack")).toBe(false);
    await wait(150);

    expect(backend.resizeCalls).toEqual([{ name: SESSION, cols: 120, rows: 40 }]);
    expect(ws.jsonFrames()).toContainEqual({ type: "resize_ack", resizeId: 42, cols: 120, rows: 40 });
  });

  test("resize after attach calls broker.resize (debounced ~80ms)", async () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    await wait(20);
    backend.resizeCalls.length = 0;

    ws.pushJson({ type: "resize", cols: 132, rows: 50 });
    expect(backend.resizeCalls.length).toBe(0); // debounced
    await wait(150);
    expect(backend.resizeCalls).toEqual([{ name: SESSION, cols: 132, rows: 50 }]);
  });

  test("post-attach resize rejection closes without acknowledgement or a second readiness frame", async () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    await wait(20);
    ws.frames.length = 0;

    backend.resizeError = new Error("broker unavailable");
    ws.pushJson({ type: "resize", resizeId: 42, cols: 132, rows: 50 });
    await wait(150);

    expect(ws.closeCode).toBe(1011);
    expect(ws.closeReason).toBe("resize failed");
    expect(ws.hasJsonType("resize_ack")).toBe(false);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("legacy viewer ignores stale bufferedAmount and has no output ack window", async () => {
    const ws = await attachWithClock();
    ws.bufferedAmount = 1024 * 1024;
    const stream = Buffer.alloc(2 * 1024 * 1024, 0x41);
    backend.emitData(SESSION, stream);
    expect(Buffer.concat(ws.binaryFrames())).toEqual(stream);
    expect(ws.closeCode).toBeNull();
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(true);
  });

  test("viewport attach applies initial resize without full desktop settle wait", async () => {
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "viewport" });
    // Viewport now pays its 60ms dimension settle plus at least 50ms of
    // redraw quiescence. Keep margin for event-loop scheduling while staying
    // below the full desktop attach budget.
    await wait(220);

    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 80, rows: 24 },
    ]);
    expect(ws.hasJsonType("pty_ready")).toBe(true);
  });

  async function flushMicrotasks(): Promise<void> {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  }

  async function advanceClock(ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed++) {
      jest.advanceTimersByTime(1);
      await flushMicrotasks();
    }
  }

  test("viewport attach honors layout_stable sent right after attach, before the 60ms dimension wait", async () => {
    jest.useFakeTimers({ now: 1000 });
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "viewport" });
    expect(ws.hasJsonType("attach_ack")).toBe(true);
    ws.pushJson({ type: "layout_stable", cols: 80, rows: 24, reason: "same-geometry" });
    // One settle poll (16ms) is enough; the dimension wait alone is 60ms.
    await advanceClock(16);

    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 80, rows: 24 },
    ]);
  });

  test("viewport attach without layout_stable waits out the full 60ms dimension settle", async () => {
    jest.useFakeTimers({ now: 1000 });
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "viewport" });
    await advanceClock(59);
    expect(backend.resizeCalls).toEqual([]);

    await advanceClock(17);
    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 80, rows: 24 },
    ]);
  });

  test("viewport attach requests bounded grid scrollback after the resize redraw", async () => {
    backend.resizeOutput = new Uint8Array(2 * 1024);
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "viewport" });
    await wait(95);

    expect(backend.prefillCalls).toEqual([]);
    expect(ws.hasJsonType("pty_ready")).toBe(false);

    await wait(100);
    expect(backend.prefillCalls).toEqual([
      { name: SESSION, cols: 80, scrollbackLines: BOUNDED_GRID_SCROLLBACK_ROWS },
    ]);
    expect(ws.hasJsonType("pty_ready")).toBe(true);
  });

  test("viewport attach sends the desktop prefill budget with its 200-line cap", async () => {
    backend.prefill.set(SESSION, Buffer.from("viewport bytes"));
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "viewport" });
    await wait(260);

    expect(backend.prefillCalls).toEqual([
      { name: SESSION, cols: 80, scrollbackLines: BOUNDED_GRID_SCROLLBACK_ROWS },
    ]);
    expect(backend.attachMaxBytes).toEqual([256 * 1024]);
    expect(Buffer.concat(ws.binaryFrames()).toString()).toBe("viewport bytes");
  });

  test("full attach delegates the byte budget and forwards the backend prefill verbatim", async () => {
    // A broker-rendered prefill is only over budget when the visible screen
    // alone is; the relay must not re-slice it (that would cut the screen).
    const prefill = Buffer.alloc(300 * 1024, "x");
    prefill.write("\x1b[2J\x1b[3J\x1b[H\x1b[0m");
    backend.prefill.set(SESSION, prefill);
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "full" });
    await wait(600);

    expect(backend.attachMaxBytes).toEqual([256 * 1024]);
    expect(ws.hasJsonType("prefill_done")).toBe(true);
    expect(Buffer.compare(Buffer.concat(ws.binaryFrames()), prefill)).toBe(0);
  });

  test("full attach overlaps resize apply with initial settle wait", async () => {
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "full" });
    await wait(80);

    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 80, rows: 24 },
    ]);
    expect(backend.prefillCalls).toEqual([]);

    await wait(180);
    expect(backend.prefillCalls).toEqual([
      { name: SESSION, cols: 80, scrollbackLines: undefined },
    ]);
    expect(ws.hasJsonType("pty_ready")).toBe(true);
  });

  test("full attach accepts matching layout_stable to end resize settle early", async () => {
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "full" });
    ws.pushJson({ type: "layout_stable", cols: 80, rows: 24 });
    await wait(75);

    expect(backend.prefillCalls).toEqual([
      { name: SESSION, cols: 80, scrollbackLines: undefined },
    ]);
    expect(ws.hasJsonType("pty_ready")).toBe(true);
  });

  test("full attach accepts layout_stable after resize and snapshots resized dims early", async () => {
    backend.prefill.set(SESSION, Buffer.from("snapshot bytes\n"));
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 159, rows: 47, prefillMode: "full" });
    ws.pushJson({ type: "resize", cols: 126, rows: 47 });
    ws.pushJson({ type: "layout_stable", cols: 126, rows: 47 });
    await wait(75);

    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 159, rows: 47 },
      { name: SESSION, cols: 126, rows: 47 },
    ]);
    expect(backend.prefillCalls).toEqual([
      { name: SESSION, cols: 126, scrollbackLines: undefined },
    ]);
    expect(ws.hasJsonType("pty_ready")).toBe(true);
  });

  test("resize during attach uses settled dims for the single backend resize", async () => {
    backend.resizeDelayMs = 30;
    const ws = new FakeWs();
    attachWs(ws);

    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "viewport" });
    ws.pushJson({ type: "resize", cols: 132, rows: 50 });
    // PRE_SNAPSHOT_RESIZE_INITIAL_WAIT_MS=200ms settle window absorbs the
    // 132x50 message before any backend.resize fires; the quiescence loop
    // then issues ONE resize at the settled dims. This intentionally avoids
    // the old behavior of resizing twice (which caused two SIGWINCH redraws
    // and the post-attach scrolldown burst).
    await wait(400);

    expect(backend.resizeCalls).toEqual([
      { name: SESSION, cols: 132, rows: 50 },
    ]);
    expect(backend.prefillCalls).toEqual([
      { name: SESSION, cols: 132, scrollbackLines: BOUNDED_GRID_SCROLLBACK_ROWS },
    ]);
    expect(backend.dataListeners.get(SESSION)?.size).toBe(1);
  });

  test("session-ended teardown: WS closes with 4001 when broker reports session not alive", async () => {
    backend.alive.delete(SESSION);
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await wait(20);

    expect(ws.closeCode).toBe(4001);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("take-control: pending viewer displaces active viewer; new entry re-attaches via broker", async () => {
    const wsA = new FakeWs();
    attachWs(wsA);
    wsA.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    // prefillMode:"none" skips the quiescence settle, but PRE_SNAPSHOT_RESIZE_*
    // wait still runs before the (skipped) snapshot. 250ms covers it.
    await wait(250);
    expect(backend.dataListeners.get(SESSION)?.size).toBe(1);

    const wsB = new FakeWs();
    attachWs(wsB);
    expect(wsB.hasJsonType("viewer_conflict")).toBe(true);

    wsB.pushJson({ type: "attach", cols: 100, rows: 30 });
    expect(wsB.hasJsonType("attach_ack")).toBe(true);

    backend.resizeCalls.length = 0;
    wsB.pushJson({ type: "take_control" });
    // performImmediateTakeover spawns a fresh attach which goes through the
    // full settle + quiescence flow before subscribing. 350ms covers the
    // 200ms initial wait + 80ms quiesce floor + broker IO + margin.
    await wait(350);

    expect(wsA.closeCode).toBe(4002); // displaced
    expect(wsB.hasJsonType("control_granted")).toBe(true);

    // Old broker subscription was released and a fresh one was registered for
    // the new viewer entry.
    const subs = backend.dataListeners.get(SESSION);
    expect(subs?.size).toBe(1);

    // New entry resized using the dims captured from the pending attach.
    expect(backend.resizeCalls).toEqual([{ name: SESSION, cols: 100, rows: 30 }]);
  });

  test("death while a finalizer resize is pending suppresses the next resize and both acknowledgements", async () => {
    const ws = new FakeWs();
    const begin = backend.beginSessionAttach.bind(backend);
    backend.beginSessionAttach = async (...args) => {
      const lease = await begin(...args);
      backend.resizePaused = true;
      ws.pushJson({ type: "resize", resizeId: 41, cols: 111, rows: 33 });
      return lease;
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await waitFor(() => backend.resizeResolvers.length === 1);
    ws.pushJson({ type: "resize", resizeId: 42, cols: 122, rows: 44 });
    backend.emitLifecycle(SESSION, { kind: "exited" });
    backend.releaseNextResize();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(backend.resizeCalls.some(call => call.cols === 122)).toBe(false);
    expect(ws.hasJsonType("resize_ack")).toBe(false);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
    expect(ws.closeCode).toBeNull();
  });

  test.each(["capture", "active"] as const)("leased death has a fixed incomplete-output deadline during %s", async phase => {
    const ws = new FakeWs();
    const held = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<void>();
    const begin = backend.beginSessionAttach.bind(backend);
    backend.beginSessionAttach = async (...args) => {
      const lease = await begin(...args);
      captured.resolve();
      if (phase === "capture") await held.promise;
      return lease;
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await captured.promise;
    if (phase === "active") await waitFor(() => ws.hasJsonType("pty_ready"));
    jest.useFakeTimers();
    backend.emitLifecycle(SESSION, { kind: "exited" });
    jest.advanceTimersByTime(4999);
    ws.emit("pong");
    backend.emitLifecycle(SESSION, { kind: "exited" });
    if (phase === "active") {
      backend.emitData(SESSION, Buffer.from("late"), 11n);
      expect(Buffer.concat(ws.binaryFrames()).toString()).toEndWith("late");
    }
    expect(ws.closeCode).toBeNull();
    jest.advanceTimersByTime(1);
    held.resolve();
    expect(ws.closeCode).toBe(1011);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
    expect(backend.lifecycleListeners.get(SESSION)?.size ?? 0).toBe(0);
    expect(backend.dataListeners.get(SESSION)?.size ?? 0).toBe(0);
  });

  test("broker outage after observed death closes both viewers before a pending capture returns", async () => {
    const begin = backend.beginSessionAttach.bind(backend);
    const capture = Promise.withResolvers<void>();
    const resolved = Promise.withResolvers<void>();
    backend.beginSessionAttach = async (...args) => {
      const lease = await begin(...args);
      resolved.resolve();
      await capture.promise;
      return lease;
    };
    const ws = new FakeWs(), pending = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await resolved.promise;
    attachWs(pending);
    backend.emitLifecycle(SESSION, { kind: "exited" });
    backend.emitLifecycle(SESSION, { kind: "broker_unavailable" });
    capture.resolve();
    expect([ws.closeCode, pending.closeCode]).toEqual([4004, 4004]);
    await waitFor(() => backend.attachLeaseCancelCount === 1);
    expect(backend.attachLeaseActivateCount).toBe(0);
    expect(backend.lifecycleListeners.get(SESSION)?.size ?? 0).toBe(0);
  });

  test("unwatermarked death during prefill stops control, not the final output source", async () => {
    const ws = new FakeWs();
    backend.getSessionPrefill = () => {
      backend.emitLifecycle(SESSION, { kind: "exited", exitCode: 0 });
      ws.pushBinary(Buffer.from("not input for a dead PTY"));
      ws.pushJson({ type: "resize", cols: 101, rows: 40, resizeId: 42 });
      return { data: Buffer.from("before"), seq: 8n };
    };
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await waitFor(() => backend.attachLeaseActivateCount === 1);
    backend.emitData(SESSION, Buffer.from(" final"));
    expect(Buffer.concat(ws.binaryFrames()).toString()).toBe("before final");
    expect(ws.closeCode).toBeNull();
    expect(ws.hasJsonType("pty_ready")).toBe(false);
    expect(backend.writeCalls).toHaveLength(0);
    expect(backend.resizeCalls.some(call => call.cols === 101)).toBe(false);
    ws.close();
  });

  test("unwatermarked death after lease activation still accepts output while readiness is pending", async () => {
    backend.deferSubscriptionReadyAt = 2; // settle observer first, then the lease
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await waitFor(() => backend.subscriptionReadyResolvers.length === 1);
    backend.emitLifecycle(SESSION, { kind: "exited" });
    backend.emitData(SESSION, Buffer.from("final"), 9n);
    backend.subscriptionReadyResolvers[0]!();
    await wait(20);
    expect(Buffer.concat(ws.binaryFrames()).toString()).toEndWith("final");
    expect(ws.closeCode).toBeNull();
    expect(ws.hasJsonType("pty_ready")).toBe(false);
    ws.close();
  });

  test("legacy attach does not discard owed replay on an exit observed during prefill", async () => {
    const begin = backend.beginSessionAttach.bind(backend);
    backend.beginSessionAttach = async (...args) => ({ ...await begin(...args), kind: "legacy" });
    const bytes = Buffer.from("snapshot at 8");
    backend.getSessionPrefill = () => {
      backend.emitLifecycle(SESSION, { kind: "exited", exitCode: 0, finalSeq: 9n });
      return { data: bytes, seq: 8n };
    };
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await waitFor(() => backend.attachLeaseActivateCount === 1);
    // The legacy subscribe can receive its replay after the RPC response.
    expect(ws.closeCode).toBeNull();
    expect(ws.hasJsonType("pty_ready")).toBe(false);
    backend.emitData(SESSION, Buffer.from(" + final output at 9"), 9n);
    expect(Buffer.concat(ws.binaryFrames()).toString()).toBe("snapshot at 8 + final output at 9");
    expect(ws.closeCode).toBe(4001);
  });

  test("the old stream's replay gap does not invalidate a subsequent complete snapshot", async () => {
    backend.getSessionPrefill = () => {
      backend.emitLifecycle(SESSION, { kind: "replay_truncated" });
      return { data: Buffer.from("fresh"), seq: 8n };
    };
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await waitFor(() => ws.hasJsonType("pty_ready") || ws.closeCode !== null);
    expect(ws.hasJsonType("pty_ready")).toBe(true);
    expect(ws.closeCode).toBeNull();
    ws.close();
  });

  test("exit covered during snapshot capture drains prefill and closes without pty_ready", async () => {
    const bytes = Buffer.from("final snapshot bytes");
    backend.getSessionPrefill = () => {
      // Production can adopt this cut even though it has already published exit.
      backend.emitLifecycle(SESSION, { kind: "exited", exitCode: 0, finalSeq: 8n });
      return { data: bytes, seq: 8n };
    };
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24 });
    await waitFor(() => ws.hasJsonType("pty_ready") || ws.closeCode !== null);
    expect(Buffer.concat(ws.binaryFrames())).toEqual(bytes);
    expect(ws.hasJsonType("prefill_done")).toBe(true);
    expect(ws.hasJsonType("pty_ready")).toBe(false);
    expect(ws.closeCode).toBe(4001);
    expect(backend.lifecycleListeners.get(SESSION)?.size ?? 0).toBe(0);
    expect(backend.dataListeners.get(SESSION)?.size ?? 0).toBe(0);
  });

  test("synthetic broker session_exited closes viewer with 4001 and clears entry", async () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    await wait(20);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(true);
    expect(backend.lifecycleListeners.get(SESSION)?.size).toBe(1);

    backend.emitExit(SESSION, 0);
    expect(backend.lifecycleListeners.get(SESSION)?.size ?? 0).toBe(0);

    expect(ws.closeCode).toBe(4001);
    expect(ws.closeReason).toBe("session unavailable");
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
    expect(backend.dataListeners.get(SESSION)?.size ?? 0).toBe(0);
  });

  test("synthetic exit closes pendingViewer with 4001 too", async () => {
    const wsA = new FakeWs();
    attachWs(wsA);
    wsA.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    await wait(20);

    const wsB = new FakeWs();
    attachWs(wsB);
    expect(wsB.hasJsonType("viewer_conflict")).toBe(true);
    wsB.pushJson({ type: "attach", cols: 100, rows: 30 });

    backend.emitExit(SESSION);

    expect(wsA.closeCode).toBe(4001);
    expect(wsB.closeCode).toBe(4001);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
  });

  test("ws close after attach unsubscribes from broker and removes the session entry", async () => {
    const ws = new FakeWs();
    attachWs(ws);
    ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "none" });
    await wait(20);

    expect(backend.dataListeners.get(SESSION)?.size).toBe(1);
    expect(context.terminals.activePtySessions.has(SESSION)).toBe(true);

    ws.close();
    await wait(20);

    expect(context.terminals.activePtySessions.has(SESSION)).toBe(false);
    expect(backend.dataListeners.get(SESSION)?.size ?? 0).toBe(0);
  });
});
