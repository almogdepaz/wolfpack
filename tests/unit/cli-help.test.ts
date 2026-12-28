import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json";
import { requireExitCode } from "../require-exit-code.ts";

const root = process.cwd();
const cliEntry = join(root, "src/cli/index.ts");
const emptyHome = mkdtempSync(join(tmpdir(), "wolfpack-cli-help-empty-"));

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], env: Readonly<Record<string, string>> = {}): CliResult {
  const child = Bun.spawnSync([process.execPath, cliEntry, ...args], {
    cwd: root,
    env: {
      ...process.env,
      HOME: emptyHome,
      NO_COLOR: "1",
      WOLFPACK_SERVICE: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: requireExitCode(child),
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
}

interface DashboardServiceFixture {
  readonly serviceStartThrows: boolean;
  readonly running: readonly boolean[];
  readonly tailscaleHostname?: string;
}

function runServiceRestartCli(serviceRestartResult: boolean): CliResult {
  const home = mkdtempSync(join(tmpdir(), "wolfpack-cli-service-restart-"));
  const preloadPath = join(home, "service-fixture.ts");
  writeFileSync(preloadPath, `
    import { mock } from "bun:test";
    mock.module(${JSON.stringify(join(root, "src", "cli", "service.ts"))}, () => ({
      serviceInstall: () => {},
      serviceUninstall: () => {},
      serviceStop: () => true,
      serviceStart: () => true,
      serviceRestart: () => ${serviceRestartResult},
      serviceStatus: () => {},
      isServiceInstalled: () => true,
      isServiceRunning: () => true,
      installCandidatePair: () => { throw new Error("unexpected package installation"); },
      updateStableBinary: () => false,
      uninstall: () => {},
      generatePlist: () => "",
      generateSystemdUnit: () => "",
    }));
  `);
  try {
    const child = Bun.spawnSync([
      process.execPath,
      "--preload",
      preloadPath,
      cliEntry,
      "service",
      "restart",
      "--server-only",
    ], {
      cwd: root,
      env: { ...process.env, HOME: home, WOLFPACK_DIR: join(home, ".wolfpack"), NO_COLOR: "1", WOLFPACK_SERVICE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: requireExitCode(child),
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

interface DashboardResult extends CliResult {
  readonly port: number;
}

async function runDashboard(fixture: DashboardServiceFixture): Promise<DashboardResult> {
  const home = mkdtempSync(join(tmpdir(), "wolfpack-cli-dashboard-"));
  // Output tests still isolate service managers, but readiness uses real HTTP.
  const listener = fixture.running.every(Boolean) ? Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ status: "ready", broker: { state: "ready" } }),
  }) : undefined;
  const port = listener?.port ?? 18790;
  const preloadPath = join(home, "service-fixture.ts");
  mkdirSync(join(home, ".wolfpack"), { recursive: true });
  writeFileSync(join(home, ".wolfpack", "config.json"), JSON.stringify({
    devDir: root,
    port,
    tailscaleHostname: fixture.tailscaleHostname,
  }));
  writeFileSync(preloadPath, `
    import { mock } from "bun:test";
    const running = ${JSON.stringify(fixture.running)};
    let runningCall = 0;
    mock.module(${JSON.stringify(join(root, "src", "cli", "service.ts"))}, () => ({
      serviceInstall: () => {},
      serviceUninstall: () => {},
      serviceStop: () => {},
      serviceStart: ${fixture.serviceStartThrows ? '() => { throw new Error("simulated dashboard service start failure"); }' : "() => true"},
      serviceRestart: () => true,
      serviceStatus: () => {},
      isServiceInstalled: () => true,
      isServiceRunning: () => running[runningCall++] ?? false,
      installCandidatePair: () => { throw new Error("unexpected package installation"); },
      updateStableBinary: () => false,
      uninstall: () => {},
      generatePlist: () => "",
      generateSystemdUnit: () => "",
    }));
  `);
  const { WOLFPACK_SERVICE: _serviceMode, ...environment } = process.env;
  try {
    const child = Bun.spawn([process.execPath, "--preload", preloadPath, cliEntry], {
      cwd: root,
      env: { ...environment, HOME: home, WOLFPACK_DIR: join(home, ".wolfpack"), NO_COLOR: "1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 3000,
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr, port };
  } finally {
    listener?.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

afterAll(() => {
  rmSync(emptyHome, { recursive: true, force: true });
});

describe("cli help dispatch", () => {
  for (const alias of [["--help"], ["-h"], ["help"]] as const) {
    test(`top-level ${alias[0]} is side-effect-free and discovers create and spawn`, () => {
      const child = runCli(alias);

      expect(child.exitCode).toBe(0);
      expect(child.stdout).toContain("Usage: wolfpack");
      expect(child.stdout).toContain("wolfpack session create");
      expect(child.stdout).toContain("wolfpack agent spawn");
      for (const command of [
        "setup",
        "service",
        "doctor",
        "list",
        "session",
        "kill",
        "attach",
        "uninstall",
      ]) {
        expect(child.stdout).toContain(command);
      }
      expect(child.stdout).not.toContain("migrate-plan");
      expect(child.stdout).not.toContain("worker");
      expect(child.stdout).not.toContain("Ralph");
      expect(child.stdout).not.toContain("No valid config found");
      expect(child.stdout).not.toContain("Scan to open on your phone");
      expect(child.stderr).toBe("");
    });
  }

  for (const alias of [["setup", "--help"], ["setup", "-h"], ["setup", "help"]] as const) {
    test(`${alias.join(" ")} is side-effect-free`, () => {
      const child = runCli(alias);

      expect(child.exitCode).toBe(0);
      expect(child.stdout).toContain("Usage: wolfpack setup");
      expect(child.stdout).toContain("--defer-service-restart");
      expect(child.stdout).toContain("wolfpack setup --autonomy-skill <pi|claude|codex>");
      expect(child.stdout).not.toContain("Checking prerequisites");
      expect(child.stderr).toBe("");
    });
  }

  for (const alias of [["session", "--help"], ["session", "-h"], ["session", "help"]] as const) {
    test(`${alias.join(" ")} prints canonical session help`, () => {
      const child = runCli(alias);

      expect(child.exitCode).toBe(0);
      for (const command of ["create", "status", "open", "read", "send", "wait", "prompt", "current-context"]) {
        expect(child.stdout).toContain(`wolfpack session ${command}`);
      }
      expect(child.stdout).not.toContain("No valid config found");
      expect(child.stdout).not.toContain("Scan to open on your phone");
      expect(child.stderr).toBe("");
    });
  }

  for (const args of [["session", "create", "--help"], ["agent", "--help"], ["agent", "spawn", "--help"]] as const) {
    test(`${args.join(" ")} is side-effect-free`, () => {
      const child = runCli(args);
      expect(child.exitCode).toBe(0);
      expect(child.stdout).toContain(args[0] === "agent" ? "wolfpack agent spawn" : "wolfpack session create");
      expect(child.stdout).toContain("[--harness <agent>]");
      expect(child.stdout).not.toContain("No valid config found");
      expect(child.stderr).toBe("");
    });
  }

  test("inbox help is side-effect-free and documents polling", () => {
    for (const args of [["session", "inbox", "--help"], ["agent", "inbox", "--help"]]) {
      const child = runCli(args);
      expect(child.exitCode).toBe(0);
      expect(child.stdout).toContain("inbox");
      expect(child.stdout).toContain("--since <seq>");
      expect(child.stderr).toBe("");
    }
  });

  test("global machine help is side-effect-free and documents the selector", () => {
    for (const args of [
      ["--machine", "peer", "--help"],
      ["--machine", "peer", "session", "--help"],
      ["--machine", "peer", "session", "status", "--help"],
      ["--machine", "peer", "session", "inbox", "--help"],
      ["--machine", "peer", "agent", "inbox", "--help"],
      ["--machine", "peer", "session", "prompt", "--help"],
      ["--machine", "peer", "agent", "spawn", "--help"],
      ["--machine", "peer", "list", "--help"],
    ]) {
      const child = runCli(args);
      expect(child.exitCode, args.join(" ")).toBe(0);
      expect(child.stdout).toContain("--machine <short-name-or-fqdn>");
      expect(child.stderr).toBe("");
    }
  });

  test("rejects malformed and unsupported global machine combinations before any probe", () => {
    for (const args of [
      ["--machine"],
      ["--machine", "peer", "--machine", "other", "list"],
      ["list", "--machine", "peer"],
      ["session", "send", "local-session", "--machine", "peer"],
      ["session", "send", "local-session", "--machine=peer"],
      ["--machine", "peer", "session", "send", "remote-session", "--machine", "other"],
      ["--machine", "peer", "session", "send", "remote-session", "--machine=other"],
      ["--machine", "peer", "doctor", "--json"],
      ["--machine", "peer", "agent", "notify-parent", "--json"],
      ["--machine", "peer", "session", "current-context", "--json"],
    ]) {
      const child = runCli(args);
      expect(child.exitCode, args.join(" ")).toBe(2);
      expect(child.stderr, args.join(" ")).not.toContain("No valid config found");
    }
  });

  test("session open help needs no parent context and performs no HTTP request", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requestCount++;
        return Response.json({ error: "unexpected request" }, { status: 500 });
      },
    });
    const home = mkdtempSync(join(tmpdir(), "wolfpack-cli-open-help-"));
    mkdirSync(join(home, ".wolfpack"), { recursive: true });
    writeFileSync(join(home, ".wolfpack/config.json"), JSON.stringify({
      devDir: root,
      port: server.port,
    }));
    const {
      WOLFPACK_SESSION_NAME: _sessionName,
      WOLFPACK_AGENT_KIND: _agentKind,
      ...envWithoutParent
    } = process.env;

    try {
      const child = Bun.spawn([process.execPath, cliEntry, "session", "open", "--help"], {
        cwd: root,
        env: {
          ...envWithoutParent,
          HOME: home,
          NO_COLOR: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      expect(exitCode).toBe(0);
      expect(stdout).toContain("Usage: wolfpack session open <project>");
      expect(stdout).toContain("[--harness <agent>]");
      expect(stdout).not.toContain("wolfpack session context is missing");
      expect(stderr).toBe("");
      expect(requestCount).toBe(0);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("non-interactive attach writes an uncolored diagnostic to stderr", () => {
    const child = runCli(["attach"]);

    expect(child.exitCode).not.toBe(0);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("requires an interactive tty");
    expect(child.stderr).not.toContain("\x1b[");
  });

  test("version is side-effect-free and machine-readable", () => {
    const child = runCli(["--version"]);

    expect(child.exitCode).toBe(0);
    expect(child.stdout).toBe(`${pkg.version}\n`);
    expect(child.stderr).toBe("");
  });

  test("ChatGPT account management is local-only and refuses unattended access", () => {
    const help = runCli(["chatgpt", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("wolfpack chatgpt login <profile>");
    expect(help.stdout).toContain("Only approve connects an account to Pi");
    const remote = runCli(["--machine", "other", "chatgpt", "login", "lab"]);
    expect(remote.exitCode).toBe(2);
    expect(remote.stderr).toContain("--machine is not supported");
    const unattended = runCli(["chatgpt", "login", "lab"]);
    expect(unattended.exitCode).not.toBe(0);
    expect(unattended.stderr).toContain("local terminal");
    expect(runCli(["chatgpt", "logout", "../invalid"]).exitCode).toBe(2);
  });

  test("ChatGPT model check requires explicit plan usage and accepts no custom prompt", () => {
    const help = runCli(["chatgpt", "--help"]);
    expect(help.stdout).toContain("wolfpack chatgpt models <profile>");
    expect(help.stdout).toContain("wolfpack chatgpt probe <profile> <model> --confirm-plan-usage");
    expect(runCli(["chatgpt", "probe", "lab", "model"]).exitCode).toBe(2);
    expect(runCli(["chatgpt", "probe", "lab", "model", "--confirm-plan-usage", "prompt"]).exitCode).toBe(2);
    expect(runCli(["chatgpt", "probe", "lab", "model", "--confirm-plan-usage"]).stderr).toContain("local terminal");
    expect(runCli(["chatgpt", "models", "lab"]).stderr).toContain("local terminal");
    expect(runCli(["--machine", "other", "chatgpt", "models", "lab"]).exitCode).toBe(2);
  });

  test("ChatGPT restricted Pi approval is explicit, project-bound, local-only and cancellable", () => {
    const help = runCli(["chatgpt", "--help"]);
    expect(help.stdout).toContain(
      "wolfpack chatgpt approve <profile> <model> --project-dir <dir> [--pi-package-dir <dir>] --confirm-plan-usage");
    expect(help.stdout).toContain("wolfpack chatgpt cancel");
    expect(runCli(["--help"]).stdout).toContain("approve one restricted Pi session");
    const base = ["chatgpt", "approve", "lab", "model"];
    for (const invalid of [
      [...base, "--project-dir", "/tmp"],
      [...base, "--confirm-plan-usage"],
      [...base, "--project-dir", "--confirm-plan-usage"],
      [...base, "--project-dir", "/tmp", "--project-dir", "/tmp", "--confirm-plan-usage"],
      [...base, "--project-dir", "/tmp", "--pi-package-dir", "--confirm-plan-usage"],
      [...base, "--project-dir", "/tmp", "--confirm-plan-usage", "extra"],
      ["chatgpt", "approve", "../x", "model", "--project-dir", "/tmp", "--confirm-plan-usage"],
      ["chatgpt", "approve", "lab", "bad model", "--project-dir", "/tmp", "--confirm-plan-usage"],
      ["chatgpt", "cancel", "lab"],
    ]) {
      expect(runCli(invalid).exitCode).toBe(2);
    }
    const valid = runCli([...base, "--pi-package-dir", "/tmp", "--project-dir", "/tmp", "--confirm-plan-usage"]);
    expect(valid.exitCode).toBe(1);
    expect(valid.stderr).toContain("local terminal");
    expect(runCli(["chatgpt", "cancel"]).stderr).toContain("local terminal");
    expect(runCli(["--machine", "other", "chatgpt", "cancel"]).exitCode).toBe(2);
  });

  test("unknown top-level commands fail on stderr without starting the dashboard", () => {
    const child = runCli(["definitely-not-a-command"]);

    expect(child.exitCode).not.toBe(0);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("Unknown command: definitely-not-a-command");
    expect(child.stderr).toContain("wolfpack --help");
    expect(child.stderr).not.toContain("\x1b[");
    expect(child.stderr).not.toContain("No valid config found");
    expect(child.stderr).not.toContain("Scan to open on your phone");
  });

  test("local-only dashboard prints its configured port without a QR or phone prompt", async () => {
    const child = await runDashboard({ serviceStartThrows: false, running: [true, true, true] });
    const port = child.port;

    expect(child.exitCode, child.stderr).toBe(0);
    expect(child.stderr).toBe("");
    expect(child.stdout).not.toMatch(/[▀▄█]/);
    expect(child.stdout).not.toContain("Scan");
    expect(child.stdout).not.toContain("Remote:");
    expect(child.stdout).toContain(`Local: http://localhost:${port}/`);
    expect(child.stdout).toContain("Open the local URL on this computer; Tailscale is not required for local access.");
  });

  test("tailnet dashboard prints both URLs below the QR with its configured local port", async () => {
    const hostname = "workstation.tailnet.ts.net";
    const child = await runDashboard({ serviceStartThrows: false, running: [true, true, true], tailscaleHostname: hostname });
    const port = child.port;

    expect(child.exitCode, child.stderr).toBe(0);
    expect(child.stderr).toBe("");
    expect(child.stdout).toContain(`https://${hostname}`);
    expect(child.stdout).toContain(`http://localhost:${port}/`);
    const qrEnd = child.stdout.lastIndexOf("▀");
    expect(qrEnd).toBeGreaterThan(-1);
    expect(child.stdout.indexOf("Remote:")).toBeGreaterThan(qrEnd);
    expect(child.stdout.indexOf("Local:")).toBeGreaterThan(child.stdout.indexOf("Remote:"));
    expect(child.stdout).toContain("You can use either URL on this computer; the Tailnet URL requires Tailscale.");
    expect(child.stdout).not.toContain("Both URLs work");
  });

  test("dashboard service-start failure exits nonzero with stderr and no access URLs", async () => {
    const child = await runDashboard({ serviceStartThrows: true, running: [false] });

    expect(child.exitCode, child.stderr).toBe(1);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("simulated dashboard service start failure");
    expect(child.stderr).not.toContain("\x1b[");
  });

  test("dashboard failed restart exits nonzero without access URLs", async () => {
    const child = await runDashboard({ serviceStartThrows: false, running: [true, false] });

    expect(child.exitCode, child.stderr).toBe(1);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("Wolfpack service is not running.");
    expect(child.stderr).toContain("wolfpack service start");
    expect(child.stderr).not.toContain("\x1b[");
  });

  test.each([false, true])("service restart exit status reflects lifecycle success %p", (success) => {
    const child = runServiceRestartCli(success);

    expect(child.exitCode, child.stderr).toBe(success ? 0 : 1);
  });

  test("service help documents the restart-only server option", () => {
    const child = runCli(["service", "--help"]);

    expect(child.exitCode).toBe(0);
    expect(child.stdout).toContain("Usage: wolfpack service [install|uninstall|start|stop|restart|status] [--broker]");
    expect(child.stdout).toContain("wolfpack service restart --server-only");
    expect(child.stderr).toBe("");
  });

  test("events is listed in top-level help and has its own usage", () => {
    expect(runCli(["--help"]).stdout).toContain("wolfpack events");
    const help = runCli(["events", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Usage: wolfpack events [--kinds <kind,...>] [--session <name-or-id>] [--json]");
    const invalid = runCli(["events", "--bogus"]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toContain("Usage: wolfpack events");
  });

  test("invalid service usage writes its diagnostic to stderr", () => {
    const child = runCli(["service"]);

    expect(child.exitCode).toBe(1);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("Usage: wolfpack service [install|uninstall|start|stop|restart|status] [--broker]");
    expect(child.stderr).toContain("wolfpack service restart --server-only");
    expect(child.stderr).not.toContain("\x1b[");
  });

  test("uninstall refusal writes its diagnostic to stderr", () => {
    // Names the directory uninstall would actually remove (WOLFPACK_DIR-aware).
    const child = runCli(["uninstall"], { WOLFPACK_DIR: "/tmp/wolfpack-uninstall-target" });

    expect(child.exitCode).toBe(1);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("Refusing to uninstall without confirmation.");
    expect(child.stderr).toContain("This will recursively delete /tmp/wolfpack-uninstall-target/ (keys, secrets, config).");
    expect(child.stderr).toContain("Re-run with: wolfpack uninstall --yes");
    expect(child.stderr).not.toContain("\x1b[");
  });

  test("only zero arguments select dashboard startup", async () => {
    const cli = await import("../../src/cli/index.ts");

    expect(cli.shouldStartDashboard([])).toBe(true);
    expect(cli.shouldStartDashboard(["--help"])).toBe(false);
    expect(cli.shouldStartDashboard(["unknown"])).toBe(false);
  });
});


describe("setup option parsing", () => {
  test("accepts --autonomy-skill only for one supported harness and no other options", async () => {
    const { parseSetupOptions } = await import("../../src/cli/index.ts");
    const flag = "--autonomy-skill";
    for (const autonomySkill of ["pi", "claude", "codex"] as const) {
      expect(parseSetupOptions([flag, autonomySkill])).toEqual({
        autonomySkill, nonInteractive: false, deferServiceRestart: false,
      });
    }
    for (const args of [
      [flag], [flag, "shell"], [flag, "codex", flag, "pi"],
      ["--non-interactive", flag, "pi"], [flag, "claude", "--defer-service-restart"],
    ]) expect(parseSetupOptions(args)).toBeNull();
  });

  test("standalone setup --autonomy-skill refuses a pipe instead of running the wizard", () => {
    const child = runCli(["setup", "--autonomy-skill", "codex"]);
    expect(child.exitCode).toBe(1);
    expect(child.stderr).toContain("--autonomy-skill requires a TTY");
    expect(child.stdout).not.toContain("Checking prerequisites");
  });

  test("requires explicit non-interactive mode for unattended overrides", async () => {
    const { parseSetupOptions } = await import("../../src/cli/index.ts");
    expect(parseSetupOptions(["--dev-dir", "/tmp/projects"])).toBeNull();
    expect(parseSetupOptions(["--non-interactive", "--dev-dir", "/tmp/projects", "--port", "19000"])).toEqual({
      nonInteractive: true, deferServiceRestart: false, devDir: "/tmp/projects", port: 19000,
    });
    expect(parseSetupOptions(["--defer-service-restart"])).toEqual({
      nonInteractive: false, deferServiceRestart: true,
    });
    expect(parseSetupOptions(["--non-interactive", "--port", "80"])).toBeNull();
  });

  test("accepts a validated machine display-name override, or empty to clear it", async () => {
    const { parseSetupOptions } = await import("../../src/cli/index.ts");
    expect(parseSetupOptions(["--non-interactive", "--display-name", "  Studio Mac "])).toEqual({
      nonInteractive: true, deferServiceRestart: false, displayName: "Studio Mac",
    });
    expect(parseSetupOptions(["--non-interactive", "--display-name", ""])).toEqual({
      nonInteractive: true, deferServiceRestart: false, displayName: "",
    });
    expect(parseSetupOptions(["--display-name", "Studio Mac"])).toBeNull();
    expect(parseSetupOptions(["--non-interactive", "--display-name"])).toBeNull();
    expect(parseSetupOptions(["--non-interactive", "--display-name", "bad\nname"])).toBeNull();
    expect(parseSetupOptions(["--non-interactive", "--display-name", "x".repeat(129)])).toBeNull();
  });
});
