import { isInsideCopies } from "./copy-location.js";
import {
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { access, stat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AGENT_KIND, isCreatableHarness, isOpenableHarness, supportsAutonomy, supportsModelSelection } from "../agent-kind.js";
import { createLogger, errMsg } from "../log.js";
import { detectProviderReadiness } from "../provider-readiness.js";
import {
  CMD_REGEX,
  MAX_INITIAL_PROMPT_LENGTH,
  isValidProjectName,
  isValidSessionName,
} from "../validation.js";
import { CHATGPT_APPROVAL_ID, SESSION_CREATE_ERROR } from "../session-create-contract.js";
import { chatgptPickerReady } from "./chatgpt-settings.js";
import { CHILD_CLEANUP } from "../session-cascade-contract.js";
import {
  SESSION_OPEN_ERROR,
  SESSION_OPEN_HTTP_STATUS,
  SESSION_OPEN_MAX_MODEL_LENGTH,
  SESSION_TASK_WORKER_MAX_READINESS_TIMEOUT_MS,
} from "../session-open-contract.js";
import { unicodeCodePointLength } from "../session-prompt-contract.js";
import {
  compactPlanPrompt,
  isSessionPlanRequest,
  PLAN_FILE_UNREADABLE,
  PLAN_FILE_UNREADABLE_MESSAGE,
} from "../session-plan-contract.js";
import type { SessionPlanRequest } from "../session-plan-contract.js";
import type { ClaudeManagedSettingsDropIn } from "../claude-integration.js";
import { DEV_DIR } from "./dev-dir.js";
import { resolveWolfpackDir } from "../wolfpack-dir.js";
import { browseServerDirectory } from "./directory-browser.js";
import type { DirectoryBrowseResult } from "./directory-browser.js";
import {
  DuplicateSessionError,
} from "./backend.js";
import type { ServerContext } from "./context.js";
import {
  hasOnlyKeys,
  hasOptionalType,
  isAllowedSession,
  isJsonObject,
  json,
  parseObjectBody,
  uniqueSessionName,
  validateProjectParam,
} from "./http.js";
import {
  projectDirectoryHttpStatus,
  resolveExistingProjectSelection,
} from "./project-selection.js";
import {
  validateExplicitProjectDir,
  validateProjectDir as validateProjectDirPure,
} from "./validate-project-dir.js";
import { inferAgentKind } from "./session-identity.js";
import type { ParentSessionIdentity } from "./session-identity.js";
import { createTopLevelSession } from "./session-create.js";
import { restrictedPiConfigured, RestrictedPiError } from "./restricted-pi.js";
import { openSubSession, resolveSubSessionHarness, SessionOpenError } from "./session-open.js";
import type { SessionOpenBackend } from "./session-open.js";
import {
  TaskWorkerReadinessError,
  prepareClaudeTaskWorkerLaunch,
  prepareTaskWorkerLaunch,
} from "./task-worker-readiness.js";
import type { PreparedTaskWorkerLaunch, TaskWorkerLaunch } from "./task-worker-readiness.js";
import { claudeTaskIntegrationState, WOLFPACK_DIR } from "../config.js";
import { CLAUDE_INTEGRATION } from "../claude-integration.js";
import {
  readTaskWorkerHostPolicy,
  taskWorkerPolicyPath,
} from "./task-worker-policy.js";
import {
  parseTaskWorkerSettings,
  TASK_WORKER_DEFAULT_EXTENSION_POLICY,
  TASK_WORKER_POLICY_MAX_BYTES,
} from "../task-worker-policy-contract.js";
import { writePrivateJsonFile } from "../persistence.js";
import { getTaskRelayProfile } from "../task-relay/gateway.js";
import {
  DEFAULT_QUIET_ALERT_POLICY,
  isQuietAlertPolicy,
  QUIET_ALERT_MODE,
  QUIET_ALERT_KIND,
} from "../quiet-alert-policy.js";
import { invalidateQuietAlertPolicy } from "../quiet-alert-policy-invalidation.js";
import type { QuietAlertPolicy } from "../quiet-alert-policy.js";
import type { InvalidBodyResponse } from "./http.js";
import type { RouteHandler } from "./route-handler.js";

const log = createLogger("routes");

const SESSION_OPEN_INVALID_BODY_RESPONSE = {
  envelope: {
    error: "invalid session-open request",
    code: SESSION_OPEN_ERROR.INVALID_REQUEST,
  },
  status: SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.INVALID_REQUEST],
} as const satisfies InvalidBodyResponse;

const CREATE_BODY_STRING_KEYS = [
  "project",
  "projectDir",
  "newProject",
  "newProjectParent",
  "cmd",
  "sessionName",
  "parentSession",
  "initialPrompt",
] as const;
const CREATE_BODY_KEYS = new Set<string>([...CREATE_BODY_STRING_KEYS, "autonomous", "restricted", "chatgptApproval"]);
function validTaskWorkerReadinessTimeout(value: number | undefined): boolean {
  return value === undefined || (
    Number.isInteger(value)
    && value >= 1
    && value <= SESSION_TASK_WORKER_MAX_READINESS_TIMEOUT_MS
  );
}

interface TaskWorkerPiOptions {
  readonly taskWorkerPolicy?: unknown;
}

const CLAUDE_TASK_WORKER_PI_OPTIONS_ERROR = "taskWorkerPolicy applies only to Pi task workers";

/**
 * The spawn policy is Pi-only: it selects Pi extensions, env and options. Claude workers get their task
 * tools from the wolfpack-tasks plugin; they accept model selection and a dry run.
 */
function claudeTaskWorkerWithPiOptions(harness: string, body: TaskWorkerPiOptions): boolean {
  return harness === AGENT_KIND.CLAUDE.id && body.taskWorkerPolicy !== undefined;
}

/** Pi and Claude can run task workers. */
function validTaskWorkerHarness(harness: string, body: TaskWorkerPiOptions): boolean {
  if (harness === AGENT_KIND.PI.id) return true;
  return harness === AGENT_KIND.CLAUDE.id && !claudeTaskWorkerWithPiOptions(harness, body);
}

/**
 * Checked before launch preparation so the request fails as a 400, not a retryable preflight 503.
 * Returns the public error while the integration is effectively off for a Claude worker.
 */
