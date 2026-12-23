import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalSummary } from "../../src/cli/chatgpt";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// `wolfpack chatgpt approve` prints one supported route: this exact command. Run it as printed.
// The server half (approval consumed by exactly this create request) is covered by the installed-Pi
// test and tests/integration/api.test.ts; this proves the printed line reaches it intact and succeeds.
test("the session create command printed by chatgpt approve launches exactly the approved project", async () => {
  const root = mkdtempSync(join(tmpdir(), "wp-cli-approval-"));
  roots.push(root);
  const projectDir = join(root, "my project");
  mkdirSync(projectDir);
  const id = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const lines = approvalSummary({ profile: "personal", model: "gpt-x", projectDir, piPackageDir: "/opt/pi", id, expiresAt: Date.now() + 300_000 });
  // The picker creates its own approval; a pending CLI approval only blocks it.
  expect(lines.join("\n")).not.toMatch(/picker/i);
  const printed = lines.map(line => line.trim()).filter(line => line.startsWith("wolfpack session create "));
  expect(printed).toHaveLength(1);

  const requests: { path: string; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({ path, body: request.method === "POST" ? await request.json() : undefined });
      if (request.method === "POST" && path === "/api/session-create") return Response.json({ session: "my-project", sessionId });
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  try {
    const home = join(root, "home");
    mkdirSync(join(home, ".wolfpack"), { recursive: true });
    writeFileSync(join(home, ".wolfpack", "config.json"), JSON.stringify({ devDir: root, port: 18790 }));
    // Every local API call reaches this fixture instead of a real server.
    const preload = join(home, "fetch-preload.ts");
    writeFileSync(preload, `
      const nativeFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => { const url = new URL(String(input)); return nativeFetch(${JSON.stringify(`http://127.0.0.1:${server.port}`)} + url.pathname + url.search, init); };`);
    const cli = join(import.meta.dir, "../../src/cli/index.ts");
    // A shell function stands in for the installed `wolfpack`; the printed line itself is unchanged.
    const script = `wolfpack() { "$WP_BUN" --preload "$WP_PRELOAD" "$WP_CLI" "$@"; }\n${printed[0]}`;
    const child = Bun.spawn(["/bin/sh", "-c", script], {
      cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: home, WOLFPACK_DIR: join(home, ".wolfpack"), NO_COLOR: "1", WP_BUN: process.execPath, WP_PRELOAD: preload, WP_CLI: cli },
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(requests.filter(request => request.body !== undefined), stderr).toEqual([
      { path: "/api/session-create", body: { projectDir, harness: "pi", restricted: true, chatgptApproval: id } },
    ]);
    expect([code, stdout.trim()], stderr).toEqual([0, "my-project"]);
  } finally {
    server.stop(true);
  }
});
