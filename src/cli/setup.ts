/**
 * Interactive setup wizard.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { printAccessUrls } from "./access-output.js";
import { print, yellow } from "../terminal-output.js";
import { bold, green, red, dim, WOLF } from "./formatting.js";
import { WOLFPACK_DIR, IS_MACOS, IS_LINUX, loadConfig, saveConfig, remoteUrl, type Config } from "../config.js";
import { ask, tailscaleBin } from "./config.js";
import {
  isServiceInstalled,
  isServiceRunning,
  refreshInstalledServerService,
  serviceInstall,
  serviceRestart,
} from "./service.js";
import { createLogger } from "../log.js";
import { initializeProviderSettingsFile } from "../initial-provider-settings.js";
import { FIRST_SESSION_GUIDE_URL } from "../documentation-links.js";
import {
  detectInstalledProviderCommands,
  getProviderDisplayName,
} from "../provider-readiness.js";
import { AGENT_KIND, type AutonomousHarness, type OpenableHarness } from "../agent-kind.js";
import {
  PI_TASKS_PACKAGE,
  acceptsPiIntegrationInstall,
  findLegacyPiTasksEntry,
  hasPiTasksPackage,
  installPiIntegration,
  migratePiTasksPackage,
  piTasksRestoreHintLines,
  piAgentDirectory,
  piIntegrationDisclosureLines,
  piTasksMigrationDisclosureLines,
  planPiIntegrationSetup,
} from "./pi-integration.js";
import {
  acceptsClaudeIntegrationPrompt,
  CLAUDE_PLUGIN_INSTALL_COMMAND,
  claudeConfigDirectory,
  claudeIntegrationDisableLines,
  claudeIntegrationDisclosureLines,
  claudePluginInstalled,
  defaultClaudeSetupRunner,
  enableClaudeTaskIntegration,
  planClaudeIntegrationSetup,
} from "./claude-integration-setup.js";
import { bundledSkillPath, inspectSkill, installSkill, type ControlSkillFailure, type SkillKind } from "./control-skill.js";
import { CLAUDE_INTEGRATION, claudeManagedSettingsDropInDirectory } from "../claude-integration.js";
import { configureTailscaleRemoteAccess, inspectTailscaleSelf } from "./tailscale-remote-setup.js";
import pkg from "../../package.json";

const log = createLogger("setup");

function printSetupCompletion(options: {
  readonly port: number;
  readonly remoteUrl: string | null;
  readonly serviceInstalled: boolean;
  readonly serviceRunning: boolean;
  readonly detectedProviders: readonly OpenableHarness[];
}): void {
  const firstProvider = options.detectedProviders[0];

  print("");
  print(green("  Setup complete — next steps:"));
  printAccessUrls(options.port, options.remoteUrl);
  const serviceNextStep = options.serviceRunning
    ? "  Service: running (check with 'wolfpack service status')."
    : options.serviceInstalled
      ? "  Service: installed but stopped (start with 'wolfpack service start')."
      : "  Start: 'wolfpack' now, or 'wolfpack service install' at login.";
  print(dim(serviceNextStep));
  print(dim("  Check: 'wolfpack doctor'"));
  print(dim(firstProvider
    ? `  Next: select Create your first session and choose ${getProviderDisplayName(firstProvider)}, or choose Shell.`
    : "  Next: select Create your first session and choose Shell. Add an agent later in Settings → Agents."));
  print(dim(`  First session: ${FIRST_SESSION_GUIDE_URL}`));
  print("");
}

function installPackages(pkgs: string[]) {
  if (IS_MACOS) {
    try {
      execFileSync("brew", ["--version"], { stdio: "ignore" });
    } catch { /* expected: homebrew not installed */
      print(red("  Homebrew is required to install dependencies."));
      print(dim("  Install from https://brew.sh"));
      return;
    }
    const brewPkgs = pkgs.filter((p) => p !== "tailscale");
    const brewCasks = pkgs.filter((p) => p === "tailscale");
    if (brewPkgs.length > 0) {
      print(`  Installing ${brewPkgs.join(", ")}...`);
      execFileSync("brew", ["install", "--quiet", ...brewPkgs], { stdio: "inherit" });
    }
    if (brewCasks.length > 0) {
      print("  Installing Tailscale (GUI app)...");
      execFileSync("brew", ["install", "--cask", "--quiet", "tailscale"], { stdio: "inherit" });
    }
  } else if (IS_LINUX) {
    try {
      execFileSync("apt", ["--version"], { stdio: "ignore" });
    } catch { /* expected: apt not available on this system */
      print(red("  apt is required to install dependencies."));
      return;
    }
    const aptPkgs = pkgs.filter((p) => p !== "tailscale");
    if (aptPkgs.length > 0) {
      print(`  Installing ${aptPkgs.join(", ")}...`);
      execFileSync("sudo", ["apt", "update", "-qq"], { stdio: "inherit" });
      execFileSync("sudo", ["apt", "install", "-y", "-qq", ...aptPkgs], { stdio: "inherit" });
    }
    if (pkgs.includes("tailscale")) {
      print("  Installing Tailscale...");
      // This is the official Tailscale install endpoint. Download before execution
      // rather than piping a network response into a privileged shell.
      const installDir = mkdtempSync(join(tmpdir(), "wolfpack-tailscale-install-"));
      const installScript = join(installDir, "install.sh");
      try {
        execFileSync("curl", ["-fsSL", "https://tailscale.com/install.sh", "-o", installScript], { stdio: "inherit" });
        execFileSync("sudo", ["sh", installScript], { stdio: "inherit" });
      } finally {
        rmSync(installDir, { recursive: true, force: true });
      }
    }
  } else {
    print(red("  Unsupported platform. Please install manually: " + pkgs.join(", ")));
  }
}

