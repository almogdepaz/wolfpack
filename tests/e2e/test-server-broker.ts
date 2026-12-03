#!/usr/bin/env bun
/**
 * Test server harness for broker e2e tests — run via broker-helpers.ts.
 *
 * Like test-server.ts but wires a real BrokerClient + BrokerBackend instead
 * of MockBackend. Requires WOLFPACK_BROKER_SOCKET env var pointing to an
 * already-running broker Unix socket. Prints `READY:<port>` on stdout when
 * listening.
 */
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

const socketPath = process.env.WOLFPACK_BROKER_SOCKET;
if (!socketPath) {
  process.stderr.write("WOLFPACK_BROKER_SOCKET is required\n");
  process.exit(1);
}

const { createServerContext } = await import("../../src/server/context.ts");
const { SessionIdentityStore } = await import("../../src/server/session-identity.ts");
const { readLocalTailscaleStatus } = await import("../../src/server/tailscale-status.ts");
const { BrokerClient } = await import("../../src/broker/client.ts");
const { negotiateBrokerHandshake } = await import("../../src/broker/handshake.ts");
const { BrokerBackend } = await import("../../src/server/broker-backend.ts");

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Connect and wait for broker to be responsive
let resolveConnect!: () => void;
const connected = new Promise<void>((resolve) => {
  resolveConnect = resolve;
});

const brokerClient = new BrokerClient({
  socketPath,
  requestTimeoutMs: 5000,
  verifyConnection: request => negotiateBrokerHandshake(request, socketPath),
  onConnect: () => resolveConnect(),
});
brokerClient.start();
await Promise.race([connected, wait(2000)]);

// Belt-and-braces: ping until broker answers
const pingDeadline = Date.now() + 5000;
let brokerReady = false;
while (Date.now() < pingDeadline) {
  try {
    const resp = await brokerClient.request("list_sessions", {});
    if (resp.status === "ok") {
      brokerReady = true;
      break;
    }
  } catch {
    await wait(50);
  }
}
if (!brokerReady) {
  brokerClient.close();
  throw new Error("broker readiness failed: list_sessions did not return ok");
}

const sessionIdentityStore = new SessionIdentityStore(process.env.WOLFPACK_SESSION_IDENTITY_PATH
  ? undefined : join(dirname(socketPath), `session-identities-test-${process.pid}`));
const backend = new BrokerBackend(brokerClient, undefined, { sessionIdentityStore: () => sessionIdentityStore });
const context = createServerContext({
  backend, sessionIdentityStore, startSupervisor: false, observationCacheTtlMs: 0,
  readTailscaleStatus: async selfOnly => process.env.WOLFPACK_TAILSCALE_STATUS_JSON === undefined
    ? readLocalTailscaleStatus(selfOnly) : JSON.parse(process.env.WOLFPACK_TAILSCALE_STATUS_JSON),
  terminalPrefillDelayMs: Number(process.env.WOLFPACK_TEST_PREFILL_DELAY_MS),
});

const { createServerInstance } = await import("../../src/server/index.ts");
const { server } = createServerInstance(context, { allowLocalOrigins: true });

const origError = console.error;
console.error = (...args: unknown[]) => {
  const msg = String(args[0] ?? "");
  if (msg.includes("tmux") || msg.includes("WS error") || msg.includes("spawn")) return;
  origError(...args);
};

server.listen(Number(process.env.WOLFPACK_PORT) || 0, "127.0.0.1", () => {
  const port = (server.address() as AddressInfo).port;
  console.log(`READY:${port}`);
});

process.stdin.resume();
process.stdin.on("end", () => {
  brokerClient.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  brokerClient.close();
  process.exit(0);
});