function claudeTaskIntegrationOffError(harness: string, dropIn?: ClaudeManagedSettingsDropIn): string | undefined {
  if (harness !== AGENT_KIND.CLAUDE.id) return undefined;
  const integration = claudeTaskIntegrationState(dropIn);
  return integration.on ? undefined : integration.error;
}

function prepareHarnessTaskWorkerLaunch(
  harness: string,
  projectDir: string,
  taskWorkerPolicy: unknown,
  dropIn?: ClaudeManagedSettingsDropIn,
): TaskWorkerLaunch | PreparedTaskWorkerLaunch {
  return harness === AGENT_KIND.CLAUDE.id
    ? prepareClaudeTaskWorkerLaunch(process.env, claudeTaskIntegrationState(dropIn))
    : prepareTaskWorkerLaunch(process.env, projectDir, taskWorkerPolicy);
}

/** The dry-run body: Pi reports its resolved spawn policy, Claude its resolved launch. */
function taskWorkerDryRunBody(
  launch: TaskWorkerLaunch | PreparedTaskWorkerLaunch,
  model: string | undefined,
): Record<string, unknown> {
  if ("diagnostics" in launch) return { ok: true, taskWorkerPolicy: launch.diagnostics };
  return {
    ok: true,
    taskWorkerLaunch: {
      harness: AGENT_KIND.CLAUDE.id,
      executable: launch.executable,
      channel: CLAUDE_INTEGRATION.channelSpec,
      ...(model !== undefined && { model }),
    },
  };
}

function launchFailureBody(error: TaskWorkerReadinessError | SessionOpenError): Record<string, unknown> {
  return {
    error: error.message,
    code: error.code,
    ...(error.createdSession && { createdSession: error.createdSession }),
    ...(error.cleanup && { cleanup: error.cleanup }),
  };
}

const SETTINGS_BODY_STRING_KEYS = ["agentCmd", "addCmd", "removeCmd"] as const;
const SETTINGS_BODY_KEYS = new Set<string>([...SETTINGS_BODY_STRING_KEYS, "setCmdEnabled", "quietAlerts", "autonomousDefault", "isolatedCopies"]);
const SET_CMD_ENABLED_BODY_KEYS = new Set(["cmd", "enabled"]);
const TASK_WORKER_SETTINGS_UNAVAILABLE_RESPONSE = {
  error: "task-worker settings are unavailable",
  code: "TASK_WORKER_SETTINGS_UNAVAILABLE",
} as const;

interface RestrictedLaunch {
  restricted?: true;
  chatgptApproval?: string;
}

function validRestrictedLaunch(body: Record<string, unknown>): boolean {
  return (body.restricted === undefined || body.restricted === true)
    && (body.chatgptApproval === undefined || (body.restricted === true
      && typeof body.chatgptApproval === "string" && CHATGPT_APPROVAL_ID.test(body.chatgptApproval)));
}

interface CreateBody extends Record<string, unknown>, RestrictedLaunch {
  project?: string;
  projectDir?: string;
  newProject?: string;
  newProjectParent?: string;
  cmd?: string;
  sessionName?: string;
  parentSession?: string;
  initialPrompt?: string;
  autonomous?: boolean;
}

function isCreateBody(body: Record<string, unknown>): body is CreateBody {
  return hasOnlyKeys(body, CREATE_BODY_KEYS)
    && hasOptionalType(body, "autonomous", "boolean")
    && validRestrictedLaunch(body)
    && CREATE_BODY_STRING_KEYS.every(key => hasOptionalType(body, key, "string"));
}

interface SessionCreateBody extends Record<string, unknown>, RestrictedLaunch {
  project?: string;
  projectDir?: string;
  harness?: string;
  initialPrompt?: string;
  autonomous?: boolean;
  plan?: SessionPlanRequest;
  taskWorker?: boolean;
  readinessTimeoutMs?: number;
  taskWorkerPolicy?: Record<string, unknown>;
  taskWorkerDryRun?: boolean;
}

function isSessionCreateBody(body: Record<string, unknown>): body is SessionCreateBody {
  const allowedKeys = new Set(["project", "projectDir", "harness", "initialPrompt", "autonomous", "plan", "taskWorker", "readinessTimeoutMs", "taskWorkerPolicy", "taskWorkerDryRun", "restricted", "chatgptApproval"]);
  return Object.keys(body).every(key => allowedKeys.has(key))
    && validRestrictedLaunch(body)
    && hasOptionalType(body, "project", "string")
    && hasOptionalType(body, "projectDir", "string")
    && hasOptionalType(body, "harness", "string")
    && hasOptionalType(body, "initialPrompt", "string")
    && hasOptionalType(body, "autonomous", "boolean")
    && (body.plan === undefined || isSessionPlanRequest(body.plan, false))
    && hasOptionalType(body, "taskWorker", "boolean")
    && hasOptionalType(body, "readinessTimeoutMs", "number")
    && (body.taskWorkerPolicy === undefined || isJsonObject(body.taskWorkerPolicy))
    && hasOptionalType(body, "taskWorkerDryRun", "boolean");
}

interface SessionOpenBody extends Record<string, unknown> {
  project?: string;
  projectDir?: string;
  parentSession: string;
  sessionName?: string;
  harness?: string;
  model?: string;
  initialPrompt?: string;
  plan?: SessionPlanRequest;
  taskWorker?: boolean;
  readinessTimeoutMs?: number;
  taskWorkerPolicy?: Record<string, unknown>;
  taskWorkerDryRun?: boolean;
  /** Record the `outlive` cleanup policy instead of `cascade`. */
  outliveParent?: true;
}

function isSessionOpenBody(body: Record<string, unknown>): body is SessionOpenBody {
  const allowedKeys = new Set(["project", "projectDir", "parentSession", "sessionName", "harness", "model", "initialPrompt", "plan", "taskWorker", "readinessTimeoutMs", "taskWorkerPolicy", "taskWorkerDryRun", "outliveParent"]);
  return Object.keys(body).every(key => allowedKeys.has(key))
    && hasOptionalType(body, "project", "string")
    && hasOptionalType(body, "projectDir", "string")
    && typeof body.parentSession === "string"
    && hasOptionalType(body, "sessionName", "string")
    && hasOptionalType(body, "harness", "string")
    && hasOptionalType(body, "model", "string")
    && hasOptionalType(body, "initialPrompt", "string")
    && (body.plan === undefined || isSessionPlanRequest(body.plan, true))
    && hasOptionalType(body, "taskWorker", "boolean")
    && hasOptionalType(body, "readinessTimeoutMs", "number")
    && (body.taskWorkerPolicy === undefined || isJsonObject(body.taskWorkerPolicy))
    && hasOptionalType(body, "taskWorkerDryRun", "boolean")
    && (body.outliveParent === undefined || body.outliveParent === true);
}