function configureInteractiveTailscaleRemoteAccess(options: {
  readonly interactive: boolean;
  readonly hasTailscale: boolean;
  readonly binary: string | null;
  readonly port: number;
}): string | undefined {
  const binary = options.binary;
  if (!options.interactive || !options.hasTailscale || !binary) return undefined;

  const runTailscale = (args: readonly string[]): string => {
    const [file, fileArgs] = IS_LINUX
      ? ["sudo", [binary, ...args]]
      : [binary, [...args]];
    return execFileSync(file, fileArgs, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  };
  const inspectSelf = () => {
    try { return inspectTailscaleSelf(runTailscale(["status", "--self", "--json"])); }
    catch { return { status: "unavailable" } as const; }
  };
  let self = inspectSelf();
  if (self.status !== "ready" && (self.status === "logged-out" || self.status === "unavailable")) {
    if (IS_MACOS) {
      print(dim("  Launching Tailscale.app for sign-in..."));
      try { execFileSync("open", ["/Applications/Tailscale.app"], { stdio: "ignore" }); } catch (e: unknown) {
        log.warn("setup: failed to launch Tailscale.app", { error: e instanceof Error ? e.message : String(e) });
      }
    } else if (IS_LINUX) {
      print(dim("  Run 'sudo tailscale up' in another terminal to sign in."));
    }
    while (self.status !== "ready" && options.interactive) {
      const retry = ask("  Sign in, then press Enter to retry (or type skip): ");
      if (retry.toLowerCase() === "skip") break;
      self = inspectSelf();
    }
  }
  if (self.status === "ready") {
    const configured = configureTailscaleRemoteAccess({
      binary,
      port: options.port,
      run: (_file, args) => runTailscale(args),
    });
    if (configured.status === "verified") {
      print(green(`  Tailscale serving at ${configured.origin}/`));
      return configured.hostname;
    }
    print(red("  Tailscale Serve could not be structurally verified; no phone QR will be shown."));
    print(dim(`  Retry: ${IS_LINUX ? "sudo " : ""}${binary} serve --bg ${options.port}`));
  } else if (self.status === "logged-out") {
    print(yellow("  Tailscale is not signed in; phone and remote access remain unavailable."));
  } else if (self.status === "malformed-status") {
    print(red("  Tailscale returned malformed identity data; remote access remains unavailable."));
  } else {
    print(yellow("  Tailscale is unavailable; phone and remote access remain unavailable."));
  }
  return undefined;
}

function reconcileSetupService(
  previousConfig: Config | null,
  config: Config,
  deferServiceRestart: boolean | undefined,
): { readonly serviceInstalled: boolean; readonly serviceRunning: boolean } {
  const serviceInstalled = isServiceInstalled();
  let serviceRunning = serviceInstalled && isServiceRunning();
  const descriptorSettingsChanged = previousConfig?.devDir !== config.devDir
    || previousConfig?.port !== config.port;
  // The server reads the remote origin and display name only at startup.
  const serverStartupSettingsChanged = previousConfig?.tailscaleHostname !== config.tailscaleHostname
    || previousConfig?.displayName !== config.displayName;
  if (descriptorSettingsChanged && serviceInstalled) {
    refreshInstalledServerService({ reload: !deferServiceRestart });
    if (!deferServiceRestart) serviceRunning = isServiceRunning();
  } else if (serverStartupSettingsChanged && serviceRunning && !deferServiceRestart) {
    if (!serviceRestart({ broker: false, skipBrokerSessionWarning: true })) {
      throw new Error("failed to restart server service after setup changes");
    }
    serviceRunning = isServiceRunning();
  }
  return { serviceInstalled, serviceRunning };
}

/** Offers the legacy Pi Tasks package migration; returns true when the legacy package is installed. */
function handlePiTasksMigration(interactive: boolean): boolean {
  const legacy = findLegacyPiTasksEntry();
  if (legacy === undefined) return false;
  print("");
  print(bold("  Pi Tasks migration:"));
  for (const line of piTasksMigrationDisclosureLines(legacy.source, legacy.filters)) {
    print(dim(line));
  }
  if (!interactive) {
    print(dim("  Non-interactive mode skipped the migration; run the commands above, or 'wolfpack setup' interactively."));
    return true;
  }
  const migrate = ask("  Migrate Pi Tasks now? [y/N] ");
  if (!acceptsPiIntegrationInstall(migrate)) {
    print(dim("  Skipped the Pi Tasks migration."));
    return true;
  }
  const result = migratePiTasksPackage({ pathValue: process.env.PATH });
  if (result.status === "failed") {
    print(red(`  Pi Tasks migration stopped at: ${result.failedCommand}`));
    for (const command of result.retryCommands) print(dim(`  Retry: ${command}`));
    if (result.settingsPath !== undefined && result.restoreEntry !== undefined) {
      for (const line of piTasksRestoreHintLines({ settingsPath: result.settingsPath, restoreEntry: result.restoreEntry })) {
        print(yellow(line));
      }
    }
    return true;
  }
  print(green(`  Migrated Pi Tasks to ${PI_TASKS_PACKAGE}.`));
  if (result.status === "filters_not_restored") {
    for (const line of piTasksRestoreHintLines(result)) print(yellow(line));
  }
  print(dim("  Start a fresh Pi session, or run /reload in an existing session."));
  return true;
}

function reportSkillFailure(result: ControlSkillFailure, kind: SkillKind = "control"): void {
  if (result.status === "skill_exists") {
    print(yellow(`  Skill changed or already exists; review ${result.skillPath} manually.`));
  } else {
    print(red(`  Could not install the ${kind} skill at ${result.skillPath}.`));
    if (result.recoveryPath) {
      print(yellow(`  Review the staged files and any previous copy in ${result.recoveryPath} before retrying.`));
    } else {
      print(dim(kind === "control"
        ? "  Check the destination and write access before rerunning 'wolfpack setup'."
        : "  Check the destination and write access before retrying."));
    }
  }
}

function offerSkill(
  kind: SkillKind, harness: string, directory: string, interactive: boolean, state = inspectSkill(directory, kind),
): void {
  print("");
  print(dim(`  ${harness} ${kind} skill is ${state}: ${bundledSkillPath(directory, kind)}`));
  if (state === "current") return;
  if (state !== "missing" && state !== "outdated") {
    print(yellow("  Left unchanged. Review the skill and its references manually."));
    return;
  }
  if (!interactive) {
    print(dim("  Run 'wolfpack setup' interactively to install or upgrade the optional skill."));
    return;
  }
  print(dim(kind === "control"
    ? "  Session control and Plans only. No Tasks plugin or administrator access required."
    : "  Installs wolfpack-autonomy only. Does not activate it or install session control or Tasks."));
  print(dim("  Skills can execute commands with your user permissions. Review before accepting."));
  if (state === "outdated") print(dim("  Wolfpack will keep the previous bundle outside the skills directory."));
  const action = state === "outdated" ? "Upgrade" : "Install";
  if (ask(`  ${action} Wolfpack's ${kind} skill for ${harness}? [y/N] `).toLowerCase() !== "y") return;
  const result = installSkill(directory, kind, state);
  if (result.status !== "installed") return reportSkillFailure(result, kind);
  print(green(`  Installed the ${harness} ${kind} skill. Start a fresh session to load it.`));
  if (result.backup) print(dim(`  Previous skill: ${result.backup}`));
}

function handleOptionalPiIntegration(interactive: boolean): void {
  const piIntegrationMode = planPiIntegrationSetup(process.env.PATH, interactive);
  if (piIntegrationMode === "hidden") return;
  const migration = handlePiTasksMigration(interactive);
  const directory = piAgentDirectory();
  const state = inspectSkill(directory, "control");
  // Never reinstall Tasks to update an existing skill or during package migration.
  if (migration || state !== "missing" || hasPiTasksPackage(directory)) {
    return offerSkill("control", "Pi", directory, interactive, state);
  }
  if (piIntegrationMode === "prompt") {
    print("");
    print(bold("  Optional Pi integration:"));
    for (const line of piIntegrationDisclosureLines()) {
      print(dim(line));
    }
    const installPi = ask("  Install Wolfpack's control skill and Pi Tasks? [y/N] ");
    if (acceptsPiIntegrationInstall(installPi)) {
      const installResult = installPiIntegration({ pathValue: process.env.PATH });
      if (installResult.status === "installed") {
        print(green("  Installed the Wolfpack control skill and Pi Tasks."));
        print(dim("  Start a fresh Pi session, or run /reload in an existing session."));
      } else if (installResult.status !== "extension_failed") {
        reportSkillFailure(installResult);
      } else {
        print(red(`  Pi integration install stopped at ${installResult.failedSource}.`));
        print(dim(`  Retry: ${installResult.retryCommand}`));
        print(dim("  Wolfpack's control skill was installed; Pi Tasks remains unavailable until the retry succeeds."));
      }
    } else {
      print(dim("  Skipped optional Pi integration."));
    }
  } else if (piIntegrationMode === "guidance") {
    print("");
    print(dim("  Pi detected; non-interactive mode skipped the optional Pi integration."));
    print(dim("  Run 'wolfpack setup' interactively to install the control skill and Pi Tasks."));
  }
}

function withoutClaudeTaskIntegration(config: Config): Config {
  const { claudeTaskIntegration: _claudeTaskIntegration, ...rest } = config;
  return rest;
}

/**
 * Offers, verifies or disables the Claude task integration. The flag is saved only after every step
 * succeeds; a failure or a disable saves the config without it.
 */
function handleOptionalClaudeIntegration(interactive: boolean, config: Config): void {
  const mode = planClaudeIntegrationSetup(process.env.PATH, interactive);
  if (mode === "hidden") return;
  const directory = claudeConfigDirectory();
  offerSkill("control", "Claude", directory, interactive);
  const enabled = config.claudeTaskIntegration === true;
  const dropInDirectory = claudeManagedSettingsDropInDirectory();
  print("");
  if (mode === "guidance") {
    print(dim(enabled
      ? "  Claude task integration is on; non-interactive mode skipped its checks."
      : "  Claude detected; non-interactive mode skipped the optional Claude task integration."));
    print(dim(`  Run 'wolfpack setup' interactively to ${enabled ? "verify or disable" : "enable"} it.`));
    // read-only: non-interactive setup changes nothing, but must not hide a plugin that other projects cannot use
    if (enabled && !claudePluginInstalled(claudeConfigDirectory())) {
      print(yellow(`  Claude plugin ${CLAUDE_INTEGRATION.pluginSpec} is not installed in Claude's user scope.`));
      print(dim(`  Install it for all projects with: ${CLAUDE_PLUGIN_INSTALL_COMMAND}`));
    }
    return;
  }
  print(bold("  Optional Claude task integration:"));
  if (enabled) {
    if (acceptsClaudeIntegrationPrompt(ask("  The Claude task integration is on. Disable it? [y/N] "))) {
      saveConfig(withoutClaudeTaskIntegration(config));
      print(green("  Disabled the Claude task integration."));
      for (const line of claudeIntegrationDisableLines(dropInDirectory)) print(dim(line));
      return;
    }
    print(dim("  Verifying the Claude task integration..."));
  } else {
    for (const line of claudeIntegrationDisclosureLines(dropInDirectory)) print(dim(line));
    if (!acceptsClaudeIntegrationPrompt(ask("  Enable the Claude task integration? [y/N] "))) {
      print(dim("  Skipped the optional Claude task integration."));
      return;
    }
  }
  const result = enableClaudeTaskIntegration({
    run: defaultClaudeSetupRunner,
    env: process.env,
    claudeConfigDirectory: claudeConfigDirectory(),
    dropInDirectory,
    confirmDropIn: (dropInPath) => acceptsClaudeIntegrationPrompt(ask(`  Use sudo to write ${dropInPath}? [y/N] `)),
    report: (line) => print(dim(line)),
  });
  if (result.status === "enabled") {
    saveConfig({ ...config, claudeTaskIntegration: true });
    print(green("  Enabled the Claude task integration."));
    print(dim("  New claude sessions launch with the wolfpack-tasks channel."));
    return;
  }
  saveConfig(withoutClaudeTaskIntegration(config));
  print(red(`  Claude task integration stopped: ${result.reason}.`));
  if (result.failedCommand !== undefined) print(dim(`  Failed command: ${result.failedCommand}`));
  print(dim(`  Retry: ${result.retry}`));
  print(dim("  The Claude task integration is off."));
}

async function installSetupService(options: {
  readonly serviceInstalled: boolean;
  readonly serviceRunning: boolean;
  readonly interactive: boolean;
  readonly deferServiceRestart: boolean | undefined;
  readonly onServiceInstallAccepted?: () => Promise<void>;
}): Promise<{ readonly serviceInstalled: boolean; readonly serviceRunning: boolean }> {
  if (options.serviceInstalled) return options;
  if (options.deferServiceRestart) {
    print(dim("  Service activation deferred."));
    return options;
  }
  if (!options.interactive) {
    print(dim("  Non-interactive mode — skipping service install."));
    print(dim("  Run 'wolfpack service install' to start automatically on login."));
    return options;
  }
  const installService = ask("  Start wolfpack automatically on login? [Y/n] ");
  if (installService.toLowerCase() === "n") return options;
  if (options.onServiceInstallAccepted) await options.onServiceInstallAccepted();
  else serviceInstall();
  return { serviceInstalled: true, serviceRunning: true };
}

export interface SetupOptions {
  readonly autonomySkill?: AutonomousHarness;
  readonly nonInteractive?: boolean;
  readonly deferServiceRestart?: boolean;
  readonly devDir?: string;
  readonly port?: number;
  /** Machine display-name override; empty clears it. */
  readonly displayName?: string;
  /** Internal package-owner handoff after interactive service-install acceptance. */
  readonly onServiceInstallAccepted?: () => Promise<void>;
}

export async function setup(options: SetupOptions = {}) {
  print(dim(WOLF));
  print(bold("  WOLFPACK"));
  print(dim(`  ${pkg.description}`));
  print("");

  // Detect non-interactive shells (CI, piped stdin, redirected stdout) so
  // setup can apply deterministic local-only defaults without prompting.
  // process.stdin.isTTY is undefined when not a TTY — treat any non-true
  // value as non-interactive.
  const hasTty = Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
  const interactive = hasTty && !options.nonInteractive;
  if (options.autonomySkill) {
    if (!interactive) throw new Error("setup --autonomy-skill requires a TTY and interactive consent");
    const harness = options.autonomySkill;
    const directory = harness === AGENT_KIND.PI.id ? piAgentDirectory()
      : harness === AGENT_KIND.CLAUDE.id ? claudeConfigDirectory() : join(homedir(), ".agents");
    return offerSkill("autonomy", getProviderDisplayName(harness), directory, interactive);
  }
  if (!interactive && !options.nonInteractive) {
    throw new Error("setup requires a TTY; pass --non-interactive explicitly for safe unattended setup");
  }
  if (options.nonInteractive) {
    print(yellow("  Explicit non-interactive setup."));
    print(dim("  Existing configuration is preserved unless an override is provided."));
    print("");
  }
  const previousConfig = loadConfig();

  print(bold("  Checking prerequisites...\n"));

  let tsBin = tailscaleBin();
  let hasTailscale = !!tsBin;
  if (hasTailscale) {
    print(`  ${green("✓")} Tailscale`);
  } else {
    print(`  ${red("✗")} Tailscale ${dim("(required for Wolfpack phone and remote access)")}`);
  }

  const detectedProviders = detectInstalledProviderCommands(process.env.PATH);
  print(dim(detectedProviders.length > 0
    ? `  Detected coding-agent CLIs: ${detectedProviders.join(", ")}`
    : "  No coding-agent CLIs detected; shell will be enabled."));
  print("");

  // ── Install missing Tailscale dependency ──
  if (!hasTailscale) {
    const installTs = interactive
      ? ask("  Tailscale provides private HTTPS phone and remote access. Install it now? [Y/n] ")
      : "n";
    if (installTs.toLowerCase() !== "n") {
      try {
        installPackages(["tailscale"]);
      } catch (e: unknown) {
        log.warn("setup: Tailscale installation failed", { error: e instanceof Error ? e.message : String(e) });
        print(red("  Tailscale installation failed; continuing with local-only access."));
      }
      tsBin = tailscaleBin();
      hasTailscale = !!tsBin;
    }
    if (!hasTailscale) {
      print(yellow("  Phone and remote access stay unavailable until Tailscale is installed and signed in."));
    }
    print("");
  }

  // Dev directory
  const defaultDev = previousConfig?.devDir ?? resolve(homedir(), "Dev");
  const rawDevDir = options.devDir ?? (interactive ? ask(`  Projects directory [${defaultDev}]: `) : "");
  const devDir = resolve(rawDevDir || defaultDev);

  const SYSTEM_PREFIXES = ["/etc", "/var", "/usr", "/bin", "/sbin", "/sys", "/proc"];
  if (devDir !== defaultDev && SYSTEM_PREFIXES.some(p => devDir === p || devDir.startsWith(p + "/"))) {
    print(red(`  Refusing to use system directory: ${devDir}`));
    process.exit(1);
  }
  if (!devDir.startsWith(homedir())) {
    print(yellow(`  Warning: projects directory is outside your home folder.`));
  }

  if (!existsSync(devDir)) {
    const create = interactive ? ask(`  ${devDir} doesn't exist. Create it? (y/n) `) : "y";
    if (create.toLowerCase() === "y") {
      mkdirSync(devDir, { recursive: true });
      print(green(`  Created ${devDir}`));
    } else {
      print(red("  Aborted."));
      process.exit(1);
    }
  }

  // Port
  const defaultPort = previousConfig?.port ?? 18790;
  const portStr = options.port !== undefined ? String(options.port) : (interactive ? ask(`  Server port [${defaultPort}]: `) : "");
  const port = Math.max(1024, Math.min(65535, Number(portStr) || defaultPort));

  // Tailscale readiness is persisted only after `serve status --json` proves
  // this exact canonical HTTPS origin proxies to Wolfpack's loopback port.
  const verifiedRemoteHostname = configureInteractiveTailscaleRemoteAccess({
    interactive,
    hasTailscale,
    binary: tsBin,
    port,
  });

  const displayName = options.displayName ?? previousConfig?.displayName;
  const config: Config = {
    devDir,
    port,
    ...((verifiedRemoteHostname ?? (!interactive ? previousConfig?.tailscaleHostname : undefined)) && {
      tailscaleHostname: verifiedRemoteHostname ?? previousConfig?.tailscaleHostname,
    }),
    ...(displayName && { displayName }),
    ...(previousConfig?.allowedHosts && { allowedHosts: previousConfig.allowedHosts }),
    ...(previousConfig?.claudeTaskIntegration === true && { claudeTaskIntegration: true }),
    ...(previousConfig?.childEventTypedNotes === false && { childEventTypedNotes: false as const }),
  };
  saveConfig(config);
  // The plist/unit embeds config values, while the remote-origin policy is
  // loaded by the server. Both paths must preserve broker-owned PTYs.
  let { serviceInstalled, serviceRunning } = reconcileSetupService(
    previousConfig,
    config,
    options.deferServiceRestart,
  );

  const settingsPath = join(WOLFPACK_DIR, "bridge-settings.json");
  let autonomousDefault = false;
  if (interactive && !existsSync(settingsPath)) {
    print(dim("  New Pi, Claude Code and Codex sessions can use Plans to follow through on approved work."));
    print(dim("  Starts a model turn even without a prompt. No new permissions. Override per session."));
    autonomousDefault = ask("  Enable autonomous follow-through by default? [y/N] ").toLowerCase() === "y";
  }
  if (interactive) print(dim("  Change this machine's default in Settings → Agents → Autonomous follow-through."));
  initializeProviderSettingsFile({
    settingsPath,
    autonomousDefault,
    pathValue: process.env.PATH,
  });

  handleOptionalPiIntegration(interactive);
  handleOptionalClaudeIntegration(interactive, config);

  ({ serviceInstalled, serviceRunning } = await installSetupService({
    serviceInstalled,
    serviceRunning,
    interactive,
    deferServiceRestart: options.deferServiceRestart,
    onServiceInstallAccepted: options.onServiceInstallAccepted,
  }));

  printSetupCompletion({
    port: config.port,
    remoteUrl: verifiedRemoteHostname ? remoteUrl(config) : null,
    serviceInstalled,
    serviceRunning,
    detectedProviders,
  });
}
