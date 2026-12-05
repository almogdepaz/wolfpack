/**
 * BrokerClient transport tests.
 *
 * Uses a tiny mock broker that speaks the wire protocol over a real Unix
 * socket. The cargo `socket_integration.rs` suite covers the broker side;
 * these tests cover the TS client's framing, correlation, demux, and
 * reconnect behavior in isolation.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as net from "node:net";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { negotiateBrokerHandshake } from "../../src/broker/handshake";
import { FakeWs } from "../fixtures/broker-viewer-socket";

import {
  BrokerClient,
  type BrokerClientOptions,
  BrokerNotConnectedError,
  BrokerRequestTimeoutError,
} from "../../src/broker/client";
import {
  encodeFrame,
  FrameParser,
  FRAME_KIND_CONTROL_REQUEST,
  FRAME_KIND_CONTROL_RESPONSE,
  FRAME_KIND_EVENT,
  FRAME_KIND_INPUT_BINARY,
  FRAME_KIND_OUTPUT_BINARY,
  MAX_INPUT_BINARY_PAYLOAD,
  type ControlRequest,
  type EventBody,
  type Frame,
  type InputBinaryFrame,
} from "../../src/broker/codec";

const SAMPLE_UUID = "550e8400-e29b-41d4-a716-446655440000";

interface MockServer {
  socketPath: string;
  server: net.Server;
  connections: net.Socket[];
  /** Fires for each control_request the server receives. */
  onRequest?: (req: ControlRequest, sock: net.Socket) => void;
  /** Fires for each input_binary the server receives. */
  onInput?: (frame: InputBinaryFrame, sock: net.Socket) => void;
  close: () => Promise<void>;
  send: (sock: net.Socket, frame: Frame) => void;
  sendRaw: (sock: net.Socket, bytes: Uint8Array) => void;
  broadcast: (frame: Frame) => void;
}

function makeSocketPath(): string {
  return `/tmp/wp-${randomUUID().slice(0, 8)}.sock`;
}

async function startMockServer(socketPath: string): Promise<MockServer> {
  // Clear any stale socket from a previous bound process.
  try { fs.unlinkSync(socketPath); } catch { /* ignore */ }

  const connections: net.Socket[] = [];
  const ctx: MockServer = {
    socketPath,
    connections,
    server: undefined as unknown as net.Server,
    onRequest: undefined,
    onInput: undefined,
    close: async () => {
      for (const c of connections) c.destroy();
      await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
      try { fs.unlinkSync(socketPath); } catch { /* ignore */ }
    },
    send: (sock: net.Socket, frame: Frame) => {
      sock.write(encodeFrame(frame));
    },
    sendRaw: (sock: net.Socket, bytes: Uint8Array) => {
      sock.write(bytes);
    },
    broadcast: (frame: Frame) => {
      const bytes = encodeFrame(frame);
      for (const c of connections) c.write(bytes);
    },
  };

  const server = net.createServer((sock) => {
    connections.push(sock);
    const parser = new FrameParser();
    sock.on("data", (chunk: Buffer) => {
      try {
        const detached = new Uint8Array(chunk.length);
        detached.set(chunk);
        parser.push(detached);
        for (const f of parser.drain()) {
          if (f.kind === FRAME_KIND_CONTROL_REQUEST) ctx.onRequest?.(f.value, sock);
          else if (f.kind === FRAME_KIND_INPUT_BINARY) ctx.onInput?.(f.value, sock);
        }
      } catch (e) {
        sock.destroy(e instanceof Error ? e : new Error(String(e)));
      }
    });
    sock.on("error", () => { /* ignore */ });
    sock.on("close", () => {
      const i = connections.indexOf(sock);
      if (i >= 0) connections.splice(i, 1);
    });
  });
  ctx.server = server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return ctx;
}

async function waitFor(pred: () => boolean, timeoutMs = 2000, intervalMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!pred()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

let activeServer: MockServer | null = null;
let activeClient: BrokerClient | null = null;

beforeEach(() => {
  activeServer = null;
  activeClient = null;
});

afterEach(async () => {
  if (activeClient) {
    try { activeClient.close(); } catch { /* ignore */ }
    activeClient = null;
  }
  if (activeServer) {
    try { await activeServer.close(); } catch { /* ignore */ }
    activeServer = null;
  }
});

async function bootClientToServer(opts: Pick<BrokerClientOptions, "verifyConnection" | "onEvent" | "onResubscribeError" | "onReplayTruncated"> = {}, setup?: (server: MockServer) => void): Promise<{
  server: MockServer;
  client: BrokerClient;
}> {
  const socketPath = makeSocketPath();
  const server = await startMockServer(socketPath);
  activeServer = server;
  setup?.(server);
  let connected = false;
  const client = new BrokerClient({
    socketPath,
    reconnectInitialDelayMs: 20,
    reconnectMaxDelayMs: 200,
    requestTimeoutMs: 1000,
    onConnect: () => { connected = true; },
    ...opts,
  });
  activeClient = client;
  client.start();
  await waitFor(() => connected, 2000);
  return { server, client };
}

describe("BrokerSupervisor: connection generation verification", () => {
  for (const lateResult of ["success", "failure"] as const) {
    test(`late ${lateResult} from an old handshake cannot publish or close the new generation`, async () => {
      const server = await startMockServer(makeSocketPath());
      activeServer = server;
      server.onRequest = (req, sock) => server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: req.id, status: "ok" },
      });
      let attempts = 0;
      let connects = 0;
      let release!: () => void;
      let reject!: (error: Error) => void;
      const oldGate = new Promise<void>((resolve, fail) => { release = resolve; reject = fail; });
      const client = new BrokerClient({
        socketPath: server.socketPath, reconnectInitialDelayMs: 10,
        verifyConnection: async (request) => {
          const attempt = ++attempts;
          await request("hello");
          if (attempt === 1) await oldGate;
        },
        onConnect: () => { connects++; },
      });
      activeClient = client;
      client.start();
      await waitFor(() => attempts === 1);
      expect(client.isConnected()).toBe(false);
      server.connections[0]!.destroy();
      await waitFor(() => client.isConnected());
      expect(connects).toBe(1);
      if (lateResult === "success") release();
      else reject(new Error("late old-generation failure"));
      await oldGate.catch(() => undefined);
      // A current RPC settles after the stale handshake continuation.
      expect((await client.request("list_sessions")).status).toBe("ok");
      expect(client.isConnected()).toBe(true);
      expect(connects).toBe(1);
    });
  }

  for (const replacement of ["incompatible", "blackhole", "compatible", "pre_hello"] as const) {
    test(`reconnect verifies ${replacement} replacement before readiness or replay`, async () => {
      const { BrokerSupervisor } = await import("../../src/server/broker-supervisor.ts");
      const server = await startMockServer(makeSocketPath());
      activeServer = server;
      let generation = 1;
      const startupRequests: string[] = [];
      const replacementRequests: string[] = [];
      let releaseHello: (() => void) | undefined;
      server.onRequest = (req, sock) => {
        (generation === 1 ? startupRequests : replacementRequests).push(req.method);
        const respond = () => server.send(sock, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: req.method === "hello" && generation > 1 && replacement === "pre_hello"
            ? { id: req.id, status: "error", error: { code: "unknown_method", message: "old broker" } }
            : { id: req.id, status: "ok", payload: req.method === "hello"
                ? { kind: "hello", protocol_version: generation > 1 && replacement === "incompatible" ? 999 : 2, broker_version: `generation-${generation}` }
                : { kind: req.method, sessions: [] } },
        });
        if (generation > 1 && req.method === "hello") releaseHello = respond;
        else respond();
      };
      const supervisor = new BrokerSupervisor({ start: false });
      (supervisor as any).brokerSocketPath = server.socketPath;
      supervisor.recheckBroker();
      const client: BrokerClient = (supervisor as any).brokerClient;
      activeClient = client;
      expect(await supervisor.verifyBrokerHandshake()).toBe(true);
      expect(supervisor.getBrokerVersion()?.brokerVersion).toBe("generation-1");
      expect(startupRequests).toEqual(["hello"]);
      await client.subscribe(SAMPLE_UUID);
      generation = 2;
      server.connections[0]!.destroy();
      await waitFor(() => replacementRequests.length > 0);
      // Even a compatible broker is not ready while hello is outstanding.
      expect(replacementRequests).toEqual(["hello"]);
      expect(supervisor.isBrokerReady()).toBe(false);
      expect(supervisor.getBrokerVersion()).toBeNull();
      await expect(client.request("list_sessions")).rejects.toBeInstanceOf(BrokerNotConnectedError);
      expect(() => client.writeInput(SAMPLE_UUID, new Uint8Array([1]))).toThrow(BrokerNotConnectedError);
      if (replacement !== "blackhole") releaseHello!();
      if (replacement === "compatible" || replacement === "pre_hello") {
        await waitFor(() => supervisor.isBrokerReady());
        await waitFor(() => replacementRequests.includes("subscribe"));
        expect(supervisor.getBrokerVersion()).toEqual(replacement === "pre_hello" ? null : { protocolVersion: 2, brokerVersion: "generation-2" });
        expect(replacementRequests.slice(0, replacement === "pre_hello" ? 3 : 2)).toEqual(replacement === "pre_hello" ? ["hello", "list_sessions", "subscribe"] : ["hello", "subscribe"]);
      } else {
        await waitFor(() => server.connections.length === 0, 2000);
        expect(supervisor.isBrokerReady()).toBe(false);
        expect(supervisor.getBrokerVersion()).toBeNull();
        expect(replacementRequests).not.toContain("subscribe");
      }
    });
  }
});

describe("BrokerClient: RPC correlation", () => {
  test("request resolves with matching response id", async () => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (req, sock) => {
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "ok",
          payload: { kind: "list_sessions", sessions: [] },
        },
      });
    };
    const resp = await client.request("list_sessions", {});
    expect(resp.status).toBe("ok");
    expect(resp.payload?.kind).toBe("list_sessions");
  });

  test("out-of-order responses still correlate", async () => {
    const { server, client } = await bootClientToServer();
    const seen: number[] = [];
    server.onRequest = (req, sock) => {
      seen.push(req.id);
      // delay first request, fast-track second
      const delay = req.id === seen[0] ? 30 : 0;
      setTimeout(() => {
        server.send(sock, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: {
            id: req.id,
            status: "ok",
            payload: { kind: req.method, echoed_id: req.id },
          },
        });
      }, delay);
    };
    const [a, b] = await Promise.all([
      client.request("first", {}),
      client.request("second", {}),
    ]);
    expect(a.payload?.echoed_id).toBe(seen[0]);
    expect(b.payload?.echoed_id).toBe(seen[1]);
    expect(seen[0]).not.toBe(seen[1]);
  });

  test("error responses are propagated to the caller", async () => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (req, sock) => {
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "error",
          error: { code: "unknown_session", message: "no such id" },
        },
      });
    };
    const resp = await client.request("session_info", { session_id: SAMPLE_UUID });
    expect(resp.status).toBe("error");
    expect(resp.error?.code).toBe("unknown_session");
  });

  test("request rejects with timeout when broker silent", async () => {
    const { client } = await bootClientToServer();
    // Server has no onRequest handler — request will sit and time out.
    let err: unknown;
    try {
      await client.request("list_sessions", {}, { timeoutMs: 50 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BrokerRequestTimeoutError);
  });

  test("request rejects when client is not connected", async () => {
    const client = new BrokerClient({ socketPath: "/nonexistent/never/exists.sock" });
    activeClient = client;
    let err: unknown;
    try {
      await client.request("list_sessions", {});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BrokerNotConnectedError);
  });
});

describe("BrokerClient: output demux", () => {
  test("output_binary frames route only to matching session subscribers", async () => {
    const { server, client } = await bootClientToServer();
    const otherUuid = "11111111-1111-1111-1111-111111111111";
    const targetChunks: Uint8Array[] = [];
    const otherChunks: Uint8Array[] = [];
    client.subscribeOutput(SAMPLE_UUID, (f) => { targetChunks.push(f.data); });
    client.subscribeOutput(otherUuid, (f) => { otherChunks.push(f.data); });

    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 1n, data: new Uint8Array([0xAA]) },
    });
    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: otherUuid, seq: 1n, data: new Uint8Array([0xBB]) },
    });
    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 2n, data: new Uint8Array([0xCC]) },
    });

    await waitFor(() => targetChunks.length === 2 && otherChunks.length === 1);
    expect(targetChunks[0][0]).toBe(0xAA);
    expect(targetChunks[1][0]).toBe(0xCC);
    expect(otherChunks[0][0]).toBe(0xBB);
  });

  test("multiple subscribers per session each receive every frame", async () => {
    const { server, client } = await bootClientToServer();
    const a: bigint[] = [];
    const b: bigint[] = [];
    client.subscribeOutput(SAMPLE_UUID, (f) => a.push(f.seq));
    client.subscribeOutput(SAMPLE_UUID, (f) => b.push(f.seq));
    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 7n, data: new Uint8Array([1]) },
    });
    await waitFor(() => a.length === 1 && b.length === 1);
    expect(a[0]).toBe(7n);
    expect(b[0]).toBe(7n);
  });

  test("unsubscribe removes only that callback", async () => {
    const { server, client } = await bootClientToServer();
    const a: number[] = [];
    const b: number[] = [];
    const unsubA = client.subscribeOutput(SAMPLE_UUID, () => a.push(1));
    client.subscribeOutput(SAMPLE_UUID, () => b.push(1));
    expect(client.outputSubscriptionCount()).toBe(1);
    unsubA();
    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 1n, data: new Uint8Array([1]) },
    });
    await waitFor(() => b.length === 1);
    expect(a.length).toBe(0);
    expect(b.length).toBe(1);
  });

  test("subscriber throwing does not break demux for other subscribers", async () => {
    const { server, client } = await bootClientToServer();
    const observed: bigint[] = [];
    client.subscribeOutput(SAMPLE_UUID, () => { throw new Error("boom"); });
    client.subscribeOutput(SAMPLE_UUID, (f) => observed.push(f.seq));
    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 9n, data: new Uint8Array([1]) },
    });
    await waitFor(() => observed.length === 1);
    expect(observed[0]).toBe(9n);
  });
});

describe("BrokerClient: events", () => {
  test("event frames hit the global handler", async () => {
    const events: EventBody[] = [];
    const { server } = await bootClientToServer({ onEvent: (e) => events.push(e) });
    server.broadcast({
      kind: FRAME_KIND_EVENT,
      value: { event: "session_resized", session_id: SAMPLE_UUID, cols: 100, rows: 40 },
    });
    server.broadcast({
      kind: FRAME_KIND_EVENT,
      value: { event: "snapshot_invalidated", session_id: SAMPLE_UUID },
    });
    await waitFor(() => events.length === 2);
    expect(events[0].event).toBe("session_resized");
    expect(events[1].event).toBe("snapshot_invalidated");
  });
});