/** Resolves a `--plan` path against the project the child runs in. */
async function planLaunchPrompt(
  plan: SessionPlanRequest,
  projectDir: string,
): Promise<{ readonly prompt: string } | { readonly unreadable: string }> {
  const planPath = resolve(projectDir, plan.path);
  try {
    // The child runs as this uid, so readable here means readable by the child.
    await access(planPath, fsConstants.R_OK);
    // A plan is instructions, and a sandboxed agent wrote everything inside an isolated copy.
    if (!isInsideCopies(await realpath(planPath)) && (await stat(planPath)).isFile()) return { prompt: compactPlanPrompt(planPath, plan.notifyParent) };
  } catch {
    // Missing or unreadable: reported with the resolved path below.
  }
  return { unreadable: planPath };
}

function planUnreadable(res: Parameters<RouteHandler>[1], planPath: string): void {
  json(res, { error: PLAN_FILE_UNREADABLE_MESSAGE, code: PLAN_FILE_UNREADABLE, planPath }, 404);
}

interface SettingsBody extends Record<string, unknown> {
  agentCmd?: string;
  addCmd?: string;
  removeCmd?: string;
  setCmdEnabled?: { cmd: string; enabled: boolean };
  quietAlerts?: QuietAlertPolicy;
  autonomousDefault?: boolean;
  isolatedCopies?: boolean;
}

function taskWorkerSettingsUnavailable(res: Parameters<RouteHandler>[1]): void {
  json(res, TASK_WORKER_SETTINGS_UNAVAILABLE_RESPONSE, 503);
}

