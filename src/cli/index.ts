#!/usr/bin/env bun
/**
 * CLI dispatch entry point.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { supportsAutonomy, type AutonomousHarness } from "../agent-kind.js";
import { printAccessUrls } from "./access-output.js";
import { exitAfterOutput } from "./exit.js";
import { requireManagedCurl, waitForApplicationReady } from "./readiness.js";
import { print, printError } from "../terminal-output.js";
import { printJson, bold, dim, red, WOLF } from "./formatting.js";
import pkg from "../../package.json";
import {
  loadConfig,
  remoteUrl,
  WOLFPACK_DIR,
} from "../config.js";
import {
  serviceInstall,
  serviceUninstall,
  serviceStop,
  serviceStart,
  serviceRestart,
  serviceStatus,
  isServiceInstalled,
  isServiceRunning,
  installCandidatePair,
  updateStableBinary,
  uninstall,
} from "./service.js";
import { doctor } from "./doctor.js";
import { lsSessions, killSession } from "./sessions.js";
import { attachCommand } from "./attach.js";
import { runAgentCommand, runSessionCommand } from "./session-control.js";
import { applyServiceAuthFile } from "./service-auth.js";
import { logsCommand } from "./logs.js";
import { EVENTS_USAGE, eventsCommand } from "./events.js";
import { execCommand, fileCommand } from "./remote-ops.js";
import { issueJwt } from "../jwt-issue.js";
import { isMachineDisplayName } from "../tailnet-machine-contract.js";
import { extensionsCommand } from "./extensions.ts";
import { extensionDataCommand, extensionDataUsage } from "./extension-data.ts";
import { WOLFPACK_AUTONOMY_SKILL_FILES } from "./pi-skill.js";
import { continuationCommand } from "./continuation.js";
import {
  commandOptionScope,
  extractMachineSelector,
  verifyMachineTarget,
} from "./machine-target.js";
import type {
  MachineTargetFailure,
  VerifiedMachineTarget,
} from "./machine-target.js";

export { loadConfig, saveConfig, type Config } from "../config.js";
export { isPortInUse, killPortHolder } from "./config.js";
export { generatePlist, generateSystemdUnit } from "./service.js";

export function planServiceEnsureAction(
  running: boolean,
  installed: boolean,
): "noop" | "start" | "install" {
  if (running) return "noop";
  return installed ? "start" : "install";
}

export function planBinaryUpdateAction(
  binaryUpdated: boolean,
  running: boolean,
  installed: boolean,
): "server-restart" | "noop" | "start" | "install" {
  if (binaryUpdated && running) return "server-restart";
  return planServiceEnsureAction(running, installed);
}

export function hasUninstallConfirmationFlag(argv: string[]): boolean {
  return argv.includes("--yes") || argv.includes("--force");
}

const HELP_ALIASES = new Set(["--help", "-h", "help"]);
const SERVICE_USAGE = `Usage: wolfpack service [install|uninstall|start|stop|restart|status] [--broker]
       wolfpack service restart --server-only`;

export function topLevelUsage(): string {
  return `Usage: wolfpack [--machine <short-name-or-fqdn>] [command]

Global selector:
  --machine <short-name-or-fqdn>    Target a verified peer for supported session control commands

Commands:
  wolfpack                         Start the dashboard/server
  wolfpack setup                   Run the setup wizard
  wolfpack service <action>        Manage the Wolfpack service
  wolfpack doctor                  Diagnose the installation (--storage for read-only capacity)
  wolfpack chatgpt <action>        Manage local ChatGPT sign-in, test plan access and approve one restricted Pi session (experimental)
  wolfpack list [--json]           List active sessions (alias: ls)
  wolfpack session create <project> Create a top-level session
  wolfpack session <action>        Inspect or control sessions
  wolfpack agent spawn <project>   Spawn a child agent (same harness by default)
  wolfpack agent inbox             Poll this agent session\u0027s parent-notification inbox
  wolfpack agent wait --children any|all Wait for this agent session\u0027s children
  wolfpack agent children          List this agent session\u0027s live children
  wolfpack session inbox <session> Poll a session\u0027s parent-notification inbox
  wolfpack kill <session-or-id> [--json] Kill a session
  wolfpack attach [session]        Attach this terminal to a session
  wolfpack logs [--follow|--json]  Read or follow service logs
  wolfpack events [--kinds ..] [--json] Follow live session and task events
  wolfpack file read|write|edit <path> Read, write or edit a file on the server machine
  wolfpack exec --cwd <dir> -- <cmd>  Run a command on the server machine (no shell)
  wolfpack autonomy                Print the bundled opt-in coordinator skill (no state change)
  wolfpack continuation <verb>     Inspect or advance approved assignment work (local only)
  wolfpack extensions <action>     Install and manage local extension packages
  wolfpack extension-data <action> Read/publish documents or put/delete extension blobs
  wolfpack uninstall --yes         Remove Wolfpack configuration and services
  wolfpack --version               Print the installed version

Help:
  wolfpack --help
  wolfpack setup --help
  wolfpack session --help
  wolfpack agent --help`;
}

export function setupUsage(): string {
  return `Usage: wolfpack setup [--non-interactive] [--defer-service-restart] [--dev-dir <path>] [--port <1024-65535>] [--display-name <name>]
       wolfpack setup --autonomy-skill <pi|claude|codex>

--autonomy-skill offers only the optional wolfpack-autonomy skill. It requires
interactive confirmation and skips the wizard. It does not activate the skill.

Run the first-run setup wizard. Unattended setup must be explicitly enabled;
unspecified fields preserve an existing valid configuration. Service-restart deferral
writes descriptor changes without activation for an installer-managed handoff.
--display-name sets the machine name shown on this and peer dashboards (at most
128 characters); an empty value restores the automatic computer name.
A running server service restarts to apply it.`;
}

export interface ParsedSetupOptions {
  readonly autonomySkill?: AutonomousHarness;
  readonly nonInteractive: boolean;
  readonly deferServiceRestart: boolean;
  readonly devDir?: string;
  readonly port?: number;
  readonly displayName?: string;
}

export function parseSetupOptions(argv: readonly string[]): ParsedSetupOptions | null {
  if (argv.includes("--autonomy-skill")) {
    const [flag, autonomySkill] = argv;
    if (argv.length !== 2 || flag !== "--autonomy-skill") return null;
    if (!autonomySkill || !supportsAutonomy(autonomySkill)) return null;
    return { autonomySkill, nonInteractive: false, deferServiceRestart: false };
  }
  const parsed: { nonInteractive: boolean; deferServiceRestart: boolean; devDir?: string; port?: number; displayName?: string } = {
    nonInteractive: false,
    deferServiceRestart: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--non-interactive") parsed.nonInteractive = true;
    else if (arg === "--defer-service-restart") parsed.deferServiceRestart = true;
    else if (arg === "--dev-dir" && argv[i + 1]) parsed.devDir = argv[++i];
    else if (arg === "--port" && argv[i + 1]) {
      const port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
      parsed.port = port;
    } else if (arg === "--display-name" && i + 1 < argv.length) {
      // Empty clears the override; anything else must satisfy the handshake contract.
      const displayName = argv[++i]!.trim();
      if (displayName && !isMachineDisplayName(displayName)) return null;
      parsed.displayName = displayName;
    } else return null;
  }
  if ((parsed.devDir !== undefined || parsed.port !== undefined || parsed.displayName !== undefined) && !parsed.nonInteractive) return null;
  return parsed;
}

async function runSetup(args: readonly string[] = []): Promise<void> {
  const options = parseSetupOptions(args);
  if (!options) throw new Error(`invalid setup options. ${setupUsage()}`);
  const { setup } = await import("./setup.js");
  const candidates = currentPackageCandidates();
  await setup({
    ...options,
    ...(candidates && {
      onServiceInstallAccepted: () => installCandidatePair(candidates, "explicit"),
    }),
  });
}

export function shouldStartDashboard(argv: readonly string[]): boolean {
  return argv.length === 0;
}

export type ServiceCommandAction = "install" | "uninstall" | "stop" | "start" | "restart" | "status";

export interface ParsedServiceCommand {
  readonly action: ServiceCommandAction;
  readonly broker: boolean;
  readonly serverOnly: boolean;
}

export function parseServiceCommand(argv: readonly string[]): ParsedServiceCommand | null {
  const [action, ...flags] = argv;
  if (!action) return null;
  if (!["install", "uninstall", "stop", "start", "restart", "status"].includes(action)) return null;
  if (flags.some(flag => flag !== "--broker" && flag !== "--server-only")) return null;
  const broker = flags.includes("--broker");
  const serverOnly = flags.includes("--server-only");
  if (serverOnly && (action !== "restart" || broker)) return null;
  return { action: action as ServiceCommandAction, broker, serverOnly };
}

async function start() {
  const serviceMode = process.env.WOLFPACK_SERVICE === "1";
  const serviceAuthFile = process.env.WOLFPACK_SERVICE_AUTH_FILE;
  if (serviceMode && serviceAuthFile) applyServiceAuthFile(serviceAuthFile);

  const packageCandidates = currentPackageCandidates();
  const config = loadConfig();
  if (!config) {
    if (serviceMode) {
      throw new Error("missing or invalid config. Run 'wolfpack setup' to recreate ~/.wolfpack/config.json.");
    }
    if (packageCandidates) {
      await installCandidatePair(packageCandidates, "bootstrap");
      process.exit(0);
    }
    print("  No valid config found. Running setup first...\n");
    await runSetup([]);
    process.exit(0);
  }

  // Service daemon mode — just start the server
  if (serviceMode) {
    process.env.WOLFPACK_DEV_DIR = config.devDir;
    process.env.WOLFPACK_PORT = String(config.port);
    await import("../server/main.js");
    return;
  }

  // A declined login service stays declined. Decide before staging/installing.
  if (!isServiceInstalled()) {
    const { startForeground } = await import("./foreground.js");
    await startForeground(config, () => {
      print(dim(WOLF));
      print(bold("  WOLFPACK"));
      print("");
      printAccessUrls(config.port, remoteUrl(config));
      print("");
    }, packageCandidates?.broker);
    return;
  }

  // CLI invocation — check tooling before staging/replacing managed binaries.
  requireManagedCurl();
  const url = remoteUrl(config);
  const wasRunning = isServiceRunning();
  if (packageCandidates && !wasRunning) {
    await installCandidatePair(packageCandidates, "explicit");
  } else {
    const binaryUpdated = updateStableBinary();
    const action = planBinaryUpdateAction(binaryUpdated, wasRunning, isServiceInstalled());
    if (action === "server-restart") {
      print(dim("  Updated server binary; restarting server only so broker sessions stay attached to the broker."));
      if (!serviceRestart({ broker: false, skipBrokerSessionWarning: true })) throw new Error("Service restart failed.");
    } else if (action === "start") {
      if (!serviceStart()) throw new Error("Service startup failed.");
    } else if (action === "install") serviceInstall();
  }
  if (!isServiceRunning()) throw new Error("Wolfpack service is not running. Run 'wolfpack service start' to retry.");
  if (!waitForApplicationReady(config.port)) {
    throw new Error(`Application startup timed out at localhost:${config.port}: app and broker must be ready. Check ~/.wolfpack/wolfpack.log and ~/.wolfpack/broker.log.`);
  }

  print(dim(WOLF));
  print(bold("  WOLFPACK"));
  print("");
  printAccessUrls(config.port, url);
  print("");
}

function isMachineHelpRequest(argv: readonly string[]): boolean {
  const help = argv.at(-1);
  if (!help || !HELP_ALIASES.has(help)) return false;
  const command = argv.slice(0, -1);
  if (command.length === 0) return true;
  const [family, action] = command;
  if (["list", "ls", "kill", "events"].includes(family ?? "")) return command.length === 1;
  if (family === "session") {
    return command.length === 1 || (command.length === 2 && [
      "create", "open", "organization", "status", "inbox", "read", "send", "wait", "prompt",
    ].includes(action ?? ""));
  }
  if (family === "extension-data") return command.length === 1 || (command.length === 2 && ["read", "publish", "put-blob", "delete-blob"].includes(action ?? ""));
  if (family === "file") return command.length === 1 || (command.length === 2 && ["read", "write", "edit"].includes(action ?? ""));
  if (family === "exec") return command.length === 1;
  return family === "agent"
    && (command.length === 1 || (command.length === 2 && (action === "spawn" || action === "inbox")));
}

function isMachineCommandSupported(argv: readonly string[]): boolean {
  const [family, action] = argv;
  if (["list", "ls", "kill", "events"].includes(family ?? "")) return true;
  if (family === "session") {
    return ["create", "open", "organization", "status", "inbox", "read", "send", "wait", "prompt"].includes(action ?? "");
  }
  if (family === "extension-data") return ["read", "publish", "put-blob", "delete-blob"].includes(action ?? "");
  if (family === "file") return ["read", "write", "edit"].includes(action ?? "");
  if (family === "exec") return true;
  return family === "agent" && (action === "spawn" || action === "inbox");
}

function emitMachineFailure(
  failure: MachineTargetFailure,
  jsonOutput: boolean,
): never {
  if (jsonOutput) printJson({ ok: false, error: { code: failure.code, message: failure.message } });
  else printError(red(`  ${failure.message}`));
  process.exit(failure.exitCode);
}

function currentExecutablePath(): string {
  return process.execPath;
}

function currentPackageCandidates(): { server: string; broker: string } | null {
  const server = currentExecutablePath();
  if (server.endsWith("/bun") || server.endsWith("/bun.exe")) return null;

  const manifestPath = join(dirname(server), "package.json");
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Could not read package metadata beside ${server}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  const packageName = `wolfpack-bridge-${process.platform}-${process.arch}`;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`Invalid package metadata beside ${server}.`);
  }
  if ((manifest as { name?: unknown }).name !== packageName) return null;
  return { server, broker: join(dirname(server), "wolfpack-broker") };
}

async function runInstallCommand(argv: readonly string[]): Promise<void> {
  const [, broker] = argv;
  if (argv.length !== 2 || !broker) throw new Error("Usage: wolfpack install <staged-broker-path>");
  await installCandidatePair({ server: currentExecutablePath(), broker }, "bootstrap");
}

async function runServiceCommand(argv: readonly string[]): Promise<void> {
  if (argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) {
    print(SERVICE_USAGE);
    return;
  }
  const serviceCommand = parseServiceCommand(argv.slice(1));
  if (!serviceCommand) {
    printError(`  ${SERVICE_USAGE}`);
    process.exit(1);
  }
  if (serviceCommand.action === "install") {
    const candidates = currentPackageCandidates();
    if (candidates) await installCandidatePair(candidates, "explicit");
    else serviceInstall();
  }
  else if (serviceCommand.action === "uninstall") serviceUninstall();
  else if (serviceCommand.action === "stop") serviceStop(serviceCommand.broker ? { broker: true } : {});
  else if (serviceCommand.action === "start") {
    if (!serviceStart()) process.exitCode = 1;
  }
  else if (serviceCommand.action === "restart") {
    const restarted = serviceCommand.serverOnly
      ? serviceRestart({ broker: false, skipBrokerSessionWarning: true })
      : serviceRestart(serviceCommand.broker ? { broker: true } : {});
    if (!restarted) process.exitCode = 1;
  } else if (serviceCommand.action === "status") serviceStatus();
}

async function runDoctorCommand(argv: readonly string[]): Promise<void> {
  if (argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) {
    print("Usage: wolfpack doctor [--json] [--fix | --storage]");
    return;
  }
  const flags = argv.slice(1);
  if (flags.some(flag => flag !== "--json" && flag !== "--fix" && flag !== "--storage")) throw new Error("Usage: wolfpack doctor [--json] [--fix | --storage]");
  process.exit(await doctor({ fix: flags.includes("--fix"), json: flags.includes("--json"), storage: flags.includes("--storage") }));
}

function runUninstallCommand(argv: readonly string[]): void {
  if (argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) {
    print("Usage: wolfpack uninstall --yes");
    return;
  }
  if (!hasUninstallConfirmationFlag(argv.slice(1))) {
    printError(red("  Refusing to uninstall without confirmation."));
    printError(dim(`  This will recursively delete ${WOLFPACK_DIR}/ (keys, secrets, config).`));
    printError(dim("  Re-run with: wolfpack uninstall --yes"));
    process.exit(1);
  }
  uninstall();
}

async function dispatchCommand(
  argv: readonly string[],
  target: VerifiedMachineTarget | undefined,
): Promise<void> {
  const [cmd] = argv;
  if (argv.length === 1 && HELP_ALIASES.has(cmd)) {
    print(topLevelUsage());
    return;
  }
  if (argv.length === 1 && (cmd === "--version" || cmd === "-V")) {
    print(pkg.version);
    return;
  }
  if (shouldStartDashboard(argv)) {
    await start();
    return;
  }
  if (cmd === "install") {
    await runInstallCommand(argv);
    return;
  }
  if (cmd === "setup") {
    if (argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) print(setupUsage());
    else await runSetup(argv.slice(1));
    return;
  }
  if (cmd === "service") {
    await runServiceCommand(argv);
    return;
  }
  if (cmd === "chatgpt") {
    const { chatGPTCommand } = await import("./chatgpt");
    return exitAfterOutput(await chatGPTCommand(argv.slice(1)));
  }
  if (cmd === "doctor") {
    await runDoctorCommand(argv);
    return;
  }
  if (cmd === "ls" || cmd === "list") process.exit(await lsSessions(argv.slice(1), target));
  if (cmd === "session") return exitAfterOutput(await runSessionCommand(argv.slice(1), target));
  if (cmd === "agent") return exitAfterOutput(await runAgentCommand(argv.slice(1), target));
  if (cmd === "kill") process.exit(await killSession(argv.slice(1), target));
  if (cmd === "autonomy") {
    if (argv.length === 1) return print(WOLFPACK_AUTONOMY_SKILL_FILES[0].content.trimEnd());
    const usage = "Usage: wolfpack autonomy\nPrint the bundled skill for explicit use in this conversation. Does not modify a running session.";
    if (argv.length === 2 && HELP_ALIASES.has(argv[1])) return print(usage);
    printError(usage);
    return exitAfterOutput(2);
  }
  if (cmd === "continuation") {
    if (target) { printError("continuations are same-machine only"); return exitAfterOutput(2); }
    return exitAfterOutput(await continuationCommand(argv.slice(1)));
  }
  if (cmd === "extensions") process.exit(await extensionsCommand(argv.slice(1)));
  if (cmd === "extension-data") {
    if ((argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) || (argv.length === 3 && ["read", "publish", "put-blob", "delete-blob"].includes(argv[1] ?? "") && HELP_ALIASES.has(argv[2] ?? ""))) print(extensionDataUsage());
    else process.exit(await extensionDataCommand(argv.slice(1), target));
    return;
  }
  if (cmd === "file") return exitAfterOutput(await fileCommand(argv.slice(1), target));
  if (cmd === "exec") return exitAfterOutput(await execCommand(argv.slice(1), target));
  if (cmd === "logs") {
    if (argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) print("Usage: wolfpack logs [--follow] [--json] [--broker]");
    else process.exit(await logsCommand(argv.slice(1)));
    return;
  }
  if (cmd === "events") {
    if (argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) print(EVENTS_USAGE);
    else process.exit(await eventsCommand(argv.slice(1), target));
    return;
  }
  if (cmd === "attach") {
    if (argv.length === 2 && HELP_ALIASES.has(argv[1] ?? "")) print("Usage: wolfpack attach [session] [--take-control] [--prefill full|none]");
    else process.exit(await attachCommand(argv.slice(1)));
    return;
  }
  if (cmd === "uninstall") {
    runUninstallCommand(argv);
    return;
  }
  printError(red(`  Unknown command: ${cmd}`));
  printError(dim("  Run 'wolfpack --help' for available commands."));
  process.exit(1);
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const extracted = extractMachineSelector(rawArgv);
  if (!extracted.ok) emitMachineFailure(extracted.error, commandOptionScope(rawArgv).includes("--json"));
  const argv = [...extracted.argv];
  const jsonOutput = commandOptionScope(argv).includes("--json");
  let target: VerifiedMachineTarget | undefined;
  if (extracted.selector !== undefined && !isMachineHelpRequest(argv)) {
    if (!isMachineCommandSupported(argv)) {
      emitMachineFailure({
        code: "INVALID_MACHINE_SELECTOR",
        message: "--machine is not supported for this command",
        exitCode: 2,
      }, jsonOutput);
    }
    const verified = await verifyMachineTarget(extracted.selector, {
      tailscaleHostname: loadConfig()?.tailscaleHostname,
      jwt: issueJwt(),
    });
    if (!verified.ok) emitMachineFailure(verified.error, jsonOutput);
    target = verified.target;
  }
  await dispatchCommand(argv, target);
}

// only run when executed directly, not when imported for tests
if (import.meta.main) {
  main().catch((e) => {
    printError(red(`  Fatal error: ${e.message || e}`));
    process.exit(1);
  });
}