describe("BrokerClient: input_binary", () => {
  test("writeInput emits a properly-framed input_binary on the wire", async () => {
    const { server, client } = await bootClientToServer();
    const received: InputBinaryFrame[] = [];
    server.onInput = (frame) => received.push(frame);
    client.writeInput(SAMPLE_UUID, new Uint8Array([0x03])); // ^C
    client.writeInput(SAMPLE_UUID, new Uint8Array([0x71, 0x0d])); // q\r
    await waitFor(() => received.length === 2);
    expect(received[0].sessionId).toBe(SAMPLE_UUID);
    expect(received[0].data[0]).toBe(0x03);
    expect(received[1].data[0]).toBe(0x71);
    expect(received[1].data[1]).toBe(0x0d);
  });

  test("writeInput splits input larger than the daemon's input ceiling into ordered frames", async () => {
    const { server, client } = await bootClientToServer();
    const received: InputBinaryFrame[] = [];
    server.onInput = (frame) => received.push(frame);
    const data = new Uint8Array(MAX_INPUT_BINARY_PAYLOAD * 2 + 7).map((_, index) => index % 251);
    client.writeInput(SAMPLE_UUID, data);
    await waitFor(() => received.reduce((total, frame) => total + frame.data.length, 0) === data.length);
    expect(received.length).toBe(3);
    for (const frame of received) expect(16 + frame.data.length).toBeLessThanOrEqual(MAX_INPUT_BINARY_PAYLOAD);
    const joined = new Uint8Array(data.length);
    let offset = 0;
    for (const frame of received) { joined.set(frame.data, offset); offset += frame.data.length; }
    expect(joined).toEqual(data);
  });

  test("request rejects an oversize control request without sending it", async () => {
    const { server, client } = await bootClientToServer();
    let requests = 0;
    server.onRequest = () => { requests += 1; };
    await expect(client.request("noop", { blob: "x".repeat(1024 * 1024) })).rejects.toMatchObject({ code: "frame_too_large" });
    expect(requests).toBe(0);
    expect(client.isConnected()).toBe(true);
  });

  test("writeInput rejects additional input while the broker socket is backpressured", async () => {
    const { server, client } = await bootClientToServer();
    await waitFor(() => server.connections.length === 1);
    server.connections[0].pause();

    let failure: unknown;
    for (let i = 0; i < 1024 && failure === undefined; i++) {
      try {
        client.writeInput(SAMPLE_UUID, new Uint8Array(16 * 1024));
      } catch (error) {
        failure = error;
      }
    }

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("broker input backpressure");

    server.connections[0].resume();
    await waitFor(() => {
      try {
        client.writeInput(SAMPLE_UUID, new Uint8Array([0x03]));
        return true;
      } catch {
        return false;
      }
    });
  });

  test("writeInput throws BrokerNotConnectedError when offline", () => {
    const client = new BrokerClient({ socketPath: "/nonexistent/never/exists.sock" });
    activeClient = client;
    expect(() => client.writeInput(SAMPLE_UUID, new Uint8Array([0x03]))).toThrow(
      BrokerNotConnectedError,
    );
  });
});

describe("BrokerClient: reconnect", () => {
  test("reconnects after server restart and re-fires onConnect", async () => {
    const socketPath = makeSocketPath();
    const server1 = await startMockServer(socketPath);
    activeServer = server1;
    let connectCount = 0;
    let disconnects = 0;
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      requestTimeoutMs: 500,
      onConnect: () => { connectCount++; },
      onDisconnect: () => { disconnects++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connectCount === 1);

    // Drop the server. Client should disconnect, then keep retrying.
    await server1.close();
    activeServer = null;
    await waitFor(() => disconnects === 1);
    expect(client.isConnected()).toBe(false);

    // Bring server back on the same path. Client should reconnect.
    const server2 = await startMockServer(socketPath);
    activeServer = server2;
    await waitFor(() => connectCount === 2, 3000);
    expect(client.isConnected()).toBe(true);

    // RPC works again on the new connection.
    server2.onRequest = (req, sock) => {
      server2.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method } },
      });
    };
    const resp = await client.request("ping", {});
    expect(resp.status).toBe("ok");
  });

  test("in-flight RPCs reject with transport error on disconnect", async () => {
    const { server, client } = await bootClientToServer();
    // Server never replies to the request — it'll be in-flight when we kill it.
    server.onRequest = () => { /* intentionally silent */ };
    const pending = client.request("list_sessions", {}, { timeoutMs: 5000 });
    // Give the request a moment to actually be queued.
    await new Promise((r) => setTimeout(r, 30));
    await server.close();
    activeServer = null;
    let err: unknown;
    try { await pending; } catch (e) { err = e; }
    expect(err).toBeInstanceOf(BrokerNotConnectedError);
  });

  test("output subscribers persist across reconnects", async () => {
    const socketPath = makeSocketPath();
    const server1 = await startMockServer(socketPath);
    activeServer = server1;
    let connects = 0;
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      onConnect: () => { connects++; },
    });
    activeClient = client;
    const seen: bigint[] = [];
    client.subscribeOutput(SAMPLE_UUID, (f) => seen.push(f.seq));
    client.start();
    await waitFor(() => connects === 1);

    await server1.close();
    activeServer = null;
    const server2 = await startMockServer(socketPath);
    activeServer = server2;
    await waitFor(() => connects === 2, 3000);

    server2.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 100n, data: new Uint8Array([1]) },
    });
    await waitFor(() => seen.length === 1);
    expect(seen[0]).toBe(100n);
  });
});

