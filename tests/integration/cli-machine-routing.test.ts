import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { MACHINE_CAPABILITY } from "../../src/tailnet-machine-contract.ts";
import type { Subprocess } from "bun";

const root = process.cwd();
const cliEntry = join(root, "src/cli/index.ts");
const ORIGIN = "https://peer.example.ts.net";
const JWT_SECRET = randomBytes(32).toString("hex");
const tempHomes: string[] = [];

function handshake(origin = ORIGIN): object {
  return {
    protocol: { name: "wolfpack-machine", major: 1, minor: 0 },
    machine: {
      tailnetNodeId: "n-peer",
      installationId: "2af8af29-c4fe-44f9-9a99-9a0e35952d74",
      displayName: "peer",
      origin,
    },
    wolfpack: { version: "1.7.0" },
    capabilities: [MACHINE_CAPABILITY.SESSIONS],
  };
}

/**
 * A slow pipe consumer: waits 100 ms, then reads 4 KiB every 2 ms and prints the byte count
 * and SHA-256 of everything it received. Ordinary backpressure, not a timing race.
 */
const SLOW_READER = `
  import { readSync } from "node:fs";
  import { createHash } from "node:crypto";
  Bun.sleepSync(100);
  const hash = createHash("sha256"), chunk = Buffer.alloc(4096);
  let bytes = 0;
  for (;;) {
    let read;
    try { read = readSync(0, chunk, 0, chunk.length, null); }
    catch (error) { if (error.code === "EAGAIN") { Bun.sleepSync(2); continue; } throw error; }
    if (read === 0) break;
    hash.update(chunk.subarray(0, read)); bytes += read;
    Bun.sleepSync(2);
  }
  process.stdout.write(JSON.stringify({ bytes, sha256: hash.digest("hex") }));
`;

interface CliOptions {
  /** Pipe the CLI's stdout into a slow reader; its exit code goes to this file. */
  readonly slowPipeExitFile?: string;
}

