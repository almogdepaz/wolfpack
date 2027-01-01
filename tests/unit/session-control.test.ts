import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  SESSION_EXIT,
  parseSessionCommand,
  parseAgentCommand,
  resolveSessionOpenContext,
} from "../../src/cli/session-control.ts";
import { TASK_WORKER_POLICY_MAX_BYTES } from "../../src/task-worker-policy-contract.ts";
import { requireExitCode } from "../require-exit-code.ts";

function taskWorkerFailureCli(
  command: "create" | "spawn",
): ReturnType<typeof Bun.spawnSync> {
  const invocation = command === "create"
    ? 'runSessionCommand(["create", "--project-dir", "/worktree", "--harness", "pi", "--task-worker", "--json"])'
    : 'runAgentCommand(["spawn", "--project-dir", "/worktree", "--task-worker", "--json"])';
  const script = `
    process.env.WOLFPACK_SESSION_NAME = "pi-main";
    process.env.WOLFPACK_AGENT_KIND = "pi";
    globalThis.fetch = async () => Response.json({
      error: "task worker readiness timed out",
      code: "TASK_WORKER_NOT_READY",
      createdSession: { session: "worker", sessionId: "worker-id" },
      cleanup: "unconfirmed",
    }, { status: 503 });
    const { runSessionCommand, runAgentCommand } = await import("./src/cli/session-control.ts");
    process.exit(await ${invocation});
  `;
  return Bun.spawnSync([process.execPath, "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

const SELF_ID = "11111111-1111-4111-8111-111111111111";
const SELF_STATUS = {
  ok: true, sessionId: SELF_ID, session: "self", projectDir: "/repo/self", harness: "pi", state: "active",
  terminal: { exists: true, alive: true, status: "ready" },
};
function currentContextCli(options: { env?: Record<string, string>; body?: unknown; status?: number; output?: "json" | "shell"; offline?: boolean } = {}) {
  const script = `
    Object.assign(process.env, ${JSON.stringify({ WOLFPACK_SESSION_ID: SELF_ID, WOLFPACK_SESSION_NAME: "self", WOLFPACK_PROJECT_DIR: "/repo/self", WOLFPACK_AGENT_KIND: "pi", ...options.env })});
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls++;
      if (calls !== 1 || new URL(url).pathname !== "/api/session-control/status" || new URL(url).searchParams.get("session") !== process.env.WOLFPACK_SESSION_ID) throw new Error("not an exact-ID lookup");
      if (init?.method && init.method !== "GET") throw new Error("lookup must be read-only");
      if (!(init?.signal instanceof AbortSignal)) throw new Error("request must have a deadline");
      if (${options.offline === true}) throw new Error("offline");
      return Response.json(${JSON.stringify(options.body === undefined ? SELF_STATUS : options.body)}, { status: ${options.status ?? 200} });
    };
    const { runSessionCommand } = await import("./src/cli/session-control.ts");
    const code = await runSessionCommand(["current-context", "--${options.output ?? "json"}"]);
    process.stderr.write("\\nCALLS:" + calls);
    process.exit(code);
  `;
  return Bun.spawnSync([process.execPath, "-e", script], { cwd: process.cwd(), env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
}

describe("verified current session context", () => {
  test("verifies the injected UUID with one exact-ID lookup", () => {
    const result = currentContextCli();
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({ ok: true, verified: true, sessionId: SELF_ID, session: "self", projectDir: "/repo/self", harness: "pi" });
    expect(result.stderr.toString()).toContain("CALLS:1");
  });
  test("has no name or project fallback without a canonical injected UUID", () => {
    for (const id of ["", "self", "../self", SELF_ID.toUpperCase().replace("11111111", "AAAAAAAA"), ` ${SELF_ID}`]) {
      const result = currentContextCli({ env: { WOLFPACK_SESSION_ID: id } });
      expect(result.exitCode).toBe(SESSION_EXIT.NOT_FOUND);
      expect(JSON.parse(result.stdout.toString()).ok).toBe(false);
      expect(result.stderr.toString()).toContain("CALLS:0");
    }
  });
  test("requires complete injected identity without querying by name", () => {
    for (const [key, value] of [["WOLFPACK_SESSION_NAME", ""], ["WOLFPACK_PROJECT_DIR", "relative"], ["WOLFPACK_AGENT_KIND", ""]] as const) {
      const result = currentContextCli({ env: { [key]: value } });
      expect(result.exitCode).toBe(SESSION_EXIT.NOT_FOUND);
      expect(result.stderr.toString()).toContain("CALLS:0");
    }
  });
  test("accepts the existing custom harness kind and safely quotes shell identity", () => {
    const projectDir = "/repo/it's a project";
    const result = currentContextCli({ output: "shell", env: { WOLFPACK_PROJECT_DIR: projectDir, WOLFPACK_AGENT_KIND: "custom" }, body: { ...SELF_STATUS, projectDir, harness: "custom" } });
    expect(result.exitCode).toBe(0);
    const evaluated = Bun.spawnSync(["/bin/sh", "-c", `${result.stdout.toString()}\nprintf '%s' \"$WOLFPACK_PROJECT_DIR\"`], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    expect(evaluated.exitCode).toBe(0);
    expect(evaluated.stdout.toString()).toBe(projectDir);
  });
  test("rejects replacement, mismatched project/name/harness, dead or malformed responses", () => {
    for (const body of [null, {}, { ...SELF_STATUS, sessionId: "22222222-2222-4222-8222-222222222222" }, { ...SELF_STATUS, projectDir: "/other" }, { ...SELF_STATUS, session: "other" }, { ...SELF_STATUS, harness: "shell" }, { ...SELF_STATUS, state: "exited" }, { ...SELF_STATUS, terminal: { exists: true, alive: false, status: "dead" } }, { ...SELF_STATUS, terminal: { exists: false, alive: true, status: "ready" } }, { ...SELF_STATUS, terminal: { exists: true, alive: false, status: "ready" } }]) {
      const result = currentContextCli({ body });
      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stdout.toString()).ok).toBe(false);
    }
  });
  test("does not turn API failure or unavailability into guessed identity", () => {
    for (const options of [{ status: 404, body: { error: "missing" } }, { status: 401, body: { error: "unauthorized" } }, { offline: true }]) {
      const result = currentContextCli(options);
      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stdout.toString()).ok).toBe(false);
      expect(result.stderr.toString()).toContain("CALLS:1");
    }
  });
  test("shell output exports the verified UUID and refuses partial output on failure", () => {
    const result = currentContextCli({ output: "shell" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(`WOLFPACK_SESSION_ID='${SELF_ID}'`);
    const failed = currentContextCli({ output: "shell", env: { WOLFPACK_SESSION_ID: "" } });
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stdout.toString()).toBe("");
  });
});

function taskWorkerPolicyFileScript(policyPath: string): string {
  return `
    const target = {
      kind: "remote",
      origin: "https://target.example.ts.net",
      machine: {
        tailnetNodeId: "target-node",
        installationId: "8304d924-0937-45d7-abba-3d7e29394cff",
        displayName: "target",
        origin: "https://target.example.ts.net",
      },
    };
    let requestCount = 0;
    globalThis.fetch = async () => {
      requestCount += 1;
      return Response.json({ ok: true, session: "worker", sessionId: "worker-id", project: "worktree", harness: "pi" });
    };
    const { runSessionCommand } = await import("./src/cli/session-control.ts");
    const code = await runSessionCommand([
      "create", "--project-dir", "/target/worktree", "--harness", "pi", "--task-worker",
      "--task-worker-policy-file", ${JSON.stringify(policyPath)}, "--json",
    ], target);
    console.error(JSON.stringify({ requestCount }));
    process.exit(code);
  `;
}

function runTaskWorkerPolicyFile(policyPath: string): ReturnType<typeof Bun.spawnSync> {
  return Bun.spawnSync([process.execPath, "-e", taskWorkerPolicyFileScript(policyPath)], {
    cwd: process.cwd(),
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("session control cli parsing", () => {
  test("--chatgpt-approval requires a single explicit restricted launch and a complete approval ID", () => {
    const id = "321afaae-5741-474a-864c-b972fb3b0459";
    const args = ["create", "wolfpack", "--harness", "pi", "--restricted"];
    expect(parseSessionCommand([...args, "--chatgpt-approval", id])).toMatchObject({ ok: true, restricted: true, chatgptApproval: id });
    for (const invalid of [args.slice(0, -1).concat("--chatgpt-approval", id), [...args, "--chatgpt-approval"],
      [...args, "--chatgpt-approval", "invalid"], [...args, "--chatgpt-approval", id, "--chatgpt-approval", id]]) {
      expect(parseSessionCommand(invalid).ok).toBe(false);
    }
  });

  test("--restricted is explicit top-level interactive Pi only", () => {
    const args = ["create", "wolfpack", "--harness", "pi", "--restricted"];
    expect(parseSessionCommand(args)).toMatchObject({ ok: true, action: "create", harness: "pi", restricted: true });
    for (const invalid of [
      ["create", "wolfpack", "--restricted"],
      ["create", "wolfpack", "--harness", "claude", "--restricted"],
      ["open", "wolfpack", "--harness", "pi", "--restricted"],
      ["create", "--project-dir", "/tmp/project", "--harness", "pi", "--task-worker", "--restricted"],
      [...args, "--prompt", "hello"], [...args, "--plan", "plan.md"], [...args, "--restricted"], [...args, "--autonomous"], [...args, "--no-autonomous"],
    ]) expect(parseSessionCommand(invalid).ok).toBe(false);
  });

  test("parses open with project and json output", () => {
    expect(parseSessionCommand(["open", "wolfpack", "--json"])).toEqual({
      ok: true,
      action: "open",
      selector: { kind: "project", project: "wolfpack" },
      prompt: undefined,
      output: "json",
    });
  });

  test("parses task-worker launches only for explicit worktree roots", () => {
    expect(parseSessionCommand([
      "create",
      "--project-dir", "/worktrees/wolfpack",
      "--harness", "pi",
      "--task-worker",
      "--task-worker-policy-file", "/tmp/worker-policy.json",
      "--task-worker-dry-run",
      "--readiness-timeout-ms", "250",
      "--json",
    ])).toEqual({
      ok: true,
      action: "create",
      selector: { kind: "projectDir", projectDir: "/worktrees/wolfpack" },
      harness: "pi",
      prompt: undefined,
      taskWorker: true,
      taskWorkerPolicyFile: "/tmp/worker-policy.json",
      taskWorkerDryRun: true,
      readinessTimeoutMs: 250,
      output: "json",
    });
    expect(parseSessionCommand(["open", "wolfpack", "--task-worker"]).ok).toBe(false);
    expect(parseSessionCommand(["open", "--project-dir", "/worktree", "--task-worker", "--prompt", "run"]).ok).toBe(false);
    expect(parseSessionCommand(["open", "--project-dir", "/worktree", "--task-worker", "--notify-parent"]).ok).toBe(false);
    expect(parseSessionCommand(["open", "--project-dir", "/worktree", "--task-worker", "--task-worker-dry-run"]).ok).toBe(false);
  });

  test("parses Claude task workers and rejects Pi-only task-worker options for them", () => {
    expect(parseSessionCommand([
      "create", "--project-dir", "/worktrees/wolfpack", "--harness", "claude", "--task-worker", "--json",
    ])).toEqual({
      ok: true,
      action: "create",
      selector: { kind: "projectDir", projectDir: "/worktrees/wolfpack" },
      harness: "claude",
      prompt: undefined,
      taskWorker: true,
      output: "json",
    });
    expect(parseSessionCommand(["open", "--project-dir", "/worktree", "--harness", "claude", "--task-worker"]))
      .toMatchObject({ ok: true, action: "open", harness: "claude", taskWorker: true });
    for (const action of ["create", "open"] as const) {
      expect(parseSessionCommand([action, "--project-dir", "/worktree", "--harness", "claude", "--task-worker", "--task-worker-policy-file", "/tmp/worker-policy.json"]))
        .toEqual({ ok: false, message: "--task-worker-policy-file applies only to Pi task workers" });
      expect(parseSessionCommand([action, "--project-dir", "/worktree", "--harness", "claude", "--task-worker", "--task-worker-dry-run", "--json"]))
        .toMatchObject({ ok: true, action, harness: "claude", taskWorker: true, taskWorkerDryRun: true });
    }
    expect(parseSessionCommand(["open", "--project-dir", "/worktree", "--harness", "claude", "--task-worker", "--model", "claude-opus-5-5"]))
      .toMatchObject({ ok: true, action: "open", harness: "claude", taskWorker: true, model: "claude-opus-5-5" });
    expect(parseSessionCommand(["create", "--project-dir", "/worktree", "--harness", "codex", "--task-worker"]).ok).toBe(false);
  });

  test("preserves task-worker recovery fields in create and spawn JSON failures", () => {
    for (const command of ["create", "spawn"] as const) {
      const child = taskWorkerFailureCli(command);
      expect(child.stderr!.toString()).toBe("");
      expect(child.exitCode).toBe(SESSION_EXIT.BACKEND_UNAVAILABLE);
      expect(JSON.parse(child.stdout!.toString())).toEqual({
        ok: false,
        error: {
          code: "TASK_WORKER_NOT_READY",
          message: "task worker not ready",
        },
        createdSession: { session: "worker", sessionId: "worker-id" },
        cleanup: "unconfirmed",
      });
    }
  });

  test("forwards a local task-worker policy with target-only extension paths unchanged to the remote host", () => {
    const root = mkdtempSync(join(tmpdir(), "wolfpack-session-control-policy-"));
    const policyPath = join(root, "task-worker-policy.json");
    const policy = { extensions: ["/target-only/extensions/worker-tools.ts"] };
    const serializedPolicy = JSON.stringify(policy);
    writeFileSync(policyPath, serializedPolicy + " ".repeat(TASK_WORKER_POLICY_MAX_BYTES - Buffer.byteLength(serializedPolicy)));
    try {
      const script = `
        const target = {
          kind: "remote",
          origin: "https://target.example.ts.net",
          machine: {
            tailnetNodeId: "target-node",
            installationId: "8304d924-0937-45d7-abba-3d7e29394cff",
            displayName: "target",
            origin: "https://target.example.ts.net",
          },
        };
        const expected = ${JSON.stringify(policy)};
        let requestCount = 0;
        globalThis.fetch = async (url, init) => {
          requestCount += 1;
          if (String(url) !== "https://target.example.ts.net/api/session-create") process.exit(97);
          const body = JSON.parse(String(init?.body));
          if (JSON.stringify(body) !== JSON.stringify({
            projectDir: "/target/worktree",
            harness: "pi",
            taskWorker: true,
            taskWorkerPolicy: expected,
          })) process.exit(98);
          return Response.json({
            ok: true,
            session: "worker",
            sessionId: "worker-id",
            project: "worktree",
            harness: "pi",
          });
        };
        const { runSessionCommand } = await import("./src/cli/session-control.ts");
        const code = await runSessionCommand([
          "create",
          "--project-dir", "/target/worktree",
          "--harness", "pi",
          "--task-worker",
          "--task-worker-policy-file", ${JSON.stringify(policyPath)},
          "--json",
        ], target);
        if (requestCount !== 1) process.exit(99);
        process.exit(code);
      `;
      const child = Bun.spawnSync([process.execPath, "-e", script], {
        cwd: process.cwd(),
        env: { ...process.env, NO_COLOR: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.stderr.toString()).toBe("");
      expect(child.exitCode).toBe(SESSION_EXIT.OK);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects missing, nonregular, and oversized local task-worker policy files before fetch", () => {
    const root = mkdtempSync(join(tmpdir(), "wolfpack-session-control-policy-file-"));
    const missing = join(root, "missing.json");
    const directory = join(root, "directory");
    const oversized = join(root, "oversized.json");
    mkdirSync(directory);
    writeFileSync(oversized, "{}" + " ".repeat(TASK_WORKER_POLICY_MAX_BYTES - 1));
    try {
      for (const [path, code, exitCode] of [
        [missing, "TASK_WORKER_POLICY_FILE_UNREADABLE", SESSION_EXIT.NOT_FOUND],
        [directory, "TASK_WORKER_POLICY_FILE_INVALID", SESSION_EXIT.USAGE],
        [oversized, "TASK_WORKER_POLICY_FILE_INVALID", SESSION_EXIT.USAGE],
      ] as const) {
        const child = runTaskWorkerPolicyFile(path);
        expect(child.exitCode).toBe(exitCode);
        expect(JSON.parse(child.stdout!.toString())).toMatchObject({ ok: false, error: { code } });
        expect(JSON.parse(child.stderr!.toString())).toEqual({ requestCount: 0 });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() === 0)("rejects an unreadable local task-worker policy file before fetch", () => {
    const root = mkdtempSync(join(tmpdir(), "wolfpack-session-control-unreadable-"));
    const policyPath = join(root, "unreadable.json");
    writeFileSync(policyPath, "{}");
    chmodSync(policyPath, 0);
    try {
      const child = runTaskWorkerPolicyFile(policyPath);
      expect(child.exitCode).toBe(SESSION_EXIT.NOT_FOUND);
      expect(JSON.parse(child.stdout!.toString())).toMatchObject({ ok: false, error: { code: "TASK_WORKER_POLICY_FILE_UNREADABLE" } });
      expect(JSON.parse(child.stderr!.toString())).toEqual({ requestCount: 0 });
    } finally {
      chmodSync(policyPath, 0o600);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a FIFO local policy file before fetch and deadline", async () => {
    const root = mkdtempSync(join(tmpdir(), "wolfpack-session-control-fifo-"));
    const fifo = join(root, "policy.fifo");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const child = Bun.spawn([process.execPath, "-e", taskWorkerPolicyFileScript(fifo)], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      child.exited,
      new Promise<"deadline">((resolve) => { deadline = setTimeout(() => resolve("deadline"), 500); }),
    ]);
    if (deadline) clearTimeout(deadline);
    if (exitCode === "deadline") {
      child.kill();
      await child.exited;
    }
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    try {
      expect(exitCode, stderr).toBe(SESSION_EXIT.USAGE);
      expect(JSON.parse(stdout)).toMatchObject({ ok: false, error: { code: "TASK_WORKER_POLICY_FILE_INVALID" } });
      expect(JSON.parse(stderr)).toEqual({ requestCount: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parses an explicit launch instruction and model without inherited context", () => {
    expect(parseSessionCommand([
      "open",
      "wolfpack",
      "--model",
      "anthropic/claude-opus-4-1",
      "--prompt",
      "perform differential review only",
      "--json",
    ])).toEqual({
      ok: true,
      action: "open",
      selector: { kind: "project", project: "wolfpack" },
      model: "anthropic/claude-opus-4-1",
      prompt: "perform differential review only",
      output: "json",
    });
  });

  test("preserves ordinary flag-shaped prompt text and supports explicit known-option text", () => {
    expect(parseSessionCommand(["open", "wolfpack", "--prompt", "--review-only"])).toEqual({
      ok: true,
      action: "open",
      selector: { kind: "project", project: "wolfpack" },
      prompt: "--review-only",
      output: "plain",
    });
    expect(parseSessionCommand(["open", "wolfpack", "--prompt=--json"])).toEqual({
      ok: true,
      action: "open",
      selector: { kind: "project", project: "wolfpack" },
      prompt: "--json",
      output: "plain",
    });
  });

  test("rejects open without a project, invalid prompts, or unsupported flags", () => {
    expect(parseSessionCommand(["open"]).ok).toBe(false);
    expect(parseSessionCommand(["open", "wolfpack", "--prompt"]).ok).toBe(false);
    expect(parseSessionCommand(["open", "wolfpack", "--prompt", "--json"]).ok).toBe(false);
    expect(parseSessionCommand(["open", "wolfpack", "--prompt", " "]).ok).toBe(false);
    expect(parseSessionCommand(["open", "wolfpack", "--prompt", "x".repeat(32_769)]).ok).toBe(false);
    for (const harness of ["shell", "bogus"]) {
      expect(parseSessionCommand(["open", "wolfpack", "--harness", harness]).ok).toBe(false);
      expect(parseAgentCommand(["spawn", "wolfpack", "--harness", harness]).ok).toBe(false);
    }
  });

  test("parses child harness overrides for spawn and open without changing create", () => {
    for (const harness of ["pi", "claude", "codex", "gemini", "cursor"]) {
      expect(parseSessionCommand(["open", "wolfpack", "--harness", harness])).toMatchObject({
        ok: true, action: "open", harness,
      });
      expect(parseAgentCommand(["spawn", "wolfpack", "--harness", harness])).toMatchObject({
        ok: true, action: "spawn", harness,
      });
    }
    expect(parseSessionCommand(["create", "wolfpack", "--harness", "shell"])).toMatchObject({
      ok: true, action: "create", harness: "shell",
    });
  });

  test("parses --outlive-parent for spawn and open and rejects it for create", () => {
    expect(parseSessionCommand(["open", "wolfpack", "--outlive-parent"])).toMatchObject({ ok: true, action: "open", outliveParent: true });
    expect(parseAgentCommand(["spawn", "wolfpack", "--outlive-parent"])).toMatchObject({ ok: true, action: "spawn", outliveParent: true });
    expect(parseAgentCommand(["spawn", "wolfpack"])).not.toHaveProperty("outliveParent");
    expect(parseSessionCommand(["create", "wolfpack", "--outlive-parent"]).ok).toBe(false);
  });

  test("open sends outliveParent only when --outlive-parent is given", () => {
    const script = `
      process.env.WOLFPACK_SESSION_NAME = "pi-main";
      process.env.WOLFPACK_AGENT_KIND = "pi";
      const bodies = [];
      globalThis.fetch = async (url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, session: "pi-main-sub-agent-1", sessionId: "id-1", project: "wolfpack", harness: "pi" });
      };
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      await runSessionCommand(["open", "wolfpack", "--outlive-parent", "--json"]);
      await runSessionCommand(["open", "wolfpack", "--json"]);
      console.error(JSON.stringify(bodies));
      process.exit(0);
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stderr.toString())).toEqual([
      { project: "wolfpack", parentSession: "pi-main", outliveParent: true },
      { project: "wolfpack", parentSession: "pi-main" },
    ]);
  });

  test("parses read with json output", () => {
    expect(parseSessionCommand(["read", "alpha", "--json"])).toEqual({
      ok: true,
      action: "read",
      session: "alpha",
      output: "json",
    });
  });

  test("parses send text and no-enter flag", () => {
    expect(parseSessionCommand(["send", "alpha", "echo", "hi", "--no-enter"])).toEqual({
      ok: true,
      action: "send",
      session: "alpha",
      text: "echo hi",
      noEnter: true,
      output: "plain",
    });
  });

  test("parses send observation flags", () => {
    expect(parseSessionCommand(["send", "alpha", "go", "--ensure-submitted", "--observe-ms", "2500", "--json"])).toEqual({
      ok: true,
      action: "send",
      session: "alpha",
      text: "go",
      noEnter: false,
      ensureSubmitted: true,
      observeMs: 2_500,
      output: "json",
    });
    for (const observeMs of ["0", "10001", "1.5", "soon"]) {
      expect(parseSessionCommand(["send", "alpha", "go", "--observe-ms", observeMs]).ok, observeMs).toBe(false);
    }
  });

  test("parses wait timeout", () => {
    expect(parseSessionCommand(["wait", "alpha", "ready", "--timeout-ms", "250"])).toEqual({
      ok: true,
      action: "wait",
      session: "alpha",
      text: "ready",
      timeoutMs: 250,
      output: "plain",
    });
  });

  test("accepts an astral prompt below the Unicode code-point maximum", () => {
    const prompt = "🚀".repeat(20_000);
    const parsed = parseSessionCommand([
      "prompt",
      "alpha",
      prompt,
      "--until",
      "READY",
    ]);

    expect(parsed).toMatchObject({ ok: true, action: "prompt", prompt });
  });

  test("parses one-request prompt and output wait", () => {
    expect(parseSessionCommand([
      "prompt",
      "alpha",
      "run",
      "the",
      "check",
      "--until",
      "READY",
      "--timeout-ms",
      "250",
      "--no-enter",
      "--json",
    ])).toEqual({
      ok: true,
      action: "prompt",
      session: "alpha",
      prompt: "run the check",
      outputContains: "READY",
      timeoutMs: 250,
      noEnter: true,
      output: "json",
    });
  });

  test("rejects invalid wait timeout", () => {
    const parsed = parseSessionCommand(["wait", "alpha", "ready", "--timeout-ms", "0"]);
    expect(parsed.ok).toBe(false);
  });

  test("parses current context shell output", () => {
    expect(parseSessionCommand(["current-context", "--shell"])).toEqual({
      ok: true,
      action: "current-context",
      output: "shell",
    });
  });

  test("rejects shell output for server-backed commands", () => {
    const parsed = parseSessionCommand(["read", "alpha", "--shell"]);
    expect(parsed.ok).toBe(false);
  });

  test("prompt performs exactly one server-owned prompt-and-wait request", () => {
    const script = `
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
        return Response.json({
          ok: true,
          session: "alpha",
          sessionId: "id-alpha",
          outcome: "matched",
          outputBoundarySeq: "12",
        });
      };
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      const code = await runSessionCommand([
        "prompt", "alpha", "run", "check", "--until", "READY", "--timeout-ms", "250", "--json",
      ]);
      const expected = [{
        url: "http://127.0.0.1:18790/api/session-control/prompt",
        method: "POST",
        body: {
          session: "alpha",
          prompt: "run check",
          outputContains: "READY",
          noEnter: false,
          timeoutMs: 250,
        },
      }];
      if (JSON.stringify(calls) !== JSON.stringify(expected)) process.exit(99);
      process.exit(code);
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(SESSION_EXIT.OK);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ok: true,
      session: "alpha",
      sessionId: "id-alpha",
      outcome: "matched",
      outputBoundarySeq: "12",
    });
  });

  test("prompt maps every phase-1 terminal outcome to a stable exit code", () => {
    const cases = [
      ["matched", SESSION_EXIT.OK],
      ["timed_out", SESSION_EXIT.TIMEOUT],
      ["target_exited", SESSION_EXIT.NOT_FOUND],
      ["target_unavailable", SESSION_EXIT.NOT_FOUND],
      ["replay_gap", SESSION_EXIT.GENERAL],
      ["backend_unavailable", SESSION_EXIT.BACKEND_UNAVAILABLE],
    ] as const;

    for (const [outcome, expectedExit] of cases) {
      const script = `
        globalThis.fetch = async () => Response.json({
          ok: ${outcome === "matched"},
          session: "alpha",
          sessionId: "id-alpha",
          outcome: ${JSON.stringify(outcome)},
          outputBoundarySeq: "12",
        });
        const { runSessionCommand } = await import("./src/cli/session-control.ts");
        process.exit(await runSessionCommand(["prompt", "alpha", "run", "--until", "READY", "--json"]));
      `;
      const child = Bun.spawnSync([process.execPath, "-e", script], {
        cwd: process.cwd(),
        env: { ...process.env, NO_COLOR: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode, outcome).toBe(expectedExit);
      expect(JSON.parse(child.stdout.toString()).outcome).toBe(outcome);
    }
  });

  test("send forwards observation flags only when set", () => {
    const script = `
      const bodies = [];
      globalThis.fetch = async (url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, session: "alpha", sessionId: "id-alpha", delivery: "delivered", outcome: "submitted", observedMs: 4 });
      };
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      const codes = [
        await runSessionCommand(["send", "alpha", "go"]),
        await runSessionCommand(["send", "alpha", "go", "--ensure-submitted", "--observe-ms", "3000"]),
      ];
      console.log(JSON.stringify({ codes, bodies }));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.stderr.toString()).toBe("");
    expect(JSON.parse(child.stdout.toString())).toEqual({
      codes: [SESSION_EXIT.OK, SESSION_EXIT.OK],
      bodies: [
        { session: "alpha", text: "go", noEnter: false },
        { session: "alpha", text: "go", noEnter: false, ensureSubmitted: true, observeMs: 3_000 },
      ],
    });
  });

  test("send --json keeps the validated outcome fields of a 503 failure and nothing else", () => {
    const run = (body: unknown) => Bun.spawnSync([process.execPath, "-e", `
      globalThis.fetch = async () => Response.json(${JSON.stringify(body)}, { status: 503 });
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runSessionCommand(["send", "alpha", "go", "--json"]));
    `], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const failure = {
      ok: false,
      error: "backend unavailable",
      session: "alpha",
      sessionId: "id-alpha",
      delivery: "not_delivered",
      outcome: "not_delivered",
      reason: "backend_unavailable",
      observedMs: 0,
    };
    const structured = run(failure);
    expect(structured.exitCode).toBe(SESSION_EXIT.BACKEND_UNAVAILABLE);
    expect(JSON.parse(structured.stdout.toString())).toEqual({
      ok: false,
      session: "alpha",
      sessionId: "id-alpha",
      delivery: "not_delivered",
      outcome: "not_delivered",
      reason: "backend_unavailable",
      observedMs: 0,
      error: { code: "BACKEND_UNAVAILABLE", message: "backend unavailable" },
    });

    // Anything that is not a valid send failure keeps the generic envelope.
    for (const body of [
      { error: "backend unavailable" },
      { ...failure, reason: "\u001b]0;pwned\u0007" },
      { ...failure, outcome: "submitted" },
      { ...failure, observedMs: -1 },
    ]) {
      const child = run(body);
      expect(child.exitCode).toBe(SESSION_EXIT.BACKEND_UNAVAILABLE);
      expect(JSON.parse(child.stdout.toString())).toEqual({
        ok: false,
        error: { code: "BACKEND_UNAVAILABLE", message: "backend unavailable" },
      });
    }
  });

  test("send maps every outcome to a stable exit code and prints only unconfirmed ones", () => {
    const cases = [
      [{ delivery: "delivered", outcome: "submitted" }, SESSION_EXIT.OK, ""],
      [{ delivery: "delivered", outcome: "delivered" }, SESSION_EXIT.OK, ""],
      [{ delivery: "unverified", outcome: "unverified" }, SESSION_EXIT.OK, "unverified\n"],
      [{ delivery: "delivered", outcome: "pasted_not_submitted" }, SESSION_EXIT.NOT_SUBMITTED, "pasted_not_submitted\n"],
      [{ delivery: "delivered", outcome: "pasted_not_submitted", retried: true }, SESSION_EXIT.NOT_SUBMITTED, "pasted_not_submitted (retried)\n"],
      [{ delivery: "not_delivered", outcome: "not_delivered", reason: "target_exited" }, SESSION_EXIT.NOT_FOUND, "not_delivered: target_exited\n"],
      [{ delivery: "not_delivered", outcome: "not_delivered", reason: "target_replaced" }, SESSION_EXIT.NOT_FOUND, "not_delivered: target_replaced\n"],
      [{ delivery: "not_delivered", outcome: "not_delivered", reason: "replay_gap" }, SESSION_EXIT.BACKEND_UNAVAILABLE, "not_delivered: replay_gap\n"],
      [{ delivery: "not_delivered", outcome: "not_delivered", reason: "timed_out" }, SESSION_EXIT.BACKEND_UNAVAILABLE, "not_delivered: timed_out\n"],
      // Servers from before outcome reporting answer { ok: true } only.
      [{}, SESSION_EXIT.OK, ""],
    ] as const;
    expect(new Set(Object.values(SESSION_EXIT)).size).toBe(Object.values(SESSION_EXIT).length);

    for (const [observation, expectedExit, expectedPlain] of cases) {
      for (const output of ["plain", "json"] as const) {
        const response = { ok: true, session: "alpha", sessionId: "id-alpha", ...observation, observedMs: 5 };
        const script = `
          globalThis.fetch = async () => Response.json(${JSON.stringify(response)});
          const { runSessionCommand } = await import("./src/cli/session-control.ts");
          process.exit(await runSessionCommand(["send", "alpha", "go"${output === "json" ? ', "--json"' : ""}]));
        `;
        const child = Bun.spawnSync([process.execPath, "-e", script], {
          cwd: process.cwd(),
          env: { ...process.env, NO_COLOR: "1" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const label = `${JSON.stringify(observation)} ${output}`;
        expect(child.exitCode, label).toBe(expectedExit);
        if (output === "json") expect(JSON.parse(child.stdout.toString()), label).toEqual(response);
        else expect(child.stdout.toString(), label).toBe(expectedPlain);
      }
    }
  });

  test("autonomy is opt-in for top-level coordinators, never for children or workers", () => {
    for (const harness of ["pi", "claude", "codex"]) {
      expect(parseSessionCommand(["create", "demo", "--harness", harness, "--autonomous", "--prompt", "review"]))
        .toMatchObject({ ok: true, autonomous: true, harness, prompt: "review" });
    }
    expect(parseSessionCommand(["create", "demo", "--autonomous"])).toMatchObject({ ok: true, autonomous: true });
    expect(parseSessionCommand(["create", "demo"])).not.toHaveProperty("autonomous");
    expect(parseSessionCommand(["create", "demo", "--no-autonomous"])).toMatchObject({ ok: true, autonomous: false });
    for (const args of [["create", "demo", "--autonomous"], ["create", "demo", "--no-autonomous"],
      ["create", "demo", "--prompt"], ["open", "demo"], ["create", "--project-dir", "/tmp", "--task-worker"]]) {
      expect(parseSessionCommand([...args, "--no-autonomous"]).ok).toBe(false);
    }
    for (const args of [
      ["open", "demo"], ["create", "--project-dir", "/worktree", "--task-worker"],
      ["create", "demo", "--harness", "shell"], ["create", "demo", "--harness", "gemini"],
      ["create", "demo", "--prompt"], ["create", "demo", "--autonomous"],
    ]) expect(parseSessionCommand([...args, "--autonomous"]).ok).toBe(false);
  });

  test("open performs exactly one server-owned session-open request", () => {
    const script = `
      process.env.WOLFPACK_SESSION_NAME = "pi-main";
      process.env.WOLFPACK_AGENT_KIND = "pi";
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
        return Response.json({
          ok: true,
          session: "pi-main-sub-agent-2",
          sessionId: "id-child-2",
          project: "wolfpack",
          harness: "pi",
        });
      };
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      const code = await runSessionCommand([
        "open",
        "wolfpack",
        "--harness",
        "pi",
        "--model",
        "anthropic/claude-opus-4-1",
        "--prompt",
        "perform differential review only",
        "--json",
      ]);
      const expected = [{
        url: "http://127.0.0.1:18790/api/session-open",
        method: "POST",
        body: {
          project: "wolfpack",
          parentSession: "pi-main",
          harness: "pi",
          model: "anthropic/claude-opus-4-1",
          initialPrompt: "perform differential review only",
        },
      }];
      if (JSON.stringify(calls) !== JSON.stringify(expected)) {
        console.error(JSON.stringify({ calls, expected }));
        process.exit(99);
      }
      process.exit(code);
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(SESSION_EXIT.OK);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ok: true,
      session: "pi-main-sub-agent-2",
      sessionId: "id-child-2",
      project: "wolfpack",
      harness: "pi",
    });
  });

  test("open preserves a structured server failure", () => {
    const script = `
      process.env.WOLFPACK_SESSION_NAME = "pi-main";
      process.env.WOLFPACK_AGENT_KIND = "pi";
      globalThis.fetch = async (url) => {
        if (!String(url).endsWith("/api/session-open")) process.exit(98);
        return Response.json({
          error: "parent session not found",
          code: "PARENT_SESSION_NOT_FOUND",
        }, { status: 404 });
      };
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runSessionCommand(["open", "wolfpack", "--json"]));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(SESSION_EXIT.NOT_FOUND);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ok: false,
      error: {
        code: "PARENT_SESSION_NOT_FOUND",
        message: "parent Wolfpack session is not active",
      },
    });
  });

  test.each([undefined, "unconfirmed", "retained"])("open preserves structured parent-change failures with cleanup %s", cleanup => {
    const recovery = cleanup ? { createdSession: { session: "kid", sessionId: "kid-id" }, cleanup } : {};
    const script = `
      process.env.WOLFPACK_SESSION_NAME = "pi-main";
      process.env.WOLFPACK_AGENT_KIND = "pi";
      globalThis.fetch = async () => Response.json({
        error: "parent session identity changed",
        code: "PARENT_SESSION_CHANGED",
        ...${JSON.stringify(recovery)},
      }, { status: 409 });
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runSessionCommand(["open", "wolfpack", "--json"]));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(SESSION_EXIT.GENERAL);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ok: false,
      ...recovery,
      error: {
        code: "PARENT_SESSION_CHANGED",
        message: "parent Wolfpack session changed",
      },
    });
  });

  test("open returns one JSON error when Wolfpack parent context is missing", () => {
    const script = `
      delete process.env.WOLFPACK_SESSION_NAME;
      process.env.WOLFPACK_AGENT_KIND = "pi";
      globalThis.fetch = async () => { throw new Error("fetch must not run"); };
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runSessionCommand(["open", "wolfpack", "--json"]));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(SESSION_EXIT.NOT_FOUND);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ok: false,
      error: {
        code: "MISSING_PARENT_SESSION",
        message: "wolfpack session context is missing",
      },
    });
  });

  test("keeps JWT warnings on stderr so JSON stdout is one envelope", () => {
    const script = `
      process.env.WOLFPACK_SESSION_NAME = "pi-main";
      process.env.WOLFPACK_AGENT_KIND = "pi";
      process.env.WOLFPACK_JWT_SECRET = ["too", "short"].join("-");
      globalThis.fetch = async () => new Response("unauthorized", { status: 401 });
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runSessionCommand(["open", "wolfpack", "--json"]));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(SESSION_EXIT.AUTH);
    expect(child.stderr.toString()).toContain("WOLFPACK_JWT_SECRET is set but only 9 chars; >=32 required");
    expect(child.stderr.toString()).not.toContain("\x1b[");
    expect(child.stdout.toString().trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ok: false,
      error: { code: "AUTH_REQUIRED", message: "auth required" },
    });
  });

  test("human usage failures write uncolored diagnostics to stderr", () => {
    const script = `
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runSessionCommand(["definitely-not-an-action"]));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(child.exitCode).toBe(SESSION_EXIT.USAGE);
    expect(child.stdout.toString()).toBe("");
    expect(child.stderr.toString()).toContain("Unknown session command: definitely-not-an-action");
    expect(child.stderr.toString()).not.toContain("\x1b[");
  });

  test("resolves open context only from a supported Wolfpack parent", () => {
    expect(resolveSessionOpenContext({
      WOLFPACK_SESSION_NAME: "pi-main",
      WOLFPACK_AGENT_KIND: "pi",
    })).toEqual({ ok: true, parentSession: "pi-main", harness: "pi" });
    expect(resolveSessionOpenContext({ WOLFPACK_AGENT_KIND: "pi" })).toEqual({
      ok: false,
      code: "MISSING_PARENT_SESSION",
      message: "wolfpack session context is missing",
    });
    expect(resolveSessionOpenContext({
      WOLFPACK_SESSION_NAME: "shell-main",
      WOLFPACK_AGENT_KIND: "shell",
    })).toEqual({
      ok: false,
      code: "UNSUPPORTED_HARNESS",
      message: "current Wolfpack session is not running a supported agent harness",
    });
  });

  test("exit code map is stable", () => {
    expect(SESSION_EXIT).toEqual({
      OK: 0,
      GENERAL: 1,
      USAGE: 2,
      NOT_FOUND: 3,
      TIMEOUT: 4,
      AUTH: 5,
      BACKEND_UNAVAILABLE: 6,
      NOT_SUBMITTED: 7,
      NOT_DELIVERED: 8,
    });
  });
});

describe("unreachable server", () => {
  function unreachableCli(args: string[], thrown: string): { exitCode: number; stdout: Buffer; stderr: Buffer } {
    const script = `
      globalThis.fetch = async () => { ${thrown} };
      const { runSessionCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runSessionCommand(${JSON.stringify(args)}));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: requireExitCode(child), stdout: child.stdout, stderr: child.stderr };
  }

  const refused = `throw Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });`;
  const blocked = `throw Object.assign(new TypeError("Was there a typo in the url or port?"), { code: "FailedToOpenSocket" });`;
  const eperm = `throw Object.assign(new Error("connect EPERM 127.0.0.1"), { code: "EPERM" });`;

  test("--json names the URL, the cause and the sandbox, and keeps the code and exit", () => {
    for (const [thrown, cause] of [[refused, "ECONNREFUSED"], [blocked, "FailedToOpenSocket"], [eperm, "EPERM"]] as const) {
      const child = unreachableCli(["inbox", "alpha", "--json"], thrown);
      expect(child.exitCode, cause).toBe(SESSION_EXIT.GENERAL);
      const body = JSON.parse(child.stdout.toString());
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe("SESSION_COMMAND_FAILED");
      expect(body.error.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/session-control\/inbox$/);
      expect(body.error.cause).toBe(cause);
      expect(body.error.message).toContain(body.error.url);
      expect(body.error.message).toContain(cause);
      expect(body.error.hint).toContain("sandbox");
    }
  });

  test("plain output prints the reason and the sandbox hint on stderr", () => {
    const child = unreachableCli(["status", "alpha"], refused);
    expect(child.exitCode).toBe(SESSION_EXIT.GENERAL);
    const stderr = child.stderr.toString();
    expect(stderr).toMatch(/cannot reach the Wolfpack server at http:\/\/127\.0\.0\.1:\d+\/api\/session-control\/status \(ECONNREFUSED\)/);
    expect(stderr).toContain("sandbox");
  });

  test("a sandbox proxy's plain-text 403 is reported as a proxy denial", () => {
    const child = unreachableCli(["inbox", "alpha", "--json"], `return new Response("Connection blocked by network allowlist", { status: 403 });`);
    expect(child.exitCode).toBe(SESSION_EXIT.GENERAL);
    const body = JSON.parse(child.stdout.toString());
    expect(body.error.code).toBe("SESSION_COMMAND_FAILED");
    expect(body.error.cause).toBe("proxy denial (HTTP 403)");
    expect(body.error.hint).toContain("sandbox");
  });

  test("a connect code carried on the error cause counts", () => {
    const child = unreachableCli(["inbox", "alpha", "--json"], `throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });`);
    expect(JSON.parse(child.stdout.toString()).error.cause).toBe("ECONNREFUSED");
  });

  test("a local failure without a connect code keeps the generic message", () => {
    for (const thrown of [`throw new SyntaxError("Unexpected token");`, `throw new Error("offline");`]) {
      const child = unreachableCli(["inbox", "alpha", "--json"], thrown);
      expect(child.exitCode).toBe(SESSION_EXIT.GENERAL);
      expect(JSON.parse(child.stdout.toString())).toEqual({
        ok: false,
        error: { code: "SESSION_COMMAND_FAILED", message: "session command failed" },
      });
    }
  });

  test("a request deadline is not reported as an unreachable server", () => {
    const child = unreachableCli(["inbox", "alpha", "--json"], `throw new DOMException("The operation timed out.", "TimeoutError");`);
    expect(child.exitCode).toBe(SESSION_EXIT.GENERAL);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ok: false,
      error: { code: "SESSION_COMMAND_FAILED", message: "session command failed" },
    });
  });
});

describe("agent wait and agent children", () => {
  test("parses wait modes, the timeout in seconds and a boot-scoped since", () => {
    expect(parseAgentCommand(["wait", "--children", "any"])).toEqual({ ok: true, action: "wait", mode: "any", timeoutMs: 180_000, output: "plain" });
    expect(parseAgentCommand(["wait", "--children", "all", "--timeout", "600", "--since", "7", "--boot-id", "boot", "--json"])).toEqual({
      ok: true, action: "wait", mode: "all", timeoutMs: 600_000, since: 7, bootId: "boot", output: "json",
    });
    expect(parseAgentCommand(["children", "--json"])).toEqual({ ok: true, action: "children", output: "json" });
  });

  test("rejects invalid wait and children arguments", () => {
    for (const argv of [
      ["wait"],
      ["wait", "--children", "some"],
      ["wait", "--children", "any", "--timeout", "0"],
      ["wait", "--children", "any", "--timeout", "601"],
      ["wait", "--children", "any", "--timeout", "1.5"],
      ["wait", "--children", "any", "--since", "3"],
      ["wait", "--children", "any", "--boot-id", "boot"],
      ["wait", "--children", "any", "--since", "-1", "--boot-id", "boot"],
      ["wait", "--children", "any", "--since", "1", "--boot-id", "x".repeat(101)],
      ["wait", "--children", "any", "extra"],
      ["wait", "--children", "any", "--shell"],
      ["children", "extra"],
    ]) {
      expect(parseAgentCommand(argv).ok, argv.join(" ")).toBe(false);
    }
  });

  function agentCli(args: string[], body: unknown): { exitCode: number; stdout: string; stderr: string } {
    const script = `
      process.env.WOLFPACK_SESSION_NAME = "lead";
      process.env.WOLFPACK_SESSION_ID = "lead-id";
      process.env.WOLFPACK_AGENT_KIND = "claude";
      globalThis.fetch = async (url) => {
        console.error("URL " + url);
        return Response.json(${JSON.stringify(body)});
      };
      const { runAgentCommand } = await import("./src/cli/session-control.ts");
      process.exit(await runAgentCommand(${JSON.stringify(args)}));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(), env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe",
    });
    return { exitCode: requireExitCode(child), stdout: child.stdout.toString(), stderr: child.stderr.toString() };
  }

  const waitBody = {
    ok: true, session: "lead", sessionId: "lead-id", children: "any", outcome: "timeout", bootId: "boot", since: 4, cursor: 4, events: [],
  };

  /** Record the fetch options of every request a long-wait CLI command makes. */
  function longWaitFetchOptions(entry: "runAgentCommand" | "runSessionCommand", args: string[], body: unknown): { exitCode: number; options: unknown[] } {
    const script = `
      process.env.WOLFPACK_SESSION_NAME = "lead";
      process.env.WOLFPACK_SESSION_ID = "lead-id";
      process.env.WOLFPACK_AGENT_KIND = "claude";
      const options = [];
      globalThis.fetch = async (url, init) => {
        options.push({ path: new URL(String(url)).pathname, timeout: init?.timeout ?? null, signal: init?.signal ? (init.signal.aborted ? "aborted" : "pending") : null });
        return Response.json(${JSON.stringify(body)});
      };
      const { ${entry} } = await import("./src/cli/session-control.ts");
      const code = await ${entry}(${JSON.stringify(args)});
      console.error("OPTIONS " + JSON.stringify(options));
      process.exit(code);
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(), env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe",
    });
    return { exitCode: requireExitCode(child), options: JSON.parse(child.stderr.toString().match(/OPTIONS (.*)/)![1]!) };
  }

  test("agent wait --children and session wait replace Bun's ~360 s default fetch timeout with their own deadline", () => {
    // Bun 1.4.2 fetch fails a response that stays silent ~360 s; both waits allow 600 s.
    const children = longWaitFetchOptions("runAgentCommand", ["wait", "--children", "any", "--timeout", "600", "--json"], waitBody);
    expect(children.exitCode).toBe(SESSION_EXIT.OK);
    expect(children.options).toEqual([{ path: "/api/session-control/children/wait", timeout: false, signal: "pending" }]);
    const session = longWaitFetchOptions("runSessionCommand", ["wait", "alpha", "ready", "--timeout-ms", "600000", "--json"],
      { ok: true, session: "alpha", sessionId: "alpha-id", matched: true });
    expect(session.exitCode).toBe(SESSION_EXIT.OK);
    expect(session.options).toEqual([{ path: "/api/session-control/wait", timeout: false, signal: "pending" }]);
  });

  test("session prompt replaces Bun's ~360 s default fetch timeout with its own deadline", () => {
    // session prompt allows --timeout-ms up to 600,000 and its route answers only when done.
    const prompt = longWaitFetchOptions("runSessionCommand", ["prompt", "alpha", "run", "--until", "READY", "--timeout-ms", "600000", "--json"],
      { ok: true, session: "alpha", sessionId: "id-alpha", outcome: "matched", outputBoundarySeq: "12" });
    expect(prompt.exitCode).toBe(SESSION_EXIT.OK);
    expect(prompt.options).toEqual([{ path: "/api/session-control/prompt", timeout: false, signal: "pending" }]);
  });

  test("a wait timeout is a successful check-in and the query carries the cursor of this session", () => {
    const child = agentCli(["wait", "--children", "any", "--timeout", "5", "--since", "4", "--boot-id", "boot", "--json"], waitBody);
    expect(child.exitCode).toBe(SESSION_EXIT.OK);
    expect(JSON.parse(child.stdout)).toEqual(waitBody);
    const url = new URL(child.stderr.match(/URL (\S+)/)![1]!);
    expect(url.pathname).toBe("/api/session-control/children/wait");
    expect(Object.fromEntries(url.searchParams)).toEqual({ session: "lead-id", children: "any", timeoutMs: "5000", since: "4", bootId: "boot" });
  });

  test("wait human output distinguishes runtime settlement from task completion without changing JSON", () => {
    const body = { ...waitBody, outcome: "settled", cursor: 6, events: [
      { seq: 5, childName: "worker", event: "done", state: "done", message: "interim yield" },
      { seq: 6, childName: "worker", event: "done", state: "idle" },
    ] };
    const human = agentCli(["wait", "--children", "all"], body);
    expect(human.exitCode).toBe(SESSION_EXIT.OK);
    expect(human.stdout).toBe("runtime settled (cursor 6, boot boot)\n5 worker runtime settled: interim yield\n6 worker runtime settled\n");
    const json = agentCli(["wait", "--children", "all", "--json"], body);
    expect(json.exitCode).toBe(SESSION_EXIT.OK);
    expect(JSON.parse(json.stdout)).toEqual(body);
  });

  test("plain wait output keeps each event on one terminal-safe line", () => {
    const event = { seq: 5, childName: "worker", event: "message", message: "a\u001b[2Jb\nc" };
    const child = agentCli(["wait", "--children", "any"], { ...waitBody, outcome: "events", cursor: 5, events: [event] });
    expect(child.exitCode).toBe(SESSION_EXIT.OK);
    expect(child.stdout).toBe("events (cursor 5, boot boot)\n5 worker message: a [2Jb c\n");
  });

  test("rejects a wait response for another session and lists children", () => {
    const other = agentCli(["wait", "--children", "all", "--json"], { ...waitBody, sessionId: "other-id" });
    expect(other.exitCode).toBe(SESSION_EXIT.GENERAL);
    expect(JSON.parse(other.stdout).error.code).toBe("INVALID_CHILD_WAIT_RESPONSE");
    const list = agentCli(["children"], {
      ok: true, session: "lead", sessionId: "lead-id", bootId: "boot",
      children: [{ session: "worker", sessionId: "worker-id", state: "idle", settled: true, lastEvent: { event: "done" } }],
    });
    expect(list.exitCode).toBe(SESSION_EXIT.OK);
    expect(list.stdout).toBe("worker idle runtime settled (last: runtime settled)\n");
    expect(list.stderr).toContain("/api/session-control/children?session=lead-id");
  });
});
