import { startServer } from "../../../src/server/index";
import { getDefaultServerContext } from "../../../src/server/context";
import { BrokerSupervisor } from "../../../src/server/broker-supervisor";
import { createViewerInput } from "../../../src/server/viewer-input";
import { BrokerClient } from "../../../src/broker/client";
import { appendFileSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../../src/config";

if (process.env.WOLFPACK_TEST !== "1") throw new Error("test fixture only");
const root = process.env.WOLFPACK_DIR!;
let dropKind: string | undefined;
let dropSession: string | undefined;
let refuseEnter = false;
let dropResponse: string | undefined;
let crashPoint: string | undefined;
function crash(point: string): never {
  writeFileSync(join(root, "crash-point"), point);
  process.kill(process.pid, "SIGKILL");
  throw new Error("SIGKILL did not stop fixture");
}
watch(root, (_event, name) => {
  if (name === "server-cut" && crashPoint && readFileSync(join(root, "server-cut"), "utf8") === crashPoint) crash(crashPoint);
});
// Viewer timestamps and Plan decision timestamps must share the fixture clock.
const viewerInput = createViewerInput(() => getDefaultServerContext().continuationRuntime.now());
const supervisor = new BrokerSupervisor({ viewerInput, socketPath: process.env.WOLFPACK_BROKER_SOCKET, createClient: options => {
  const client = new BrokerClient({ ...options, onEvent: event => {
  const drop = event.event === dropKind && (dropSession === undefined || event.session_id === dropSession);
  appendFileSync(join(root, "events.jsonl"), JSON.stringify({ event, drop }) + "\n");
  if (drop) return;
  options.onEvent?.(event);
} });
  const request = client.request.bind(client);
  client.request = (...args) => {
    appendFileSync(join(root, "events.jsonl"), JSON.stringify({ request: args[0], at: Date.now() }) + "\n");
    return request(...args);
  };
  const writeInput = client.writeInput.bind(client);
  client.writeInput = (id, bytes) => {
    const text = new TextDecoder().decode(bytes);
    appendFileSync(join(root, "inputs.jsonl"), JSON.stringify({ id, at: Date.now(), text, refused: refuseEnter && text === "\r" }) + "\n");
    if (refuseEnter && text === "\r") throw new Error("test: Enter transport failure");
    writeInput(id, bytes);
    if (crashPoint === "after-paste" && text.includes("[wolfpack] continuation")) {
      crashPoint = undefined; setTimeout(() => crash("after-paste"), 50);
    }
  };
  return client;
} });
const { server } = await startServer(Number(process.env.WOLFPACK_PORT ?? 0), "127.0.0.1", { supervisor });
const ctx = getDefaultServerContext();
server.prependListener("request", (req, res) => {
  const end = res.end.bind(res);
  res.end = ((...args: Parameters<typeof res.end>) => {
    if (dropResponse && req.url === `/api/continuations/v1/${dropResponse}` && res.statusCode === 200) {
      dropResponse = undefined; req.socket.destroy(); return res;
    }
    return end(...args);
  }) as typeof res.end;
});
const originalTake = ctx.continuationRuntime.take.bind(ctx.continuationRuntime);
ctx.continuationRuntime.take = async (...args) => {
  const pointers = await originalTake(...args);
  if (pointers.length) appendFileSync(join(root, "pointers.jsonl"), JSON.stringify({ at: Date.now(), pointers }) + "\n");
  if (pointers.length && crashPoint === "before-write") crash("before-write");
  return pointers;
};
const originalCommit = ctx.continuationRuntime.commit.bind(ctx.continuationRuntime);
ctx.continuationRuntime.commit = async (...args) => {
  if (args[1].length && crashPoint === "before-written") crash("before-written");
  return originalCommit(...args);
};
process.on("message", async (message: { id: number; command: string; name?: string; ms?: number; kind?: string }) => {
  try {
    let value: unknown;
    switch (message.command) {
      case "advance": await ctx.continuationRuntime.testHooks!.advance(message.ms!); break;
      case "counters": await ctx.continuationRuntime.idle(); value = ctx.continuationRuntime.testHooks!.snapshot(); break;
      case "drop": dropKind = message.kind; dropSession = message.name; break;
      case "refuse-enter": refuseEnter = true; break;
      case "drop-response": dropResponse = message.kind; break;
      case "crash": crashPoint = message.kind; break;
      case "create": {
        const name = message.name!;
        const identity = await ctx.backend.createSession(name, root, "shell", () => ({ agentCmd: "shell" }), message.kind === "claude" ? { agentKind: "claude" } : undefined);
        const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
        await ctx.backend.send(name, `exec ${quote(process.execPath)} ${quote(join(import.meta.dir, "continuation-parent.ts"))} ${quote(join(root, name))}`, false);
        value = identity; break;
      }
      case "table": await ctx.backend.listSessionFacts(); await ctx.continuationRuntime.idle(); break;
      case "kill": value = await ctx.backend.killSessionById(message.name!); break;
      case "close": server.close(); await ctx.close(); process.exit(0); break;
      default: throw new Error("unknown fixture command");
    }
    process.send?.({ id: message.id, value });
  } catch (error) { process.send?.({ id: message.id, error: String(error) }); }
});
if (!server.listening) await new Promise<void>(resolve => server.once("listening", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("missing listen address");
saveConfig({ ...loadConfig(), devDir: root, port: address.port });
writeFileSync(join(root, "server-ready"), crypto.randomUUID());
process.send?.({ ready: true, port: address.port });