function spawnCli(args: readonly string[], fixtureUrl: string, options: CliOptions = {}): Subprocess<"ignore", "pipe", "pipe"> {
  const home = mkdtempSync(join(tmpdir(), "wolfpack-remote-cli-"));
  tempHomes.push(home);
  mkdirSync(join(home, ".wolfpack"), { recursive: true });
  writeFileSync(join(home, ".wolfpack", "config.json"), JSON.stringify({
    devDir: root,
    port: 18790,
    tailscaleHostname: "local.example.ts.net",
  }));
  const preload = join(home, "remote-fetch-preload.ts");
  writeFileSync(preload, `
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== ${JSON.stringify(ORIGIN)}) {
        throw new Error("unexpected non-remote request: " + String(input));
      }
      return nativeFetch(${JSON.stringify(fixtureUrl)} + url.pathname + url.search, init);
    };
  `);
  const cli = [process.execPath, "--preload", preload, cliEntry, ...args];
  let argv = cli;
  if (options.slowPipeExitFile !== undefined) {
    const reader = join(home, "slow-reader.ts");
    writeFileSync(reader, SLOW_READER);
    // $0 = exit file, $1 = bun, $2 = reader, the rest = the CLI argv.
    argv = ["/bin/sh", "-c", 'exit_file=$0; bun=$1; reader=$2; shift 2; { "$@"; echo $? > "$exit_file"; } | "$bun" "$reader"',
      options.slowPipeExitFile, process.execPath, reader, ...cli];
  }
  return Bun.spawn(argv, {
    cwd: root,
    env: {
      ...process.env,
      HOME: home,
      WOLFPACK_DIR: join(home, ".wolfpack"),
      NO_COLOR: "1",
      WOLFPACK_JWT_SECRET: JWT_SECRET,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

afterEach(() => {
  for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("remote machine cli network boundary", () => {
  test.each(["put-blob", "delete-blob"])("extension-data %s help bypasses machine resolution", async action => {
    const child = spawnCli(["--machine", "peer", "extension-data", action, "--help"], "http://127.0.0.1:1");
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(0); expect(stdout).toContain(`extension-data ${action}`); expect(stderr).toBe("");
  });
  test("routes blob mutations through verified machine handshake and authenticated binary requests", async () => {
    const session = "11111111-1111-4111-8111-111111111111", bytes = Buffer.from([0, 255, 1]);
    const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
    const home = mkdtempSync(join(tmpdir(), "wolfpack-blob-cli-")); tempHomes.push(home);
    const file = join(home, "fixture.bin"); writeFileSync(file, bytes);
    const paths: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const url = new URL(request.url); paths.push(`${request.method} ${url.pathname}`);
      expect(request.headers.get("authorization")).toMatch(/^Bearer /);
      if (url.pathname === "/api/machine") return Response.json(handshake());
      if (url.pathname === "/api/extensions") return Response.json({ safeMode: false, installations: [{ extensionId: "stage", enabled: true, blobs: { maxBlobBytes: 64 } }] });
      expect(url.pathname).toBe(`/api/extensions/blobs/stage/${digest}`); expect(url.searchParams.get("session")).toBe(session);
      if (request.method === "PUT") { expect(request.headers.get("content-type")).toBe("application/octet-stream"); expect(Buffer.from(await request.arrayBuffer())).toEqual(bytes); return Response.json({ digest, bytes: bytes.length, created: true }, { status: 201 }); }
      expect(request.method).toBe("DELETE"); return Response.json({ digest, deleted: true });
    } });
    try {
      for (const action of ["put-blob", "delete-blob"]) {
        const args = action === "put-blob" ? ["--file", file] : ["--digest", digest];
        const child = spawnCli(["--machine", "peer", "extension-data", action, "stage", "--session", session, ...args, "--json"], `http://127.0.0.1:${server.port}`);
        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect(code).toBe(0); expect(stderr).toBe(""); expect(JSON.parse(stdout).digest).toBe(digest); expect(JSON.parse(stdout).machine).toEqual((handshake() as { machine: object }).machine);
      }
      expect(paths).toEqual(["GET /api/machine", "GET /api/extensions", `PUT /api/extensions/blobs/stage/${digest}`, "GET /api/machine", `DELETE /api/extensions/blobs/stage/${digest}`]);
    } finally { server.stop(true); }
  });
  test.each([undefined, "321afaae-5741-474a-864c-b972fb3b0459"])("restricted Pi forwards the explicit restriction once without fallback (approval: %s)", async chatgptApproval => {
    const launches: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/machine") return Response.json(handshake());
        launches.push(await request.json());
        return Response.json({ error: "unavailable", code: "RESTRICTED_PI_UNAVAILABLE" }, { status: 503 });
      },
    });
    try {
      const child = spawnCli([
        "--machine", "peer", "session", "create", "project", "--harness", "pi", "--restricted", "--json",
        ...(chatgptApproval ? ["--chatgpt-approval", chatgptApproval] : []),
      ], `http://127.0.0.1:${server.port}`);
      const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      expect(launches).toEqual([{ project: "project", harness: "pi", restricted: true, ...(chatgptApproval && { chatgptApproval }) }]);
      expect(code).not.toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ ok: false, error: { code: "RESTRICTED_PI_UNAVAILABLE" } });
    } finally {
      server.stop(true);
    }
  });

  test("authenticates the handshake and mutation, preserves sessionId, and emits canonical machine identity", async () => {
    const requests: Array<{ readonly path: string; readonly authorization: string | null }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        requests.push({ path: url.pathname, authorization: request.headers.get("authorization") });
        if (url.pathname === "/api/machine") return Response.json(handshake());
        if (url.pathname === "/api/session-create") {
          return Response.json({
            ok: true,
            session: "project",
            sessionId: "server-owned-session-id",
            project: "project",
            harness: "pi",
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    try {
      const child = spawnCli([
        "--machine", "peer", "session", "create", "project", "--harness", "pi", "--json",
      ], `http://127.0.0.1:${server.port}`);
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      expect(exitCode).toBe(0);
      expect(stderr).toBe("");
      expect(requests.map(({ path }) => path)).toEqual(["/api/machine", "/api/session-create"]);
      expect(requests.every(({ authorization }) => authorization?.startsWith("Bearer ") === true)).toBe(true);
      const output = JSON.parse(stdout);
      expect(output.sessionId).toBe("server-owned-session-id");
      expect(output.machine).toEqual((handshake() as { readonly machine: object }).machine);
    } finally {
      server.stop(true);
    }
  });

  for (const command of ["list", "ls"] as const) {
    test(`routes the ${command} alias through handshake verification`, async () => {
      const paths: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const path = new URL(request.url).pathname;
          paths.push(path);
          if (path === "/api/machine") return Response.json(handshake());
          if (path === "/api/session-control/list") return Response.json({ sessions: [] });
          return new Response("unexpected", { status: 500 });
        },
      });

      try {
        const child = spawnCli(["--machine", "peer", command, "--json"], `http://127.0.0.1:${server.port}`);
        const [exitCode, stdout] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
        ]);

        expect(exitCode).toBe(0);
        expect(paths).toEqual(["/api/machine", "/api/session-control/list"]);
        expect(JSON.parse(stdout).machine).toEqual((handshake() as { readonly machine: object }).machine);
      } finally {
        server.stop(true);
      }
    });
  }

  test("routes file commands through the verified machine handshake with authentication", async () => {
    const requests: Array<{ readonly path: string; readonly authorization: string | null; readonly body: unknown }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        requests.push({ path: url.pathname, authorization: request.headers.get("authorization"), body: request.method === "POST" ? await request.json() : null });
        if (url.pathname === "/api/machine") return Response.json(handshake());
        if (url.pathname === "/api/file/read") return Response.json({ ok: true, path: "/srv/a.txt", resolvedPath: "/srv/a.txt", size: 2, binary: false, encoding: "utf8", content: "hi" });
        return new Response("unexpected", { status: 500 });
      },
    });
    try {
      const child = spawnCli(["--machine", "peer", "file", "read", "/srv/a.txt", "--json"], `http://127.0.0.1:${server.port}`);
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(exitCode).toBe(0);
      expect(stderr).toBe("");
      expect(requests.map(({ path }) => path)).toEqual(["/api/machine", "/api/file/read"]);
      expect(requests.every(({ authorization }) => authorization?.startsWith("Bearer ") === true)).toBe(true);
      expect(requests[1]!.body).toEqual({ path: "/srv/a.txt" });
      expect(JSON.parse(stdout)).toMatchObject({ content: "hi", machine: (handshake() as { readonly machine: object }).machine });
    } finally {
      server.stop(true);
    }
  });

  test("routes exec through the verified machine handshake with authentication and a verbatim argv", async () => {
    const requests: Array<{ readonly path: string; readonly authorization: string | null; readonly body: unknown }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        requests.push({ path: url.pathname, authorization: request.headers.get("authorization"), body: request.method === "POST" ? await request.json() : null });
        if (url.pathname === "/api/machine") return Response.json(handshake());
        if (url.pathname === "/api/exec") return Response.json({ ok: true, cwd: "/srv", exitCode: 0, signal: null, timedOut: false, durationMs: 1,
          stdout: "--machine x\n", stdoutEncoding: "utf8", stdoutBytes: 12, stdoutTruncated: false, stderr: "", stderrEncoding: "utf8", stderrBytes: 0, stderrTruncated: false });
        return new Response("unexpected", { status: 500 });
      },
    });
    try {
      const child = spawnCli(["--machine", "peer", "exec", "--cwd", "/srv", "--json", "--", "echo", "--machine", "x"], `http://127.0.0.1:${server.port}`);
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(exitCode).toBe(0);
      expect(stderr).toBe("");
      expect(requests.map(({ path }) => path)).toEqual(["/api/machine", "/api/exec"]);
      expect(requests.every(({ authorization }) => authorization?.startsWith("Bearer ") === true)).toBe(true);
      expect(requests[1]!.body).toEqual({ argv: ["echo", "--machine", "x"], cwd: "/srv" });
      expect(JSON.parse(stdout)).toMatchObject({ exitCode: 0, machine: (handshake() as { readonly machine: object }).machine });
    } finally {
      server.stop(true);
    }
  });

  test("a file command fails before any request when the machine handshake fails", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        paths.push(path);
        if (path === "/api/machine") return Response.json(handshake("https://other.example.ts.net"));
        return Response.json({ ok: true });
      },
    });
    try {
      const child = spawnCli(["--machine", "peer", "file", "write", "/srv/a.txt", "--stdin", "--json"], `http://127.0.0.1:${server.port}`);
      const [exitCode] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      expect(exitCode).toBe(1);
      expect(paths).toEqual(["/api/machine"]);
    } finally {
      server.stop(true);
    }
  });

  test("origin mismatch fails before mutation without localhost fallback", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        paths.push(path);
        if (path === "/api/machine") {
          return Response.json(handshake("https://other.example.ts.net"));
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const child = spawnCli([
        "--machine", "peer", "kill", "server-owned-session-id", "--json",
      ], `http://127.0.0.1:${server.port}`);
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toBe("");
      expect(paths).toEqual(["/api/machine"]);
      expect(JSON.parse(stdout)).toEqual({
        ok: false,
        error: {
          code: "INCOMPATIBLE_MACHINE",
          message: "machine handshake is incompatible with session control",
        },
      });
    } finally {
      server.stop(true);
    }
  });
  describe("piped output reaches a slow reader in full", () => {
    const content = randomBytes(1024 * 1024 + 4099);
    const digest = createHash("sha256").update(content).digest("hex");

    async function pipedRun(args: readonly string[], reply: object): Promise<{ readonly exitCode: string; readonly received: unknown; readonly stderr: string }> {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/api/machine") return Response.json(handshake());
          if (path === "/api/file/read" || path === "/api/exec") return Response.json(reply);
          return new Response("unexpected", { status: 500 });
        },
      });
      const exitDir = mkdtempSync(join(tmpdir(), "wolfpack-pipe-exit-"));
      tempHomes.push(exitDir);
      const exitFile = join(exitDir, "exit-code");
      try {
        const child = spawnCli(args, `http://127.0.0.1:${server.port}`, { slowPipeExitFile: exitFile });
        const [, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return { exitCode: readFileSync(exitFile, "utf8").trim(), received: JSON.parse(stdout), stderr };
      } finally {
        server.stop(true);
      }
    }

    test("file read of a 1 MiB binary file delivers every byte before exit 0", async () => {
      const run = await pipedRun(["--machine", "peer", "file", "read", "/srv/blob.bin"], {
        ok: true, path: "/srv/blob.bin", resolvedPath: "/srv/blob.bin", size: content.length, binary: true, encoding: "base64", content: content.toString("base64"),
      });
      expect(run.stderr).toBe("");
      expect([run.exitCode, run.received]).toEqual(["0", { bytes: content.length, sha256: digest }]);
    });

    test("exec with 1 MiB of stdout delivers every byte before mirroring the exit code", async () => {
      const kept = content.subarray(0, 1024 * 1024);
      const run = await pipedRun(["--machine", "peer", "exec", "--cwd", "/srv", "--", "cat", "blob.bin"], {
        ok: true, cwd: "/srv", exitCode: 3, signal: null, timedOut: false, durationMs: 1,
        stdout: kept.toString("base64"), stdoutEncoding: "base64", stdoutBytes: kept.length, stdoutTruncated: false,
        stderr: "", stderrEncoding: "utf8", stderrBytes: 0, stderrTruncated: false,
      });
      expect(run.stderr).toBe("");
      expect([run.exitCode, run.received]).toEqual(["3", { bytes: kept.length, sha256: createHash("sha256").update(kept).digest("hex") }]);
    });
  });
});