describe("BrokerClient: subscribe/unsubscribe RPC", () => {
  test("subscribe issues a subscribe RPC and tracks the active set", async () => {
    const { server, client } = await bootClientToServer();
    const subscribed: string[] = [];
    server.onRequest = (req, sock) => {
      if (req.method === "subscribe") {
        subscribed.push((req.params as { session_id: string }).session_id);
      }
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true, current_seq: 0 } },
      });
    };
    const resp = await client.subscribe(SAMPLE_UUID);
    expect(resp.status).toBe("ok");
    expect(subscribed).toEqual([SAMPLE_UUID]);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(client.activeSubscriptionCount()).toBe(1);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(0n);
  });

  test("re-attach during an in-flight subscription preserves the active broker stream", async () => {
    const { server, client } = await bootClientToServer();
    const requests: Array<{ readonly request: ControlRequest; readonly socket: net.Socket }> = [];
    server.onRequest = (request, socket) => {
      requests.push({ request, socket });
      if (request.method === "unsubscribe") {
        server.send(socket, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: { id: request.id, status: "ok", payload: { kind: "unsubscribe", ok: true } },
        });
      }
    };

    const initialSubscribe = client.subscribe(SAMPLE_UUID);
    await waitFor(() => requests.length === 1);
    const observerDetach = client.unsubscribe(SAMPLE_UUID);
    const forwardingSubscribe = client.subscribe(SAMPLE_UUID);

    const initial = requests[0];
    server.send(initial.socket, {
      kind: FRAME_KIND_CONTROL_RESPONSE,
      value: { id: initial.request.id, status: "ok", payload: { kind: "subscribe", ok: true, current_seq: 0 } },
    });
    await Promise.all([initialSubscribe, observerDetach, forwardingSubscribe]);

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(requests.map(({ request }) => request.method)).toEqual(["subscribe"]);
  });

  test("subscribe rejects broker error responses without tracking reconnect state", async () => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (req, sock) => {
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "error",
          error: { code: "session_not_alive", message: "session exited" },
        },
      });
    };

    await expect(client.subscribe(SAMPLE_UUID)).rejects.toThrow("session_not_alive");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(client.activeSubscriptionCount()).toBe(0);
  });

  test("subscribe transport failure does not leave reconnect state active", async () => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (_req, sock) => sock.destroy();

    await expect(client.subscribe(SAMPLE_UUID)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(client.activeSubscriptionCount()).toBe(0);
  });

  test("subscribe forwards since_seq when provided", async () => {
    const { server, client } = await bootClientToServer();
    let captured: Record<string, unknown> | null = null;
    server.onRequest = (req, sock) => {
      if (req.method === "subscribe") captured = req.params as Record<string, unknown>;
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };
    await client.subscribe(SAMPLE_UUID, { sinceSeq: 1234n });
    expect(captured).not.toBeNull();
    expect(captured!.session_id).toBe(SAMPLE_UUID);
    expect(captured!.since_seq).toBe(1234);
  });

  test("atomic snapshot subscription buffers live output until the renderer attaches", async () => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (req, sock) => {
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "ok",
          payload: { kind: "snapshot_subscribe", snapshot: { seq: 5 }, current_seq: 5, replay_truncated: false },
        },
      });
      server.send(sock, {
        kind: FRAME_KIND_OUTPUT_BINARY,
        value: { sessionId: SAMPLE_UUID, seq: 6n, data: new Uint8Array([6]) },
      });
    };

    await client.snapshotSubscribe(SAMPLE_UUID);
    const received: bigint[] = [];
    client.subscribeOutput(SAMPLE_UUID, (frame) => received.push(frame.seq));

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(6n);
    expect(received).toEqual([6n]);
  });

  test("stale atomic snapshot lease cannot cancel its replacement", async () => {
    const { server, client } = await bootClientToServer();
    const methods: string[] = [];
    server.onRequest = (req, sock) => {
      methods.push(req.method);
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "ok",
          payload: { kind: req.method, snapshot: { seq: 5 }, current_seq: 5 },
        },
      });
    };

    const stale = await client.snapshotSubscribe(SAMPLE_UUID);
    const replacement = await client.snapshotSubscribe(SAMPLE_UUID);
    await stale.cancel();
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(methods).toEqual(["snapshot_subscribe", "snapshot_subscribe"]);

    await replacement.cancel();
    await replacement.cancel();
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(methods).toEqual(["snapshot_subscribe", "snapshot_subscribe", "unsubscribe"]);
  });

  test("ANSI snapshot subscription sends the budget and seeds the replay floor from the top-level seq", async () => {
    const { server, client } = await bootClientToServer();
    const requests: Array<{ method: string; params: unknown }> = [];
    server.onRequest = (req, sock) => {
      requests.push({ method: req.method, params: req.params });
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "ok",
          payload: { kind: "snapshot_subscribe_ansi", seq: 5, current_seq: 5, replay_truncated: false, ansi_base64: "" },
        },
      });
    };

    const subscription = await client.snapshotSubscribeAnsi(SAMPLE_UUID, { scrollbackLines: 200, targetCols: 90, maxBytes: 4096 });

    expect(requests).toEqual([{
      method: "snapshot_subscribe_ansi",
      params: { session_id: SAMPLE_UUID, scrollback_lines: 200, target_cols: 90, max_bytes: 4096 },
    }]);
    expect(subscription.response.status).toBe("ok");
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(5n);
  });

  test("unknown snapshot_subscribe_ansi leaves no active state for the JSON fallback", async () => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (req, sock) => {
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "error",
          error: { code: "unknown_method", message: "unknown method: snapshot_subscribe_ansi" },
        },
      });
    };

    await expect(client.snapshotSubscribeAnsi(SAMPLE_UUID, { maxBytes: 4096 })).rejects.toThrow("unknown_method");
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
  });

  test("a broker without snapshot_subscribe_ansi is asked once per connection", async () => {
    const socketPath = makeSocketPath();
    const server1 = await startMockServer(socketPath);
    activeServer = server1;
    let connects = 0;
    const client = new BrokerClient({ socketPath, reconnectInitialDelayMs: 20, reconnectMaxDelayMs: 100, onConnect: () => { connects++; } });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);
    const oldBrokerMethods: string[] = [];
    server1.onRequest = (req, sock) => {
      oldBrokerMethods.push(req.method);
      server1.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "error", error: { code: "unknown_method", message: `unknown method: ${req.method}` } },
      });
    };

    await expect(client.snapshotSubscribeAnsi(SAMPLE_UUID, { maxBytes: 4096 })).rejects.toThrow("unknown_method");
    await expect(client.snapshotSubscribeAnsi(SAMPLE_UUID, { maxBytes: 4096 })).rejects.toThrow("unknown_method");
    expect(oldBrokerMethods).toEqual(["snapshot_subscribe_ansi"]);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);

    // A broker upgrade restarts the broker, so the next connection asks again.
    await server1.close();
    const server2 = await startMockServer(socketPath);
    activeServer = server2;
    await waitFor(() => connects === 2, 3000);
    const newBrokerMethods: string[] = [];
    server2.onRequest = (req, sock) => {
      newBrokerMethods.push(req.method);
      server2.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, seq: 3, current_seq: 3, replay_truncated: false, ansi_base64: "" } },
      });
    };
    await client.snapshotSubscribeAnsi(SAMPLE_UUID, { maxBytes: 4096 });
    expect(newBrokerMethods).toEqual(["snapshot_subscribe_ansi"]);
  });

  for (const [method, code] of [
    ["snapshot_subscribe_ansi", "unknown_method"],
    ["snapshot_subscribe_ansi", "prefill_too_large"],
    ["snapshot_subscribe", "internal_error"],
  ] as const) {
    test(`a rejected ${method} (${code}) leaves another viewer's shared stream state intact`, async () => {
      const { server, client } = await bootClientToServer();
      server.onRequest = (req, sock) => {
        if (req.method === "subscribe") {
          server.send(sock, {
            kind: FRAME_KIND_CONTROL_RESPONSE,
            value: { id: req.id, status: "ok", payload: { kind: "subscribe", ok: true, current_seq: 6, replay_truncated: false } },
          });
          server.send(sock, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 7n, data: new Uint8Array([7]) } });
          return;
        }
        // Live output for the shared stream keeps flowing during the failed RPC.
        server.send(sock, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 8n, data: new Uint8Array([8]) } });
        server.send(sock, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: { id: req.id, status: "error", error: { code, message: "rejected" } },
        });
      };
      const received: bigint[] = [];
      client.subscribeOutput(SAMPLE_UUID, frame => received.push(frame.seq));
      await client.subscribe(SAMPLE_UUID);
      await waitFor(() => received.length === 1);

      const attempt = method === "snapshot_subscribe_ansi"
        ? client.snapshotSubscribeAnsi(SAMPLE_UUID, { maxBytes: 4096 })
        : client.snapshotSubscribe(SAMPLE_UUID);
      await expect(attempt).rejects.toThrow(code);

      expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
      expect(client.outputSequence(SAMPLE_UUID)).toBe(8n);
      expect(received).toEqual([7n, 8n]);
    });
  }

  /**
   * Holds `snapshot_subscribe` requests until `count` are in flight, then
   * answers them in issue order with `outcomes` ("ok" or an error code).
   * Every other request is answered ok immediately.
   */
  function answerOverlappingSnapshots(server: MockServer, outcomes: readonly string[], beforeEachAnswer?: (sock: net.Socket) => void): { methods: string[] } {
    const methods: string[] = [];
    const held: Array<{ id: number; sock: net.Socket }> = [];
    server.onRequest = (req, sock) => {
      methods.push(req.method);
      if (req.method !== "snapshot_subscribe") {
        server.send(sock, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true, current_seq: 6, replay_truncated: false } },
        });
        if (req.method === "subscribe") {
          server.send(sock, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 7n, data: new Uint8Array([7]) } });
        }
        return;
      }
      held.push({ id: req.id, sock });
      if (held.length < outcomes.length) return;
      held.forEach(({ id, sock: heldSock }, index) => {
        beforeEachAnswer?.(heldSock);
        const outcome = outcomes[index];
        server.send(heldSock, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: outcome === "ok"
            ? { id, status: "ok", payload: { kind: "snapshot_subscribe", snapshot: { seq: 5 }, current_seq: 5, replay_truncated: false } }
            : { id, status: "error", error: { code: outcome, message: "rejected" } },
        });
      });
    };
    return { methods };
  }

  test("overlapping failed snapshot subscribes leave no active state and deliver session_exited", async () => {
    const events: string[] = [];
    const { server, client } = await bootClientToServer({ onEvent: event => events.push(String(event.event)) });
    answerOverlappingSnapshots(server, ["internal_error", "internal_error"]);

    const results = await Promise.allSettled([client.snapshotSubscribe(SAMPLE_UUID), client.snapshotSubscribe(SAMPLE_UUID)]);
    expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(client.outputSequence(SAMPLE_UUID)).toBeUndefined();
    server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "5", exit_code: 0 } });
    await waitFor(() => events.includes("session_exited"));
  });

  test("overlapping failed snapshot subscribes leave another viewer's shared stream intact", async () => {
    const { server, client } = await bootClientToServer();
    // Shared-stream output keeps advancing between the failed responses.
    let nextSeq = 8n;
    answerOverlappingSnapshots(server, ["invalid_request", "internal_error"], sock => {
      server.send(sock, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: nextSeq, data: new Uint8Array([Number(nextSeq)]) } });
      nextSeq += 1n;
    });
    const received: bigint[] = [];
    client.subscribeOutput(SAMPLE_UUID, frame => received.push(frame.seq));
    await client.subscribe(SAMPLE_UUID);
    await waitFor(() => received.length === 1);

    const results = await Promise.allSettled([client.snapshotSubscribe(SAMPLE_UUID), client.snapshotSubscribe(SAMPLE_UUID)]);
    expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(9n);
    expect(received).toEqual([7n, 8n, 9n]);
  });

  test("an earlier failed snapshot subscribe does not undo a later successful one", async () => {
    const { server, client } = await bootClientToServer();
    const { methods } = answerOverlappingSnapshots(server, ["internal_error", "ok"]);

    const [first, second] = await Promise.allSettled([client.snapshotSubscribe(SAMPLE_UUID), client.snapshotSubscribe(SAMPLE_UUID)]);
    expect(first.status).toBe("rejected");
    if (second.status !== "fulfilled") throw new Error("second snapshot subscribe should succeed");

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(5n);
    await second.value.cancel();
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(methods).toEqual(["snapshot_subscribe", "snapshot_subscribe", "unsubscribe"]);
  });

  test("a later failed snapshot subscribe returns ownership to the earlier successful one", async () => {
    const { server, client } = await bootClientToServer();
    const { methods } = answerOverlappingSnapshots(server, ["ok", "internal_error"]);

    const [first, second] = await Promise.allSettled([client.snapshotSubscribe(SAMPLE_UUID), client.snapshotSubscribe(SAMPLE_UUID)]);
    if (first.status !== "fulfilled") throw new Error("first snapshot subscribe should succeed");
    expect(second.status).toBe("rejected");

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(5n);
    await first.value.cancel();
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(methods).toEqual(["snapshot_subscribe", "snapshot_subscribe", "unsubscribe"]);
  });

  /**
   * Holds `snapshot_subscribe` / `subscribe` requests for the test to answer
   * explicitly (tests answer in issue order, as a real broker does);
   * `unsubscribe` is answered ok immediately and counted.
   */
  function manualAnswers(server: MockServer, subscribeWatermark = 4): {
    held: Array<{ method: string; socket: net.Socket; answer: (outcome: string, fields?: Record<string, unknown>) => void }>;
    unsubscribes: () => number;
  } {
    const held: Array<{ method: string; socket: net.Socket; answer: (outcome: string, fields?: Record<string, unknown>) => void }> = [];
    let unsubscribes = 0;
    server.onRequest = (req, sock) => {
      if (req.method === "hello") {
        server.send(sock, { kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: req.id, status: "ok", payload: { kind: "hello", protocol_version: 2, broker_version: "fixture" } } });
        return;
      }
      if (req.method === "unsubscribe") {
        unsubscribes++;
        server.send(sock, { kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: req.id, status: "ok", payload: { kind: "unsubscribe", ok: true } } });
        return;
      }
      held.push({
        method: req.method, socket: sock,
        answer: (outcome, fields) => {
          const payload = req.method === "subscribe"
            ? { kind: "subscribe", ok: true, current_seq: subscribeWatermark, replay_truncated: false }
            : { kind: req.method, snapshot: { seq: 5 }, current_seq: 5, replay_truncated: false };
          server.send(sock, {
            kind: FRAME_KIND_CONTROL_RESPONSE,
            value: outcome === "ok"
              ? { id: req.id, status: "ok", payload: { ...payload, ...fields } }
              : { id: req.id, status: "error", error: { code: outcome, message: "rejected" } },
          });
        },
      });
    };
    return { held, unsubscribes: () => unsubscribes };
  }

  test("a failed snapshot subscribe does not undo a plain subscribe that took over meanwhile", async () => {
    const { server, client } = await bootClientToServer();
    const { held } = manualAnswers(server);

    const snapshot = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 1);
    const subscribed = client.subscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 2);
    // In issue order: the earlier snapshot fails, then the plain subscribe succeeds.
    held[0]!.answer("internal_error");
    held[1]!.answer("ok");
    await expect(snapshot).rejects.toThrow("internal_error");
    await subscribed;

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
  });

  test("a plain subscribe mid-group is not undone by a later failed joiner", async () => {
    const { server, client } = await bootClientToServer();
    const { held } = manualAnswers(server);
    const received: bigint[] = [];
    client.subscribeOutput(SAMPLE_UUID, frame => received.push(frame.seq));

    const first = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 1);
    const subscribed = client.subscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 2);
    const second = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 3);
    held[0]!.answer("internal_error");
    held[1]!.answer("ok");
    server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 7n, data: new Uint8Array([7]) } });
    held[2]!.answer("internal_error");
    const results = await Promise.allSettled([first, subscribed, second]);
    expect(results.map(result => result.status)).toEqual(["rejected", "fulfilled", "rejected"]);

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(7n);
    expect(received).toEqual([7n]);
  });

  test("cancelling a succeeded snapshot lease while a later one is in flight is honored when that one fails", async () => {
    const { server, client } = await bootClientToServer();
    const { held, unsubscribes } = manualAnswers(server);

    const first = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 1);
    const second = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 2);
    held[0]!.answer("ok");
    const lease = await first;
    await lease.cancel();
    held[1]!.answer("internal_error");
    await expect(second).rejects.toThrow("internal_error");

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    await waitFor(() => unsubscribes() === 1);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(unsubscribes()).toBe(1);
  });

  test("unknown snapshot_subscribe leaves no active state for legacy fallback", async () => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (req, sock) => {
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "error",
          error: { code: "unknown_method", message: "unknown method: snapshot_subscribe" },
        },
      });
    };

    await expect(client.snapshotSubscribe(SAMPLE_UUID)).rejects.toThrow("unknown_method");
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
  });

  test("subscription_dropped in the subscribe response read replays from the accepted cut before exit", async () => {
    const observed: string[] = [];
    const { server, client } = await bootClientToServer({ onEvent: event => observed.push(event.event) });
    client.subscribeOutput(SAMPLE_UUID, frame => observed.push(`output:${frame.seq}`));
    const floors: Array<number | undefined> = [];
    server.onRequest = (req, sock) => {
      const floor = (req.params as { since_seq?: number }).since_seq;
      floors.push(floor);
      const frames: Frame[] = [{ kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: req.id, status: "ok",
        payload: { kind: "subscribe", ok: true, current_seq: floors.length === 1 ? 4 : 7 } } }];
      if (floors.length === 1) {
        frames.push({ kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 3 } });
      } else {
        frames.push({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "7" } });
      }
      server.sendRaw(sock, Buffer.concat(frames.map(frame => encodeFrame(frame))));
    };
    await client.subscribe(SAMPLE_UUID);
    await waitFor(() => floors.length === 2);
    expect(floors).toEqual([undefined, 4]);
    // Fence the recovery response and exit before sending the promised replay.
    server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "snapshot_invalidated", session_id: SAMPLE_UUID } });
    await waitFor(() => observed.includes("snapshot_invalidated"));
    expect(observed).toEqual(["snapshot_invalidated"]);
    for (const seq of [5n, 6n, 7n]) {
      server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq, data: new Uint8Array([1]) } });
    }
    await waitFor(() => observed.includes("session_exited"));
    expect(observed).toEqual(["snapshot_invalidated", "output:5", "output:6", "output:7", "session_exited"]);
  });

  test("subscription_dropped resumes after the last output delivered before the barrier", async () => {
    const { server, client } = await bootClientToServer();
    const sinceSeqs: Array<number | undefined> = [];
    server.onRequest = (req, sock) => {
      if (req.method === "subscribe") {
        sinceSeqs.push((req.params as { since_seq?: number }).since_seq);
      }
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true, current_seq: 42 } },
      });
    };
    await client.subscribe(SAMPLE_UUID);

    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 42n, data: new Uint8Array([1]) },
    });
    server.broadcast({
      kind: FRAME_KIND_EVENT,
      value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 7 },
    });

    await waitFor(() => sinceSeqs.length === 2);
    expect(sinceSeqs).toEqual([undefined, 42]);
  });

  for (const operation of ["live", "snapshot", "rollback"] as const) {
    test(`parked exit settles at the ${operation} subscription boundary`, async () => {
      const events: string[] = [];
      const { client, server } = await bootClientToServer({ onEvent: event => events.push(event.event) });
      const { held } = manualAnswers(server);
      const pending = operation === "live" ? client.subscribe(SAMPLE_UUID) : client.snapshotSubscribe(SAMPLE_UUID);
      await waitFor(() => held.length === 1);
      server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID,
        final_seq: operation === "live" ? "4" : "5", exit_code: 0 } });
      held[0]!.answer(operation === "rollback" ? "internal_error" : "ok");
      if (operation === "rollback") await expect(pending).rejects.toThrow("internal_error");
      else await pending;
      expect(events).toEqual(["session_exited"]);
    });
  }

  for (const sinceSeq of [4n, 5n]) {
    test(`successful replacement replay since ${sinceSeq} settles only the exit it covers`, async () => {
      const seen: string[] = [];
      const { server, client } = await bootClientToServer({ onEvent: event => seen.push(event.event) });
      const { held } = manualAnswers(server, 5);
      const initial = client.subscribe(SAMPLE_UUID, { sinceSeq: 2n });
      await waitFor(() => held.length === 1);
      held[0]!.answer("ok");
      await initial;
      client.subscribeOutput(SAMPLE_UUID, frame => seen.push(String(frame.seq)));
      server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "5" } });
      // This next event fences dispatch of the preceding exit on the same socket.
      server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "snapshot_invalidated", session_id: SAMPLE_UUID } });
      await waitFor(() => seen.includes("snapshot_invalidated"));
      expect(seen).toEqual(["snapshot_invalidated"]);
      const replacement = client.subscribe(SAMPLE_UUID, { sinceSeq });
      await waitFor(() => held.length === 2);
      // A coalesced request does not establish a second replay cut.
      const joined = sinceSeq === 4n ? client.subscribe(SAMPLE_UUID, { sinceSeq: 10n }) : undefined;
      const beforeSuccess = client.outputSequence(SAMPLE_UUID);
      held[1]!.answer("ok");
      await Promise.all([replacement, joined]);
      expect(beforeSuccess).toBe(2n);
      expect(client.outputSequence(SAMPLE_UUID)).toBe(sinceSeq);
      if (sinceSeq === 4n) {
        expect(seen).toEqual(["snapshot_invalidated"]);
        server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 5n, data: new Uint8Array([5]) } });
        await waitFor(() => seen.includes("5"));
        expect(seen).toEqual(["snapshot_invalidated", "5", "session_exited"]);
      } else {
        expect(seen).toEqual(["snapshot_invalidated", "session_exited"]);
      }
    });
  }

  async function backendStreamFixture(hello: Record<string, unknown> | null = { quiescent_unsubscribe: true }, env: string[][] = []) {
    const negotiate = (server: MockServer, req: ControlRequest, sock: net.Socket) => {
      if (req.method !== "hello" && !(req.method === "list_sessions" && hello === null)) return false;
      const payload = req.method === "hello"
        ? { kind: "hello", protocol_version: 2, broker_version: "same-release", ...hello }
        : { kind: "list_sessions", sessions: [] };
      server.send(sock, { kind: FRAME_KIND_CONTROL_RESPONSE, value: req.method === "hello" && hello === null
        ? { id: req.id, status: "error", error: { code: "unknown_method", message: "old peer" } }
        : { id: req.id, status: "ok", payload } });
      return true;
    };
    const { BrokerBackend } = await import("../../src/server/broker-backend");
    let backend: InstanceType<typeof BrokerBackend>;
    const trace: string[] = [];
    const { client, server } = await bootClientToServer({
      onEvent: e => { trace.push(e.event); backend.ingestEvent(e); },
      onResubscribeError: (id, error) => backend.handleResubscribeError(id, error),
      onReplayTruncated: (...args) => backend.handleReplayTruncated(...args),
      verifyConnection: request => negotiateBrokerHandshake(request, "fixture"),
    }, server => { server.onRequest = (r, s) => { negotiate(server, r, s); }; });
    backend = new BrokerBackend(client, () => {});
    server.onRequest = (req, sock) => server.send(sock, { kind: FRAME_KIND_CONTROL_RESPONSE, value: {
      id: req.id, status: "ok", payload: { kind: "list_sessions", sessions: [{ id: SAMPLE_UUID, name: "live", alive: true,
        cwd: "/tmp", command: ["sh"], env }] },
    } });
    await backend.list();
    const answers = manualAnswers(server);
    const manual = server.onRequest!;
    server.onRequest = (r, s) => { if (!negotiate(server, r, s)) manual(r, s); };
    const event = (name: string, fields = {}) => server.broadcast({ kind: FRAME_KIND_EVENT,
      value: { event: name, session_id: SAMPLE_UUID, ...fields } });
    const output = (seq: number) => server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: BigInt(seq), data: Buffer.from(String(seq)) } });
    return { backend, client, server, trace, event, output, ...answers };
  }

  test.each([
    ["pre-hello", null, false], ["missing", {}, false],
    ["unknown", { quiescent_unsubscribe: "yes" }, false],
    ["positive", { quiescent_unsubscribe: true }, true],
  ] as const)("acknowledged reuse requires a positive per-peer capability (%s)", async (_, hello, reusable) => {
    const { backend, held, server } = await backendStreamFixture(hello);
    const opts = { onSubscribeError: () => {} };
    const first = backend.onSessionData("live", () => {}, opts)!;
    await waitFor(() => held.length === 1); held[0]!.answer("ok", { current_seq: 0 }); await first.ready;
    first(); await first.closed;
    const bytes: string[] = [];
    const next = backend.onSessionData("live", d => bytes.push(Buffer.from(d).toString()), opts)!;
    await waitFor(() => held.length === 2); held[1]!.answer("ok", { current_seq: 1 }); await next.ready;
    const primary = held[0]!.socket, source = held[1]!.socket;
    const send = (socket: net.Socket, seq: bigint, data: string) => server.send(socket, { kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq, data: Buffer.from(data) } });
    if (reusable) send(primary, 1n, "x"); // legitimate queued old frame
    else send(primary, 2n, "xy"); // old producer can coalesce across the acknowledged cut
    send(source, 2n, "y");
    await waitFor(() => bytes.length > 0);
    expect(bytes).toEqual(["y"]);
    expect(source === primary).toBe(reusable);
    next(); await next.closed;
  });

  test.each([true, false])("reconnect renegotiates the producer boundary (initial: %s)", async initial => {
    const hello = { quiescent_unsubscribe: initial };
    const { backend, client, server, held } = await backendStreamFixture(hello);
    const opts = { onSubscribeError: () => {} };
    const first = backend.onSessionData("live", () => {}, opts)!;
    await waitFor(() => held.length === 1); held[0]!.answer("ok", { current_seq: 0 }); await first.ready;
    hello.quiescent_unsubscribe = !initial;
    held[0]!.socket.destroy();
    await waitFor(() => held.length === 2);
    const primary = held[1]!.socket;
    expect(primary).not.toBe(held[0]!.socket); expect(client.isConnected()).toBe(true);
    held[1]!.answer("ok", { current_seq: 1 });
    server.send(primary, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 1n, data: Buffer.from("x") } });
    await waitFor(() => client.outputSequence(SAMPLE_UUID) === 1n);
    first(); await first.closed;
    const next = backend.onSessionData("live", () => {}, opts)!;
    await waitFor(() => held.length === 3); held[2]!.answer("ok", { current_seq: 1 }); await next.ready;
    expect(held[2]!.socket === primary).toBe(!initial); next(); await next.closed;
  });

  test("legacy reuse cannot bypass capacity even for a new live cut", async () => {
    const { backend, held, server } = await backendStreamFixture({});
    const opts = { onSubscribeError: () => {} };
    const all = [];
    for (let i = 0; i < 5; ++i) {
      const sub = backend.onSessionData("live", () => {}, { ...opts, sinceSeq: BigInt(i) })!;
      await waitFor(() => held.length === i + 1);
      held[i]!.answer("ok", { current_seq: 8 }); expect(await sub.ready).toBe(true); all.push(sub);
    }
    const primary = all.shift()!;
    primary(); await primary.closed;
    const errors: string[] = [];
    const live = backend.onSessionData("live", () => {}, { onSubscribeError: e => errors.push(String(e)) })!;
    expect(await live.ready).toBe(false);
    expect(errors).toHaveLength(1); expect(errors[0]).toContain("capacity");
    expect(held).toHaveLength(5); expect(server.connections).toHaveLength(5);
    for (const s of all) { s(); await s.closed; }
  });

  test("canonical exit waits for every continuing recipient of the final independent frame", async () => {
    const { backend, server, held, event, trace } = await backendStreamFixture();
    const live = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 7 }); await live.ready;
    const seen: string[] = [];
    const opts = { sinceSeq: 5n, onSubscribeError: () => seen.push("loss") };
    const first = backend.onSessionData("live", d => {
      seen.push("B" + Buffer.from(d).toString()); live();
    }, opts)!;
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 7 }); await first.ready;
    const last = backend.onSessionData("live", d => seen.push("C" + Buffer.from(d).toString()), opts)!;
    await last.ready;
    expect(held).toHaveLength(2);
    expect(held[0]!.socket).not.toBe(held[1]!.socket);
    backend.onSessionLifecycleById(SAMPLE_UUID, e => {
      if (e.kind === "exited") { seen.push("exit"); last(); }
    });
    event("session_exited", { final_seq: "7" }); event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    server.send(held[1]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 7n, data: Buffer.from("67") } });
    await waitFor(() => seen.includes("exit"));
    expect(seen).toEqual(["B67", "C67", "exit"]);
    expect(trace.filter(x => x === "session_exited")).toHaveLength(1);
    first(); await first.closed;
  });

  test("a reentrant live join starts after the frame currently being offered", async () => {
    const { backend, held, output, event, trace } = await backendStreamFixture();
    const seen: string[] = [];
    const opts = { onSubscribeError: () => seen.push("loss") };
    let joined: ReturnType<typeof backend.onSessionData>;
    const first = backend.onSessionData("live", () => {
      joined ??= backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), opts);
    }, opts)!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 5 }); await first.ready;
    output(6); output(7); event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    expect(seen).toEqual(["7"]);
    first(); joined!();
  });

  test.each(["primary", "isolated"])("a %s prompt cannot write across a same-read acceptance and recovery", async mode => {
    const { backend, client, held, server } = await backendStreamFixture();
    const opts = { onSubscribeError: () => {} };
    let older: ReturnType<typeof backend.onSessionData> = null;
    if (mode === "isolated") {
      older = backend.onSessionData("live", () => {}, { ...opts, sinceSeq: 1n });
      await waitFor(() => held.length === 1); held[0]!.answer("ok", { current_seq: 5 }); await older!.ready;
    }
    const baseline = held.length;
    const requests: ControlRequest[] = [];
    const manual = server.onRequest!;
    server.onRequest = (r, s) => {
      requests.push(r);
      if (r.method === "list_sessions") server.send(s, { kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: r.id, status: "ok", payload: {kind:"list_sessions", sessions:[]} } });
      else manual(r,s);
    };
    const inputs: string[] = [];
    server.onInput = f => inputs.push(Buffer.from(f.data).toString());
    const prompt = backend.promptAndWaitForOutput(SAMPLE_UUID, { prompt: "run", noEnter: true, timeoutMs: 1000, outputContains: "OLD" });
    await waitFor(() => held.length === baseline + 1);
    const source = held[baseline]!.socket;
    expect(source === server.connections[0]).toBe(mode === "primary");
    const bytes: string[] = [];
    const keep = backend.onSessionData("live", d => bytes.push(Buffer.from(d).toString()), opts)!;
    const frames: Frame[] = [
      { kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: requests.at(-1)!.id, status: "ok", payload: { kind: "subscribe", current_seq: 5 } } },
      { kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 1 } },
    ];
    server.sendRaw(source, Buffer.concat(frames.map(encodeFrame)));
    await waitFor(() => held.length === baseline + 2);
    expect(held[baseline+1]!.socket).toBe(source);
    expect((requests.at(-1)!.params as {since_seq:number}).since_seq).toBe(5);
    held[baseline+1]!.answer("ok", { current_seq: 262 });
    const old = "x".repeat(254) + "OLD";
    server.send(source, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 262n, data: Buffer.from(old) } });
    const result = await prompt;
    await client.request("list_sessions"); // fence all writes already queued on the primary
    expect(inputs).toEqual([]);
    expect(result.outcome).toBe("replay_gap");
    await waitFor(() => bytes.length > 0); expect(bytes).toEqual([old]);
    expect(await keep.ready).toBe(true); keep(); older?.();
  });

  test("a queued prompt cannot borrow an already caught-up successor attempt", async () => {
    const { backend, client, held, server } = await backendStreamFixture(undefined, [["WOLFPACK_AGENT_KIND", "claude"]]);
    const opts = { onSubscribeError: () => {} };
    const primary = backend.onSessionData("live", () => {}, { ...opts, sinceSeq: 1n })!;
    await waitFor(() => held.length === 1); held[0]!.answer("ok", { current_seq: 5 }); await primary.ready;
    const bytes: string[] = [], inputs: string[] = [];
    server.onInput = f => inputs.push(Buffer.from(f.data).toString());
    const keep = backend.onSessionData("live", d => bytes.push(Buffer.from(d).toString()), opts)!;
    await waitFor(() => held.length === 2); held[1]!.answer("ok", { current_seq: 5 }); await keep.ready;
    const source = held[1]!.socket;
    expect(source).not.toBe(held[0]!.socket);
    const info = { session: { id: SAMPLE_UUID, name: "live", alive: true, program_status: { id: "", state: "idle", updated_at_ms: 1 } } };
    const guarded = backend.sendAndObserveSubmission(SAMPLE_UUID, {
      text: "first", noEnter: true, observeMs: 1000, ensureSubmitted: false, writeGuard: () => true,
    });
    await waitFor(() => held.length === 3); held[2]!.answer("ok", info);
    await waitFor(() => held.length === 4);
    expect(held[3]!.method).toBe("session_info"); // holds the first serialized write on primary
    const prompt = backend.promptAndWaitForOutput(SAMPLE_UUID, { prompt: "run", noEnter: true, timeoutMs: 1000, outputContains: "OLD" });
    server.send(source, { kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 1 } });
    await waitFor(() => held.length === 5); expect(held[4]!.socket).toBe(source);
    held[4]!.answer("ok", { current_seq: 262 });
    const old = "x".repeat(254) + "OLD";
    server.send(source, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 262n, data: Buffer.from(old) } });
    await waitFor(() => bytes.includes(old));
    held[3]!.answer("ok", info); // successor is now live, but not either caller's attempt
    expect((await guarded).reason).toBe("replay_gap");
    expect((await prompt).outcome).toBe("replay_gap");
    const fence = client.request("list_sessions");
    await waitFor(() => held.length === 6); held[5]!.answer("ok"); await fence;
    expect(inputs).toEqual([]); expect(bytes).toEqual([old]);
    keep(); primary();
  });

  test.each(["drop", "reconnect", "isolated"] as const)("a prompt cannot confirm against pre-input replay during %s", async mode => {
    const { backend, held, server } = await backendStreamFixture();
    const opts = { onSubscribeError: () => {} };
    const history: string[] = [];
    const primary = backend.onSessionData("live", d => history.push(Buffer.from(d).toString()), opts)!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 5 }); await primary.ready;
    let source = held[0]!.socket;
    let isolated: ReturnType<typeof backend.onSessionData> = null;
    const send = (socket: net.Socket, seq: bigint, data: string) => server.send(socket, {
      kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq, data: Buffer.from(data) },
    });
    if (mode === "isolated") {
      isolated = backend.onSessionData("live", d => history.push(Buffer.from(d).toString()), { ...opts, sinceSeq: 2n });
      await waitFor(() => held.length === 2);
      held[1]!.answer("ok", { current_seq: 5 }); await isolated!.ready;
      source = held[1]!.socket;
      send(source, 5n, "345"); await waitFor(() => history.length === 1);
      primary(); await primary.closed;
    }
    const count = held.length;
    if (mode === "reconnect") source.destroy();
    else server.send(source, { kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 2 } });
    await waitFor(() => held.length === count + 1);
    const recovery = held[count]!;
    expect(recovery.socket === source).toBe(mode !== "reconnect");
    recovery.answer("ok", { current_seq: 7 });
    send(recovery.socket, 6n, "6");
    await waitFor(() => history.includes("6")); // proves recovery accepted, not caught up
    const inputSockets: net.Socket[] = [];
    server.onInput = (_, s) => inputSockets.push(s);
    const prompt = backend.promptAndWaitForOutput(SAMPLE_UUID, { prompt: "go", noEnter: true, timeoutMs: 250, outputContains: "old" });
    await waitFor(() => held.length === count + 2 || inputSockets.length > 0);
    const acquired = held[count + 1];
    if (acquired) acquired.answer("ok", { current_seq: 7 });
    await waitFor(() => inputSockets.length > 0);
    send(recovery.socket, 7n, "old");
    expect(await prompt).toEqual({ outcome: "timed_out", outputBoundarySeq: "7" });
    expect(acquired!.socket).not.toBe(recovery.socket);
    expect(inputSockets[0]).toBe(server.connections[0]);
    expect(history.at(-1)).toBe("old");
    const joined = backend.onSessionData("live", () => {}, opts)!;
    expect(await joined.ready).toBe(true); // now caught up to this recovery's 7
    expect(held.length).toBe(count + 2);
    joined(); isolated?.(); primary();
  });

  test.each(["live", "snapshot"] as const)("a %s acquisition cannot replace a possibly installed primary producer", async kind => {
    const { backend, client, held, server } = await backendStreamFixture();
    // A raw capture may time out even after the daemon installed it. No
    // unsubscribe preceded the next request. Its old output can exceed the
    // next cut because Rust captures the cut before aborting the old task.
    const uncertain = client.snapshotSubscribe(SAMPLE_UUID, { timeoutMs: 50 });
    await waitFor(() => held.length === 1);
    await expect(uncertain).rejects.toThrow("timed out");
    const primary = held[0]!.socket;
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    const seen: string[] = [];
    const opts = { onSubscribeError: () => seen.push("loss") };
    const bytes = (d: Uint8Array) => seen.push(Buffer.from(d).toString());
    const capture = kind === "snapshot" ? backend.beginSessionAttach("live", 80, { maxBytes: 8192 }) : undefined;
    const live = !capture ? backend.onSessionData("live", bytes, opts) : undefined;
    await waitFor(() => held.length === 2);
    const current = held[1]!.socket;
    held[1]!.answer("ok", { seq: 8, current_seq: 8, ansi_base64: "WA==" });
    const reader = capture ? (await capture).activate(bytes, opts) : live;
    expect(await reader!.ready).toBe(true);
    const send = (s: net.Socket, data: string) => server.send(s, { kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 9n, data: Buffer.from(data) } });
    send(primary, "89"); send(current, "9");
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual(["9"]);
    expect(current).not.toBe(primary);
    reader!(); await reader!.closed;
  });

  test.each(["retired", "current"] as const)("an ambiguous post-accept %s lag notice loses only the reused source", async producer => {
    const { backend, held, server, trace, event, unsubscribes } = await backendStreamFixture();
    const old = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1); held[0]!.answer("ok", { current_seq: 5 }); await old.ready;
    old(); await old.closed;
    const seen: string[] = [];
    const join = (label: string) => backend.onSessionData("live", () => seen.push(label + ":bytes"), {
      onSubscribeError: e => seen.push(label + ":" + (e as Error).message),
    })!;
    const a = join("A");
    await waitFor(() => held.length === 2); held[1]!.answer("ok", { current_seq: 300 }); await a.ready;
    const b = join("B"); await b.ready;
    const bytes: string[] = [];
    const peer = backend.onSessionData("live", d => bytes.push(Buffer.from(d).toString()), { sinceSeq: 299n, onSubscribeError: () => seen.push("peer-loss") })!;
    await waitFor(() => held.length === 3); held[2]!.answer("ok", { current_seq: 300 }); await peer.ready;
    const primary = held[0]!.socket, isolated = held[2]!.socket;
    expect(held[1]!.socket).toBe(primary);
    expect(isolated).not.toBe(primary);
    const send = (s: net.Socket, seq: bigint, data: string) => server.send(s, { kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq, data: Buffer.from(data) } });
    backend.onSessionLifecycleById(SAMPLE_UUID, e => { if (e.kind === "exited") seen.push("exit"); });
    event("session_exited", { final_seq: "558" }); event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    // Both histories expose precisely the same primary prefix. The notice can
    // be from before detach or the current producer after 257 one-byte chunks.
    server.send(primary, { kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 1 } });
    const prefix = "x".repeat(257);
    if (producer === "retired") send(primary, 557n, prefix); // valid current frame queued behind old notice
    await waitFor(() => seen.length > 0 || held.length > 3);
    expect(seen).toEqual(["A:broker subscribe failed [replay_truncated]: output drop generation unavailable",
      "B:broker subscribe failed [replay_truncated]: output drop generation unavailable"]);
    expect(held).toHaveLength(3); // no same-socket replacement
    await waitFor(() => unsubscribes() === 2); // old release, then affected primary only
    const tail = producer === "retired" ? "yz" : prefix + "yz";
    send(isolated, 558n, "0" + prefix + tail);
    await waitFor(() => seen.includes("exit"));
    expect(bytes).toEqual(["0" + prefix + tail]);
    expect(seen).toHaveLength(3);
    expect(trace.filter(e => e === "session_exited")).toHaveLength(1);
    a(); b(); peer(); await peer.closed;
  });

  test.each(["fresh", "old notice", "new binary"] as const)("attributable lag in the acceptance read resumes the exact cut (%s)", async proof => {
    const { backend, server, held } = await backendStreamFixture();
    const primary = server.connections[0]!;
    const requests: ControlRequest[] = [];
    const manual = server.onRequest!;
    server.onRequest = (r, s) => { requests.push(r); manual(r, s); };
    const opts = { onSubscribeError: () => {} };
    if (proof !== "fresh") {
      const old = backend.onSessionData("live", () => {}, opts)!;
      await waitFor(() => held.length === 1);
      held[0]!.answer("ok", { current_seq: 5 }); await old.ready; old(); await old.closed;
    }
    const count = held.length;
    const seen: string[] = [];
    const sub = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), { onSubscribeError: () => seen.push("loss") })!;
    await waitFor(() => held.length === count + 1);
    expect(held[count]!.socket).toBe(primary);
    const drop: Frame = { kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 1 } };
    const binary = (seq: bigint, data: string): Frame => ({ kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq, data: Buffer.from(data) } });
    const response: Frame = { kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: requests.at(-1)!.id, status: "ok", payload: { kind: "subscribe", current_seq: 300 } } };
    const frames = proof === "old notice" ? [drop, response, drop] :
      proof === "new binary" ? [response, binary(299n, "stale"), binary(301n, "a"), drop] : [response, drop];
    server.sendRaw(primary, Buffer.concat(frames.map(encodeFrame)));
    await waitFor(() => held.length === count + 2 || seen.includes("loss"));
    expect(held).toHaveLength(count + 2);
    expect((requests.at(-1)!.params as {since_seq?: number}).since_seq).toBe(proof === "new binary" ? 301 : 300);
    held[count + 1]!.answer("ok", { current_seq: 558 });
    server.send(primary, binary(558n, "replay")); await waitFor(() => seen.includes("replay"));
    expect(seen).toEqual(proof === "new binary" ? ["a", "replay"] : ["replay"]);
    sub(); await sub.closed;
  });

  test("a retired drop before live acceptance cannot install a floorless recovery", async () => {
    const { backend, held, server, trace, event } = await backendStreamFixture();
    const old = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 5 }); await old.ready; old(); await old.closed;
    const seen: string[] = [];
    const next = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), { onSubscribeError: () => seen.push("loss") })!;
    await waitFor(() => held.length === 2);
    const s = held[1]!.socket;
    expect(s).toBe(held[0]!.socket);
    const send = (seq: bigint, data: string) => server.send(s, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq, data: Buffer.from(data) } });
    send(7n, "stale"); event("subscription_dropped", { lagged: 1 }); held[1]!.answer("ok", { current_seq: 8 });
    send(8n, "stale"); send(9n, "9"); event("snapshot_invalidated");
    await next.ready; await waitFor(() => trace.includes("snapshot_invalidated"));
    expect(held).toHaveLength(2);
    expect(seen).toEqual(["9"]);
    let wire = "";
    s.on("data", chunk => { wire += chunk.toString(); });
    event("subscription_dropped", { lagged: 1 }); await waitFor(() => held.length === 3);
    expect(wire).toContain('"since_seq":9');
    held[2]!.answer("ok", { current_seq: 11 });
    send(11n, "ab"); await waitFor(() => seen.includes("ab"));
    expect(seen).toEqual(["9", "ab"]);
    next();
  });

  test.each([undefined, 2 ** 53])("an unknown managed live watermark cannot authorize a floorless resume (%s)", async current_seq => {
    const { backend, held, event, trace, unsubscribes } = await backendStreamFixture();
    const seen: string[] = [];
    const sub = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), { onSubscribeError: () => seen.push("loss") })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq }); expect(await sub.ready).toBe(true);
    event("subscription_dropped", { lagged: 1 }); event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    expect(seen).toEqual(["loss"]);
    expect(held).toHaveLength(1); await waitFor(() => unsubscribes() === 1);
    sub();
  });

  test.each([false, true])("a pending viewer receives the complete suffix across a live join and a coalesced terminal frame (stale drop: %s)", async staleDrop => {
    const { backend, server, held, event, trace } = await backendStreamFixture();
    const manual = server.onRequest!;
    server.onRequest = (r, s) => {
      if (["subscribe", "snapshot_subscribe_ansi", "hello", "unsubscribe"].includes(r.method)) return manual(r, s);
      server.send(s, { kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: r.id, status: "ok", payload: { kind: r.method, ok: true,
        sessions: [{ id: SAMPLE_UUID, name: "live", cwd: "/tmp", alive: true, cols: 80, rows: 24, command: ["sh"], env: [] }] } } });
    };
    const { createServerContext } = await import("../../src/server/context");
    const ctx = createServerContext({ backend, terminalPrefillDelayMs: 200 });
    try {
      const ws = new FakeWs();
      ctx.terminals.handlePtyWs(ws as unknown as WebSocket, "live");
      ws.pushJson({ type: "attach", cols: 80, rows: 24, prefillMode: "full" });
      await waitFor(() => held.length === 1);
      held[0]!.answer("ok", { current_seq: 4 });
      await waitFor(() => held.length === 2);
      if (staleDrop) {
        expect(held[0]!.socket).toBe(held[1]!.socket);
        server.send(held[0]!.socket, { kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 1 } });
      }
      held[1]!.answer("ok", { seq: 5, current_seq: 5, ansi_base64: "WA==" });
      event("snapshot_invalidated");
      await waitFor(() => trace.includes("snapshot_invalidated"));
      const seen: string[] = [];
      const join = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), { onSubscribeError: () => seen.push("loss") })!;
      expect(await join.ready).toBe(true);
      expect(held).toHaveLength(2);
      server.send(held[1]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 8n, data: Buffer.from("678") } });
      event("session_exited", { final_seq: "8" });
      await waitFor(() => ws.closeCode !== null);
      expect(ws.closeCode).toBe(4001);
      expect(seen).toEqual(["678"]);
      expect(Buffer.concat(ws.binaryFrames()).toString()).toBe("X678");
      expect(ws.hasJsonType("pty_ready")).toBe(false);
      join();
    } finally { await ctx.close(); }
  });

  test("a live caller can reclaim the pending primary while an isolated terminal snapshot is captured", async () => {
    const { backend, server, held, event, trace, unsubscribes } = await backendStreamFixture();
    const old = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    old(); // release this consumer, not its as-yet-unanswered RPC
    const lease = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 2);
    const joined = backend.onSessionData("live", data => trace.push(Buffer.from(data).toString()), { onSubscribeError: () => trace.push("join-loss") })!;
    held[0]!.answer("ok", { current_seq: 4 });
    expect(await joined.ready).toBe(true);
    event("session_exited", { final_seq: "5" });
    held[1]!.answer("ok", { seq: 5, ansi_base64: "WA==" });
    const captured = await lease;
    event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    expect(trace).toEqual(["snapshot_invalidated"]);
    expect(held).toHaveLength(2); // no replacement RPC or unsent floor for the join
    expect(held[1]!.socket).not.toBe(held[0]!.socket);
    server.send(held[0]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 5n, data: Buffer.from("5") } });
    await waitFor(() => trace.includes("session_exited"));
    expect(trace).toEqual(["snapshot_invalidated", "5", "session_exited"]);
    expect(unsubscribes()).toBe(0);
    joined(); await joined.closed;
    await captured.cancel();
    expect(unsubscribes()).toBe(1);
  });

  test("output-only transports verify separately, enforce capacity and never publish lifecycle", async () => {
    const events: string[] = [];
    const { server, client } = await bootClientToServer({ onEvent: e => events.push(e.event) });
    const primary = server.connections[0]!;
    const hellos: net.Socket[] = [];
    server.onRequest = (req, sock) => {
      expect(req.method).toBe("hello");
      hellos.push(sock);
      server.send(sock, { kind: FRAME_KIND_CONTROL_RESPONSE, value: { id: req.id, status: "ok",
        payload: { kind: "hello", protocol_version: 2, broker_version: "fixture" } } });
    };
    const losses: Error[] = [];
    const opens = Array.from({ length: 4 }, () => client.openOutputConnection(SAMPLE_UUID, e => losses.push(e)));
    expect(() => client.openOutputConnection(SAMPLE_UUID, () => {})).toThrow("capacity");
    const ports = await Promise.all(opens.map(o => o.ready));
    expect(hellos).toHaveLength(4);
    expect("request" in ports[0]!).toBe(false);
    expect("writeInput" in ports[0]!).toBe(false);
    server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID } });
    await waitFor(() => events.length > 0);
    expect(events).toEqual(["session_exited"]);
    hellos[0]!.destroy();
    await waitFor(() => losses.length === 1);
    expect(client.isConnected()).toBe(true);
    for (const open of opens) open.close();
    await waitFor(() => server.connections.length === 1);
    expect(server.connections[0]).toBe(primary);
  });

  test("a fifth incompatible backend acquisition cannot disturb the five established readers", async () => {
    const { backend, server, held } = await backendStreamFixture();
    const seen = Array.from({ length: 6 }, () => [] as string[]);
    const open = (i: number) => backend.onSessionData("live", d => seen[i]!.push(Buffer.from(d).toString()), {
      sinceSeq: BigInt(i + 1), onSubscribeError: e => seen[i]!.push(e instanceof Error ? e.message : "loss"),
    })!;
    const readers = [];
    for (let i = 0; i < 5; i++) {
      const reader = open(i); readers.push(reader);
      await waitFor(() => held.length === i + 1);
      held[i]!.answer("ok", { current_seq: 9 });
      expect(await reader.ready).toBe(true);
    }
    const refused = open(5), joined = open(5);
    expect(await Promise.all([refused.ready, joined.ready])).toEqual([false, false]);
    expect(seen[5]).toHaveLength(2);
    expect(seen[5]!.every(msg => msg.includes("capacity"))).toBe(true);
    refused(); joined(); await Promise.all([refused.closed, joined.closed]);
    expect(held).toHaveLength(5);
    held.forEach(({ socket }, i) => server.send(socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: {
      sessionId: SAMPLE_UUID, seq: 9n, data: Buffer.from("123456789".slice(i + 1)),
    } }));
    await waitFor(() => seen.slice(0, 5).every(items => items.length === 1));
    expect(seen.slice(0, 5)).toEqual([["23456789"], ["3456789"], ["456789"], ["56789"], ["6789"]]);
    const released = readers.pop()!;
    released(); await released.closed;
    const retry = open(5); // previous refusals did not leak a slot
    await waitFor(() => held.length === 6);
    held[5]!.answer("ok", { current_seq: 9 });
    expect(await retry.ready).toBe(true);
    retry(); await retry.closed;
    for (const r of readers) { r(); await r.closed; }
  });

  test("loss of the primary fails isolated replay and reconnects only the primary reader", async () => {
    const { backend, client, server, held } = await backendStreamFixture();
    const seen: string[] = [];
    const live = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), { onSubscribeError: () => seen.push("live-loss") })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 7 }); await live.ready;
    const replay = backend.onSessionData("live", () => {}, { sinceSeq: 5n, onSubscribeError: () => seen.push("replay-loss") })!;
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 7 }); await replay.ready;
    held[0]!.socket.destroy();
    await waitFor(() => held.length === 3);
    expect(server.connections).toHaveLength(1);
    held[2]!.answer("ok", { current_seq: 8 });
    server.send(held[2]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 8n, data: Buffer.from("8") } });
    await waitFor(() => seen.includes("8"));
    expect(seen).toEqual(["replay-loss", "8"]);
    expect(client.isConnected()).toBe(true);
    live(); await live.closed;
  });

  test.each(["incompatible", "silent"])("an %s output peer fails only its acquisition and frees its socket", async mode => {
    const { server, client } = await bootClientToServer();
    server.onRequest = (req, sock) => {
      if (mode === "incompatible") server.send(sock, { kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: "hello", protocol_version: 99, broker_version: "fixture" } } });
    };
    const losses: Error[] = [];
    const open = client.openOutputConnection(SAMPLE_UUID, e => losses.push(e));
    await expect(open.ready).rejects.toThrow();
    await waitFor(() => server.connections.length === 1);
    expect(losses).toHaveLength(1);
    expect(client.isConnected()).toBe(true);
  });

  test.each([["x", "yz"], ["xy", "z"]])("a coalesced replay %s|%s preserves both readers' exact bytes", async (six, seven) => {
    const { backend, server, held } = await backendStreamFixture();
    const live: string[] = [], replay: string[] = [];
    const a = backend.onSessionData("live", d => live.push(Buffer.from(d).toString()), { onSubscribeError: () => live.push("loss") })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 6 });
    await a.ready;
    const b = backend.onSessionData("live", d => replay.push(Buffer.from(d).toString()), { sinceSeq: 5n, onSubscribeError: () => replay.push("loss") })!;
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 7 });
    await b.ready;
    const send = (socket: net.Socket, data: string) => server.send(socket, { kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 7n, data: Buffer.from(data) } });
    // A replacement aborts the previous forwarder. Independent streams keep
    // their exact boundaries even when the replay comes as one frame.
    if (held[0]!.socket !== held[1]!.socket) send(held[0]!.socket, seven);
    send(held[1]!.socket, six + seven);
    await waitFor(() => live.length > 0 && replay.length > 0);
    expect(live).toEqual([seven]);
    expect(replay).toEqual(["xyz"]);
    b();
    await b.closed;
    await waitFor(() => server.connections.length === 1);
    a();
    await a.closed;
  });

  test("a managed replay and its recovery send the exact u64 floor instead of clamping a coalesced frame", async () => {
    const { backend, server, held, event } = await backendStreamFixture();
    const floor = 9007199254741003n;
    let wire = "";
    server.connections[0]!.on("data", chunk => { wire += chunk.toString(); });
    const seen: string[] = [];
    const sub = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), { sinceSeq: floor, onSubscribeError: () => seen.push("loss") })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: Number(floor + 1n) });
    expect(await sub.ready).toBe(true);
    const exact = () => wire.includes(`"since_seq":${floor}`);
    expect(exact()).toBe(true);
    wire = "";
    event("subscription_dropped", { lagged: 1 });
    await waitFor(() => held.length === 2);
    expect(exact()).toBe(true);
    held[1]!.answer("ok", { current_seq: Number(floor + 1n) });
    server.send(held[1]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: floor + 2n, data: Buffer.from("ab") } });
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual(["ab"]);
    sub(); await sub.closed;
  });

  test("an unrepresentable response watermark is not proof that a replay has reached live", async () => {
    const { backend, held } = await backendStreamFixture();
    const replay = backend.onSessionData("live", () => {}, { sinceSeq: 5n, onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 2 ** 53 });
    expect(await replay.ready).toBe(true);
    const live = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 2);
    expect(held[1]!.socket).not.toBe(held[0]!.socket);
    held[1]!.answer("ok", { current_seq: 2 ** 53 });
    expect(await live.ready).toBe(true);
    live(); replay(); await replay.closed;
  });

  test("a rejected isolated replay reports loss before its parked canonical exit", async () => {
    const { backend, held, event, trace } = await backendStreamFixture();
    const live = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 7 }); await live.ready;
    const seen: string[] = [];
    const replay = backend.onSessionData("live", () => {}, { sinceSeq: 5n, onSubscribeError: () => seen.push("loss") })!;
    await waitFor(() => held.length === 2);
    backend.onSessionLifecycleById(SAMPLE_UUID, e => { if (e.kind === "exited") seen.push("exit"); });
    event("session_exited", { final_seq: "7" }); event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    held[1]!.answer("internal_error");
    expect(await replay.ready).toBe(false);
    await waitFor(() => seen.includes("exit"));
    expect(seen).toEqual(["loss", "exit"]);
    live(); await live.closed;
  });

  test("canonical exit cannot stop an isolated replay before its final coalesced frame", async () => {
    const { backend, server, held, trace } = await backendStreamFixture();
    const live = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 7 });
    await live.ready;
    const seen: string[] = [];
    const replay = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), {
      sinceSeq: 5n, onSubscribeError: () => seen.push("loss"),
    })!;
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 7 });
    await replay.ready;
    const facts: bigint[] = [];
    const off = backend.onSessionLifecycleById(SAMPLE_UUID, e => {
      if (e.kind === "exited" && e.finalSeq !== undefined) facts.push(e.finalSeq);
    }, "observed");
    backend.onSessionLifecycleById(SAMPLE_UUID, e => {
      if (e.kind === "exited") { seen.push("exited"); replay(); }
    });
    server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "7" } });
    server.send(held[0]!.socket, { kind: FRAME_KIND_EVENT, value: { event: "snapshot_invalidated", session_id: SAMPLE_UUID } });
    await waitFor(() => trace.includes("snapshot_invalidated"));
    expect(seen).toEqual([]);
    expect(facts).toEqual([7n]); // leased viewer can ban control immediately
    server.send(held[1]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 7n, data: Buffer.from("67") } });
    await waitFor(() => seen.includes("exited"));
    expect(seen).toEqual(["67", "exited"]);
    expect(trace.filter(e => e === "session_exited")).toHaveLength(1);
    expect(facts).toEqual([7n]);
    off(); live();
  });

  test.each(["live", "replay"] as const)("queued old frames after detach cannot enter a fresh %s acquisition", async kind => {
    const { backend, server, held } = await backendStreamFixture();
    const old = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 6 });
    await old.ready; old(); await old.closed;
    const seen: string[] = [];
    const next = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), {
      sinceSeq: kind === "live" ? undefined : 5n, onSubscribeError: () => seen.push("loss"),
    })!;
    await waitFor(() => held.length === 2);
    const send = (s: net.Socket, seq: bigint, data: string) => server.send(s, { kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq, data: Buffer.from(data) } });
    send(held[0]!.socket, 7n, "old-before");
    held[1]!.answer("ok", { current_seq: 8 });
    send(held[0]!.socket, 8n, "old-after");
    if (kind === "replay") send(held[1]!.socket, 8n, "678");
    send(held[1]!.socket, 9n, "9");
    expect(await next.ready).toBe(true);
    await waitFor(() => seen.includes("9"));
    expect(seen).toEqual(kind === "live" ? ["9"] : ["678", "9"]);
    next(); await next.closed;
  });

  test("a caller at a retained whole-frame boundary shares without consuming the provisional lease", async () => {
    const { backend, server, held, trace, event } = await backendStreamFixture();
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { seq: 5, current_seq: 5, ansi_base64: "WA==" });
    const lease = await capture;
    for (const [seq, data] of [[7n, "67"], [9n, "89"]] as const) {
      server.send(held[0]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq, data: Buffer.from(data) } });
    }
    event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    const seen: string[] = [];
    const join = backend.onSessionData("live", d => seen.push(Buffer.from(d).toString()), { sinceSeq: 7n, onSubscribeError: () => seen.push("loss") })!;
    expect(await join.ready).toBe(true);
    expect(seen).toEqual(["89"]);
    expect(held).toHaveLength(1);
    const old: string[] = [];
    const viewer = lease.activate(d => old.push(Buffer.from(d).toString()), { onSubscribeError: () => old.push("loss") })!;
    expect(old).toEqual(["67", "89"]);
    join(); viewer(); await viewer.closed;
  });

  test("a provisional atomic lease reports its own recovery failure on adoption", async () => {
    const { backend, held, event, output, trace } = await backendStreamFixture();
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { seq: 5, ansi_base64: "WA==" });
    const lease = await capture;
    output(6);
    event("session_exited", { final_seq: "7" });
    event("subscription_dropped", { lagged: 1 });
    await waitFor(() => held.length === 2);
    held[1]!.answer("internal_error");
    await waitFor(() => trace.includes("session_exited"));
    const errors: unknown[] = [];
    const adopted = lease.activate(() => {}, { onSubscribeError: error => errors.push(error) });
    expect(await adopted?.ready).toBe(false);
    expect(errors).toHaveLength(1);
    adopted?.();
  });

  test("overflow before the first subscriber retires the orphaned remote forwarder", async () => {
    const { backend, client, server, held, event, trace, unsubscribes } = await backendStreamFixture();
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { seq: 5, current_seq: 5, ansi_base64: "WA==" });
    const lease = await capture;
    for (const seq of [6n, 7n, 8n]) server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq, data: Buffer.alloc(400_000) } });
    event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    const errors: unknown[] = [];
    const adopted = lease.activate(() => {}, { onSubscribeError: e => errors.push(e) });
    expect(await adopted?.ready).toBe(false);
    expect(errors).toHaveLength(1);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    await waitFor(() => unsubscribes() === 1);
    adopted?.();
    await adopted?.closed;
    expect(unsubscribes()).toBe(1);
  });

  test.each(["activate", "cancel"] as const)("a dead suffix cannot pin the last healthy reader or detach its replacement on late %s", async late => {
    const { backend, client, server, held } = await backendStreamFixture();
    const detaches: net.Socket[] = [];
    const manual = server.onRequest!;
    server.onRequest = (r, s) => { if (r.method === "unsubscribe") detaches.push(s); manual(r, s); };
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 1);
    const socket = held[0]!.socket;
    held[0]!.answer("ok", { seq: 5, current_seq: 5, ansi_base64: "WA==" });
    const lease = await capture;
    const sizes: number[] = [];
    const freshBytes: string[] = [];
    let replacement: ReturnType<typeof backend.onSessionData> = null;
    const live = backend.onSessionData("live", data => {
      sizes.push(data.length);
      if (sizes.length !== 3) return;
      live();
      replacement = backend.onSessionData("live", d => freshBytes.push(Buffer.from(d).toString()), { onSubscribeError: () => freshBytes.push("loss") });
    }, { onSubscribeError: () => sizes.push(-1) })!;
    expect(await live.ready).toBe(true);
    for (let seq = 6n; seq <= 8n; seq++) server.send(socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: {
      sessionId: SAMPLE_UUID, seq, data: Buffer.alloc(400_000),
    } });
    await waitFor(() => sizes.length === 3);
    await live.closed;
    expect(sizes).toEqual([400_000, 400_000, 400_000]);
    expect(detaches).toEqual([socket]);
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 8 }); expect(await replacement!.ready).toBe(true);
    let loss = 0;
    if (late === "activate") {
      const failed = lease.activate(() => { throw new Error("dead suffix delivered"); }, { onSubscribeError: () => loss++ });
      expect(await failed?.ready).toBe(false);
      expect(loss).toBe(1);
    }
    await lease.cancel();
    server.send(held[1]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 9n, data: Buffer.from("9") } });
    await waitFor(() => freshBytes.length > 0);
    expect(freshBytes).toEqual(["9"]);
    expect(detaches).toEqual([socket]);
    replacement!(); await replacement!.closed;
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
  });

  test.each(["released", "pending"] as const)("a %s older snapshot cannot charge its prefix against a later lease", async mode => {
    const { backend, server, held, event, trace } = await backendStreamFixture();
    const liveBytes: number[] = [];
    const live = backend.onSessionData("live", d => liveBytes.push(d.length), { onSubscribeError: () => liveBytes.push(-1) })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 5 });
    await live.ready;
    async function capture(seq: number) {
      const index = held.length;
      const lease = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
      await waitFor(() => held.length > index);
      held[index]!.answer("ok", { seq, current_seq: seq, ansi_base64: "WA==" });
      return lease;
    }
    async function sendBytes(seq: number, bytes: number) {
      const fences = trace.length;
      server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: BigInt(seq), data: Buffer.alloc(bytes) } });
      event("snapshot_invalidated");
      await waitFor(() => trace.length > fences);
    }
    const a = await capture(5);
    await sendBytes(6, 700_000);
    const b = await capture(6);
    if (mode === "released") await a.cancel();
    await sendBytes(7, 400_000);
    const bytes: number[] = [];
    const adopted = b.activate(d => bytes.push(d.length), { onSubscribeError: () => bytes.push(-1) });
    expect(await adopted?.ready).toBe(true);
    expect(bytes).toEqual([400_000]);
    if (mode === "pending") {
      const errors: unknown[] = [];
      const lost = a.activate(() => {}, { onSubscribeError: err => errors.push(err) });
      expect(await lost?.ready).toBe(false);
      expect(errors).toHaveLength(1);
      lost?.();
    }
    expect(liveBytes).toEqual([700_000, 400_000]);
    live();
    adopted?.();
  });

  test.each(["activate", "cancel"] as const)("a live join shares a provisional cut through %s without replacing its stream", async mode => {
    const { backend, held, output, event, trace, unsubscribes } = await backendStreamFixture();
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { seq: 5, current_seq: 5, ansi_base64: "WA==" });
    const lease = await capture;
    output(6);
    event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    const live: string[] = [];
    const joined = backend.onSessionData("live", data => live.push(Buffer.from(data).toString()), { onSubscribeError: () => live.push("loss") })!;
    expect(await joined.ready).toBe(true);
    expect(held).toHaveLength(1);
    if (mode === "cancel") await lease.cancel();
    output(7);
    await waitFor(() => live.length > 0);
    expect(live).toEqual(["7"]);
    joined();
    await joined.closed;
    if (mode === "activate") {
      expect(unsubscribes()).toBe(0);
      const leased: string[] = [];
      const adopted = lease.activate(d => leased.push(Buffer.from(d).toString()), { onSubscribeError: () => leased.push("loss") })!;
      expect(await adopted.ready).toBe(true);
      expect(leased).toEqual(["6", "7"]);
      adopted(); await adopted.closed;
    }
    expect(unsubscribes()).toBe(1);
  });

  test("releasing the last active reader does not detach an outstanding capture", async () => {
    const { backend, held, server } = await backendStreamFixture();
    const old = backend.onSessionData("live", () => {}, { onSubscribeError: () => {} })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 5 });
    await old.ready;
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 4096 });
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { seq: 5, current_seq: 5, ansi_base64: "WA==" });
    const lease = await capture;
    old(); await old.closed;
    const seen: string[] = [];
    const adopted = lease.activate(data => seen.push(Buffer.from(data).toString()), { onSubscribeError: () => seen.push("loss") })!;
    expect(await adopted.ready).toBe(true);
    server.send(held[1]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 6n, data: Buffer.from("tail") } });
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual(["tail"]);
    adopted(); await adopted.closed;
    await waitFor(() => server.connections.length === 1);
  });

  test("a timed-out managed snapshot detaches its possibly installed primary forwarder", async () => {
    const { backend, client, held, unsubscribes } = await backendStreamFixture();
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await expect(capture).rejects.toThrow("timed out");
    expect(held).toHaveLength(1);
    held[0]!.answer("ok", { seq: 8, current_seq: 8, ansi_base64: "WA==" }); // late reply cannot reacquire
    await waitFor(() => unsubscribes() === 1);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
  });

  test("a pending capture cannot suppress an existing reader's genuine lag notice", async () => {
    const { backend, client, held, server } = await backendStreamFixture();
    const seen: string[] = [];
    const raw = client.subscribe(SAMPLE_UUID, { sinceSeq: 2n });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 2 }); await raw;
    const off = client.subscribeOutput(SAMPLE_UUID, f => seen.push(Buffer.from(f.data).toString()));
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 2);
    const primary = held[0]!.socket, child = held[1]!.socket;
    expect(primary).not.toBe(child);
    let requests = "";
    primary.on("data", chunk => { requests += chunk.toString(); });
    const lag: Frame = { kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID, lagged: 1 } };
    server.send(primary, lag); // source has an accepted reader; child does not
    await waitFor(() => held.length === 3);
    expect(held[2]!.socket).toBe(primary);
    expect(requests).toContain('"since_seq":2');
    held[2]!.answer("ok", { current_seq: 260 });
    server.send(primary, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 260n, data: Buffer.alloc(258, 120) } });
    held[1]!.answer("ok", { seq: 260, current_seq: 260, ansi_base64: "WA==" });
    const lease = await capture; await lease.cancel();
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual(["x".repeat(258)]);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    off(); await client.unsubscribe(SAMPLE_UUID);
  });

  test("a managed capture does not replace a low-level replay it does not own", async () => {
    const { backend, client, held } = await backendStreamFixture();
    const plain = client.subscribe(SAMPLE_UUID, { sinceSeq: 2n });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 8 });
    await plain;
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { seq: 8, current_seq: 8, ansi_base64: "WA==" });
    const lease = await capture;
    expect(held[0]!.socket).not.toBe(held[1]!.socket);
    await lease.cancel();
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    await client.unsubscribe(SAMPLE_UUID);
  });

  test("a snapshot never displaces a partially delivered replay even at an equal cursor", async () => {
    const { backend, server, held } = await backendStreamFixture();
    const lag: string[] = [];
    const a = backend.onSessionData("live", data => lag.push(Buffer.from(data).toString()), { sinceSeq: 2n, onSubscribeError: () => lag.push("loss") })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 8 });
    await a.ready;
    const send = (n: number, bytes: string) => server.send(held[0]!.socket, { kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: BigInt(n), data: Buffer.from(bytes) } });
    send(3, "3");
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { seq: 8, current_seq: 8, ansi_base64: "WA==" });
    const lease = await capture;
    if (held[0]!.socket !== held[1]!.socket) send(8, "45678");
    send(9, "9");
    await waitFor(() => lag.includes("9") || lag.includes("loss"));
    expect(lag.join("")).toBe("3456789");
    await lease.cancel();
    a();
  });

  test("a pending snapshot and a current observer both receive its post-cut suffix", async () => {
    const { backend, held, event, output, trace } = await backendStreamFixture();
    const oldData: string[] = [], newData: string[] = [];
    const old = backend.onSessionData("live", data => oldData.push(Buffer.from(data).toString()), { onSubscribeError: () => oldData.push("loss") })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 5 });
    await old.ready;
    const capture = backend.beginSessionAttach("live", 80, { maxBytes: 8192 });
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { seq: 5, ansi_base64: "WA==" });
    const lease = await capture;
    output(6);
    event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    const adopted = lease.activate(data => newData.push(Buffer.from(data).toString()), { onSubscribeError: () => newData.push("loss") });
    expect(await adopted?.ready).toBe(true);
    expect(oldData).toEqual(["6"]);
    expect(newData).toEqual(["6"]);
    old();
    adopted?.();
  });

  test("a retry inside truncated response dispatch must negotiate its own replay", async () => {
    const { backend, held, output } = await backendStreamFixture();
    const seen: string[] = [];
    const retried = Promise.withResolvers<NonNullable<ReturnType<typeof backend.onSessionData>>>();
    const first = backend.onSessionData("live", () => {}, { sinceSeq: 2n, onSubscribeError: () => {
      seen.push("loss");
      retried.resolve(backend.onSessionData("live", data => seen.push(Buffer.from(data).toString()), {
        sinceSeq: 3n, onSubscribeError: () => seen.push("retry loss"),
      })!);
    } })!;
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 8, replay_truncated: true });
    expect(await first.ready).toBe(false);
    const handle = await retried.promise;
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 4 });
    output(4);
    await waitFor(() => seen.length === 2);
    expect(seen).toEqual(["loss", "4"]);
    expect(await handle.ready).toBe(true);
    handle();
  });

  test("truncation of the final logical observer releases its unshared forwarder", async () => {
    const { backend, held, event, server, client, unsubscribes } = await backendStreamFixture();
    const input = Promise.withResolvers<void>();
    server.onInput = () => input.resolve();
    const prompt = backend.promptAndWaitForOutput(SAMPLE_UUID, {
      prompt: "run", noEnter: true, timeoutMs: 3000, outputContains: "done",
    });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 4 });
    await input.promise;
    event("subscription_dropped", { lagged: 3 });
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 7, replay_truncated: true });
    expect((await prompt).outcome).toBe("replay_gap");
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    await waitFor(() => unsubscribes() === 1);
  });

  test("a truncated older floor fails its requester, not a covered prompt or a late live join", async () => {
    const { backend, server, held, output, event, trace } = await backendStreamFixture();
    const input = Promise.withResolvers<void>();
    server.onInput = () => input.resolve();
    const prompt = backend.promptAndWaitForOutput(SAMPLE_UUID, {
      prompt: "run", noEnter: true, timeoutMs: 3000, outputContains: "67",
    });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok", { current_seq: 5 });
    await input.promise;
    output(6);
    event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    const lateSeen: string[] = [];
    const late = backend.onSessionData("live", data => lateSeen.push(Buffer.from(data).toString()), {
      onSubscribeError: () => lateSeen.push("loss"),
    })!;
    expect(await late.ready).toBe(true);
    const losses: unknown[] = [];
    const replay = backend.onSessionData("live", () => {}, { sinceSeq: 2n, onSubscribeError: err => losses.push(err) })!;
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok", { current_seq: 6, replay_truncated: true });
    output(7);
    expect((await prompt).outcome).toBe("matched");
    expect(await replay.ready).toBe(false);
    expect(losses).toHaveLength(1);
    expect(lateSeen).toEqual(["7"]);
    replay();
    late();
  });

  test("an earlier prompt cannot match across recovery failure and a later viewer cut", async () => {
    const { backend, client, server, held, event, output, unsubscribes } = await backendStreamFixture();
    const input = Promise.withResolvers<void>();
    server.onInput = () => input.resolve();
    const prompt = backend.promptAndWaitForOutput(SAMPLE_UUID, {
      prompt: "run", noEnter: true, timeoutMs: 3000, outputContains: "59",
    });
    await waitFor(() => held.length === 1);
    held[0]!.answer("ok");
    await input.promise;
    output(5);
    event("subscription_dropped", { lagged: 3 });
    await waitFor(() => held.length === 2);
    const snapshot = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 3);
    held[1]!.answer("internal_error");
    held[2]!.answer("ok");
    await snapshot;
    output(9);
    expect((await prompt).outcome).toBe("backend_unavailable");
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(unsubscribes()).toBe(0);
  });

  test("failure handoff honors replay reacquired by the backend loss callback", async () => {
    const { backend, held, event, output, trace } = await backendStreamFixture();
    const seen: string[] = [];
    let retry: (() => void) | null = null;
    backend.onSessionLifecycleById(SAMPLE_UUID, e => {
      if (e.kind === "exited") { seen.push("exit"); retry?.(); }
    });
    backend.onSessionData("live", () => {}, { sinceSeq: 2n, onSubscribeError: () => {
      seen.push("loss");
      retry = backend.onSessionData("live", data => seen.push(Buffer.from(data).toString()), {
        sinceSeq: 4n, onSubscribeError: () => seen.push("retry failed"),
      });
    } });
    await waitFor(() => held.length === 1);
    event("session_exited", { final_seq: "5" });
    held[0]!.answer("internal_error");
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok");
    output(5);
    event("snapshot_invalidated");
    await waitFor(() => trace.includes("snapshot_invalidated"));
    expect(seen).toEqual(["loss", "5", "exit"]);
  });

  test("plain failure reports loss before the parked exit, which can start a fresh subscribe", async () => {
    const seen: string[] = [];
    let retry: Promise<unknown> | undefined;
    const { server, client } = await bootClientToServer({ onEvent: event => {
      if (event.event !== "session_exited") return;
      seen.push("exit");
      retry = client.subscribe(SAMPLE_UUID).then(() => "subscribed", () => "rejected");
    } });
    const { held } = manualAnswers(server);
    const first = client.subscribe(SAMPLE_UUID, { sinceSeq: 2n, cancelOnFailure: true }).catch(() => { seen.push("loss"); });
    await waitFor(() => held.length === 1);
    server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "6" } });
    held[0]!.answer("internal_error");
    await first;
    await waitFor(() => retry !== undefined);
    expect(seen).toEqual(["loss", "exit"]);
    await waitFor(() => held.length === 2);
    held[1]!.answer("ok");
    expect(await retry).toBe("subscribed");
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
  });

  for (const prior of ["plain", "drop recovery"] as const) {
    for (const snapshotResult of ["ok", "internal_error"] as const) {
      test(`failed ${prior} cannot release a replacement snapshot's exit barrier (${snapshotResult})`, async () => {
        const seen: string[] = [];
        const { client, server } = await bootClientToServer({ onEvent: event => seen.push(event.event) });
        const { held, unsubscribes } = manualAnswers(server);
        const first = client.subscribe(SAMPLE_UUID, { cancelOnFailure: true });
        await waitFor(() => held.length === 1);
        if (prior === "drop recovery") {
          held[0]!.answer("ok");
          await first;
          server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "subscription_dropped", session_id: SAMPLE_UUID } });
          await waitFor(() => held.length === 2);
        }
        const failed = held.length - 1;
        const snapshot = client.snapshotSubscribe(SAMPLE_UUID);
        await waitFor(() => held.length === failed + 2);
        server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "6" } });
        held[failed]!.answer("internal_error");
        if (prior === "plain") await expect(first).rejects.toThrow("internal_error");
        // Fence failure handling even for fire-and-forget drop recovery.
        server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "snapshot_invalidated", session_id: SAMPLE_UUID } });
        await waitFor(() => seen.includes("snapshot_invalidated"));
        const beforeSnapshot = seen.splice(0);
        held[failed + 1]!.answer(snapshotResult);
        if (snapshotResult === "ok") {
          await snapshot;
          expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
          expect(client.outputSequence(SAMPLE_UUID)).toBe(5n);
          expect(unsubscribes()).toBe(0);
          expect(seen).toEqual([]);
          client.subscribeOutput(SAMPLE_UUID, frame => seen.push(String(frame.seq)));
          server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 6n, data: new Uint8Array([6]) } });
          await waitFor(() => seen.includes("session_exited"));
          expect(seen).toEqual(["6", "session_exited"]);
        } else {
          await expect(snapshot).rejects.toThrow("internal_error");
          expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
          if (!beforeSnapshot.includes("session_exited")) await waitFor(() => seen.includes("session_exited"));
        }
        expect(beforeSnapshot).toEqual(["snapshot_invalidated"]);
      });
    }
  }

  test("joining a pending plain replay revokes an intervening snapshot's cancellation", async () => {
    const gaps: string[] = [];
    const { server, client } = await bootClientToServer({ onReplayTruncated: id => gaps.push(id) });
    const { held, unsubscribes } = manualAnswers(server);
    const replay = client.subscribe(SAMPLE_UUID, { sinceSeq: 2n });
    await waitFor(() => held.length === 1);
    const snapshot = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 2);
    const joined = client.subscribe(SAMPLE_UUID, { sinceSeq: 20n });
    held[0]!.answer("ok");
    await Promise.all([replay, joined]);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(2n); // never the joiner's unsent 20
    expect(gaps).toEqual([]);
    held[1]!.answer("ok");
    await (await snapshot).cancel();
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(unsubscribes()).toBe(0);
    expect(gaps).toEqual([SAMPLE_UUID]);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(5n); // accepted physical snapshot, not delivery to the failed replay
  });

  test("a failed snapshot does not strand the concurrent live subscriber's cut", async () => {
    const events: string[] = [];
    const { server, client } = await bootClientToServer({ onEvent: event => events.push(event.event) });
    const { held } = manualAnswers(server);
    const live = client.subscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 1);
    const joining = client.snapshotSubscribe(SAMPLE_UUID);
    await waitFor(() => held.length === 2);
    held[0]!.answer("ok");
    await live;
    server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "4" } });
    held[1]!.answer("internal_error");
    await expect(joining).rejects.toThrow("internal_error");
    expect(events).toEqual(["session_exited"]);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(4n);
  });

  for (const release of ["unsubscribe", "cancelSubscription"] as const) {
    test(`${release} releases a parked exit without skipping replay while subscribed`, async () => {
      const seen: string[] = [];
      const { server, client } = await bootClientToServer({ onEvent: event => seen.push(event.event) });
      const { held } = manualAnswers(server);
      const pending = client.subscribe(SAMPLE_UUID, { sinceSeq: 2n });
      await waitFor(() => held.length === 1);
      held[0]!.answer("ok"); // current_seq=4, but frames 3 and 4 are owed
      await pending;
      const off = client.subscribeOutput(SAMPLE_UUID, frame => seen.push(String(frame.seq)));
      server.broadcast({ kind: FRAME_KIND_EVENT, value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "4" } });
      server.broadcast({ kind: FRAME_KIND_OUTPUT_BINARY, value: { sessionId: SAMPLE_UUID, seq: 3n, data: new Uint8Array([3]) } });
      await waitFor(() => seen.includes("3"));
      expect(seen).toEqual(["3"]);
      off();
      await client[release](SAMPLE_UUID);
      expect(seen).toEqual(["3", "session_exited"]);
    });
  }

  test("session exit waits for its final output sequence barrier", async () => {
    const observed: string[] = [];
    const { server, client } = await bootClientToServer({
      onEvent: (event) => observed.push(event.event),
    });
    server.onRequest = (req, sock) => server.send(sock, {
      kind: FRAME_KIND_CONTROL_RESPONSE,
      value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true, current_seq: 0 } },
    });
    await client.subscribe(SAMPLE_UUID);
    client.subscribeOutput(SAMPLE_UUID, (frame) => observed.push(`output:${frame.seq}`));

    // Control/event traffic may overtake the output queue on the broker writer.
    server.broadcast({
      kind: FRAME_KIND_EVENT,
      value: { event: "session_exited", session_id: SAMPLE_UUID, final_seq: "2", exit_code: 0 },
    });
    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 1n, data: new Uint8Array([1]) },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observed).toEqual(["output:1"]);

    server.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 2n, data: new Uint8Array([2]) },
    });
    await waitFor(() => observed.includes("session_exited"));
    expect(observed).toEqual(["output:1", "output:2", "session_exited"]);
  });

  test("subscribe clamps since_seq above Number.MAX_SAFE_INTEGER", async () => {
    const { server, client } = await bootClientToServer();
    let captured: Record<string, unknown> | null = null;
    server.onRequest = (req, sock) => {
      if (req.method === "subscribe") captured = req.params as Record<string, unknown>;
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };

    await client.subscribe(SAMPLE_UUID, { sinceSeq: BigInt(Number.MAX_SAFE_INTEGER) + 123n });

    expect(captured).not.toBeNull();
    expect(captured!.since_seq).toBe(Number.MAX_SAFE_INTEGER);
    expect(client.outputSequence(SAMPLE_UUID)).toBe(BigInt(Number.MAX_SAFE_INTEGER));
  });

  test("unsubscribe issues an unsubscribe RPC and drops from the active set", async () => {
    const { server, client } = await bootClientToServer();
    const seen: Array<{ method: string; sessionId: string }> = [];
    server.onRequest = (req, sock) => {
      const sid = (req.params as { session_id?: string }).session_id ?? "";
      seen.push({ method: req.method, sessionId: sid });
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };
    await client.subscribe(SAMPLE_UUID);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    await client.unsubscribe(SAMPLE_UUID);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(seen.map((s) => s.method)).toEqual(["subscribe", "unsubscribe"]);
  });

  test("unsubscribe on a never-subscribed session is a no-op", async () => {
    const { server, client } = await bootClientToServer();
    const calls: string[] = [];
    server.onRequest = (req, sock) => {
      calls.push(req.method);
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method } },
      });
    };
    await client.unsubscribe(SAMPLE_UUID);
    expect(calls.length).toBe(0);
  });

  test("cancelSubscription force-detaches a rejected re-subscribe", async () => {
    const { server, client } = await bootClientToServer();
    const methods: string[] = [];
    server.onRequest = (req, sock) => {
      methods.push(req.method);
      if (req.method === "subscribe" && methods.length === 2) {
        server.send(sock, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: { id: req.id, status: "error", error: { code: "session_not_alive", message: "gone" } },
        });
        return;
      }
      server.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };

    await client.subscribe(SAMPLE_UUID);
    await expect(client.subscribe(SAMPLE_UUID, { sinceSeq: 10n })).rejects.toThrow("session_not_alive");
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);

    await client.cancelSubscription(SAMPLE_UUID);
    expect(methods).toEqual(["subscribe", "subscribe", "unsubscribe"]);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
  });

  test("forced cancellation timeout drops the socket and restores only other active subscriptions", async () => {
    const otherUuid = "33333333-3333-3333-3333-333333333333";
    const socketPath = makeSocketPath();
    const server = await startMockServer(socketPath);
    activeServer = server;
    let connects = 0;
    let firstSocket: net.Socket | undefined;
    let firstSocketClosed = false;
    let receivedOutput = false;
    const restored: string[] = [];
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      requestTimeoutMs: 25,
      requestTimeoutCircuitBreakerThreshold: 3,
      onConnect: () => { connects++; },
    });
    activeClient = client;
    server.onRequest = (request, socket) => {
      if (!firstSocket) {
        firstSocket = socket;
        socket.once("close", () => { firstSocketClosed = true; });
      }
      if (request.method === "subscribe") {
        if (socket !== firstSocket) {
          restored.push((request.params as { session_id: string }).session_id);
        }
        server.send(socket, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: { id: request.id, status: "ok", payload: { kind: "subscribe", ok: true } },
        });
        return;
      }
      if (request.method === "unsubscribe") {
        server.send(socket, {
          kind: FRAME_KIND_OUTPUT_BINARY,
          value: { sessionId: SAMPLE_UUID, seq: 1n, data: new Uint8Array([1]) },
        });
      }
    };
    client.start();
    await waitFor(() => connects === 1);
    await client.subscribe(SAMPLE_UUID);
    await client.subscribe(otherUuid);
    client.subscribeOutput(SAMPLE_UUID, () => { receivedOutput = true; });

    const cancellation = client.cancelSubscription(SAMPLE_UUID);
    await waitFor(() => receivedOutput);
    await expect(cancellation).rejects.toBeInstanceOf(BrokerRequestTimeoutError);
    await waitFor(() => firstSocketClosed);
    await waitFor(() => connects === 2);
    await waitFor(() => restored.length === 1);

    expect(restored).toEqual([otherUuid]);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(client.isSubscribed(otherUuid)).toBe(true);
  });

  test("superseded cancellation timeout preserves the replacement subscription", async () => {
    const { server, client } = await bootClientToServer();
    let subscribes = 0;
    let firstSocketClosed = false;
    server.onRequest = (request, socket) => {
      if (request.method === "subscribe") {
        subscribes++;
        socket.once("close", () => { firstSocketClosed = true; });
        server.send(socket, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: { id: request.id, status: "ok", payload: { kind: "subscribe", ok: true } },
        });
      }
    };

    await client.subscribe(SAMPLE_UUID);
    const cancellation = client.cancelSubscription(SAMPLE_UUID, { timeoutMs: 25 });
    const replacement = client.subscribe(SAMPLE_UUID);
    await replacement;
    await expect(cancellation).rejects.toBeInstanceOf(BrokerRequestTimeoutError);

    expect(subscribes).toBe(2);
    expect(firstSocketClosed).toBe(false);
    expect(client.isConnected()).toBe(true);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
  });

  test("replacement subscribe supersedes a pending forced teardown", async () => {
    const { server, client } = await bootClientToServer();
    const requests: Array<{ readonly request: ControlRequest; readonly socket: net.Socket }> = [];
    server.onRequest = (request, socket) => {
      requests.push({ request, socket });
    };

    const initial = client.subscribe(SAMPLE_UUID);
    await waitFor(() => requests.length === 1);
    const teardown = client.cancelSubscription(SAMPLE_UUID);
    const replacement = client.subscribe(SAMPLE_UUID);

    const first = requests[0];
    server.send(first.socket, {
      kind: FRAME_KIND_CONTROL_RESPONSE,
      value: { id: first.request.id, status: "ok", payload: { kind: "subscribe", ok: true } },
    });
    await Promise.all([initial, teardown, replacement]);

    expect(client.isSubscribed(SAMPLE_UUID)).toBe(true);
    expect(requests.map(({ request }) => request.method)).toEqual(["subscribe"]);
  });

  test("re-issues subscribe for every active session on reconnect", async () => {
    const otherUuid = "11111111-1111-1111-1111-111111111111";
    const socketPath = makeSocketPath();
    const server1 = await startMockServer(socketPath);
    activeServer = server1;
    let connects = 0;
    const subscribesByConnection: string[][] = [[]];
    const handler = (req: ControlRequest, sock: net.Socket) => {
      if (req.method === "subscribe") {
        subscribesByConnection[subscribesByConnection.length - 1].push(
          (req.params as { session_id: string }).session_id,
        );
      }
      server1.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };
    server1.onRequest = handler;
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      requestTimeoutMs: 1000,
      onConnect: () => { connects++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);
    await client.subscribe(SAMPLE_UUID);
    await client.subscribe(otherUuid);
    expect(subscribesByConnection[0]).toEqual([SAMPLE_UUID, otherUuid]);

    // Drop server. New connection should trigger re-subscribe for both.
    await server1.close();
    activeServer = null;
    subscribesByConnection.push([]);
    const server2 = await startMockServer(socketPath);
    activeServer = server2;
    server2.onRequest = (req, sock) => {
      if (req.method === "subscribe") {
        subscribesByConnection[subscribesByConnection.length - 1].push(
          (req.params as { session_id: string }).session_id,
        );
      }
      server2.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };
    await waitFor(() => connects === 2, 3000);
    await waitFor(() => subscribesByConnection[1].length === 2, 2000);
    expect(new Set(subscribesByConnection[1])).toEqual(new Set([SAMPLE_UUID, otherUuid]));
  });

  test("reconnect resumes after the last delivered frame, not the subscribe watermark", async () => {
    const socketPath = makeSocketPath();
    const server1 = await startMockServer(socketPath);
    activeServer = server1;
    let connects = 0;
    const reissuedSinceSeq: Array<number | undefined> = [];

    server1.onRequest = (req, sock) => {
      server1.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: {
          id: req.id,
          status: "ok",
          payload: { kind: req.method, ok: true, current_seq: 99 },
        },
      });
    };

    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      requestTimeoutMs: 1000,
      onConnect: () => { connects++; },
    });
    activeClient = client;
    client.start();

    await waitFor(() => connects === 1);
    await client.subscribe(SAMPLE_UUID, { sinceSeq: 10n });
    const unsub = client.subscribeOutput(SAMPLE_UUID, () => {});
    // Simulate live output advancing seq before disconnect.
    server1.broadcast({
      kind: FRAME_KIND_OUTPUT_BINARY,
      value: { sessionId: SAMPLE_UUID, seq: 42n, data: new Uint8Array([1]) },
    });
    await new Promise((r) => setTimeout(r, 10));

    await server1.close();
    activeServer = null;

    const server2 = await startMockServer(socketPath);
    activeServer = server2;
    server2.onRequest = (req, sock) => {
      if (req.method === "subscribe") {
        reissuedSinceSeq.push((req.params as { since_seq?: number }).since_seq);
      }
      server2.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };

    await waitFor(() => connects === 2, 3000);
    await waitFor(() => reissuedSinceSeq.length >= 1, 2000);
    expect(reissuedSinceSeq[0]).toBe(42);
    unsub();
  });

  test("unsubscribe drops a session so reconnect does not re-subscribe it", async () => {
    const otherUuid = "22222222-2222-2222-2222-222222222222";
    const socketPath = makeSocketPath();
    const server1 = await startMockServer(socketPath);
    activeServer = server1;
    let connects = 0;
    const reissued: string[] = [];
    server1.onRequest = (req, sock) => {
      server1.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      onConnect: () => { connects++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);
    await client.subscribe(SAMPLE_UUID);
    await client.subscribe(otherUuid);
    await client.unsubscribe(SAMPLE_UUID);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
    expect(client.isSubscribed(otherUuid)).toBe(true);

    await server1.close();
    activeServer = null;
    const server2 = await startMockServer(socketPath);
    activeServer = server2;
    server2.onRequest = (req, sock) => {
      if (req.method === "subscribe") {
        reissued.push((req.params as { session_id: string }).session_id);
      }
      server2.send(sock, {
        kind: FRAME_KIND_CONTROL_RESPONSE,
        value: { id: req.id, status: "ok", payload: { kind: req.method, ok: true } },
      });
    };
    await waitFor(() => connects === 2, 3000);
    await waitFor(() => reissued.length >= 1, 2000);
    // Wait a beat to ensure no extra re-issue lands for the dropped session.
    await new Promise((r) => setTimeout(r, 50));
    expect(reissued).toEqual([otherUuid]);
  });

  test("subscribe while disconnected rejects without adding reconnect state", async () => {
    const client = new BrokerClient({ socketPath: "/nonexistent/never/exists.sock" });
    activeClient = client;
    let err: unknown;
    try {
      await client.subscribe(SAMPLE_UUID);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BrokerNotConnectedError);
    expect(client.isSubscribed(SAMPLE_UUID)).toBe(false);
  });
});

