import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CONTROL_API_SCHEMA_ARTIFACT } from "../../src/control-api/schema.ts";
import {
  generateControlApiSchemaText,
  validateControlApiSchemaArtifact,
} from "../../scripts/gen-control-api-schema.ts";
import { SESSION_PROMPT_SELECTOR_MAX_CHARS } from "../../src/session-prompt-contract.ts";
import { SESSION_OPEN_MAX_MODEL_LENGTH } from "../../src/session-open-contract.ts";
import { DEFAULT_QUIET_ALERT_POLICY } from "../../src/quiet-alert-policy.ts";
import { RELAY_ID } from "../../src/task-relay/domain.ts";
import {
  DIRECTORY_BREADCRUMB_LIMIT,
  DIRECTORY_BROWSE_LIMIT,
} from "../../src/directory-browse-contract.ts";
import {
  MACHINE_CAPABILITY,
  MACHINE_MAX_CAPABILITIES,
  TAILNET_MAX_CANDIDATES,
  classifyMachineHandshake,
} from "../../src/tailnet-machine-contract.ts";
import {
  isJsonObject as isObject,
  resolveControlApiSchemaRef as resolveRef,
  validateControlApiSchemaValue as validate,
} from "../control-api-schema-validator.ts";
import type { JsonObject } from "../control-api-schema-validator.ts";

const artifact = JSON.parse(readFileSync(CONTROL_API_SCHEMA_ARTIFACT, "utf-8")) as JsonObject;

function httpOperation(operationId: string): JsonObject {
  const http = artifact.http;
  if (!isObject(http) || !isObject(http[operationId])) throw new Error(`missing operation ${operationId}`);
  return http[operationId] as JsonObject;
}

function httpRequest(operationId: string): JsonObject {
  const operation = httpOperation(operationId);
  if (!isObject(operation.request)) throw new Error(`missing request schema for ${operationId}`);
  return operation.request;
}

function httpResponse(operationId: string): JsonObject {
  const operation = httpOperation(operationId);
  if (!isObject(operation.response)) throw new Error(`missing response schema for ${operationId}`);
  return operation.response;
}

function wsMessage(name: string): JsonObject {
  const websocket = artifact.websocket;
  const pty = isObject(websocket) ? websocket["/ws/pty"] : undefined;
  const messages = isObject(pty) ? pty.messages : undefined;
  const message = isObject(messages) ? messages[name] : undefined;
  if (!isObject(message) || !isObject(message.schema)) throw new Error(`missing ws message ${name}`);
  return message.schema;
}

describe("control api schema generation", () => {
  test("every emitted pattern compiles in Unicode mode", () => {
    const patterns: Array<{ path: string; pattern: string }> = [];
    function collect(value: unknown, path: string): void {
      if (Array.isArray(value)) {
        value.forEach((child, index) => collect(child, `${path}[${index}]`));
      } else if (isObject(value)) {
        for (const [key, child] of Object.entries(value)) {
          if (key === "pattern" && typeof child === "string") patterns.push({ path: `${path}.pattern`, pattern: child });
          collect(child, `${path}.${key}`);
        }
      }
    }
    collect(artifact, "$");
    expect(patterns.length).toBeGreaterThan(0);
    for (const { path, pattern } of patterns) {
      expect(() => new RegExp(pattern, "u"), path).not.toThrow();
    }
  });

  test("relay endpoint pattern retains local and peer matching", () => {
    const endpoint = resolveRef({ $ref: "#/$defs/RelayEndpoint" }, artifact);
    const relay = (endpoint.properties as JsonObject).relay as JsonObject;
    const pattern = new RegExp(String(relay.pattern), "u");
    expect(pattern.test(RELAY_ID)).toBe(true);
    expect(pattern.test(`${RELAY_ID}:peer:550e8400-e29b-41d4-a716-446655440000`)).toBe(true);
    expect(pattern.test(`${RELAY_ID}x`)).toBe(false);
    expect(pattern.test(`${RELAY_ID}:peer:not-a-uuid`)).toBe(false);
  });

  test("generated artifact is current", () => {
    expect(readFileSync(CONTROL_API_SCHEMA_ARTIFACT, "utf-8")).toBe(generateControlApiSchemaText());
  });

  test("artifact has no duplicate contracts or unsupported field types", () => {
    expect(validateControlApiSchemaArtifact(artifact)).toEqual([]);
  });

  test("does not publish removed loop-runner contracts", () => {
    const http = artifact.http;
    expect(isObject(http)).toBe(true);
    expect(Object.keys(http as JsonObject).filter((key) => key.toLowerCase().includes("ralph"))).toEqual([]);
    expect("ralph" in artifact).toBe(false);
  });

  test("footer documentation allows raw text alongside structured metadata", () => {
    const summary = resolveRef({ $ref: "#/$defs/SessionSummary" }, artifact);
    const properties = summary.properties as JsonObject;
    const footer = properties.footer as JsonObject;
    expect(footer.description).toContain("alongside structured metadata");
    expect(footer.description).not.toContain("unavailable");
  });

  test("ChatGPT requests keep the sign-in key to one attempt and require confirmation to launch", () => {
    const request = httpRequest("chatGPTSettings");
    const key = crypto.randomUUID();
    const launch = { action: "launch", profile: "personal", project: "demo", model: "example" };
    expect(validate(request, { action: "begin", profile: "personal" }, artifact)).toEqual([]);
    expect(validate(request, { ...launch, confirm: true }, artifact)).toEqual([]);
    expect(validate(request, launch, artifact)).not.toEqual([]);
    expect(validate(request, { ...launch, confirm: true, key }, artifact)).not.toEqual([]);
    for (const action of ["status", "models", "access"]) expect(validate(request, { action }, artifact)).toEqual([]);
    // Disconnect and Start name the profile the page showed.
    expect(validate(request, { action: "logout", profile: "personal" }, artifact)).toEqual([]);
    expect(validate(request, { action: "logout" }, artifact)).not.toEqual([]);
    expect(validate(request, { action: "stop", sessionId: crypto.randomUUID() }, artifact)).toEqual([]);
    expect(validate(request, { action: "stop" }, artifact)).not.toEqual([]);
    expect(validate(request, { action: "finish", key, callback: "http://127.0.0.1:9876/auth/callback?code=x" }, artifact)).toEqual([]);
    expect(validate(request, { action: "cancel" }, artifact)).not.toEqual([]);
    expect(validate(request, { action: "models", token: "ignored" }, artifact)).not.toEqual([]);
  });

  test("backend status matches the broker-only runtime response", () => {
    const response = httpResponse("getBackendStatus");

    expect(validate(response, { brokerAvailable: true, brokerReady: true, counts: { broker: 2 } }, artifact)).toEqual([]);
    expect(validate(response, { brokerAvailable: true, brokerReady: true, counts: { broker: 2, tmux: 0 } }, artifact)).not.toEqual([]);
  });
});