function assertSafeTaskWorkerPolicyDestination(path: string): void {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("unsafe task-worker policy destination");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

function serializedTaskWorkerPolicy(policy: unknown): string {
  const serialized = `${JSON.stringify(policy, null, 2)}\n`;
  if (Buffer.byteLength(serialized) > TASK_WORKER_POLICY_MAX_BYTES) {
    throw new Error("task-worker policy exceeds the private file limit");
  }
  return serialized;
}

function isSettingsBody(body: Record<string, unknown>): body is SettingsBody {
  if (!hasOnlyKeys(body, SETTINGS_BODY_KEYS)
    || !hasOptionalType(body, "autonomousDefault", "boolean")
    || !SETTINGS_BODY_STRING_KEYS.every(key => hasOptionalType(body, key, "string"))) return false;
  const validCommandToggle = body.setCmdEnabled === undefined || (
    isJsonObject(body.setCmdEnabled) &&
    hasOnlyKeys(body.setCmdEnabled, SET_CMD_ENABLED_BODY_KEYS) &&
    typeof body.setCmdEnabled.cmd === "string" &&
    typeof body.setCmdEnabled.enabled === "boolean"
  );
  return validCommandToggle && hasOptionalType(body, "isolatedCopies", "boolean") && (body.quietAlerts === undefined || isQuietAlertPolicy(body.quietAlerts));
}

export function listDevProjects(devDir = DEV_DIR): string[] {
  try {
    return readdirSync(devDir)
      .filter((entry) => {
        if (entry.startsWith(".")) return false;
        try {
          return statSync(join(devDir, entry)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

type DirectoryBrowseFailure = Extract<DirectoryBrowseResult, { readonly ok: false }>;

type DirectoryBrowseHttpStatus = 400 | 403 | 404 | 422 | 503;

const DIRECTORY_BROWSE_HTTP_STATUS: Readonly<Record<
  DirectoryBrowseFailure["code"],
  DirectoryBrowseHttpStatus
>> = {
  invalid: 400,
  not_found: 404,
  permission_denied: 403,
  too_many_entries: 422,
  unavailable: 503,
};

function directoryBrowseHttpStatus(code: DirectoryBrowseFailure["code"]): DirectoryBrowseHttpStatus {
  return DIRECTORY_BROWSE_HTTP_STATUS[code];
}

/** Tests override this with WOLFPACK_SETTINGS_PATH so loadSettings/saveSettings
 *  hit a temp file instead of the user's real ~/.wolfpack/bridge-settings.json.
 *  Resolved at every call so test setup that mutates env mid-process is honored. */
function settingsPath(): string {
  return process.env.WOLFPACK_SETTINGS_PATH || join(resolveWolfpackDir(), "bridge-settings.json");
}

/**
 * Default agent commands shown in a fresh install. Order matters — it's
 * the order they appear in the settings list and the session-create picker.
 * `shell` is the always-on fallback when nothing is enabled, so it sits
 * first.
 */
const DEFAULT_CMDS: ReadonlyArray<{ cmd: string; enabled: boolean }> = [
  { cmd: AGENT_KIND.SHELL.id, enabled: true },
  { cmd: AGENT_KIND.CLAUDE.id, enabled: true },
  { cmd: AGENT_KIND.PI.id, enabled: true },
  { cmd: AGENT_KIND.CODEX.id, enabled: true },
];

interface CmdEntry {
  cmd: string;
  enabled: boolean;
}

interface Settings {
  /** User's selected default agent for new sessions. May be disabled or absent
   *  from `cmds`; `effectiveAgentCmd()` resolves the actual fallback. */
  agentCmd: string;
  /** Full list of known commands. Each toggleable independently. */
  cmds: CmdEntry[];
  /** Host-wide automatic quiet-alert policy. */
  quietAlerts: QuietAlertPolicy;
  autonomousDefault: boolean;
  /** Opt-in: this machine makes isolated copies and offers them for new sessions. Absent means off. */
  isolatedCopies?: true;
}

/** A command is valid if it's literally `"shell"` or matches CMD_REGEX. */
function isValidCmd(cmd: string): boolean {
  return cmd === AGENT_KIND.SHELL.id || CMD_REGEX.test(cmd);
}

export function loadSettings(): Settings {
  let raw: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(), "utf-8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  } catch { /* expected: settings file doesn't exist yet */ }

  const agentCmd = raw && typeof raw.agentCmd === "string" && isValidCmd(raw.agentCmd)
    ? raw.agentCmd
    : AGENT_KIND.SHELL.id;
  const autonomousDefault = raw?.autonomousDefault === true;
  const quietAlerts = raw && isQuietAlertPolicy(raw.quietAlerts)
    ? raw.quietAlerts
    : DEFAULT_QUIET_ALERT_POLICY;
  const isolatedCopies = raw?.isolatedCopies === true && { isolatedCopies: true as const };

  // A persisted `cmds` array is authoritative, including an explicitly empty
  // array. Synthesizing built-ins would undo the user's explicit configuration.
  if (raw && Array.isArray(raw.cmds)) {
    const cmds: CmdEntry[] = [];
    const seen = new Set<string>();
    for (const entry of raw.cmds as unknown[]) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.cmd !== "string" || !isValidCmd(obj.cmd) || seen.has(obj.cmd)) continue;
      seen.add(obj.cmd);
      cmds.push({ cmd: obj.cmd, enabled: obj.enabled !== false });
    }
    return { agentCmd, cmds, quietAlerts, autonomousDefault, ...isolatedCopies };
  }

  // Legacy settings still receive the session-picker defaults.
  const cmds: CmdEntry[] = DEFAULT_CMDS.map(c => ({ ...c }));
  const seen = new Set(cmds.map(c => c.cmd));
  if (raw && Array.isArray(raw.customCmds)) {
    for (const command of raw.customCmds as unknown[]) {
      if (typeof command !== "string" || !isValidCmd(command)) continue;
      if (seen.has(command)) continue;
      seen.add(command);
      cmds.push({ cmd: command, enabled: true });
    }
  }
  return { agentCmd, cmds, quietAlerts, autonomousDefault, ...isolatedCopies };
}

function saveSettings(s: Settings): void {
  // Persist exactly what we expose in the API response. Drop legacy keys
  // (`customCmds`) that may still be in the file.
  writeFileSync(settingsPath(), JSON.stringify({
    agentCmd: s.agentCmd,
    cmds: s.cmds,
    quietAlerts: s.quietAlerts,
    autonomousDefault: s.autonomousDefault,
    ...(s.isolatedCopies && { isolatedCopies: true }),
  }, null, 2));
}

/** Resolve the agent that should actually run for a new session.
 *  Priority: settings.agentCmd if it's enabled → first enabled cmd → shell. */
export function effectiveAgentCmd(s: Pick<Settings, "agentCmd" | "cmds">): string {
  const enabled = s.cmds.filter(c => c.enabled);
  const requested = enabled.find(c => c.cmd === s.agentCmd);
  if (requested) return requested.cmd;
  if (enabled.length > 0) return enabled[0].cmd;
  return AGENT_KIND.SHELL.id;
}

/** What the session-create picker should show: enabled cmds, or ["shell"] if
 *  the user has disabled everything (always-on fallback). */
export function effectiveCmds(s: Pick<Settings, "agentCmd" | "cmds">): string[] {
  const enabled = s.cmds.filter(c => c.enabled).map(c => c.cmd);
  return enabled.length > 0 ? enabled : [AGENT_KIND.SHELL.id];
}

export function createProjectSettingsRoutes(ctx: ServerContext): Record<string, RouteHandler> {
  return {
  "GET /api/projects": async (_req, res) => {
    const projects = listDevProjects(ctx.devDir);
    json(res, { projects });
  },

  "GET /api/directories": async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const result = await browseServerDirectory(url.searchParams.get("path") ?? ctx.devDir ?? DEV_DIR);
    if (!result.ok) {
      json(res, { error: result.error, code: result.code }, directoryBrowseHttpStatus(result.code));
      return;
    }
    json(res, result.value);
  },

  "GET /api/next-session-name": async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const project = url.searchParams.get("project") ?? undefined;
    const projectDir = url.searchParams.get("projectDir") ?? undefined;
    const newProject = url.searchParams.get("newProject") ?? undefined;
    if (newProject !== undefined) {
      if (project !== undefined || projectDir !== undefined || !isValidProjectName(newProject)) {
        json(res, { error: "invalid project selection" }, 400);
        return;
      }
      json(res, { name: await uniqueSessionName(newProject, ctx.backend) });
      return;
    }
    const selection = resolveExistingProjectSelection({ project, projectDir }, ctx.devDir);
    if (!selection.ok) {
      json(res, { error: selection.error }, projectDirectoryHttpStatus(selection.code));
      return;
    }
    const name = await uniqueSessionName(selection.value.project, ctx.backend);
    const restrictedPi = await restrictedPiConfigured(selection.value.projectDir);
    const chatgpt = await chatgptPickerReady();
    json(res, { name, ...(restrictedPi && { restrictedPi }), ...(chatgpt && { chatgpt }) });
  },

  "POST /api/create": async (req, res) => {
    const body = await parseObjectBody(req, res);
    if (!body) return;
    if (!isCreateBody(body)) {
      return json(res, {
        error: "project selectors, cmd, sessionName, parentSession, and initialPrompt must be strings",
      }, 400);
    }
    const {
      project,
      projectDir: requestedProjectDir,
      newProject,
      newProjectParent,
      cmd,
      sessionName,
      parentSession,
      initialPrompt,
    } = body;
    if (
      (requestedProjectDir !== undefined
        && (project !== undefined || newProject !== undefined || newProjectParent !== undefined))
      || (newProjectParent !== undefined && newProject === undefined)
    ) {
      return json(res, { error: "invalid project selection" }, 400);
    }
    if (cmd && cmd !== AGENT_KIND.SHELL.id && !CMD_REGEX.test(cmd)) {
      return json(res, { error: "invalid characters in command" }, 400);
    }
    if (
      initialPrompt !== undefined
      && (!initialPrompt.trim()
        || unicodeCodePointLength(initialPrompt) > MAX_INITIAL_PROMPT_LENGTH)
    ) {
      return json(res, {
        error: `initial prompt must be 1..${MAX_INITIAL_PROMPT_LENGTH} characters`,
      }, 400);
    }
    if (body.restricted && (cmd !== AGENT_KIND.PI.id || newProject !== undefined || parentSession !== undefined || initialPrompt !== undefined)) {
      return json(res, { error: "Restricted Pi requires an existing project and an interactive top-level Pi session" }, 400);
    }
    // Check the resolved command before any new-project directory is created. Sandboxed Pi takes no part in Plans.
    const settings = loadSettings();
    const command = cmd || effectiveAgentCmd(settings);
    const eligible = parentSession === undefined && !body.restricted && supportsAutonomy(command);
    if (body.autonomous !== undefined && !eligible) {
      return json(res, { error: "autonomy requires a top-level Pi, Claude or Codex session" }, 400);
    }
    const parentName = parentSession?.trim();
    let parentIdentity: ParentSessionIdentity | undefined;
    if (parentSession !== undefined) {
      if (!parentName || !isValidSessionName(parentName)) {
        return json(res, { error: "invalid parent session" }, 400);
      }
      if (!(await isAllowedSession(parentName, ctx.backend))) {
        return json(res, {
          error: "parent session not found",
          code: SESSION_OPEN_ERROR.PARENT_SESSION_NOT_FOUND,
        }, 404);
      }
      const activeParentIdentity = (await ctx.backend.listIdentities?.())?.[parentName];
      if (!activeParentIdentity) {
        return json(res, {
          error: "parent session identity unavailable",
          code: SESSION_OPEN_ERROR.PARENT_IDENTITY_UNAVAILABLE,
        }, 503);
      }
      if (activeParentIdentity.restricted) {
        return json(res, { error: "Restricted Pi sessions cannot launch children", code: SESSION_OPEN_ERROR.UNSUPPORTED_HARNESS }, 400);
      }
      parentIdentity = {
        wolfpackSessionId: activeParentIdentity.wolfpackSessionId,
        wolfpackSessionName: activeParentIdentity.wolfpackSessionName,
        cleanup: CHILD_CLEANUP.CASCADE,
      };
    }
    const customName = sessionName?.trim();
    if (customName) {
      if (!isValidSessionName(customName)) {
        return json(res, { error: "invalid session name (letters, numbers, hyphens, underscores only)" }, 400);
      }
      const existing = await ctx.backend.list();
      if (existing.includes(customName)) {
        return json(res, { error: "session name already taken" }, 409);
      }
    }
    let projectSelection: { readonly project: string; readonly projectDir: string };
    if (newProject !== undefined) {
      const folderName = newProject.trim();
      if (!validateProjectParam(res, folderName)) return;
      let projectParent = ctx.devDir ?? DEV_DIR;
      if (newProjectParent !== undefined) {
        const parentValidation = validateExplicitProjectDir(newProjectParent);
        if (!parentValidation.ok) {
          json(res, { error: parentValidation.error }, projectDirectoryHttpStatus(parentValidation.code));
          return;
        }
        projectParent = parentValidation.projectDir;
      }
      const rootedProjectDir = join(projectParent, folderName);
      try { mkdirSync(rootedProjectDir, { recursive: true }); } catch (e: unknown) {
        log.error("/api/create: failed to create project directory", { path: rootedProjectDir, error: errMsg(e) });
      }
      const validation = newProjectParent === undefined
        ? validateProjectDirPure(rootedProjectDir, ctx.devDir)
        : validateExplicitProjectDir(rootedProjectDir);
      if (!validation.ok) {
        json(res, { error: validation.error }, projectDirectoryHttpStatus(validation.code));
        return;
      }
      projectSelection = { project: folderName, projectDir: validation.projectDir };
    } else {
      const selection = resolveExistingProjectSelection({
        ...(project !== undefined && { project: project.trim() }),
        ...(requestedProjectDir !== undefined && { projectDir: requestedProjectDir }),
      }, ctx.devDir);
      if (!selection.ok) {
        json(res, { error: selection.error }, projectDirectoryHttpStatus(selection.code));
        return;
      }
      projectSelection = selection.value;
    }
    const { project: projectLabel, projectDir } = projectSelection;
    const finalName = customName || await uniqueSessionName(projectLabel, ctx.backend);
    let sessionId: string;
    try {
      // Backends accept a `loadSettings` thunk that returns the agent to spawn.
      // Resolve the effective agent (respecting enabled-state + fallbacks) here
      // so the backend never sees a disabled or missing agentCmd.
      const settingsResolver = () => ({ agentCmd: command });
      const agentKind = inferAgentKind(command);
      if (initialPrompt !== undefined && agentKind === AGENT_KIND.SHELL.id) {
        return json(res, { error: "initial prompt requires an agent harness" }, 400);
      }
      const created = await ctx.backend.createSession(finalName, projectDir, cmd, settingsResolver, {
        agentKind,
        ...(body.restricted && { restricted: body.restricted }),
        ...(body.chatgptApproval && { chatgptApproval: body.chatgptApproval }),
        parentSession: parentIdentity,
        initialPrompt,
        ...(eligible && (body.autonomous ?? settings.autonomousDefault) && { autonomous: true }),
      });
      sessionId = created.wolfpackSessionId;
    } catch (e: unknown) {
      if (e instanceof RestrictedPiError) {
        return json(res, { error: e.message, code: SESSION_CREATE_ERROR.RESTRICTED_PI_UNAVAILABLE }, 503);
      }
      if (e instanceof DuplicateSessionError) {
        return json(res, { error: "session exists", session: finalName, hint: "reconnect or choose a different name" }, 409);
      }
      throw e;
    }
    if (parentName) ctx.terminals.notifySubSessionOpened(parentName, finalName);
    json(res, { ok: true, session: finalName, ...(body.restricted && { sessionId }) });
  },

  "POST /api/session-create": async (req, res) => {
    const body = await parseObjectBody(req, res);
    if (
      !body
      || !isSessionCreateBody(body)
      || (body.autonomous !== undefined && body.taskWorker)
      || (body.restricted && (body.harness !== AGENT_KIND.PI.id || body.taskWorker !== undefined
        || body.initialPrompt !== undefined || body.plan !== undefined))
      || (body.harness !== undefined && !isCreatableHarness(body.harness))
      || (
        body.initialPrompt !== undefined
        && (!body.initialPrompt.trim()
          || unicodeCodePointLength(body.initialPrompt) > MAX_INITIAL_PROMPT_LENGTH)
      )
      || !validTaskWorkerReadinessTimeout(body.readinessTimeoutMs)
      || (body.taskWorker !== undefined && body.taskWorker !== true)
      || (body.readinessTimeoutMs !== undefined && body.taskWorker !== true)
      || (body.taskWorkerPolicy !== undefined && body.taskWorker !== true)
      || (body.taskWorkerDryRun !== undefined && body.taskWorker !== true)
      || (body.taskWorkerDryRun !== undefined && body.taskWorkerDryRun !== true)
      || (body.plan !== undefined && body.initialPrompt !== undefined)
      || (body.taskWorker === true && (
        body.projectDir === undefined
        || body.initialPrompt !== undefined
        || body.plan !== undefined
      ))
    ) {
      if (body) json(res, {
        error: "invalid session-create request",
        code: SESSION_CREATE_ERROR.INVALID_REQUEST,
      }, 400);
      return;
    }

    const projectSelection = resolveExistingProjectSelection(body, ctx.devDir);
    if (!projectSelection.ok) {
      if (projectSelection.code === "unavailable") {
        return json(res, {
          error: projectSelection.error,
          code: SESSION_CREATE_ERROR.BACKEND_UNAVAILABLE,
        }, projectDirectoryHttpStatus(projectSelection.code));
      }
      return json(
        res,
        {
          error: projectSelection.code === "not_found" ? "project not found" : "invalid session-create request",
          code: projectSelection.code === "not_found"
            ? SESSION_CREATE_ERROR.PROJECT_NOT_FOUND
            : SESSION_CREATE_ERROR.INVALID_REQUEST,
        },
        projectDirectoryHttpStatus(projectSelection.code),
      );
    }
    const { project, projectDir } = projectSelection.value;

    const settings = loadSettings();
    const configuredCommand = body.harness ?? effectiveAgentCmd(settings);
    const eligible = !body.taskWorker && !body.restricted && supportsAutonomy(configuredCommand);
    if (body.autonomous !== undefined && !eligible) {
      return json(res, {
        error: "autonomy requires a top-level Pi, Claude or Codex session",
        code: SESSION_CREATE_ERROR.UNSUPPORTED_HARNESS,
      }, 400);
    }
    if (body.taskWorker === true && claudeTaskWorkerWithPiOptions(configuredCommand, body)) {
      return json(res, {
        error: CLAUDE_TASK_WORKER_PI_OPTIONS_ERROR,
        code: SESSION_CREATE_ERROR.INVALID_REQUEST,
      }, 400);
    }
    if (body.taskWorker === true && !validTaskWorkerHarness(configuredCommand, body)) {
      return json(res, {
        error: "invalid session-create request",
        code: SESSION_CREATE_ERROR.INVALID_REQUEST,
      }, 400);
    }
    const integrationOffError = body.taskWorker === true ? claudeTaskIntegrationOffError(configuredCommand, ctx.claudeManagedSettingsDropIn) : undefined;
    if (integrationOffError !== undefined) {
      return json(res, {
        error: integrationOffError,
        code: SESSION_CREATE_ERROR.INVALID_REQUEST,
      }, 400);
    }
    if ((body.initialPrompt !== undefined || body.plan !== undefined) && inferAgentKind(configuredCommand) === AGENT_KIND.SHELL.id) {
      return json(res, {
        error: "initial prompt requires an agent harness",
        code: SESSION_CREATE_ERROR.UNSUPPORTED_HARNESS,
      }, 400);
    }
    let initialPrompt = body.initialPrompt;
    if (body.plan !== undefined) {
      const planned = await planLaunchPrompt(body.plan, projectDir);
      if ("unreadable" in planned) return planUnreadable(res, planned.unreadable);
      initialPrompt = planned.prompt;
    }

    let taskWorker;
    try {
      taskWorker = body.taskWorker === true
        ? prepareHarnessTaskWorkerLaunch(configuredCommand, projectDir, body.taskWorkerPolicy, ctx.claudeManagedSettingsDropIn)
        : undefined;
    } catch (error: unknown) {
      if (error instanceof TaskWorkerReadinessError) {
        return json(res, launchFailureBody(error), 503);
      }
      throw error;
    }

    if (body.taskWorkerDryRun === true && taskWorker !== undefined) {
      return json(res, taskWorkerDryRunBody(taskWorker, undefined));
    }

    try {
      const backend = ctx.backend;
      const result = await createTopLevelSession({
        backend,
        project,
        projectDir,
        command: configuredCommand,
        ...(body.restricted && { restricted: body.restricted }),
        ...(body.chatgptApproval && { chatgptApproval: body.chatgptApproval }),
        initialPrompt,
        ...(eligible && (body.autonomous ?? settings.autonomousDefault) && { autonomous: true }),
        ...(taskWorker !== undefined && {
          taskWorker,
          readinessTimeoutMs: body.readinessTimeoutMs,
          relayProfile: getTaskRelayProfile(),
          registrationForSession: async (sessionId) => (await ctx.taskRelayGateway.registrationsForSessions([sessionId])).get(sessionId),
        }),
        loadSettings: () => ({ agentCmd: configuredCommand }),
      });
      json(res, result);
    } catch (error: unknown) {
      if (error instanceof TaskWorkerReadinessError) {
        return json(res, launchFailureBody(error), 503);
      }
      if (error instanceof RestrictedPiError) {
        return json(res, { error: error.message, code: SESSION_CREATE_ERROR.RESTRICTED_PI_UNAVAILABLE }, 503);
      }
      if (error instanceof DuplicateSessionError) {
        return json(res, {
          error: "could not allocate a session name",
          code: SESSION_CREATE_ERROR.NAME_COLLISION,
        }, 409);
      }
      log.warn("session-create failed", { error: errMsg(error) });
      json(res, {
        error: "backend unavailable",
        code: SESSION_CREATE_ERROR.BACKEND_UNAVAILABLE,
      }, 503);
    }
  },

  "POST /api/session-open": async (req, res) => {
    const body = await parseObjectBody(req, res, {
      invalidResponse: SESSION_OPEN_INVALID_BODY_RESPONSE,
    });
    if (!body) return;
    if (
      isSessionOpenBody(body)
      && body.taskWorker === true
      && body.harness !== undefined
      && claudeTaskWorkerWithPiOptions(body.harness, body)
    ) {
      return json(res, {
        error: CLAUDE_TASK_WORKER_PI_OPTIONS_ERROR,
        code: SESSION_OPEN_ERROR.INVALID_REQUEST,
      }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.INVALID_REQUEST]);
    }
    if (
      !isSessionOpenBody(body)
      || !isValidSessionName(body.parentSession)
      || (body.sessionName !== undefined && !isValidSessionName(body.sessionName))
      || (body.harness !== undefined && !isOpenableHarness(body.harness))
      || (body.harness !== undefined && !supportsModelSelection(body.harness) && body.model !== undefined)
      || (body.harness !== undefined && body.taskWorker === true && !validTaskWorkerHarness(body.harness, body))
      || (
        body.model !== undefined
        && (!body.model.trim()
          || unicodeCodePointLength(body.model) > SESSION_OPEN_MAX_MODEL_LENGTH)
      )
      || (
        body.initialPrompt !== undefined
        && (!body.initialPrompt.trim()
          || unicodeCodePointLength(body.initialPrompt) > MAX_INITIAL_PROMPT_LENGTH)
      )
      || !validTaskWorkerReadinessTimeout(body.readinessTimeoutMs)
      || (body.taskWorker !== undefined && body.taskWorker !== true)
      || (body.readinessTimeoutMs !== undefined && body.taskWorker !== true)
      || (body.taskWorkerPolicy !== undefined && body.taskWorker !== true)
      || (body.taskWorkerDryRun !== undefined && body.taskWorker !== true)
      || (body.taskWorkerDryRun !== undefined && body.taskWorkerDryRun !== true)
      || (body.plan !== undefined && body.initialPrompt !== undefined)
      || (body.taskWorker === true && (
        body.projectDir === undefined
        || body.initialPrompt !== undefined
        || body.plan !== undefined
      ))
    ) {
      return json(
        res,
        SESSION_OPEN_INVALID_BODY_RESPONSE.envelope,
        SESSION_OPEN_INVALID_BODY_RESPONSE.status,
      );
    }

    const projectSelection = resolveExistingProjectSelection(body, ctx.devDir);
    if (!projectSelection.ok) {
      if (projectSelection.code === "unavailable") {
        return json(res, {
          error: projectSelection.error,
          code: SESSION_OPEN_ERROR.BACKEND_UNAVAILABLE,
        }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.BACKEND_UNAVAILABLE]);
      }
      if (projectSelection.code === "not_found") {
        return json(res, {
          error: "project not found",
          code: SESSION_OPEN_ERROR.PROJECT_NOT_FOUND,
        }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.PROJECT_NOT_FOUND]);
      }
      return json(res, {
        error: "invalid session-open request",
        code: SESSION_OPEN_ERROR.INVALID_REQUEST,
      }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.INVALID_REQUEST]);
    }
    const { project, projectDir } = projectSelection.value;
    let initialPrompt = body.initialPrompt;
    if (body.plan !== undefined) {
      const planned = await planLaunchPrompt(body.plan, projectDir);
      if ("unreadable" in planned) return planUnreadable(res, planned.unreadable);
      initialPrompt = planned.prompt;
    }

    const backend = ctx.backend;
    if (!backend.listIdentities) {
      return json(res, {
        error: "parent session identity unavailable",
        code: SESSION_OPEN_ERROR.PARENT_IDENTITY_UNAVAILABLE,
      }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.PARENT_IDENTITY_UNAVAILABLE]);
    }

    try {
      const sessionOpenBackend: SessionOpenBackend = {
        list: () => backend.list(),
        listIdentities: () => backend.listIdentities!(),
        createSession: (name, cwd, cmd, loadSettings, options) => (
          backend.createSession(name, cwd, cmd, loadSettings, options)
        ),
        inspectSession: backend.inspectSession?.bind(backend),
        killSessionById: id => ctx.sessionCascade.killOnce(backend, id),
      };
      let taskWorker: TaskWorkerLaunch | PreparedTaskWorkerLaunch | undefined;
      if (body.taskWorker === true) {
        const childHarness = await resolveSubSessionHarness(
          sessionOpenBackend, body.parentSession, body.harness,
        );
        if (claudeTaskWorkerWithPiOptions(childHarness, body)) {
          return json(res, {
            error: CLAUDE_TASK_WORKER_PI_OPTIONS_ERROR,
            code: SESSION_OPEN_ERROR.INVALID_REQUEST,
          }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.INVALID_REQUEST]);
        }
        if (!validTaskWorkerHarness(childHarness, body)) {
          throw new SessionOpenError(SESSION_OPEN_ERROR.INVALID_REQUEST);
        }
        const integrationOffError = claudeTaskIntegrationOffError(childHarness, ctx.claudeManagedSettingsDropIn);
        if (integrationOffError !== undefined) {
          return json(res, {
            error: integrationOffError,
            code: SESSION_OPEN_ERROR.INVALID_REQUEST,
          }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.INVALID_REQUEST]);
        }
        taskWorker = prepareHarnessTaskWorkerLaunch(childHarness, projectDir, body.taskWorkerPolicy, ctx.claudeManagedSettingsDropIn);
      }
      if (body.taskWorkerDryRun === true && taskWorker !== undefined) {
        return json(res, taskWorkerDryRunBody(taskWorker, body.model));
      }

      const result = await openSubSession({
        backend: sessionOpenBackend,
        parentSession: body.parentSession,
        project,
        projectDir,
        sessionName: body.sessionName,
        harness: body.harness,
        model: body.model,
        initialPrompt,
        ...(body.outliveParent === true && { cleanup: CHILD_CLEANUP.OUTLIVE }),
        ...(taskWorker !== undefined && {
          taskWorker,
          readinessTimeoutMs: body.readinessTimeoutMs,
          relayProfile: getTaskRelayProfile(),
          registrationForSession: async (sessionId) => (await ctx.taskRelayGateway.registrationsForSessions([sessionId])).get(sessionId),
        }),
        notify: (parent, session) => {
          ctx.terminals.notifySubSessionOpened(parent.wolfpackSessionName, session);
        },
      });
      json(res, result);
    } catch (error: unknown) {
      if (error instanceof TaskWorkerReadinessError) {
        return json(res, launchFailureBody(error), 503);
      }
      if (error instanceof SessionOpenError) {
        return json(res, launchFailureBody(error), error.status);
      }
      log.warn("session-open failed", { error: errMsg(error) });
      json(res, {
        error: "backend unavailable",
        code: SESSION_OPEN_ERROR.BACKEND_UNAVAILABLE,
      }, SESSION_OPEN_HTTP_STATUS[SESSION_OPEN_ERROR.BACKEND_UNAVAILABLE]);
    }
  },

  "GET /api/task-worker-settings": async (_req, res) => {
    try {
      const path = taskWorkerPolicyPath(process.env);
      assertSafeTaskWorkerPolicyDestination(path);
      const policy = readTaskWorkerHostPolicy(path);
      json(res, { extensionPolicy: policy?.defaults?.extensionPolicy ?? TASK_WORKER_DEFAULT_EXTENSION_POLICY });
    } catch {
      taskWorkerSettingsUnavailable(res);
    }
  },

  "POST /api/task-worker-settings": async (req, res) => {
    const body = await parseObjectBody(req, res);
    if (!body) return;
    let settings;
    try {
      settings = parseTaskWorkerSettings(body);
    } catch {
      return json(res, { error: "invalid task-worker settings body", code: "TASK_WORKER_SETTINGS_INVALID_REQUEST" }, 400);
    }

    try {
      const path = taskWorkerPolicyPath(process.env);
      const policy = readTaskWorkerHostPolicy(path) ?? {};
      const nextPolicy = {
        ...policy,
        defaults: { ...policy.defaults, extensionPolicy: settings.extensionPolicy },
      };
      serializedTaskWorkerPolicy(nextPolicy);
      assertSafeTaskWorkerPolicyDestination(path);
      writePrivateJsonFile(path, nextPolicy);
      json(res, settings);
    } catch {
      taskWorkerSettingsUnavailable(res);
    }
  },

  "GET /api/providers": async (_req, res) => {
    const providers = await detectProviderReadiness({ path: process.env.PATH });
    json(res, { providers });
  },

  "GET /api/settings": async (_req, res) => {
    const settings = loadSettings();
    // Surface the effective values so the frontend doesn't reimplement the
    // fallback rules. `effective.cmds` is what the picker should render;
    // `effective.agentCmd` is the pre-selected default.
    //
    // If the stored `settings.agentCmd` points to a disabled command, the
    // runtime already resolves correctly via effectiveAgentCmd(). Normalize
    // the raw field in the response so a future settings-UI consumer that
    // reads `settings.agentCmd` directly doesn't surface a stale/disabled
    // selection. We don't mutate the on-disk settings — just the returned
    // view.
    const enabled = new Set((settings.cmds ?? []).filter((c) => c.enabled).map((c) => c.cmd));
    const view = settings.agentCmd && !enabled.has(settings.agentCmd)
      ? { ...settings, agentCmd: "" }
      : settings;
    json(res, {
      settings: view,
      effective: {
        cmds: effectiveCmds(settings),
        agentCmd: effectiveAgentCmd(settings),
      },
    });
  },

  "POST /api/settings": async (req, res) => {
    // Single endpoint, multiple ops — each is independently optional and
    // applied in order. agentCmd is applied last so it can target a cmd added
    // in the same request. All ops validate strict inputs and reject quietly
    // with 400 on malformed bodies; on success the full settings + effective
    // values are echoed back so the frontend can re-render without a refetch.
    const body = await parseObjectBody(req, res);
    if (!body) return;
    if (!isSettingsBody(body)) {
      return json(res, { error: "invalid settings body" }, 400);
    }
    const settings = loadSettings();

    if (body.addCmd != null) {
      const cmd = body.addCmd.trim();
      if (!isValidCmd(cmd)) {
        return json(res, { error: "invalid characters in command" }, 400);
      }
      if (!settings.cmds.some(c => c.cmd === cmd)) {
        settings.cmds.push({ cmd, enabled: true });
      }
    }

    if (body.removeCmd != null) {
      const cmd = body.removeCmd;
      settings.cmds = settings.cmds.filter(c => c.cmd !== cmd);
      // If we removed the current default, drop it back to whatever
      // effectiveAgentCmd would resolve next time — setting it to "" lets the
      // resolver fall through to first-enabled → "shell".
      if (settings.agentCmd === cmd) settings.agentCmd = "";
    }

    if (body.setCmdEnabled != null) {
      const target = body.setCmdEnabled;
      const entry = settings.cmds.find(c => c.cmd === target.cmd);
      if (entry) entry.enabled = target.enabled;
    }

    const invalidatesQuietAlerts = (body.quietAlerts?.mode === QUIET_ALERT_MODE.DISABLED
      && settings.quietAlerts.mode !== QUIET_ALERT_MODE.DISABLED)
      || (body.quietAlerts?.mode === QUIET_ALERT_MODE.NEEDS_INPUT_ONLY
        && settings.quietAlerts.mode === QUIET_ALERT_MODE.QUIET_AFTER_ACTIVITY);
    if (body.quietAlerts !== undefined) settings.quietAlerts = body.quietAlerts;
    if (body.autonomousDefault !== undefined) settings.autonomousDefault = body.autonomousDefault;
    if (body.isolatedCopies !== undefined) settings.isolatedCopies = body.isolatedCopies || undefined;

    if (body.agentCmd != null) {
      const cmd = body.agentCmd.trim();
      if (!isValidCmd(cmd)) {
        return json(res, { error: "invalid characters in agent command" }, 400);
      }
      settings.agentCmd = cmd;
    }

    saveSettings(settings);
    if (invalidatesQuietAlerts) invalidateQuietAlertPolicy(
      settings.quietAlerts.mode === QUIET_ALERT_MODE.NEEDS_INPUT_ONLY ? QUIET_ALERT_KIND.QUIET : undefined,
    );
    json(res, {
      ok: true,
      settings,
      effective: {
        cmds: effectiveCmds(settings),
        agentCmd: effectiveAgentCmd(settings),
      },
    });
  },
  };
}