describe("BrokerClient: protocol violation handling", () => {
  test("server-sent unknown kind drops the connection (and client retries)", async () => {
    const socketPath = makeSocketPath();
    const server = await startMockServer(socketPath);
    activeServer = server;
    let connects = 0;
    let protocolErrors = 0;
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 50,
      requestTimeoutMs: 500,
      onConnect: () => { connects++; },
      onProtocolError: () => { protocolErrors++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);

    // Send a frame with an invalid kind. Length=0 keeps it parseable as a frame.
    const badFrame = new Uint8Array([0x7f, 0x00, 0x00, 0x00, 0x00]);
    for (const c of server.connections) c.write(badFrame);

    await waitFor(() => protocolErrors >= 1);
    // Client should auto-reconnect to the same server and re-fire onConnect.
    await waitFor(() => connects >= 2, 3000);
  });

  test("close() prevents further reconnect attempts", async () => {
    const socketPath = makeSocketPath();
    const server = await startMockServer(socketPath);
    activeServer = server;
    let connects = 0;
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 10,
      reconnectMaxDelayMs: 50,
      onConnect: () => { connects++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);
    client.close();
    activeClient = null;
    await server.close();
    activeServer = null;
    // Wait a beat — even with the server gone, no new connect should happen.
    await new Promise((r) => setTimeout(r, 100));
    expect(connects).toBe(1);
    expect(client.isConnected()).toBe(false);
    expect(() => client.start()).toThrow();
  });
});