describe("control api schema", () => {
  test("publishes bounded parent inbox reads, notify outcomes, and live parent event", () => {
    const inbox = httpOperation("getSessionInbox");
    expect(inbox).toMatchObject({ route: "GET /api/session-control/inbox", stable: true, auth: "jwt-when-configured" });
    const statusErrors = httpOperation("getSessionStatus").errors;
    if (!Array.isArray(statusErrors)) throw new Error("expected status error list");
    expect(inbox.errors).toEqual([...statusErrors, "503 ErrorEnvelope"]);
    expect(validate(httpRequest("getSessionInbox"), { session: "parent-id", since: 0 }, artifact)).toEqual([]);
    for (const since of [-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(validate(httpRequest("getSessionInbox"), { session: "parent", since }, artifact)).not.toEqual([]);
    }
    const entry = { seq: 1, at: "2026-10-11T00:00:00.000Z", message: "ready", from: "child" };
    const body = { session: "parent", sessionId: "parent-id", bootId: "store", notifications: [entry] };
    expect(validate(inbox.response, body, artifact)).toEqual([]);
    expect(validate(inbox.response, { ...body, notifications: Array(101).fill(entry) }, artifact)).not.toEqual([]);
    expect(validate(inbox.response, { ...body, notifications: [{ ...entry, seq: 0 }] }, artifact)).not.toEqual([]);
    const notifyRequest = httpRequest("sendNotification");
    expect(validate(notifyRequest, { message: "ready", from: "😀".repeat(100) }, artifact)).toEqual([]);
    expect(validate(notifyRequest, { message: "ready", from: "😀".repeat(101) }, artifact)).not.toEqual([]);
    const response = httpResponse("sendNotification");
    for (const parentInbox of [{ queued: true, seq: 1 }, { queued: false, reason: "no_parent" }, { queued: false, reason: "parent_not_found" }]) {
      expect(validate(response, { ok: true, parentInbox }, artifact)).toEqual([]);
    }
    for (const parentInbox of [{ queued: true }, { queued: true, seq: 0 }, { queued: false, reason: "unknown" }]) {
      expect(validate(response, { ok: true, parentInbox }, artifact)).not.toEqual([]);
    }
    const event = { $ref: "#/$defs/ParentNotifiedEvent" };
    expect(validate(event, { id: 9, kind: "parent_notified", session: "parent", sessionId: "parent-id", ...entry }, artifact)).toEqual([]);
    expect(validate(event, { id: 9, kind: "parent_notified", ...entry }, artifact)).not.toEqual([]);
  });

  test("documents structured child events in the inbox and the event stream", () => {
    const inbox = httpResponse("getSessionInbox");
    const childEvent = {
      kind: "wolfpack.child_event/v1",
      eventId: "child-id:boot:3",
      bootId: "boot",
      seq: 3,
      childSessionId: "child-id",
      childName: "worker",
      parentSessionId: "parent-id",
      event: "blocked",
      state: "needs-input",
      inputKind: "permission",
      message: "run rm?",
      observedAt: "2026-11-09T00:00:00.000Z",
      authority: "program",
    };
    const entry = { seq: 3, at: childEvent.observedAt, message: "blocked (permission): run rm?", from: "worker", childEvent };
    expect(validate(inbox.response, { session: "parent", sessionId: "parent-id", bootId: "boot", notifications: [entry] }, artifact)).toEqual([]);
    const exited = { ...childEvent, event: "exited", state: "working", reason: "exit", exitCode: 1, lastLines: ["a", "b"] };
    expect(validate({ $ref: "#/$defs/ChildEvent" }, exited, artifact)).toEqual([]);
    for (const invalid of [
      { ...childEvent, event: "finished" },
      { ...childEvent, kind: "wolfpack.child_event/v2" },
      { ...childEvent, seq: 0 },
      { ...childEvent, lastLines: Array(6).fill("x") },
      { ...childEvent, message: "x".repeat(501) },
    ]) {
      expect(validate({ $ref: "#/$defs/ChildEvent" }, invalid, artifact)).not.toEqual([]);
    }
    const stream = { $ref: "#/$defs/ChildEventStreamEvent" };
    expect(validate(stream, { id: 4, at: childEvent.observedAt, kind: "child_event", session: "parent", sessionId: "parent-id", childEvent }, artifact)).toEqual([]);
    expect(validate(stream, { id: 4, at: childEvent.observedAt, kind: "child_event", session: "parent", sessionId: "parent-id" }, artifact)).not.toEqual([]);
  });

  test("documents the kill cascade and the recorded child policy", () => {
    const kill = httpResponse("killSession");
    const base = { ok: true, session: "lead", sessionId: "lead-id" };
    expect(validate(kill, { ...base, cascaded: [
      { sessionId: "kid-id", session: "kid", outcome: "killed" },
      { sessionId: "gone-id", session: "gone", outcome: "already_gone" },
      { sessionId: "stuck-id", session: "stuck", outcome: "failed", reason: "broker refused" },
    ] }, artifact)).toEqual([]);
    expect(validate(kill, base, artifact)).not.toEqual([]);
    expect(validate(kill, { ...base, cascaded: [{ sessionId: "kid-id", session: "kid", outcome: "orphaned" }] }, artifact)).not.toEqual([]);
    const parent = (artifact.$defs as JsonObject).ParentSessionIdentity as { properties: Record<string, { enum?: string[] }> };
    expect(parent.properties.cleanup!.enum).toEqual(["cascade", "outlive"]);
    const open = httpRequest("openSession");
    const ordinary = { project: "wolfpack", parentSession: "pi-main" };
    const worker = { projectDir: "/worktrees/wolfpack", parentSession: "claude-main", taskWorker: true };
    expect(validate(open, { ...ordinary, outliveParent: true }, artifact)).toEqual([]);
    expect(validate(open, { ...worker, outliveParent: true }, artifact)).toEqual([]);
    expect(validate(open, { ...ordinary, outliveParent: false }, artifact)).not.toEqual([]);
    expect(validate(httpRequest("createSession"), { project: "wolfpack", outliveParent: true }, artifact)).not.toEqual([]);
  });

  test("documents the child list and the child wait with timeout as a result", () => {
    const childEvent = {
      kind: "wolfpack.child_event/v1",
      eventId: "child-id:boot:3",
      bootId: "boot",
      seq: 3,
      childSessionId: "child-id",
      childName: "worker",
      parentSessionId: "parent-id",
      event: "done",
      state: "done",
      observedAt: "2026-11-10T00:00:00.000Z",
    };
    expect(httpOperation("listSessionChildren")).toMatchObject({ route: "GET /api/session-control/children", stable: true });
    const list = httpResponse("listSessionChildren");
    const child = { session: "worker", sessionId: "child-id", state: "done", authority: "program", settled: true, cleanup: "cascade", lastEvent: childEvent };
    expect(validate(list, { ok: true, session: "parent", sessionId: "parent-id", bootId: "boot", children: [child] }, artifact)).toEqual([]);
    expect(validate(list, { ok: true, session: "parent", sessionId: "parent-id", bootId: "boot", children: [{ ...child, settled: undefined }] }, artifact)).not.toEqual([]);
    expect(validate(list, { ok: true, session: "parent", sessionId: "parent-id", bootId: "boot", children: [{ ...child, cleanup: "later" }] }, artifact)).not.toEqual([]);

    const wait = httpOperation("waitForSessionChildren");
    expect(wait).toMatchObject({ route: "GET /api/session-control/children/wait", stable: true });
    expect(wait.errors).toContain("429 ErrorEnvelope");
    const request = httpRequest("waitForSessionChildren");
    expect(validate(request, { session: "parent", children: "all", timeoutMs: 180_000, since: 2, bootId: "boot" }, artifact)).toEqual([]);
    for (const invalid of [
      { session: "parent" },
      { session: "parent", children: "some" },
      { session: "parent", children: "any", timeoutMs: 600_001 },
      { session: "parent", children: "any", since: -1 },
    ]) {
      expect(validate(request, invalid, artifact)).not.toEqual([]);
    }
    const response = httpResponse("waitForSessionChildren");
    const base = { ok: true, session: "parent", sessionId: "parent-id", children: "any", bootId: "boot", since: 2, cursor: 3 };
    expect(validate(response, { ...base, outcome: "events", events: [childEvent] }, artifact)).toEqual([]);
    expect(validate(response, { ...base, outcome: "timeout", events: [], cursor: 2, pending: [{ session: "worker", sessionId: "child-id" }] }, artifact)).toEqual([]);
    expect(validate(response, { ...base, outcome: "events", events: [childEvent], truncated: true }, artifact)).toEqual([]);
    for (const invalid of [
      { ...base, outcome: "failed", events: [] },
      { ...base, outcome: "events" },
      { ...base, outcome: "events", events: [], truncated: false },
    ]) {
      expect(validate(response, invalid, artifact)).not.toEqual([]);
    }
  });

  test("documents endpoint-only push test delivery and its distinct failure envelope", () => {
    const operation = httpOperation("sendTestNotification");
    expect(operation).toMatchObject({ route: "POST /api/push/test", stable: true, auth: "jwt-when-configured" });
    expect(operation.errors).toEqual(["400 ErrorEnvelope", "404 ErrorEnvelope", "429 ErrorEnvelope", "502 PushTestDeliveryFailure"]);
    const request = httpRequest("sendTestNotification");
    expect(validate(request, { endpoint: "https://fcm.googleapis.com/test-device" }, artifact)).toEqual([]);
    for (const value of [{}, { endpoint: "" }, { endpoint: 3 }, { endpoint: "a".repeat(1025) }]) {
      expect(validate(request, value, artifact)).not.toEqual([]);
    }
    const response = httpResponse("sendTestNotification");
    expect(validate(response, { ok: true, sent: 1, failed: 0, pruned: 0 }, artifact)).toEqual([]);
    for (const value of [{ ok: true }, { ok: true, sent: 0, failed: 1, pruned: 0 }, { ok: true, sent: 1, failed: 0, pruned: -1 }]) {
      expect(validate(response, value, artifact)).not.toEqual([]);
    }
    const failure = { $ref: "#/$defs/PushTestDeliveryFailure" };
    expect(validate(failure, { ok: false, sent: 0, failed: 1, pruned: 0 }, artifact)).toEqual([]);
    expect(validate(failure, { ok: false, sent: 0, failed: 0, pruned: 1 }, artifact)).toEqual([]);
    expect(validate(failure, { error: "delivery failed" }, artifact)).not.toEqual([]);
  });
  test("blob contracts describe binary authority and strict catalog/mutation envelopes", () => {
    const session = "11111111-1111-4111-8111-111111111111", digest = "a".repeat(64);
    const entry = { installationId: session, extensionId: "stage", package: { name: "stage", version: "1.0.0", digest }, enabled: true, documents: [] };
    const catalog = httpResponse("listInstalledExtensions");
    for (const blobs of [null, { maxBlobBytes: 1 }, { maxBlobBytes: 1048576 }]) expect(validate(catalog, { safeMode: false, installations: [{ ...entry, blobs }] }, artifact)).toEqual([]);
    for (const blobs of [{ maxBlobBytes: 0 }, { maxBlobBytes: 1048577 }, { maxBlobBytes: 1.5 }, { maxBlobBytes: 64, extra: true }]) expect(validate(catalog, { safeMode: false, installations: [{ ...entry, blobs }] }, artifact)).not.toEqual([]);
    const put = httpOperation("putExtensionBlob"), get = httpOperation("readExtensionBlob"), remove = httpOperation("deleteExtensionBlob");
    expect(put).toMatchObject({ route: "PUT /api/extensions/blobs/{extensionId}/{digest}", stable: true, auth: "jwt-when-configured", requestContentType: "application/octet-stream" });
    expect(get.response).toMatchObject({ type: "string", contentMediaType: "application/octet-stream" });
    const input = { extensionId: "stage", digest, session, body: "raw binary bytes" };
    expect(validate(put.request, input, artifact)).toEqual([]);
    expect(validate(put.request, { ...input, digest: "A".repeat(64) }, artifact)).not.toEqual([]);
    expect(validate(remove.request, { extensionId: "stage", digest, session: "name" }, artifact)).not.toEqual([]);
    expect(validate(get.request, { extensionId: "stage", digest, session }, artifact)).not.toEqual([]);
    expect(put.errors).toContain("413 ExtensionApiErrorEnvelope");
    expect(validate(put.response, { installationId: session, extensionId: "stage", digest, bytes: 64, created: true }, artifact)).toEqual([]);
    expect(validate(put.response, { installationId: session, extensionId: "stage", digest, bytes: 1048577, created: true }, artifact)).not.toEqual([]);
    expect(validate(remove.response, { digest, deleted: false }, artifact)).toEqual([]);
    expect(validate(remove.response, { digest, deleted: "false" }, artifact)).not.toEqual([]);
  });
  test("publishes the authenticated remote file routes with their success and error shapes", () => {
    const read = httpOperation("readRemoteFile");
    const write = httpOperation("writeRemoteFile");
    const edit = httpOperation("editRemoteFile");
    expect([read.route, write.route, edit.route]).toEqual(["POST /api/file/read", "POST /api/file/write", "POST /api/file/edit"]);
    for (const operation of [read, write, edit]) expect(operation.auth).toBe("jwt-when-configured");
    expect(validate(read.request, { path: "/srv/a.txt" }, artifact)).toEqual([]);
    expect(validate(read.request, { path: "/srv/a.txt", extra: 1 }, artifact)).not.toEqual([]);
    expect(validate(read.response, { ok: true, path: "/a", resolvedPath: "/b", size: 2, binary: false, encoding: "utf8", content: "hi" }, artifact)).toEqual([]);
    expect(validate(write.request, { path: "/a", encoding: "base64", content: "AA==", createOnly: true }, artifact)).toEqual([]);
    expect(validate(write.request, { path: "/a", encoding: "hex", content: "00" }, artifact)).not.toEqual([]);
    expect(validate(write.response, { ok: true, path: "/a", resolvedPath: "/a", size: 1, created: true }, artifact)).toEqual([]);
    expect(validate(edit.request, { path: "/a", old: "x", new: "", all: true }, artifact)).toEqual([]);
    expect(validate(edit.request, { path: "/a", old: "", new: "y" }, artifact)).not.toEqual([]);
    expect(validate(edit.response, { ok: true, path: "/a", resolvedPath: "/a", size: 1, replacements: 2 }, artifact)).toEqual([]);
    const envelope = resolveRef({ $ref: "#/$defs/RemoteFileErrorEnvelope" }, artifact);
    expect(validate(envelope, { error: "old text matched 3 times; expected exactly 1", code: "EDIT_MATCH_COUNT", matches: 3 }, artifact)).toEqual([]);
    expect(validate(envelope, { error: "x", code: "NOT_A_CODE" }, artifact)).not.toEqual([]);
    expect(edit.errors).toContain("409 RemoteFileErrorEnvelope");
  });

  test("publishes the authenticated remote exec route with its result and error shapes", () => {
    const exec = httpOperation("runRemoteCommand");
    expect(exec.route).toBe("POST /api/exec");
    expect(exec.auth).toBe("jwt-when-configured");
    expect(validate(exec.request, { argv: ["git", "status"], cwd: "/srv", timeoutSeconds: 30 }, artifact)).toEqual([]);
    expect(validate(exec.request, { argv: [], cwd: "/srv" }, artifact)).not.toEqual([]);
    expect(validate(exec.request, { argv: ["ls"], cwd: "/srv", timeoutSeconds: 601 }, artifact)).not.toEqual([]);
    expect(validate(exec.request, { argv: ["ls"], cwd: "/srv", env: { A: "1" } }, artifact)).not.toEqual([]);
    expect(validate(exec.response, {
      ok: true, cwd: "/srv", exitCode: null, signal: "SIGKILL", timedOut: true, durationMs: 5,
      stdout: "", stdoutEncoding: "utf8", stdoutBytes: 0, stdoutTruncated: false,
      stderr: "AA==", stderrEncoding: "base64", stderrBytes: 2000000, stderrTruncated: true,
    }, artifact)).toEqual([]);
    const envelope = resolveRef({ $ref: "#/$defs/RemoteExecErrorEnvelope" }, artifact);
    expect(validate(envelope, { error: "busy", code: "EXEC_BUSY", maxConcurrent: 4 }, artifact)).toEqual([]);
    expect(validate(envelope, { error: "x", code: "NOT_A_CODE" }, artifact)).not.toEqual([]);
    expect(exec.errors).toContain("429 RemoteExecErrorEnvelope");
    expect(exec.errors).toContain("401 ErrorEnvelope");
  });

  test("publishes the runtime asset route with extension ID and immutable package digest", () => {
    expect(httpOperation("getInstalledExtensionAsset").route).toBe("GET /api/extensions/assets/{extensionId}/{packageDigest}/{assetPath}");
  });

  test("publishes only narrow authenticated selected-peer extension read capabilities", () => {
    const current = JSON.parse(generateControlApiSchemaText()) as JsonObject;
    const http = current.http as JsonObject;
    const routes = {
      listSelectedPeerExtensions: "GET /api/extensions/peer/{machine}/catalog",
      readSelectedPeerExtensionAsset: "GET /api/extensions/peer/{machine}/assets/{extensionId}/{packageDigest}/{assetPath}",
      readSelectedPeerExtensionDocument: "GET /api/extensions/peer/{machine}/documents/{extensionId}/{documentId}",
      readSelectedPeerExtensionProject: "GET /api/extensions/peer/{machine}/project/git-status/{extensionId}",
      readSelectedPeerExtensionProjectGitDiff: "GET /api/extensions/peer/{machine}/project/git-diff/{extensionId}",
      readSelectedPeerExtensionBlob: "GET /api/extensions/peer/{machine}/blobs/{extensionId}/{digest}",
    };
    for (const [id, route] of Object.entries(routes)) {
      expect(http[id]).toMatchObject({ route, auth: "jwt-when-configured" });
      const request = (http[id] as JsonObject).request as JsonObject;
      expect((request.required as string[]).includes("machine")).toBe(true);
      expect(JSON.stringify(request)).not.toContain('"origin"');
    }
    expect(Object.values(http).filter(value => isObject(value) && String(value.route).includes('/api/extensions/peer/') && !String(value.route).startsWith('GET '))).toHaveLength(0);
  });

  test("publishes the opaque relay adapter contract", () => {
    const endpointOperation = httpOperation("operateVolatileTaskRelay");
    const peerTopology = httpOperation("resolveVerifiedVolatilePeer");
    const endpoint = resolveRef({ $ref: "#/$defs/RelayEndpoint" }, artifact);
    const relay = (endpoint.properties as JsonObject).relay as JsonObject;

    expect(endpointOperation.route).toBe("POST /api/task-relay/volatile-v1");
    expect(peerTopology.route).toBe("POST /api/task-relay/volatile-v1/resolve-peer");
    expect(resolveRef(peerTopology.request as JsonObject, artifact)).toMatchObject({
      required: ["profile", "epoch", "callerSession", "endpoint", "origin", "target"],
      properties: { origin: { $ref: "#/$defs/TailnetOrigin" } },
    });
    for (const retired of ["connectTaskRelay", "sendTaskRelayEnvelope", "getVolatilePeerIdentity"]) expect(artifact.http).not.toHaveProperty(retired);
    expect(JSON.stringify(artifact)).not.toContain('"durable-v2"');
    expect(JSON.stringify(artifact)).not.toContain("x-wolfpack-relay-signature");
    expect(relay).toMatchObject({ type: "string" });
    expect(String(relay.pattern)).toContain("wolfpack");
    expect(JSON.stringify(endpoint)).not.toContain("ts.net");
  });
});

describe("control api schema compatibility samples", () => {
  test("matches classifier compatibility for future additions and canonical Tailnet origins", () => {
    const response = httpResponse("getMachineHandshake");
    const candidate = {
      hostname: "peer.example.ts.net",
      tailnetNodeId: "n-peer",
      origin: "https://peer.example.ts.net",
      online: true,
    };
    const requiredCapabilities = [
      MACHINE_CAPABILITY.SESSIONS,
      MACHINE_CAPABILITY.TERMINAL_WEBSOCKET,
      MACHINE_CAPABILITY.PUSH_SUBSCRIPTION,
    ];
    const futureHandshake = {
      protocol: { name: "wolfpack-machine", major: 1, minor: 9, futureProtocolField: "allowed" },
      machine: {
        tailnetNodeId: candidate.tailnetNodeId,
        installationId: "2af8af29-c4fe-44f9-9a99-9a0e35952d74",
        displayName: "peer",
        origin: candidate.origin,
        futureMachineField: true,
      },
      wolfpack: { version: "1.7.0", futureWolfpackField: "allowed" },
      capabilities: [...requiredCapabilities, "future-capability"],
      futureHandshakeField: { allowed: true },
    };

    expect(classifyMachineHandshake(candidate, futureHandshake).kind).toBe("ready");
    expect(validate(response, futureHandshake, artifact)).toEqual([]);
    expect(validate(response, {
      ...futureHandshake,
      capabilities: [MACHINE_CAPABILITY.SESSIONS, MACHINE_CAPABILITY.TERMINAL_WEBSOCKET, "future-capability"],
    }, artifact)).not.toEqual([]);

    for (const capabilities of [
      [...futureHandshake.capabilities, MACHINE_CAPABILITY.SESSIONS],
      [
        ...requiredCapabilities,
        ...Array.from(
          { length: MACHINE_MAX_CAPABILITIES - requiredCapabilities.length + 1 },
          (_, index) => `future-capability-${index}`,
        ),
      ],
    ]) {
      const handshake = { ...futureHandshake, capabilities };
      expect(classifyMachineHandshake(candidate, handshake).kind).toBe("incompatible");
      expect(validate(response, handshake, artifact)).not.toEqual([]);
    }

    const malformedOrigin = {
      protocol: { name: "wolfpack-machine", major: 1, minor: 0 },
      machine: {
        tailnetNodeId: candidate.tailnetNodeId,
        installationId: "2af8af29-c4fe-44f9-9a99-9a0e35952d74",
        displayName: "peer",
        origin: "https://peer..example.ts.net",
      },
      wolfpack: { version: "1.7.0" },
      capabilities: requiredCapabilities,
    };
    const malformedCandidate = {
      ...candidate,
      hostname: "peer..example.ts.net",
      origin: "https://peer..example.ts.net",
    };

    expect(classifyMachineHandshake(malformedCandidate, malformedOrigin).kind).toBe("incompatible");
    expect(validate(response, malformedOrigin, artifact)).not.toEqual([]);
  });

  test("publishes canonical typed online and offline Tailnet candidate facts", () => {
    const operation = httpOperation("discoverTailnetCandidates");
    const response = httpResponse("discoverTailnetCandidates");
    const candidates = Array.from({ length: TAILNET_MAX_CANDIDATES }, (_, index) => ({
      hostname: `peer-${index}.example.ts.net`,
      tailnetNodeId: `n-peer-${index}`,
      origin: `https://peer-${index}.example.ts.net`,
      online: index % 2 === 0,
    }));

    expect(operation.route).toBe("GET /api/tailnet/v1/candidates");
    expect(validate(response, { candidates }, artifact)).toEqual([]);
    expect(validate(response, { candidates: [...candidates, candidates[0]] }, artifact)).not.toEqual([]);
    expect(validate(response, {
      candidates: [{ hostname: "online.example.ts.net", tailnetNodeId: "n-online", origin: "https://online.example.ts.net" }],
    }, artifact)).not.toEqual([]);
  });

  test("preserves the deprecated legacy discovery peer facade", () => {
    const operation = httpOperation("discoverPeers");
    const response = httpResponse("discoverPeers");
    const peers = [{
      hostname: "online.example.ts.net",
      url: "https://online.example.ts.net",
      name: "online.example.ts.net",
    }];

    expect(operation.route).toBe("GET /api/discover");
    expect(validate(response, { peers }, artifact)).toEqual([]);
    expect(validate(response, { candidates: [] }, artifact)).not.toEqual([]);
  });

  test("publishes the bounded authenticated server-directory browser contract", () => {
    const operation = httpOperation("browseDirectories");
    const request = httpRequest("browseDirectories");
    const response = httpResponse("browseDirectories");
    const directories = Array.from({ length: DIRECTORY_BROWSE_LIMIT }, (_, index) => ({
      name: `directory-${index}`,
      path: `/server/projects/directory-${index}`,
    }));

    expect(operation.route).toBe("GET /api/directories");
    expect(operation.auth).toBe("jwt-when-configured");
    expect(operation.errors).toEqual([
      "400 DirectoryBrowseErrorEnvelope",
      "403 DirectoryBrowseErrorEnvelope",
      "404 DirectoryBrowseErrorEnvelope",
      "422 DirectoryBrowseErrorEnvelope",
      "503 DirectoryBrowseErrorEnvelope",
    ]);
    expect(validate(
      (artifact.$defs as JsonObject).DirectoryBrowseErrorEnvelope,
      {
        error: "directory contains too many entries",
        code: "too_many_entries",
      },
      artifact,
    )).toEqual([]);
    expect(validate(
      (artifact.$defs as JsonObject).DirectoryBrowseErrorEnvelope,
      {
        error: "directory permission denied",
        code: "permission_denied",
      },
      artifact,
    )).toEqual([]);
    expect(validate(request, {}, artifact)).toEqual([]);
    expect(validate(request, { path: "/server/projects" }, artifact)).toEqual([]);
    expect(validate(request, { path: "relative/projects" }, artifact)).not.toEqual([]);
    expect(validate(response, {
      current: "/server/projects",
      parent: "/server",
      breadcrumbs: [
        { name: "/", path: "/" },
        { name: "server", path: "/server" },
        { name: "projects", path: "/server/projects" },
      ],
      directories,
    }, artifact)).toEqual([]);
    expect(validate(response, {
      current: "/",
      parent: null,
      breadcrumbs: [{ name: "/", path: "/" }],
      directories: [],
    }, artifact)).toEqual([]);
    expect(validate(response, {
      current: "/server/projects",
      parent: "/server",
      directories: [],
    }, artifact)).toEqual([]);
    expect(validate(response, {
      current: "/server/projects",
      parent: "/server",
      breadcrumbs: [{ name: "/", path: "/" }],
      directories: [...directories, { name: "overflow", path: "/server/projects/overflow" }],
    }, artifact)).not.toEqual([]);
    expect(validate(response, {
      current: "/server/projects",
      parent: "/server",
      breadcrumbs: Array.from({ length: DIRECTORY_BREADCRUMB_LIMIT + 1 }, (_, index) => ({
        name: `level-${index}`,
        path: `/level-${index}`,
      })),
      directories: [],
    }, artifact)).not.toEqual([]);
  });

  test("restricted launches require an existing project and interactive Pi on both creation APIs", () => {
    for (const [operation, field] of [["createSession", "cmd"], ["createTopLevelSession", "harness"]] as const) {
      const request = httpRequest(operation);
      const body = { project: "wolfpack", [field]: "pi", restricted: true };
      const chatgptApproval = "321afaae-5741-474a-864c-b972fb3b0459";
      expect(validate(request, { ...body, chatgptApproval }, artifact)).toEqual([]);
      expect(validate(request, { ...body, chatgptApproval: "bad" }, artifact)).not.toEqual([]);
      expect(validate(request, { project: "wolfpack", [field]: "pi", chatgptApproval }, artifact)).not.toEqual([]);
      expect(validate(request, body, artifact)).toEqual([]);
      expect(validate(request, { projectDir: "/work", [field]: "pi", restricted: true }, artifact)).toEqual([]);
      for (const extra of [{ [field]: "shell" }, { restricted: false }, { newProject: "new" }, { initialPrompt: "hello" }, { parentSession: "parent" }, { taskWorker: true }]) {
        expect(validate(request, { ...body, ...extra }, artifact)).not.toEqual([]);
      }
      expect(validate(request, { project: "wolfpack", restricted: true }, artifact)).not.toEqual([]);
    }
  });

  test("create-session request requires project or newProject", () => {
    const request = httpRequest("createSession");

    expect(validate(request, { cmd: "shell" }, artifact)).not.toEqual([]);
    expect(validate(request, { project: "wolfpack", cmd: "shell" }, artifact)).toEqual([]);
    expect(validate(request, {
      project: "wolfpack",
      cmd: "pi",
      sessionName: "pi-main-sub-agent",
      parentSession: "pi-main",
      initialPrompt: "perform differential review only",
    }, artifact)).toEqual([]);
    expect((request.properties as JsonObject).parentSession).toEqual({ $ref: "#/$defs/SessionName" });
    expect((request.properties as JsonObject).initialPrompt).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 32768,
    });
    expect(validate(request, { newProject: "fresh-app" }, artifact)).toEqual([]);
    expect(validate(request, {
      newProject: "fresh-app",
      newProjectParent: "/srv/worktrees",
    }, artifact)).toEqual([]);
    expect((request as { readonly dependentRequired?: unknown }).dependentRequired).toEqual({
      chatgptApproval: ["restricted"],
      newProjectParent: ["newProject"],
    });
    expect(validate(request, {
      project: "wolfpack",
      newProject: "fresh-app",
    }, artifact)).toEqual([]);
    expect(validate(request, { projectDir: "/srv/worktrees/alpha", cmd: "pi" }, artifact)).toEqual([]);
    expect(validate(request, {
      project: "wolfpack",
      projectDir: "/srv/worktrees/alpha",
      cmd: "pi",
    }, artifact)).not.toEqual([]);
    expect(validate(request, {
      projectDir: "/srv/worktrees/alpha",
      newProject: "fresh-app",
    }, artifact)).not.toEqual([]);
  });

  test("atomic prompt wait publishes the output-only predicate and every phase-1 outcome", () => {
    const operation = httpOperation("promptSessionAndWaitForOutput");
    const request = httpRequest("promptSessionAndWaitForOutput");
    const response = httpResponse("promptSessionAndWaitForOutput");

    expect(operation.auth).toBe("jwt-when-configured");
    expect(resolveRef((request.properties as JsonObject).session as JsonObject, artifact)).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: SESSION_PROMPT_SELECTOR_MAX_CHARS,
    });
    expect(operation.errors).toContain("413 ErrorEnvelope");
    expect(validate(request, {
      session: "id-alpha",
      prompt: "run the check",
      outputContains: "READY",
      noEnter: false,
      timeoutMs: 250,
    }, artifact)).toEqual([]);
    expect(validate(request, {
      session: "id-alpha",
      prompt: "run the check",
      agentState: "idle",
    }, artifact)).not.toEqual([]);

    for (const outcome of [
      "matched",
      "timed_out",
      "target_exited",
      "target_unavailable",
      "target_replaced",
      "replay_gap",
      "backend_unavailable",
    ]) {
      expect(validate(response, {
        ok: outcome === "matched",
        session: "alpha",
        sessionId: "id-alpha",
        outcome,
        outputBoundarySeq: "42",
      }, artifact), outcome).toEqual([]);
    }
  });

  test("provider readiness publishes the authenticated discriminated response", () => {
    const operation = httpOperation("listProviderReadiness");
    const response = httpResponse("listProviderReadiness");

    expect(operation.auth).toBe("jwt-when-configured");
    expect(validate(response, {
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          command: "codex",
          status: "installed",
          executablePath: "/opt/homebrew/bin/codex",
          version: "codex-cli 7.6.5",
          authStatus: "unknown",
          loginCommand: "codex login",
        },
        {
          id: "gemini",
          displayName: "Gemini CLI",
          command: "gemini",
          status: "missing",
          installGuidance: "npm install -g @google/gemini-cli",
        },
      ],
    }, artifact)).toEqual([]);
  });

  test("autonomy is an explicit top-level Pi, Claude or Codex opt-in", () => {
    for (const [operation, field] of [["createSession", "cmd"], ["createTopLevelSession", "harness"]]) {
      const request = httpRequest(operation);
      const optIn = { project: "demo", autonomous: true };
      for (const command of [undefined, "pi", "claude", "codex"]) {
        expect(validate(request, { ...optIn, ...(command && { [field]: command }) }, artifact)).toEqual([]);
      }
      expect(validate(request, { project: "demo", [field]: "pi", autonomous: false }, artifact)).toEqual([]);
      for (const invalid of [{ autonomous: "false" }, { [field]: "shell" }, { [field]: "pi-wrapper" }, { parentSession: "parent" }]) {
        expect(validate(request, { ...optIn, ...invalid }, artifact)).not.toEqual([]);
      }
    }
    expect(validate(httpRequest("createTopLevelSession"), {
      projectDir: "/demo", harness: "pi", taskWorker: true, autonomous: true,
    }, artifact)).not.toEqual([]);
    expect(validate(httpRequest("openSession"), {
      project: "demo", harness: "pi", parentSession: "parent", autonomous: true,
    }, artifact)).not.toEqual([]);
  });

  test("top-level session creation accepts shell without widening child-agent harnesses", () => {
    const request = httpRequest("createTopLevelSession");

    expect(validate(request, { project: "wolfpack", harness: "shell" }, artifact)).toEqual([]);
    expect(validate(request, { project: "wolfpack", harness: "future-agent" }, artifact)).not.toEqual([]);
    expect((artifact.$defs as JsonObject).CreatableHarness).toEqual({
      enum: ["shell", "pi", "claude", "codex", "gemini", "cursor"],
    });
  });

  test("next-session-name publishes unavailable filesystem failures", () => {
    expect(httpOperation("nextSessionName").errors).toEqual([
      "400 ErrorEnvelope",
      "404 ErrorEnvelope",
      "503 ErrorEnvelope",
    ]);
  });

  test("next-session-name accepts exactly one existing or future project selector", () => {
    const request = httpRequest("nextSessionName");

    expect(validate(request, { project: "wolfpack" }, artifact)).toEqual([]);
    expect(validate(request, { projectDir: "/worktrees/wolfpack" }, artifact)).toEqual([]);
    expect(validate(request, { newProject: "fresh-app" }, artifact)).toEqual([]);
    expect(validate(request, {
      project: "wolfpack",
      newProject: "fresh-app",
    }, artifact)).not.toEqual([]);
    expect(validate(request, {
      projectDir: "/worktrees/wolfpack",
      newProject: "fresh-app",
    }, artifact)).not.toEqual([]);
  });

  test("launch contracts accept one explicit absolute project directory selector", () => {
    const explicit = { projectDir: "/worktrees/path with spaces" };

    expect(validate(httpRequest("createTopLevelSession"), explicit, artifact)).toEqual([]);
    expect(validate(httpRequest("openSession"), {
      ...explicit,
      parentSession: "pi-main",
    }, artifact)).toEqual([]);
    expect(validate(httpRequest("createSession"), explicit, artifact)).toEqual([]);
    expect(validate(httpRequest("nextSessionName"), explicit, artifact)).toEqual([]);
    expect(validate(httpRequest("createTopLevelSession"), {
      project: "wolfpack",
      projectDir: "/worktrees/wolfpack",
    }, artifact)).not.toEqual([]);
    expect(validate(httpRequest("createTopLevelSession"), {
      projectDir: "relative/project",
    }, artifact)).not.toEqual([]);
  });

  test("session-open accepts only openable child harnesses in ordinary and worker requests", () => {
    const request = httpRequest("openSession");
    const ordinary = { project: "wolfpack", parentSession: "pi-main" };
    const worker = { projectDir: "/worktrees/wolfpack", parentSession: "claude-main", taskWorker: true };
    for (const harness of ["pi", "claude", "codex", "gemini", "cursor"]) {
      expect(validate(request, { ...ordinary, harness }, artifact), harness).toEqual([]);
    }
    expect(validate(request, { ...worker, harness: "pi" }, artifact)).toEqual([]);
    for (const harness of ["shell", "bogus", "custom", "", null, 42]) {
      expect(validate(request, { ...ordinary, harness }, artifact)).not.toEqual([]);
      expect(validate(request, { ...worker, harness }, artifact)).not.toEqual([]);
    }
    expect((request.properties as JsonObject).harness).toMatchObject({ $ref: "#/$defs/OpenableHarness" });
  });

  test("post-launch parent failures include the created identity and cleanup together", () => {
    const schema = resolveRef({ $ref: "#/$defs/SessionOpenRecoveryError" }, artifact);
    const error = { error: "parent changed", code: "PARENT_SESSION_CHANGED", createdSession: { session: "kid", sessionId: "kid-id" } };
    for (const cleanup of ["completed", "unconfirmed", "retained"]) {
      expect(validate(schema, { ...error, cleanup }, artifact)).toEqual([]);
    }
    expect(validate(schema, error, artifact)).not.toEqual([]);
  });

  test("session-open publishes a strict ordinary-auth request and deterministic success", () => {
    const operation = httpOperation("openSession");
    const request = httpRequest("openSession");

    expect(operation.auth).toBe("jwt-when-configured");
    expect(validate(request, {
      project: "wolfpack",
      parentSession: "pi-main",
      model: "openrouter/anthropic/claude-sonnet-4",
      initialPrompt: "perform differential review only",
    }, artifact)).toEqual([]);
    expect(validate(request, {
      project: "wolfpack",
      parentSession: "pi-main",
      cmd: "claude",
    }, artifact)).not.toEqual([]);
    expect(validate(request, {
      project: "wolfpack",
      parentSession: "pi-main",
      sessionName: "override",
    }, artifact)).toEqual([]);
    expect((request.properties as JsonObject).model).toEqual({
      type: "string",
      minLength: 1,
      maxLength: SESSION_OPEN_MAX_MODEL_LENGTH,
      description: "Opaque model pattern or ID passed to the pi or claude child as --model",
    });
    expect(validate(request, {
      project: "wolfpack",
      parentSession: "pi-main",
      model: "x".repeat(SESSION_OPEN_MAX_MODEL_LENGTH + 1),
    }, artifact)).not.toEqual([]);
    expect((request.properties as JsonObject).initialPrompt).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 32768,
    });
    expect(validate(httpResponse("openSession"), {
      ok: true,
      session: "pi-main-sub-agent",
      sessionId: "11111111-1111-1111-1111-111111111111",
      project: "wolfpack",
      harness: "pi",
    }, artifact)).toEqual([]);
  });

  test("both launch contracts accept a plan but never with an initial prompt", () => {
    for (const [operationId, selector] of [
      ["createTopLevelSession", { project: "wolfpack", harness: "pi" }],
      ["openSession", { project: "wolfpack", parentSession: "pi-main" }],
    ] as const) {
      const request = httpRequest(operationId);
      expect(validate(request, { ...selector, plan: { path: ".plans/000-task.md" } }, artifact), operationId).toEqual([]);
      expect(validate(request, { ...selector, plan: { path: ".plans/000-task.md" }, initialPrompt: "x" }, artifact), operationId).not.toEqual([]);
    }
  });

  test("publishes opt-in task-worker readiness on both launch contracts", () => {
    const endpoint = { relay: "wolfpack-pi-tasks-v2", id: "e4ef9a6c-90e2-4e08-a74e-904a2e4f59f5" };
    const topLevel = httpRequest("createTopLevelSession");
    const child = httpRequest("openSession");

    for (const request of [topLevel, child]) {
      expect(validate(request, {
        projectDir: "/worktrees/wolfpack",
        ...(request === child && { parentSession: "pi-main" }),
        taskWorker: true,
        readinessTimeoutMs: 30_000,
      }, artifact)).toEqual([]);
      expect(validate(request, {
        projectDir: "/worktrees/wolfpack",
        ...(request === child && { parentSession: "pi-main" }),
        taskWorker: true,
        readinessTimeoutMs: 60_001,
      }, artifact)).not.toEqual([]);
    }
    expect(validate(httpResponse("createTopLevelSession"), {
      ok: true,
      session: "worker",
      sessionId: "worker-id",
      project: "wolfpack",
      harness: "pi",
      taskEndpoint: endpoint,
    }, artifact)).toEqual([]);
  });

  test("publishes task-worker policy bounds without shrinking mandatory diagnostics", () => {
    const override = resolveRef({ $ref: "#/$defs/TaskWorkerPolicyOverride" }, artifact);
    const diagnostics = resolveRef({ $ref: "#/$defs/TaskWorkerPolicyDiagnostics" }, artifact);
    const overrideProperties = override.properties as JsonObject;
    const diagnosticsProperties = diagnostics.properties as JsonObject;
    const extensions = overrideProperties.extensions as JsonObject;
    const env = overrideProperties.env as JsonObject;
    const diagnosticExtensions = diagnosticsProperties.extensions as JsonObject;
    const diagnosticEnvKeys = diagnosticsProperties.envKeys as JsonObject;
    const sources = diagnosticsProperties.sources as JsonObject;
    const sourceEnv = (sources.properties as JsonObject).env as JsonObject;

    expect(extensions).toMatchObject({
      maxItems: 32,
      items: { type: "string", minLength: 1, maxLength: 4_096, pattern: "^/" },
    });
    expect(validate(override, { extensions: Array.from({ length: 32 }, () => "/worker.ts") }, artifact)).toEqual([]);
    expect(validate(override, { extensions: Array.from({ length: 33 }, () => "/worker.ts") }, artifact)).not.toEqual([]);
    expect(env).toMatchObject({
      maxProperties: 64,
      propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
      additionalProperties: { anyOf: [{ type: "string", maxLength: 8_192 }, { type: "null" }] },
    });
    expect(diagnosticExtensions).toMatchObject({ maxItems: 33 });
    expect(diagnosticEnvKeys).toMatchObject({
      maxItems: 64,
      items: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
    });
    expect(sourceEnv).toMatchObject({
      maxProperties: 64,
      propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
    });
  });

  test("uses Unicode code points for task-worker policy string limits", () => {
    const override = resolveRef({ $ref: "#/$defs/TaskWorkerPolicyOverride" }, artifact);
    const exactEnvValue = "x".repeat(8_191) + "😀";
    const overEnvValue = exactEnvValue + "😀";
    const reviewerEnvValue = "😀".repeat(4_097);
    const exactExtension = "/" + "x".repeat(4_094) + "😀";
    const overExtension = exactExtension + "😀";

    expect(validate(override, { env: { VALUE: exactEnvValue }, extensions: [exactExtension] }, artifact)).toEqual([]);
    expect(validate(override, { env: { REVIEWER: reviewerEnvValue } }, artifact)).toEqual([]);
    expect(validate(override, { env: { VALUE: overEnvValue } }, artifact)).not.toEqual([]);
    expect(validate(override, { extensions: [overExtension] }, artifact)).not.toEqual([]);
    const validPrototypeEnv = Object.fromEntries([["__proto__", "ok"], ["constructor", "ok"]]);
    const overlengthPrototypeEnv = Object.fromEntries([["__proto__", overEnvValue], ["constructor", overEnvValue]]);
    expect(validate(override, { env: validPrototypeEnv }, artifact)).toEqual([]);
    expect(validate(override, { env: overlengthPrototypeEnv }, artifact)).not.toEqual([]);
  });

  test("models task-worker mode exclusions and recovery errors", () => {
    const topLevel = httpRequest("createTopLevelSession");
    const child = httpRequest("openSession");

    for (const request of [topLevel, child]) {
      const parent = request === child ? { parentSession: "pi-main" } : {};
      expect(validate(request, {
        project: "wolfpack",
        ...parent,
        taskWorker: true,
      }, artifact)).not.toEqual([]);
      expect(validate(request, {
        projectDir: "/worktrees/wolfpack",
        ...parent,
        taskWorker: true,
        initialPrompt: "do not run",
      }, artifact)).not.toEqual([]);
      expect(validate(request, {
        projectDir: "/worktrees/wolfpack",
        ...parent,
        readinessTimeoutMs: 100,
      }, artifact)).not.toEqual([]);
    }
    expect(validate(topLevel, {
      projectDir: "/worktrees/wolfpack",
      harness: "shell",
      taskWorker: true,
    }, artifact)).not.toEqual([]);

    const readinessError = resolveRef({ $ref: "#/$defs/TaskWorkerLaunchErrorEnvelope" }, artifact);
    expect(validate(readinessError, {
      error: "task worker did not become ready",
      code: "TASK_WORKER_NOT_READY",
      createdSession: { session: "worker", sessionId: "worker-id" },
      cleanup: "unconfirmed",
    }, artifact)).toEqual([]);
  });

  test("item report selectors reject unpaired conflict fields and client paths", () => {
    const request = httpRequest("continuation_artifact");
    const id = Bun.randomUUIDv7();
    const fields = { id, owner: id, revision: 1, itemId: "result", status: "completed", digest: "a".repeat(64) };
    expect(validate(request, fields, artifact)).toEqual([]);
    expect(validate(request, { ...fields, decisionId: id, reportIndex: 0 }, artifact)).toEqual([]);
    for (const extra of [{ decisionId: id }, { reportIndex: 0 }, { resultRef: "/tmp/result" }]) {
      expect(validate(request, { ...fields, ...extra }, artifact)).not.toEqual([]);
    }
  });

  test("agent runtime acknowledgement request is typed", () => {
    const keep = { sessionId: Bun.randomUUIDv7(), transitionSequence: 3, keep: true };
    expect(validate(httpRequest("ackAgentRuntimeState"), keep, artifact)).toEqual([]);
    expect(validate(httpRequest("ackAgentRuntimeState"), { ...keep, sessionId: "broker-child" }, artifact)).not.toEqual([]);
    expect(validate(httpRequest("ackAgentRuntimeState"), {
      sessionId: "broker-child",
      transitionSequence: 3,
    }, artifact)).toEqual([]);
    expect(validate(httpResponse("ackAgentRuntimeState"), {
      ok: true,
      runtimeState: {
        state: "needs-input",
        authority: "manifest",
        freshness: "fresh",
        source: "local-manifest",
        label: "structured manifest",
        stale: false,
        observedAt: "2026-07-11T00:00:00Z",
        changedAt: "2026-07-11T00:00:00Z",
        transitionSequence: 3,
        acknowledgedAt: "2026-07-11T00:01:00Z",
        acknowledgedSequence: 3,
        unseen: false,
      },
    }, artifact)).toEqual([]);
  });

  test("session status requires machine-readable preflight fields", () => {
    const response = httpResponse("getSessionStatus");

    expect(validate(response, {
      ok: true,
      session: "wolf-1-sub-agent",
      sessionId: "broker-child",
      state: "active",
      projectPath: "/repo/wolf-1",
      harness: "pi",
    }, artifact)).toEqual(expect.arrayContaining([
      "$.selector is required",
      "$.project is required",
      "$.projectDir is required",
      "$.terminal is required",
    ]));
  });

  test("session status publishes one closed failure envelope", () => {
    const failureSchema = { $ref: "#/$defs/SessionStatusFailure" };

    expect(validate(failureSchema, {
      ok: false,
      selector: "dead-agent",
      session: "dead-agent",
      sessionId: "broker-dead",
      terminal: { exists: true, alive: false, status: "dead" },
      error: { code: "SESSION_DEAD", message: "session is not alive" },
    }, artifact)).toEqual([]);
    expect(validate(failureSchema, {
      ok: false,
      error: { code: "BROKER_SAID_SOMETHING", message: "unbounded prose" },
    }, artifact)).not.toEqual([]);
  });

  test("representative http responses satisfy generated schemas", () => {
    const samples: Array<[string, unknown]> = [
      ["getInfo", { name: "devbox", version: "1.6.6", machineId: "018f6b48-4b1c-7000-8000-000000000001" }],
      ["listSessions", { sessions: [{
        name: "wolf-1-sub-agent",
        lastLine: "",
        triage: "idle",
        outputSequence: "42",
        identity: {
          wolfpackSessionId: "broker-child",
          wolfpackSessionName: "wolf-1-sub-agent",
          projectPath: "/repo/wolf-1",
          agentKind: "pi",
          createdAt: "2026-07-11T00:00:00Z",
          updatedAt: "2026-07-11T00:00:00Z",
          parentSession: {
            wolfpackSessionId: "broker-parent",
            wolfpackSessionName: "wolf-1",
          },
        },
        runtimeState: {
          state: "idle",
          authority: "fallback",
          freshness: "fresh",
          source: "screen-fallback",
          label: "bounded activity idle",
          stale: false,
          observedAt: "2026-07-11T00:00:00Z",
          changedAt: "2026-07-11T00:00:00Z",
          transitionSequence: 1,
          unseen: true,
        },
      }] }],
      ["getSettings", {
        settings: { agentCmd: "shell", cmds: [{ cmd: "shell", enabled: true }], quietAlerts: DEFAULT_QUIET_ALERT_POLICY },
        effective: { agentCmd: "shell", cmds: ["shell"] },
      }],
      ["getSessionStatus", {
        ok: true,
        selector: "broker-child",
        session: "wolf-1-sub-agent",
        sessionId: "broker-child",
        state: "active",
        project: "wolf-1",
        projectPath: "/repo/wolf-1",
        projectDir: "/repo/wolf-1",
        harness: "pi",
        terminal: { exists: true, alive: true, status: "ready" },
      }],
    ];

    for (const [operationId, payload] of samples) {
      expect(validate(httpResponse(operationId), payload, artifact), operationId).toEqual([]);
    }
  });

  test("standalone task payload limits late-terminal original types to terminals", () => {
    const payload = { $ref: "#/$defs/TaskEventPayload" };
    const terminalLate = { kind: "late_terminal", originalType: "task.failed", originalEventId: "018f6b48-4b1c-7000-8000-000000000011" };

    expect(validate(payload, terminalLate, artifact)).toEqual([]);
    expect(validate(payload, { ...terminalLate, originalType: "task.created" }, artifact)).not.toEqual([]);
  });

  test("task event schemas reject actor, payload, provenance, and canonical mismatches", () => {
    const input = { $ref: "#/$defs/TaskEventInput" };
    const canonical = { $ref: "#/$defs/CanonicalTaskEvent" };
    const inputCompletion = {
      id: "018f6b48-4b1c-7000-8000-000000000010",
      taskId: "018f6b48-4b1c-7000-8000-000000000001",
      type: "task.completed",
      actor: "receiver",
      occurredAt: "2026-08-03T00:00:00.000Z",
      payload: { kind: "none" },
      completion: { summary: "finished", artifacts: [{ path: "result.json" }] },
    };
    const canonicalCompletion = {
      ...inputCompletion,
      source: { machine: "machine-b", sessionId: "receiver" },
      destination: { machine: "machine-a", sessionId: "parent" },
      sequence: "1",
      completion: {
        summary: "finished",
        artifacts: [{ machine: "machine-b", project: "receiver-project", path: "result.json" }],
        warnings: [],
      },
    };

    expect(validate(input, inputCompletion, artifact)).toEqual([]);
    expect(validate(canonical, canonicalCompletion, artifact)).toEqual([]);
    const parentCancelled = { ...inputCompletion, type: "task.cancelled", actor: "parent", completion: undefined };
    const senderFailed = { ...inputCompletion, type: "task.failed", actor: "sender" };
    const lateTerminal = { ...inputCompletion, type: "task.late_terminal", actor: "sender", completion: undefined, payload: { kind: "late_terminal", originalType: "task.failed", originalEventId: "018f6b48-4b1c-7000-8000-000000000011" } };
    const { completion: _completion, ...lateTerminalWithoutCompletion } = lateTerminal;
    const canonicalLateTerminal = { ...lateTerminalWithoutCompletion, source: { machine: "machine-a", sessionId: "sender" }, destination: { machine: "machine-b", sessionId: "receiver" }, sequence: "2" };

    expect(validate(input, { ...inputCompletion, actor: "parent" }, artifact)).not.toEqual([]);
    expect(validate(input, { ...inputCompletion, payload: { kind: "delivery_failure", code: "OFFLINE", message: "offline" } }, artifact)).not.toEqual([]);
    expect(validate(input, { ...inputCompletion, completion: canonicalCompletion.completion }, artifact)).not.toEqual([]);
    expect(validate(input, parentCancelled, artifact)).not.toEqual([]);
    expect(validate(input, senderFailed, artifact)).toEqual([]);
    expect(validate(input, lateTerminal, artifact)).not.toEqual([]);
    expect(validate(canonical, { ...canonicalCompletion, actor: "parent" }, artifact)).not.toEqual([]);
    expect(validate(canonical, { ...canonicalCompletion, completion: inputCompletion.completion }, artifact)).not.toEqual([]);
    expect(validate(canonical, { ...canonicalLateTerminal, payload: { ...canonicalLateTerminal.payload, originalType: "task.created" } }, artifact)).not.toEqual([]);
    expect(validate(canonical, canonicalLateTerminal, artifact)).toEqual([]);
  });

  test("representative websocket control messages satisfy generated schemas", () => {
    const samples: Array<[string, unknown]> = [
      ["attach", { type: "attach", cols: 120, rows: 40, prefillMode: "full" }],
      ["resize", { type: "resize", resizeId: 1, cols: 100, rows: 30 }],
      ["layout_stable", { type: "layout_stable", cols: 100, rows: 30 }],
      ["take_control", { type: "take_control" }],
      ["attach_ack", { type: "attach_ack", capabilities: ["ordered-resize-ack"] }],
      ["attach_ack", { type: "attach_ack" }], // same-major peer without ordered resize support
      ["resize_ack", { type: "resize_ack", resizeId: 1, cols: 100, rows: 30 }],
      ["prefill_done", { type: "prefill_done" }],
      ["prefill_viewport", { type: "prefill_viewport" }],
      ["pty_ready", { type: "pty_ready" }],
      ["viewer_conflict", { type: "viewer_conflict" }],
      ["control_granted", { type: "control_granted" }],
      ["sub_session_opened", {
        type: "sub_session_opened",
        parentSession: "pi-main",
        session: "pi-main-sub-agent",
      }],
    ];

    for (const [messageName, payload] of samples) {
      expect(validate(wsMessage(messageName), payload, artifact), messageName).toEqual([]);
    }
  });

});
