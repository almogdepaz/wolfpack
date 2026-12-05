import { createLogger } from "../log.js";
import type { BrokerConnectionRequest } from "./client.js";
import { BROKER_HELLO_METHOD, BROKER_PROTOCOL_VERSION, classifyBrokerHello, type BrokerHandshakeInfo } from "./hello.js";

const log = createLogger("backend");
const BROKER_HANDSHAKE_TIMEOUT_MS = 1000;

/** Negotiate before the caller publishes its own transport readiness. */
export async function negotiateBrokerHandshake(request: BrokerConnectionRequest, socketPath: string): Promise<BrokerHandshakeInfo | null> {
  const hello = classifyBrokerHello(await request(
    BROKER_HELLO_METHOD,
    {},
    { timeoutMs: BROKER_HANDSHAKE_TIMEOUT_MS },
  ));
  switch (hello.kind) {
    case "compatible":
      log.info("broker handshake ok", {
        socketPath,
        brokerVersion: hello.brokerVersion,
        protocolVersion: hello.protocolVersion,
      });
      return { protocolVersion: hello.protocolVersion, brokerVersion: hello.brokerVersion, quiescentUnsubscribe: hello.quiescentUnsubscribe };
    case "incompatible":
      log.error("broker protocol version is incompatible; restart the broker from this release", {
        socketPath,
        brokerVersion: hello.brokerVersion,
        protocolVersion: hello.protocolVersion,
        expectedProtocolVersion: BROKER_PROTOCOL_VERSION,
      });
      throw new Error(`incompatible broker protocol ${hello.protocolVersion}`);
    case "error":
      log.warn("broker handshake: hello failed", { error: hello.message });
      throw new Error(hello.message);
    case "pre_hello":
      log.warn("broker predates hello; version unknown", { socketPath });
      break;
  }
  const resp = (await request(
    "list_sessions",
    {},
    { timeoutMs: BROKER_HANDSHAKE_TIMEOUT_MS },
  )) as { status?: string; error?: { code?: string; message?: string } };
  if (resp.status !== "ok") {
    log.warn("broker handshake: list_sessions returned error", {
      code: resp.error?.code,
      message: resp.error?.message,
    });
    throw new Error("broker handshake list_sessions failed");
  }
  log.info("broker handshake ok", { socketPath });
  return null;
}