describe("BrokerClient: request-timeout circuit breaker", () => {
  test("force-disconnects after N consecutive request timeouts", async () => {
    const socketPath = makeSocketPath();
    const server = await startMockServer(socketPath);
    activeServer = server;
    // Silent server: every request will hit its timeout.
    server.onRequest = () => { /* never reply */ };

    let connects = 0;
    let disconnects = 0;
    let trips = 0;
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      requestTimeoutMs: 30,
      requestTimeoutCircuitBreakerThreshold: 3,
      onConnect: () => { connects++; },
      onDisconnect: () => { disconnects++; },
      onCircuitBreak: () => { trips++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);

    // Fire three back-to-back requests; each will time out, the third
    // should trip the breaker and force a disconnect.
    const results = await Promise.allSettled([
      client.request("a", {}),
      client.request("b", {}),
      client.request("c", {}),
    ]);
    for (const r of results) expect(r.status).toBe("rejected");

    await waitFor(() => trips === 1, 2000);
    await waitFor(() => disconnects >= 1, 2000);
    // Reconnect runs against the same (still-silent) server.
    await waitFor(() => connects >= 2, 3000);
  });

  test("a successful response resets the breaker counter", async () => {
    const socketPath = makeSocketPath();
    const server = await startMockServer(socketPath);
    activeServer = server;

    let connects = 0;
    let trips = 0;
    // First two requests are dropped; third gets a reply; fourth + fifth
    // dropped. With threshold=3, we expect NO trip — the successful reply
    // resets the counter so the new run-up is only length 2.
    let req = 0;
    server.onRequest = (r, sock) => {
      req++;
      if (req === 3) {
        server.send(sock, {
          kind: FRAME_KIND_CONTROL_RESPONSE,
          value: { id: r.id, status: "ok", payload: { kind: r.method } },
        });
      }
    };

    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      requestTimeoutMs: 30,
      requestTimeoutCircuitBreakerThreshold: 3,
      onConnect: () => { connects++; },
      onCircuitBreak: () => { trips++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);

    // Issue sequentially so the reply on r3 is observed AFTER r1/r2 have
    // already incremented the counter. Concurrent issue would let r3's
    // reset race ahead of the timeouts and defeat the point of the test.
    await expect(client.request("a", {})).rejects.toBeInstanceOf(BrokerRequestTimeoutError);
    await expect(client.request("b", {})).rejects.toBeInstanceOf(BrokerRequestTimeoutError);
    const ok = await client.request("c", {});
    expect(ok.status).toBe("ok");

    // Two more timeouts (4 + 5). Counter reset by r3 reply, so consecutive
    // run is only 2 < threshold(3) — breaker must NOT trip.
    await expect(client.request("d", {})).rejects.toBeInstanceOf(BrokerRequestTimeoutError);
    await expect(client.request("e", {})).rejects.toBeInstanceOf(BrokerRequestTimeoutError);
    // Deterministic proof the breaker won't trip: counter is at 2 (< threshold 3)
    // because r3's successful reply reset it. The reset path in
    // handleControlResponse is synchronous, so by the time we get here every
    // increment/reset has already happened — no need to wait on a fixed sleep.
    expect((client as unknown as { consecutiveRequestTimeouts: number }).consecutiveRequestTimeouts).toBe(2);
    expect(trips).toBe(0);
    expect(connects).toBe(1);
  });

  test("threshold=0 disables the breaker entirely", async () => {
    const socketPath = makeSocketPath();
    const server = await startMockServer(socketPath);
    activeServer = server;
    server.onRequest = () => { /* never reply */ };

    let connects = 0;
    let trips = 0;
    const client = new BrokerClient({
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      requestTimeoutMs: 25,
      requestTimeoutCircuitBreakerThreshold: 0,
      onConnect: () => { connects++; },
      onCircuitBreak: () => { trips++; },
    });
    activeClient = client;
    client.start();
    await waitFor(() => connects === 1);

    for (let i = 0; i < 5; i++) {
      await client.request("x", {}).catch(() => {});
    }
    expect(trips).toBe(0);
    expect(connects).toBe(1);
    expect(client.isConnected()).toBe(true);
  });
});
