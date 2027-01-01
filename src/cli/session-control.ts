import { isSessionOrganization, normalizeOrganizationUpdate, SESSION_ORGANIZATION_ID, SessionOrganizationError } from "../session-organization-contract.ts";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { AGENT_KIND, isCreatableHarness, isKnownAgentKind, supportsAutonomy } from "../agent-kind.js";
import type { CreatableHarness } from "../agent-kind.js";
import {
  isOpenableHarness,
  isSessionOpenErrorCode,
  SESSION_PARENT_CHECK_ERRORS,
  SESSION_OPEN_ERROR,
  SESSION_OPEN_MAX_MODEL_LENGTH,
  SESSION_TASK_WORKER_DEFAULT_READINESS_TIMEOUT_MS,
  SESSION_TASK_WORKER_MAX_READINESS_TIMEOUT_MS,
  SESSION_TASK_WORKER_RESPONSE_GRACE_MS,
} from "../session-open-contract.js";
import type {
  OpenableHarness,
  SessionOpenErrorCode,
} from "../session-open-contract.js";
import {
  isSessionCreateErrorCode,
  CHATGPT_APPROVAL_ID,
  SESSION_CREATE_ERROR,
} from "../session-create-contract.js";
import type { SessionCreateErrorCode } from "../session-create-contract.js";
import {
  isBoundedSessionStatusIdentity,
  isSessionStatusErrorCode,
  parseSessionTerminalLiveness,
  SESSION_STATUS_ERROR_MESSAGE,
  SESSION_TERMINAL_STATUS,
} from "../session-status-contract.js";
import type { SessionTerminalLiveness } from "../session-status-contract.js";
import { isValidSessionName, MAX_INITIAL_PROMPT_LENGTH } from "../validation.js";
import {
  SESSION_PROMPT_MAX_TIMEOUT_MS,
  SESSION_PROMPT_OUTCOME,
  SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS,
  unicodeCodePointLength,
} from "../session-prompt-contract.js";
import type {
  SessionPromptOutcome,
  SessionPromptWaitResult,
} from "../session-prompt-contract.js";
import {
  SESSION_SEND_DELIVERY,
  SESSION_SEND_FAILURE_REASON,
  SESSION_SEND_MAX_OBSERVE_MS,
  SESSION_SEND_OUTCOME,
} from "../session-send-contract.js";
import type {
  SessionSendFailureReason,
  SessionSendObservationResult,
  SessionSendOutcome,
} from "../session-send-contract.js";
import { NOTIFY_UNDELIVERED_REASON, notifyDelivery } from "../notify-contract.js";
import { childEventLabel, CHILD_RUNTIME_SETTLED_TEXT, CHILD_WAIT_LIMITS, CHILD_WAIT_MODES, CHILD_WAIT_OUTCOME, CHILD_WAIT_OUTCOMES, type ChildWaitMode } from "../child-event-contract.js";
import {
  NOTIFY_PARENT_PROMPT,
  PLAN_FILE_UNREADABLE,
  PLAN_FILE_UNREADABLE_MESSAGE,
} from "../session-plan-contract.js";
import type { SessionPlanRequest } from "../session-plan-contract.js";
import type { NotifyDelivery } from "../notify-contract.js";
import { baseUrl, call as callApi, LONG_REQUEST_GRACE_MS, longRequestInit, proxyDenialFailure, serverTransportFailure } from "./api.js";
import type { ServerTransportFailure } from "./api.js";
import { parseTaskWorkerPolicyOverride } from "../task-worker-policy-contract.js";
import { readBoundedTaskWorkerPolicyFile, TaskWorkerPolicyFileError } from "../task-worker-policy-file.js";
import type { TaskWorkerPolicyDiagnostics, TaskWorkerPolicyOverride } from "../task-worker-policy-contract.js";
import type { VerifiedMachineTarget } from "./machine-target.js";
import { print, printError, yellow } from "../terminal-output.js";
import { printApiJson, printJson, red } from "./formatting.js";

export const SESSION_EXIT = {
  OK: 0,
  GENERAL: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  TIMEOUT: 4,
  AUTH: 5,
  BACKEND_UNAVAILABLE: 6,
  /** `send` delivered the text but the program did not take the Enter. */
  NOT_SUBMITTED: 7,
  /** `agent notify-parent` reached neither a parent inbox nor an enrolled push device. */
  NOT_DELIVERED: 8,
} as const;

// Shell quoting is an output mode, independent of the shell harness taxonomy.
const SHELL_OUTPUT_MODE = "shell";
type OutputMode = "plain" | "json" | typeof SHELL_OUTPUT_MODE;

export type ExistingProjectSelector =
  | { readonly kind: "project"; readonly project: string; readonly projectDir?: never }
  | { readonly kind: "projectDir"; readonly project?: never; readonly projectDir: string };

type SessionAction = "organization" | "create" | "open" | "status" | "read" | "send" | "wait" | "prompt" | "current-context";
const HELP_ALIASES = new Set(["--help", "-h", "help"]);

export function sessionCreateUsage(): string {
  return `Usage: wolfpack session create <project> [--harness <agent>] [--autonomous|--no-autonomous] [--prompt|--prompt-file|--plan <value>] [--json]
       wolfpack session create --project-dir <path> [--harness <agent>] [--autonomous|--no-autonomous] [--prompt|--prompt-file|--plan <value>] [--task-worker [--task-worker-policy-file <path>] [--task-worker-dry-run] [--readiness-timeout-ms <1..60000>]] [--json]

       wolfpack session create <project>|--project-dir <path> --harness pi --restricted [--chatgpt-approval <id>] [--json]

--restricted runs interactive Pi on Linux and edits live files. It requires
an operator-configured socket or a one-use ID from wolfpack chatgpt approve.
--chatgpt-approval lets this session send project data and use ChatGPT plan quota.
Global selector: wolfpack --machine <short-name-or-fqdn> session create ...

Creates a top-level session. A project name selects under WOLFPACK_DEV_DIR;
--project-dir selects an existing directory and is resolved to an absolute path.
New Pi, Claude or Codex sessions use the selected host's autonomous follow-through default.
--no-autonomous turns it off for this session. --autonomous requests the autonomy skill.
Without a prompt or plan this still starts a turn, asking the agent to wait for your objective.
It grants no permissions and cannot be combined with --task-worker.
The server owns validation, naming, identity, and launch.`;
}

export function sessionOpenUsage(): string {
  return `Usage: wolfpack session open <project> [--harness <agent>] [--name <session>] [--model <provider/model>] [--prompt|--prompt-file|--plan <value>] [--notify-parent] [--outlive-parent] [--json]
       wolfpack session open --project-dir <path> [--harness <agent>] [--name <session>] [--model <provider/model>] [--prompt|--prompt-file|--plan <value>] [--notify-parent] [--outlive-parent] [--task-worker [--task-worker-policy-file <path>] [--task-worker-dry-run] [--readiness-timeout-ms <1..60000>]] [--json]

Global selector: wolfpack --machine <short-name-or-fqdn> session open ...

Deprecated alias for: wolfpack agent spawn`;
}

const AGENT_SPAWN_USAGE = "Usage: wolfpack agent spawn <project>|--project-dir <path> [--harness <agent>] [--name <session>] [--model <provider/model>] [--prompt|--prompt-file|--plan <value>] [--notify-parent] [--outlive-parent] [--task-worker [--task-worker-policy-file <path>] [--task-worker-dry-run] [--readiness-timeout-ms <1..60000>]] [--json]";

export function agentUsage(): string {
  return `Usage: wolfpack agent <command> [options]

Global selector: wolfpack --machine <short-name-or-fqdn> agent <spawn|inbox> ...

Commands:
  wolfpack agent spawn <project> [--harness <agent>] [--name <session>] [--model <provider/model>] [--prompt|--prompt-file|--plan <value>] [--notify-parent] [--outlive-parent] [--json]
  wolfpack agent spawn --project-dir <path> [--harness <agent>] [--name <session>] [--model <provider/model>] [--prompt|--prompt-file|--plan <value>] [--notify-parent] [--outlive-parent] [--task-worker [--task-worker-policy-file <path>] [--task-worker-dry-run] [--readiness-timeout-ms <1..60000>]] [--json]
  wolfpack agent notify-parent [--message <text>] [--json]
  wolfpack agent inbox [--since <seq>] [--json]
  wolfpack agent wait --children any|all [--timeout <seconds>] [--since <seq> --boot-id <id>] [--json]
  wolfpack agent children [--json]

Spawns a child of the current Wolfpack agent session (same harness by default),
notifies its parent's inbox and enrolled devices, or polls the current session's inbox.
wait blocks until a child event arrives (any) or every live child is settled (all);
timeout (default 180 s) is a check-in result with exit 0. Pass the returned cursor
and bootId as --since/--boot-id to the next wait. children lists the current
session's live children. done/settled describe runtime or turn settlement, not task
completion or parent acceptance. wait and children run on this host only.
A spawned child is killed with its parent (POST /api/kill or parent exit), recursively;
--outlive-parent keeps it running instead.`;
}

export function sessionUsage(): string {
  return `Usage: wolfpack session <command> [options]

Global selector: wolfpack --machine <short-name-or-fqdn> session <supported-command> ...

Commands:
  wolfpack session create <project> [--harness <agent>] [--autonomous|--no-autonomous] [--prompt|--prompt-file|--plan <value>] [--json]
  wolfpack session create <project> --harness pi --restricted [--json]
  wolfpack session organization <session-or-id> [--group <label>|--clear-group] [--add-tag <label>] [--remove-tag <label>] [--revision <n>] [--json]
  wolfpack session status <session-or-id> [--json]
  wolfpack session inbox <session-or-id> [--since <seq>] [--json]
  wolfpack session read <session-or-id> [--json]
  wolfpack session send <session-or-id> <text...> [--no-enter] [--ensure-submitted] [--observe-ms <1..10000>] [--json]
  wolfpack session wait <session-or-id> <text> [--timeout-ms <1..600000>] [--json]
  wolfpack session prompt <session-or-id> <prompt...> --until <text> [--no-enter] [--timeout-ms <1..600000>] [--json]
  wolfpack session current-context [--json|--shell]
  wolfpack session open <project> ...  Deprecated alias for 'wolfpack agent spawn'

current-context verifies this session's broker UUID locally; requires a new session
launched by the updated broker and a reachable server. No name-based fallback.

Run 'wolfpack session create --help' or 'wolfpack agent --help' for details.`;
}

export type ParsedSessionCommand =
  | { readonly ok: true; readonly action: "organization"; readonly session: string; readonly output: OutputMode; readonly group?: string | null; readonly addTags: string[]; readonly removeTags: string[]; readonly revision?: number }
  | {
    readonly ok: true;
    readonly action: "create";
    readonly selector: ExistingProjectSelector;
    readonly harness: CreatableHarness | undefined;
    readonly autonomous?: boolean;
    readonly restricted?: true;
    readonly chatgptApproval?: string;
    readonly prompt: string | undefined;
    readonly promptFile?: string;
    readonly plan?: string;
    readonly taskWorker?: true;
    readonly taskWorkerPolicyFile?: string;
    readonly taskWorkerDryRun?: true;
    readonly readinessTimeoutMs?: number;
    readonly output: OutputMode;
  }
  | {
    readonly ok: true;
    readonly action: "open";
    readonly selector: ExistingProjectSelector;
    readonly harness?: OpenableHarness;
    readonly sessionName?: string;
    readonly model?: string;
    readonly prompt: string | undefined;
    readonly promptFile?: string;
    readonly plan?: string;
    readonly notifyParent?: true;
    readonly outliveParent?: true;
    readonly taskWorker?: true;
    readonly taskWorkerPolicyFile?: string;
    readonly taskWorkerDryRun?: true;
    readonly readinessTimeoutMs?: number;
    readonly output: OutputMode;
  }
  | { readonly ok: true; readonly action: "status"; readonly session: string; readonly output: OutputMode }
  | { readonly ok: true; readonly action: "inbox"; readonly session: string; readonly since?: number; readonly output: OutputMode }
  | { readonly ok: true; readonly action: "read"; readonly session: string; readonly output: OutputMode }
  | {
    readonly ok: true;
    readonly action: "send";
    readonly session: string;
    readonly text: string;
    readonly noEnter: boolean;
    readonly ensureSubmitted?: true;
    readonly observeMs?: number;
    readonly output: OutputMode;
  }
  | { readonly ok: true; readonly action: "wait"; readonly session: string; readonly text: string; readonly timeoutMs: number; readonly output: OutputMode }
  | { readonly ok: true; readonly action: "prompt"; readonly session: string; readonly prompt: string; readonly outputContains: string; readonly noEnter: boolean; readonly timeoutMs: number; readonly output: OutputMode }
  | { readonly ok: true; readonly action: "current-context"; readonly output: OutputMode }
  | { readonly ok: false; readonly message: string };

export type ParsedAgentCommand =
  | { readonly ok: true; readonly action: "inbox"; readonly since?: number; readonly output: OutputMode }
  | {
    readonly ok: true;
    readonly action: "wait";
    readonly mode: ChildWaitMode;
    readonly timeoutMs: number;
    readonly since?: number;
    readonly bootId?: string;
    readonly output: OutputMode;
  }
  | { readonly ok: true; readonly action: "children"; readonly output: OutputMode }
  | {
    readonly ok: true;
    readonly action: "spawn";
    readonly selector: ExistingProjectSelector;
    readonly harness?: OpenableHarness;
    readonly sessionName?: string;
    readonly model?: string;
    readonly prompt: string | undefined;
    readonly promptFile?: string;
    readonly plan?: string;
    readonly notifyParent?: true;
    readonly outliveParent?: true;
    readonly taskWorker?: true;
    readonly taskWorkerPolicyFile?: string;
    readonly taskWorkerDryRun?: true;
    readonly readinessTimeoutMs?: number;
    readonly output: OutputMode;
  }
  | {
    readonly ok: true;
    readonly action: "notify-parent";
    readonly message: string | undefined;
    readonly output: OutputMode;
  }
  | { readonly ok: false; readonly message: string };

export type SessionOpenContext =
  | { readonly ok: true; readonly parentSession: string; readonly harness: OpenableHarness }
  | {
    readonly ok: false;
    readonly code: "MISSING_PARENT_SESSION" | typeof SESSION_OPEN_ERROR.UNSUPPORTED_HARNESS;
    readonly message: string;
  };

export function resolveSessionOpenContext(env: Readonly<Record<string, string | undefined>>): SessionOpenContext {
  const parentSession = env.WOLFPACK_SESSION_NAME?.trim();
  if (!parentSession) {
    return { ok: false, code: "MISSING_PARENT_SESSION", message: "wolfpack session context is missing" };
  }
  const harness = env.WOLFPACK_AGENT_KIND?.trim().toLowerCase();
  if (!harness || !isOpenableHarness(harness)) {
    return {
      ok: false,
      code: SESSION_OPEN_ERROR.UNSUPPORTED_HARNESS,
      message: "current Wolfpack session is not running a supported agent harness",
    };
  }
  return { ok: true, parentSession, harness };
}

interface ApiError {
  readonly status: number;
  readonly body: string;
  readonly code?: string;
  /** Status 0 only: the server could not be reached at all. */
  readonly transport?: ServerTransportFailure;
}

function structuredErrorCode(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") return undefined;
    const code = (parsed as { readonly code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

async function call(
  path: string,
  init: RequestInit = {},
  target?: VerifiedMachineTarget,
  timeoutMs?: number,
): Promise<unknown> {
  let resp: Response;
  try {
    resp = await callApi(
      path,
      timeoutMs === undefined ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) },
      target,
    );
  } catch (e: unknown) {
    const transport = serverTransportFailure(e, `${baseUrl(target)}${path}`, target);
    throw { status: 0, body: e instanceof Error ? e.message : String(e), ...(transport && { transport }) } satisfies ApiError;
  }
  if (!resp.ok) {
    const body = await resp.text();
    const transport = proxyDenialFailure(resp, `${baseUrl(target)}${path}`, target);
    // The proxy's 403 is not a server answer: report it like an unreachable server.
    if (transport) throw { status: 0, body, transport } satisfies ApiError;
    throw { status: resp.status, body, code: structuredErrorCode(body) } satisfies ApiError;
  }
  return resp.json();
}

function consumeFlag(args: string[], flag: string): boolean {
  const idx = args.indexOf(flag);
  if (idx === -1) return false;
  args.splice(idx, 1);
  return true;
}

function consumeValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1) return null;
  const value = args[idx + 1];
  if (!value || value.startsWith("--")) return "";
  args.splice(idx, 2);
  return value;
}

const LAUNCH_KNOWN_OPTIONS = new Set([
  "--json",
  "--shell",
  "--prompt",
  "--prompt-file",
  "--plan",
  "--name",
  "--session-name",
  "--model",
  "--notify-parent",
  "--harness",
  "--restricted",
  "--chatgpt-approval",
  "--message",
  "--project-dir",
  "--autonomous",
  "--no-autonomous",
  "--task-worker",
  "--task-worker-policy-file",
  "--task-worker-dry-run",
  "--readiness-timeout-ms",
]);

function consumeLaunchValue(args: string[], flag: string): string | null {
  const directIndex = args.indexOf(flag);
  const equalsPrefix = `${flag}=`;
  const equalsIndexes = args.flatMap((arg, index) => arg.startsWith(equalsPrefix) ? [index] : []);
  if ((directIndex !== -1 && equalsIndexes.length > 0) || equalsIndexes.length > 1) return "";
  const equalsIndex = equalsIndexes[0];
  if (equalsIndex !== undefined) {
    const [value] = args.splice(equalsIndex, 1);
    return value.slice(equalsPrefix.length);
  }
  if (directIndex === -1) return null;
  const value = args[directIndex + 1];
  if (value === undefined || LAUNCH_KNOWN_OPTIONS.has(value)) {
    args.splice(directIndex, 1);
    return "";
  }
  args.splice(directIndex, 2);
  return value;
}

function parseOutputMode(args: string[]): { mode: OutputMode; shellRequested: boolean } {
  const json = consumeFlag(args, "--json");
  const shell = consumeFlag(args, "--shell");
  return { mode: shell ? SHELL_OUTPUT_MODE : json ? "json" : "plain", shellRequested: shell };
}

function parseExistingProjectSelector(
  project: string | undefined,
  projectDir: string | undefined,
): ExistingProjectSelector | null {
  if (project && !projectDir?.trim()) return { kind: "project", project };
  if (!project && projectDir?.trim()) return { kind: "projectDir", projectDir };
  return null;
}

type LaunchSessionAction = "create" | "open";
const TARGET_SESSION_ACTIONS = ["organization", "status", "inbox", "read", "send", "wait", "prompt"] as const;
type TargetSessionAction = (typeof TARGET_SESSION_ACTIONS)[number];

function isTargetSessionAction(action: string): action is TargetSessionAction {
  return TARGET_SESSION_ACTIONS.some((candidate) => candidate === action);
}

function isSessionAction(action: string): action is SessionAction {
  return action === "create" || action === "open" || action === "current-context" || isTargetSessionAction(action);
}

/** `usageLine` replaces the session usage line for callers with their own command name. */
function parseLaunchSessionCommand(action: LaunchSessionAction, args: string[], usageLine?: string): ParsedSessionCommand {
  const promptValue = consumeLaunchValue(args, "--prompt");
  const promptFileValue = consumeLaunchValue(args, "--prompt-file");
  const planValue = consumeLaunchValue(args, "--plan");
  const projectDirValue = consumeLaunchValue(args, "--project-dir");
  const nameValue = action === "open" ? (consumeLaunchValue(args, "--name") ?? consumeLaunchValue(args, "--session-name")) : null;
  const modelValue = action === "open" ? consumeLaunchValue(args, "--model") : null;
  const notifyParent = consumeFlag(args, "--notify-parent");
  const outliveParent = consumeFlag(args, "--outlive-parent");
  const optIn = consumeFlag(args, "--autonomous");
  const optOut = consumeFlag(args, "--no-autonomous");
  const autonomous = optIn ? true : optOut ? false : undefined;
  const chatgptApproval = consumeLaunchValue(args, "--chatgpt-approval");
  const restricted = consumeFlag(args, "--restricted");
  if (chatgptApproval !== null && (!restricted || !CHATGPT_APPROVAL_ID.test(chatgptApproval) || args.includes("--chatgpt-approval"))) {
    return { ok: false, message: "--chatgpt-approval requires --restricted and one approval ID from wolfpack chatgpt approve" };
  }
  const taskWorker = consumeFlag(args, "--task-worker");
  const taskWorkerPolicyFileValue = consumeLaunchValue(args, "--task-worker-policy-file");
  const taskWorkerDryRun = consumeFlag(args, "--task-worker-dry-run");
  const readinessTimeoutValue = consumeLaunchValue(args, "--readiness-timeout-ms");
  const harnessValue = consumeValue(args, "--harness");
  const { mode: output, shellRequested } = parseOutputMode(args);
  if (shellRequested) return { ok: false, message: "--shell is only valid for current-context" };

  const prompt = promptValue ?? undefined;
  const promptFile = promptFileValue ?? undefined;
  const plan = planValue ?? undefined;
  const sessionName = nameValue ?? undefined;
  const model = modelValue ?? undefined;
  const project = args.shift();
  const projectDir = projectDirValue ?? undefined;
  const harness = harnessValue !== null && isCreatableHarness(harnessValue)
    ? harnessValue
    : undefined;
  const promptSources = [promptValue, promptFileValue, planValue].filter(value => value !== null);
  if (restricted && (action !== "create" || harness !== AGENT_KIND.PI.id || taskWorker || autonomous !== undefined || promptSources.length > 0 || args.includes("--restricted"))) {
    return { ok: false, message: "--restricted requires interactive session create --harness pi without prompts, plans, autonomy or task workers" };
  }
  const validPrompt = prompt === undefined
    || (prompt.trim().length > 0
      && unicodeCodePointLength(prompt) <= MAX_INITIAL_PROMPT_LENGTH);
  const validPromptFile = promptFileValue === null || Boolean(promptFileValue.trim());
  const validPlan = planValue === null || Boolean(planValue.trim());
  const validSessionName = action !== "open"
    || nameValue === null
    || (Boolean(nameValue.trim()) && isValidSessionName(nameValue));
  const validModel = action !== "open"
    || modelValue === null
    || (Boolean(modelValue.trim())
      && unicodeCodePointLength(modelValue) <= SESSION_OPEN_MAX_MODEL_LENGTH);
  const validPromptSources = promptSources.length <= 1 && validPromptFile && validPlan;
  const validHarness = harnessValue === null
    || (harness !== undefined && (action === "create" || isOpenableHarness(harness)));
  if (autonomous !== undefined && ((optIn && optOut) || args.includes("--autonomous") || args.includes("--no-autonomous"))) {
    return { ok: false, message: "choose at most one of --autonomous and --no-autonomous" };
  }
  if (autonomous !== undefined && (action !== "create" || taskWorker || (harness && !supportsAutonomy(harness)))) {
    return { ok: false, message: "autonomy overrides require a top-level Pi, Claude or Codex session, not a worker" };
  }
  const validNotify = action !== "create" || (!notifyParent && !outliveParent);
  const selector = parseExistingProjectSelector(project, projectDir);
  const readinessTimeoutMs = readinessTimeoutValue === null ? undefined : Number(readinessTimeoutValue);
  const validTaskWorker = !taskWorker || (
    selector?.kind === "projectDir"
    && promptSources.length === 0
    && !notifyParent
    && (action !== "create" || harnessValue === null || harness === AGENT_KIND.PI.id || harness === AGENT_KIND.CLAUDE.id)
  );
  // An inherited child harness is resolved by the server, which applies the same rule.
  if (taskWorker && harness === AGENT_KIND.CLAUDE.id && taskWorkerPolicyFileValue !== null) {
    return { ok: false, message: "--task-worker-policy-file applies only to Pi task workers" };
  }
  const validTaskWorkerPolicyFile = taskWorkerPolicyFileValue === null
    || (taskWorker && Boolean(taskWorkerPolicyFileValue.trim()));
  const validTaskWorkerDryRun = !taskWorkerDryRun || (taskWorker && output === "json");
  const validReadinessTimeout = readinessTimeoutValue === null || (
    taskWorker
    && readinessTimeoutMs !== undefined
    && Number.isInteger(readinessTimeoutMs)
    && readinessTimeoutMs >= 1
    && readinessTimeoutMs <= SESSION_TASK_WORKER_MAX_READINESS_TIMEOUT_MS
  );
  if (selector === null || args.length > 0 || !validPrompt || !validPromptSources || !validSessionName || !validModel || !validHarness || !validNotify || !validTaskWorker || !validTaskWorkerPolicyFile || !validTaskWorkerDryRun || !validReadinessTimeout) {
    return {
      ok: false,
      message: usageLine ?? (action === "create" ? sessionCreateUsage().split("\n")[0] : sessionOpenUsage().split("\n")[0]),
    };
  }
  if (action === "create") {
    return {
      ok: true,
      action,
      selector,
      harness,
      ...(autonomous !== undefined && { autonomous }),
      ...(restricted && { restricted: true }),
      ...(chatgptApproval && { chatgptApproval }),
      prompt,
      ...(promptFile !== undefined && { promptFile }),
      ...(plan !== undefined && { plan }),
      ...(taskWorker && { taskWorker: true }),
      ...(taskWorkerPolicyFileValue !== null && { taskWorkerPolicyFile: taskWorkerPolicyFileValue }),
      ...(taskWorkerDryRun && { taskWorkerDryRun: true }),
      ...(readinessTimeoutMs !== undefined && { readinessTimeoutMs }),
      output,
    };
  }
  return {
    ok: true,
    action,
    selector,
    ...(harness !== undefined && isOpenableHarness(harness) && { harness }),
    ...(sessionName !== undefined && { sessionName }),
    ...(model !== undefined && { model }),
    prompt,
    ...(promptFile !== undefined && { promptFile }),
    ...(plan !== undefined && { plan }),
    ...(notifyParent && { notifyParent: true }),
    ...(outliveParent && { outliveParent: true }),
    ...(taskWorker && { taskWorker: true }),
    ...(taskWorkerPolicyFileValue !== null && { taskWorkerPolicyFile: taskWorkerPolicyFileValue }),
    ...(taskWorkerDryRun && { taskWorkerDryRun: true }),
    ...(readinessTimeoutMs !== undefined && { readinessTimeoutMs }),
    output,
  };
}

function parseInboxOptions(args: string[], output: OutputMode): Extract<ParsedAgentCommand, { action: "inbox" } | { ok: false }> {
  const raw = consumeValue(args, "--since");
  const since = raw === null ? undefined : Number(raw);
  if (args.length > 0 || (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(since) || (since ?? 0) < 0))) {
    return { ok: false, message: "Usage: wolfpack session inbox <session-or-id> [--since <seq>] [--json] or wolfpack agent inbox [--since <seq>] [--json]" };
  }
  return { ok: true, action: "inbox", ...(since !== undefined && { since }), output };
}

function parseTargetSessionCommand(
  action: TargetSessionAction,
  args: string[],
  output: OutputMode,
): ParsedSessionCommand {
  const session = args.shift();
  if (!session) return { ok: false, message: `Usage: wolfpack session ${action} <session> ...` };
  if (action === "inbox") {
    const parsed = parseInboxOptions(args, output);
    return parsed.ok ? { ...parsed, session } : parsed;
  }
  if (action === "organization") {
    const addTags: string[] = [], removeTags: string[] = [];
    let group: string | null | undefined, revision: number | undefined;
    const bad = () => ({ ok: false as const, message: "invalid organization options; use --group/--clear-group, --add-tag, --remove-tag and optional --revision" });
    while (args.length) {
      const flag = args.shift();
      if (flag === "--clear-group") { if (group !== undefined) return bad(); group = null; continue; }
      if (!["--group", "--add-tag", "--remove-tag", "--revision"].includes(flag ?? "")) return bad();
      const value = args.shift();
      if (!value || value.startsWith("--")) return bad();
      if (flag === "--group") { if (group !== undefined) return bad(); group = value; }
      if (flag === "--add-tag") addTags.push(value);
      if (flag === "--remove-tag") removeTags.push(value);
      if (flag === "--revision") { if (revision !== undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return bad(); revision = Number(value); }
    }
    if (revision !== undefined && group === undefined && !addTags.length && !removeTags.length) return bad();
    return { ok: true, action, session, output, ...(group !== undefined && { group }), addTags, removeTags, ...(revision !== undefined && { revision }) };
  }
  if (action === "status" || action === "read") {
    if (args.length > 0) return { ok: false, message: `Usage: wolfpack session ${action} <session-or-id> [--json]` };
    return { ok: true, action, session, output };
  }
  if (action === "send") {
    const noEnter = consumeFlag(args, "--no-enter");
    const ensureSubmitted = consumeFlag(args, "--ensure-submitted");
    const observeRaw = consumeValue(args, "--observe-ms");
    const observeMs = observeRaw == null ? undefined : Number(observeRaw);
    const text = args.join(" ");
    if (
      !text
      || (observeMs !== undefined && (!Number.isInteger(observeMs) || observeMs < 1 || observeMs > SESSION_SEND_MAX_OBSERVE_MS))
    ) {
      return {
        ok: false,
        message: `Usage: wolfpack session send <session> <text...> [--no-enter] [--ensure-submitted] [--observe-ms <1..${SESSION_SEND_MAX_OBSERVE_MS}>] [--json]`,
      };
    }
    return {
      ok: true,
      action,
      session,
      text,
      noEnter,
      ...(ensureSubmitted && { ensureSubmitted: true }),
      ...(observeMs !== undefined && { observeMs }),
      output,
    };
  }
  if (action === "prompt") {
    const noEnter = consumeFlag(args, "--no-enter");
    const outputContains = consumeValue(args, "--until");
    const timeoutRaw = consumeValue(args, "--timeout-ms");
    const timeoutMs = timeoutRaw == null ? 30_000 : Number(timeoutRaw);
    const prompt = args.join(" ");
    if (
      !prompt
      || unicodeCodePointLength(prompt) > MAX_INITIAL_PROMPT_LENGTH
      || !outputContains
      || unicodeCodePointLength(outputContains) > SESSION_PROMPT_OUTPUT_BUFFER_MAX_CHARS
      || !Number.isInteger(timeoutMs)
      || timeoutMs < 1
      || timeoutMs > SESSION_PROMPT_MAX_TIMEOUT_MS
    ) {
      return {
        ok: false,
        message: "Usage: wolfpack session prompt <session-or-id> <prompt...> --until <text> [--no-enter] [--timeout-ms <1..600000>] [--json]",
      };
    }
    return {
      ok: true,
      action,
      session,
      prompt,
      outputContains,
      noEnter,
      timeoutMs,
      output,
    };
  }
  const timeoutRaw = consumeValue(args, "--timeout-ms");
  const timeoutMs = timeoutRaw == null ? 30_000 : Number(timeoutRaw);
  const text = args.join(" ");
  if (!text || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    return { ok: false, message: "Usage: wolfpack session wait <session> <text> [--timeout-ms <1..600000>] [--json]" };
  }
  return { ok: true, action, session, text, timeoutMs, output };
}

export function parseSessionCommand(argv: readonly string[]): ParsedSessionCommand {
  const args = [...argv];
  const action = args.shift();
  if (!action) return { ok: false, message: "Usage: wolfpack session <create|status|inbox|read|send|wait|prompt|current-context> ..." };
  if (!isSessionAction(action)) return { ok: false, message: `Unknown session command: ${action}` };
  if (action === "create" || action === "open") return parseLaunchSessionCommand(action, args);

  const { mode: output, shellRequested } = parseOutputMode(args);
  if (action === "current-context") {
    if (args.length > 0) return { ok: false, message: "Usage: wolfpack session current-context [--json|--shell]" };
    return { ok: true, action, output };
  }
  if (shellRequested) return { ok: false, message: "--shell is only valid for current-context" };
  return parseTargetSessionCommand(action, args, output);
}

const AGENT_WAIT_USAGE = "Usage: wolfpack agent wait --children any|all [--timeout <seconds>] [--since <seq> --boot-id <id>] [--json]";

function parseAgentWaitOptions(args: string[], output: OutputMode): Extract<ParsedAgentCommand, { action: "wait" } | { ok: false }> {
  const mode = consumeValue(args, "--children");
  const timeout = consumeValue(args, "--timeout");
  const since = consumeValue(args, "--since");
  const bootId = consumeValue(args, "--boot-id");
  const integer = (raw: string | null) => raw !== null && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw));
  const timeoutSeconds = timeout === null ? CHILD_WAIT_LIMITS.DEFAULT_TIMEOUT_MS / 1000 : Number(timeout);
  if (args.length > 0 || !CHILD_WAIT_MODES.includes(mode as ChildWaitMode)
    || (timeout !== null && !integer(timeout))
    || timeoutSeconds < 1 || timeoutSeconds * 1000 > CHILD_WAIT_LIMITS.MAX_TIMEOUT_MS
    || (since !== null && !integer(since))
    || (bootId !== null && (bootId.length === 0 || bootId.length > 100))
    || ((since === null) !== (bootId === null))) {
    return { ok: false, message: AGENT_WAIT_USAGE };
  }
  return {
    ok: true,
    action: "wait",
    mode: mode as ChildWaitMode,
    timeoutMs: timeoutSeconds * 1000,
    ...(since !== null && { since: Number(since) }),
    ...(bootId !== null && { bootId }),
    output,
  };
}

export function parseAgentCommand(argv: readonly string[]): ParsedAgentCommand {
  const [action, ...rest] = argv;
  const args = [...rest];
  if (action === "wait" || action === "children") {
    const { mode: output, shellRequested } = parseOutputMode(args);
    if (shellRequested) return { ok: false, message: "--shell is only valid for current-context" };
    if (action === "wait") return parseAgentWaitOptions(args, output);
    if (args.length > 0) return { ok: false, message: "Usage: wolfpack agent children [--json]" };
    return { ok: true, action: "children", output };
  }
  if (action === "inbox") {
    const { mode: output, shellRequested } = parseOutputMode(args);
    if (shellRequested) return { ok: false, message: "--shell is only valid for current-context" };
    return parseInboxOptions(args, output);
  }
  if (action === "notify-parent") {
    const messageValue = consumeLaunchValue(args, "--message");
    const { mode: output, shellRequested } = parseOutputMode(args);
    const message = messageValue ?? (args.length > 0 ? args.join(" ") : undefined);
    if (shellRequested || (messageValue !== null && args.length > 0)) {
      return { ok: false, message: "Usage: wolfpack agent notify-parent [--message <text>] [--json]" };
    }
    if (message !== undefined && message.length > 500) {
      return { ok: false, message: `notification not sent: message exceeds 500 UTF-16 code units (received ${message.length}); shorten it and try again.` };
    }
    if (message !== undefined && message.trim().length === 0) {
      return { ok: false, message: `notification not sent: message must contain non-whitespace text (received ${message.length} UTF-16 code units).` };
    }
    return { ok: true, action: "notify-parent", message, output };
  }
  if (action !== "spawn") {
    return { ok: false, message: action ? `Unknown agent command: ${action}` : "Usage: wolfpack agent spawn <project> ..." };
  }
  const parsed = parseLaunchSessionCommand("open", [...args], AGENT_SPAWN_USAGE);
  if (!parsed.ok) return parsed;
  if (parsed.action !== "open") return { ok: false, message: AGENT_SPAWN_USAGE };
  return {
    ok: true,
    action: "spawn",
    selector: parsed.selector,
    ...(parsed.harness !== undefined && { harness: parsed.harness }),
    ...(parsed.sessionName !== undefined && { sessionName: parsed.sessionName }),
    ...(parsed.model !== undefined && { model: parsed.model }),
    prompt: parsed.prompt,
    ...(parsed.promptFile !== undefined && { promptFile: parsed.promptFile }),
    ...(parsed.plan !== undefined && { plan: parsed.plan }),
    ...(parsed.notifyParent && { notifyParent: true }),
    ...(parsed.outliveParent && { outliveParent: true }),
    ...(parsed.taskWorker && { taskWorker: true }),
    ...(parsed.taskWorkerPolicyFile !== undefined && { taskWorkerPolicyFile: parsed.taskWorkerPolicyFile }),
    ...(parsed.taskWorkerDryRun && { taskWorkerDryRun: true }),
    ...(parsed.readinessTimeoutMs !== undefined && { readinessTimeoutMs: parsed.readinessTimeoutMs }),
    output: parsed.output,
  };
}

function jsonOut(value: unknown, target?: VerifiedMachineTarget): void {
  if (target) printApiJson(value, target);
  else printJson(value);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const SESSION_API_FAILURES: Readonly<Record<number, CliErrorDescriptor & { readonly code: string }>> = {
  400: { code: "INVALID_REQUEST", message: "invalid request", exitCode: SESSION_EXIT.GENERAL },
  401: { code: "AUTH_REQUIRED", message: "auth required", exitCode: SESSION_EXIT.AUTH },
  404: { code: "SESSION_NOT_FOUND", message: "session not found", exitCode: SESSION_EXIT.NOT_FOUND },
  408: { code: "TIMEOUT", message: "timeout", exitCode: SESSION_EXIT.TIMEOUT },
  409: { code: "AMBIGUOUS_SELECTOR", message: "ambiguous session selector", exitCode: SESSION_EXIT.GENERAL },
  410: { code: "SESSION_DEAD", message: "session is not alive", exitCode: SESSION_EXIT.NOT_FOUND },
  503: { code: "BACKEND_UNAVAILABLE", message: "backend unavailable", exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE },
};

function parseStructuredFailure(
  body: string | undefined,
  failure: CliErrorDescriptor & { readonly code: string },
): unknown {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const envelope = parsed as Record<string, unknown>;
    if (envelope.ok !== false || !envelope.error || typeof envelope.error !== "object") return undefined;
    const error = envelope.error as Record<string, unknown>;
    if (!isSessionStatusErrorCode(error.code) || error.code !== failure.code) return undefined;
    const terminal = parseSessionTerminalLiveness(envelope.terminal);
    return {
      ok: false,
      ...(isBoundedSessionStatusIdentity(envelope.selector) && { selector: envelope.selector }),
      ...(isBoundedSessionStatusIdentity(envelope.session) && { session: envelope.session }),
      ...(isBoundedSessionStatusIdentity(envelope.sessionId) && { sessionId: envelope.sessionId }),
      ...(terminal && { terminal }),
      error: {
        code: error.code,
        message: SESSION_STATUS_ERROR_MESSAGE[error.code],
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * Report a server that could not be reached under the caller's usual code and exit,
 * naming the URL, the cause and the sandbox hint instead of a bare generic message.
 */
function writeTransportError(
  output: OutputMode,
  code: string,
  genericMessage: string,
  exitCode: number,
  transport: ServerTransportFailure,
): number {
  const message = `${genericMessage}: cannot reach the Wolfpack server at ${transport.url} (${transport.cause})`;
  if (output === "json") {
    jsonOut({ ok: false, error: { code, message, url: transport.url, cause: transport.cause, hint: transport.hint } });
  } else {
    printError(red(message));
    printError(`hint: ${transport.hint}`);
  }
  return exitCode;
}

function mapApiError(e: unknown, output: OutputMode): number {
  const err = e as Partial<ApiError>;
  const failure = SESSION_API_FAILURES[err.status ?? 0] ?? {
    code: "SESSION_COMMAND_FAILED",
    message: "session command failed",
    exitCode: SESSION_EXIT.GENERAL,
  };
  if (err.transport) return writeTransportError(output, failure.code, failure.message, failure.exitCode, err.transport);
  const structured = output === "json" ? parseStructuredFailure(err.body, failure) : undefined;
  if (structured !== undefined) jsonOut(structured);
  else if (output === "json") jsonOut({ ok: false, error: { code: failure.code, message: failure.message } });
  else printError((failure.exitCode === SESSION_EXIT.NOT_FOUND || failure.exitCode === SESSION_EXIT.TIMEOUT)
    ? yellow(failure.message)
    : red(failure.message));
  return failure.exitCode;
}

interface SessionLaunchResponse {
  readonly ok: true;
  readonly session: string;
  readonly sessionId: string;
  readonly project: string;
  readonly harness: string;
  readonly taskEndpoint?: { readonly relay: string; readonly id: string };
  readonly taskEndpointError?: { readonly code: string; readonly message: string };
}

interface SessionPromptResponse extends SessionPromptWaitResult {
  readonly ok: boolean;
  readonly session: string;
  readonly sessionId: string;
}

interface SessionSendResponse extends Partial<SessionSendObservationResult> {
  readonly ok: boolean;
  readonly session: string;
  readonly sessionId: string;
}

const SESSION_SEND_EXIT: Readonly<Record<Exclude<SessionSendOutcome, "not_delivered">, number>> = {
  [SESSION_SEND_OUTCOME.SUBMITTED]: SESSION_EXIT.OK,
  [SESSION_SEND_OUTCOME.DELIVERED]: SESSION_EXIT.OK,
  [SESSION_SEND_OUTCOME.UNVERIFIED]: SESSION_EXIT.OK,
  [SESSION_SEND_OUTCOME.PASTED_NOT_SUBMITTED]: SESSION_EXIT.NOT_SUBMITTED,
};

/** Servers from before outcome reporting answer without `outcome`: that was success. */
function sessionSendExit(data: SessionSendResponse): number {
  if (data.outcome === undefined) return SESSION_EXIT.OK;
  if (data.outcome === SESSION_SEND_OUTCOME.NOT_DELIVERED) {
    return data.reason !== undefined && SESSION_PROMPT_EXIT[data.reason] === SESSION_EXIT.NOT_FOUND
      ? SESSION_EXIT.NOT_FOUND
      : SESSION_EXIT.BACKEND_UNAVAILABLE;
  }
  return SESSION_SEND_EXIT[data.outcome] ?? SESSION_EXIT.GENERAL;
}

const SESSION_SEND_FAILURE_REASONS: ReadonlySet<unknown> = new Set(Object.values(SESSION_SEND_FAILURE_REASON));

/**
 * The outcome fields of a send that answered HTTP 503 because nothing was
 * written; anything else, and the server's error text, stays generic.
 */
function sessionSendFailure(e: unknown): SessionSendResponse | undefined {
  const err = e as Partial<ApiError>;
  if (err.status !== 503 || !err.body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(err.body);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  if (
    body.ok !== false
    || body.delivery !== SESSION_SEND_DELIVERY.NOT_DELIVERED
    || body.outcome !== SESSION_SEND_OUTCOME.NOT_DELIVERED
    || !SESSION_SEND_FAILURE_REASONS.has(body.reason)
    || !Number.isSafeInteger(body.observedMs)
    || (body.observedMs as number) < 0
    || !isBoundedSessionStatusIdentity(body.session)
    || !isBoundedSessionStatusIdentity(body.sessionId)
  ) {
    return undefined;
  }
  return {
    ok: false,
    session: body.session,
    sessionId: body.sessionId,
    delivery: SESSION_SEND_DELIVERY.NOT_DELIVERED,
    outcome: SESSION_SEND_OUTCOME.NOT_DELIVERED,
    reason: body.reason as SessionSendFailureReason,
    observedMs: body.observedMs as number,
  };
}

function sessionSendSummary(data: SessionSendResponse): string | undefined {
  if (
    data.outcome === undefined
    || data.outcome === SESSION_SEND_OUTCOME.SUBMITTED
    || data.outcome === SESSION_SEND_OUTCOME.DELIVERED
  ) {
    return undefined;
  }
  if (data.reason !== undefined) return `${data.outcome}: ${data.reason}`;
  return data.retried ? `${data.outcome} (retried)` : data.outcome;
}

const SESSION_PROMPT_EXIT: Readonly<Record<SessionPromptOutcome, number>> = {
  [SESSION_PROMPT_OUTCOME.MATCHED]: SESSION_EXIT.OK,
  [SESSION_PROMPT_OUTCOME.TIMED_OUT]: SESSION_EXIT.TIMEOUT,
  [SESSION_PROMPT_OUTCOME.TARGET_EXITED]: SESSION_EXIT.NOT_FOUND,
  [SESSION_PROMPT_OUTCOME.TARGET_UNAVAILABLE]: SESSION_EXIT.NOT_FOUND,
  [SESSION_PROMPT_OUTCOME.TARGET_REPLACED]: SESSION_EXIT.NOT_FOUND,
  [SESSION_PROMPT_OUTCOME.REPLAY_GAP]: SESSION_EXIT.GENERAL,
  [SESSION_PROMPT_OUTCOME.BACKEND_UNAVAILABLE]: SESSION_EXIT.BACKEND_UNAVAILABLE,
};

interface SessionStatusResponse {
  readonly taskEndpointError?: { readonly code: string; readonly message: string };
  readonly ok: true;
  readonly selector: string;
  readonly session: string;
  readonly sessionId: string;
  readonly state: "active";
  readonly project: string;
  readonly projectPath: string;
  readonly projectDir: string;
  readonly harness: string;
  readonly restricted?: true;
  readonly terminal: SessionTerminalLiveness;
  readonly parentSession?: {
    readonly session: string;
    readonly sessionId: string;
  };
}

interface LaunchRecovery {
  readonly createdSession: {
    readonly session: string;
    readonly sessionId: string;
  };
  readonly cleanup: "completed" | "unconfirmed" | "retained";
}

function parseLaunchRecovery(body: string, code: SessionOpenErrorCode): LaunchRecovery | undefined {
  const parentCheck = SESSION_PARENT_CHECK_ERRORS.includes(code);
  if (!parentCheck && code !== SESSION_OPEN_ERROR.TASK_WORKER_NOT_READY) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const envelope = parsed as Record<string, unknown>;
    const createdSession = envelope.createdSession;
    if (!createdSession || typeof createdSession !== "object" || Array.isArray(createdSession)) return undefined;
    const identity = createdSession as Record<string, unknown>;
    if (
      !isBoundedSessionStatusIdentity(identity.session)
      || !isBoundedSessionStatusIdentity(identity.sessionId)
      || (envelope.cleanup !== "completed" && envelope.cleanup !== "unconfirmed" && !(parentCheck && envelope.cleanup === "retained"))
    ) {
      return undefined;
    }
    return {
      createdSession: { session: identity.session, sessionId: identity.sessionId },
      cleanup: envelope.cleanup,
    };
  } catch {
    return undefined;
  }
}

function writeOpenError(
  output: OutputMode,
  code: string,
  message: string,
  exitCode: number,
  recovery: LaunchRecovery | undefined = undefined,
  planPath: string | undefined = undefined,
): number {
  if (output === "json") jsonOut({
    ok: false,
    error: { code, message },
    ...(recovery && { createdSession: recovery.createdSession, cleanup: recovery.cleanup }),
    ...(planPath !== undefined && { planPath }),
  });
  else {
    printError(red(message));
    if (recovery) printError(`Created session ${recovery.createdSession.sessionId}; cleanup: ${recovery.cleanup}`);
  }
  return exitCode;
}

interface CliErrorDescriptor {
  readonly message: string;
  readonly exitCode: number;
}

const OPEN_API_ERRORS: Readonly<Record<SessionOpenErrorCode, CliErrorDescriptor>> = {
  [SESSION_OPEN_ERROR.INVALID_REQUEST]: {
    message: "invalid session-open request",
    exitCode: SESSION_EXIT.GENERAL,
  },
  [SESSION_OPEN_ERROR.PROJECT_NOT_FOUND]: {
    message: "project not found",
    exitCode: SESSION_EXIT.NOT_FOUND,
  },
  [SESSION_OPEN_ERROR.PARENT_SESSION_NOT_FOUND]: {
    message: "parent Wolfpack session is not active",
    exitCode: SESSION_EXIT.NOT_FOUND,
  },
  [SESSION_OPEN_ERROR.PARENT_SESSION_CHANGED]: {
    message: "parent Wolfpack session changed",
    exitCode: SESSION_EXIT.GENERAL,
  },
  [SESSION_OPEN_ERROR.PARENT_IDENTITY_UNAVAILABLE]: {
    message: "parent Wolfpack session identity unavailable",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_OPEN_ERROR.UNSUPPORTED_HARNESS]: {
    message: "parent Wolfpack session is not running a supported agent harness",
    exitCode: SESSION_EXIT.GENERAL,
  },
  [SESSION_OPEN_ERROR.NAME_COLLISION]: {
    message: "could not allocate a sub-agent session name",
    exitCode: SESSION_EXIT.GENERAL,
  },
  [SESSION_OPEN_ERROR.BACKEND_UNAVAILABLE]: {
    message: "backend unavailable",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_OPEN_ERROR.TASK_WORKER_PREFLIGHT_FAILED]: {
    message: "task worker preflight failed",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_OPEN_ERROR.TASK_WORKER_NOT_READY]: {
    message: "task worker not ready",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_OPEN_ERROR.PLAN_FILE_UNREADABLE]: {
    message: PLAN_FILE_UNREADABLE_MESSAGE,
    exitCode: SESSION_EXIT.NOT_FOUND,
  },
};

export function sessionOpenCliError(code: SessionOpenErrorCode): CliErrorDescriptor {
  return OPEN_API_ERRORS[code];
}

const CREATE_API_ERRORS: Readonly<Record<SessionCreateErrorCode, CliErrorDescriptor>> = {
  [SESSION_CREATE_ERROR.INVALID_REQUEST]: {
    message: "invalid session-create request",
    exitCode: SESSION_EXIT.GENERAL,
  },
  [SESSION_CREATE_ERROR.PROJECT_NOT_FOUND]: {
    message: "project not found",
    exitCode: SESSION_EXIT.NOT_FOUND,
  },
  [SESSION_CREATE_ERROR.UNSUPPORTED_HARNESS]: {
    message: "selected session command cannot accept an initial prompt",
    exitCode: SESSION_EXIT.GENERAL,
  },
  [SESSION_CREATE_ERROR.NAME_COLLISION]: {
    message: "could not allocate a session name",
    exitCode: SESSION_EXIT.GENERAL,
  },
  [SESSION_CREATE_ERROR.BACKEND_UNAVAILABLE]: {
    message: "backend unavailable",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_CREATE_ERROR.RESTRICTED_PI_UNAVAILABLE]: {
    message: "restricted Pi unavailable; check the host project, runtime and model socket or one-use ChatGPT approval",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_CREATE_ERROR.TASK_WORKER_PREFLIGHT_FAILED]: {
    message: "task worker preflight failed",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_CREATE_ERROR.TASK_WORKER_NOT_READY]: {
    message: "task worker not ready",
    exitCode: SESSION_EXIT.BACKEND_UNAVAILABLE,
  },
  [SESSION_CREATE_ERROR.PLAN_FILE_UNREADABLE]: {
    message: PLAN_FILE_UNREADABLE_MESSAGE,
    exitCode: SESSION_EXIT.NOT_FOUND,
  },
};

/** The server-resolved path from a PLAN_FILE_UNREADABLE body, if well-formed. */
function unreadablePlanPath(code: string, body: string): string | undefined {
  if (code !== PLAN_FILE_UNREADABLE) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    const planPath = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).planPath : undefined;
    return typeof planPath === "string" && planPath.length > 0 ? planPath : undefined;
  } catch {
    return undefined; // malformed body: the generic message still applies
  }
}

function mapCreateApiError(output: OutputMode, error: unknown): number {
  const apiError = error as Partial<ApiError>;
  if (apiError.status === 401) {
    return writeOpenError(output, "AUTH_REQUIRED", "auth required", SESSION_EXIT.AUTH);
  }
  if (apiError.code && isSessionCreateErrorCode(apiError.code)) {
    const known = CREATE_API_ERRORS[apiError.code];
    const planPath = unreadablePlanPath(apiError.code, apiError.body ?? "");
    return writeOpenError(
      output,
      apiError.code,
      planPath === undefined ? known.message : `${PLAN_FILE_UNREADABLE_MESSAGE}: ${planPath}`,
      known.exitCode,
      apiError.code === SESSION_CREATE_ERROR.TASK_WORKER_NOT_READY ? parseLaunchRecovery(apiError.body ?? "", apiError.code) : undefined,
      planPath,
    );
  }
  if (apiError.transport) {
    return writeTransportError(output, "CREATE_FAILED", "session creation failed", SESSION_EXIT.GENERAL, apiError.transport);
  }
  return writeOpenError(output, "CREATE_FAILED", "session creation failed", SESSION_EXIT.GENERAL);
}

function mapOpenApiError(output: OutputMode, error: unknown): number {
  const apiError = error as Partial<ApiError>;
  if (apiError.status === 401) {
    return writeOpenError(output, "AUTH_REQUIRED", "auth required", SESSION_EXIT.AUTH);
  }
  if (apiError.code && isSessionOpenErrorCode(apiError.code)) {
    const known = sessionOpenCliError(apiError.code);
    const planPath = unreadablePlanPath(apiError.code, apiError.body ?? "");
    return writeOpenError(
      output,
      apiError.code,
      planPath === undefined ? known.message : `${PLAN_FILE_UNREADABLE_MESSAGE}: ${planPath}`,
      known.exitCode,
      parseLaunchRecovery(apiError.body ?? "", apiError.code),
      planPath,
    );
  }
  if (apiError.status === 404) {
    return writeOpenError(
      output,
      SESSION_OPEN_ERROR.PROJECT_NOT_FOUND,
      "project not found",
      SESSION_EXIT.NOT_FOUND,
    );
  }
  if (apiError.status === 503) {
    return writeOpenError(
      output,
      SESSION_OPEN_ERROR.BACKEND_UNAVAILABLE,
      "backend unavailable",
      SESSION_EXIT.BACKEND_UNAVAILABLE,
    );
  }
  if (apiError.transport) {
    return writeTransportError(output, "CREATE_FAILED", "session creation failed", SESSION_EXIT.GENERAL, apiError.transport);
  }
  return writeOpenError(output, "CREATE_FAILED", "session creation failed", SESSION_EXIT.GENERAL);
}

interface LaunchPromptSource {
  readonly prompt: string | undefined;
  readonly promptFile?: string;
  readonly plan?: string;
  readonly notifyParent?: true;
  readonly output: OutputMode;
}

interface SessionOpenLaunchArgs extends LaunchPromptSource {
  readonly selector: ExistingProjectSelector;
  readonly outliveParent?: true;
  readonly harness?: OpenableHarness;
  readonly sessionName?: string;
  readonly model?: string;
  readonly taskWorker?: true;
  readonly taskWorkerPolicyFile?: string;
  readonly taskWorkerDryRun?: true;
  readonly readinessTimeoutMs?: number;
}

type TaskWorkerDryRunResponse = {
  readonly ok: true;
  readonly taskWorkerPolicy: TaskWorkerPolicyDiagnostics;
} | {
  readonly ok: true;
  readonly taskWorkerLaunch: {
    readonly harness: "claude";
    readonly executable: string;
    readonly channel: string;
    readonly model?: string;
  };
};

function launchRequestTimeoutMs(taskWorker: boolean, readinessTimeoutMs: number | undefined): number | undefined {
  return taskWorker
    ? (readinessTimeoutMs ?? SESSION_TASK_WORKER_DEFAULT_READINESS_TIMEOUT_MS)
      + SESSION_TASK_WORKER_RESPONSE_GRACE_MS
    : undefined;
}

function projectSelectorRequest(selector: ExistingProjectSelector):
  | { readonly project: string }
  | { readonly projectDir: string } {
  if (selector.kind === "project") return { project: selector.project };
  return { projectDir: resolve(selector.projectDir) };
}

/** The server resolves and verifies the plan where the child runs (#447). */
function planRequest(source: LaunchPromptSource): { readonly plan: SessionPlanRequest } | undefined {
  if (source.plan === undefined) return undefined;
  return { plan: { path: source.plan, ...(source.notifyParent && { notifyParent: true }) } };
}

async function readPromptFile(path: string, output: OutputMode): Promise<string | number> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return writeOpenError(output, "PROMPT_FILE_UNREADABLE", "prompt file not readable", SESSION_EXIT.NOT_FOUND);
  }
}

async function materializeTaskWorkerPolicy(
  policyFile: string | undefined,
  output: OutputMode,
): Promise<TaskWorkerPolicyOverride | undefined | number> {
  if (policyFile === undefined) return undefined;
  let raw: string | undefined;
  try {
    raw = readBoundedTaskWorkerPolicyFile(policyFile);
  } catch (error: unknown) {
    const invalid = error instanceof TaskWorkerPolicyFileError && error.code === "invalid";
    return writeOpenError(
      output,
      invalid ? "TASK_WORKER_POLICY_FILE_INVALID" : "TASK_WORKER_POLICY_FILE_UNREADABLE",
      invalid ? "invalid task-worker policy file" : "task-worker policy file not readable",
      invalid ? SESSION_EXIT.USAGE : SESSION_EXIT.NOT_FOUND,
    );
  }
  if (raw === undefined) {
    return writeOpenError(output, "TASK_WORKER_POLICY_FILE_UNREADABLE", "task-worker policy file not readable", SESSION_EXIT.NOT_FOUND);
  }
  try {
    return parseTaskWorkerPolicyOverride(JSON.parse(raw));
  } catch {
    return writeOpenError(output, "TASK_WORKER_POLICY_FILE_INVALID", "invalid task-worker policy file", SESSION_EXIT.USAGE);
  }
}

async function materializeInitialPrompt(source: LaunchPromptSource): Promise<string | undefined | number> {
  // Plan launches carry notify-parent inside the server-built plan prompt.
  if (source.plan !== undefined) return undefined;
  let prompt = source.prompt;
  if (source.promptFile !== undefined) {
    const promptFileContent = await readPromptFile(source.promptFile, source.output);
    if (typeof promptFileContent === "number") return promptFileContent;
    prompt = promptFileContent;
  }
  if (source.notifyParent) {
    prompt = prompt !== undefined ? `${prompt} ${NOTIFY_PARENT_PROMPT}` : NOTIFY_PARENT_PROMPT;
  }

  if (
    prompt !== undefined
    && (!prompt.trim() || unicodeCodePointLength(prompt) > MAX_INITIAL_PROMPT_LENGTH)
  ) {
    return writeOpenError(source.output, "INVALID_PROMPT", "invalid initial prompt", SESSION_EXIT.USAGE);
  }
  return prompt;
}

async function runSessionOpen(
  parsed: SessionOpenLaunchArgs,
  target?: VerifiedMachineTarget,
): Promise<number> {
  const context = resolveSessionOpenContext(process.env);
  if (!context.ok) {
    return writeOpenError(parsed.output, context.code, context.message, SESSION_EXIT.NOT_FOUND);
  }
  const initialPrompt = await materializeInitialPrompt(parsed);
  if (typeof initialPrompt === "number") return initialPrompt;
  const taskWorkerPolicy = await materializeTaskWorkerPolicy(parsed.taskWorkerPolicyFile, parsed.output);
  if (typeof taskWorkerPolicy === "number") return taskWorkerPolicy;

  try {
    const response = await call("/api/session-open", {
      method: "POST",
      body: JSON.stringify({
        ...projectSelectorRequest(parsed.selector),
        parentSession: context.parentSession,
        ...(parsed.harness !== undefined && { harness: parsed.harness }),
        ...(parsed.sessionName !== undefined && { sessionName: parsed.sessionName }),
        ...(parsed.model !== undefined && { model: parsed.model }),
        ...(parsed.taskWorker && { taskWorker: true }),
        ...(taskWorkerPolicy !== undefined && { taskWorkerPolicy }),
        ...(parsed.taskWorkerDryRun && { taskWorkerDryRun: true }),
        ...(parsed.readinessTimeoutMs !== undefined && { readinessTimeoutMs: parsed.readinessTimeoutMs }),
        ...(parsed.outliveParent && { outliveParent: true }),
        ...(initialPrompt !== undefined && { initialPrompt }),
        ...planRequest(parsed),
      }),
    }, target, launchRequestTimeoutMs(parsed.taskWorker === true, parsed.readinessTimeoutMs)) as SessionLaunchResponse | TaskWorkerDryRunResponse;
    if (parsed.output === "json") jsonOut(response, target);
    else if ("session" in response) { print(response.session); if (response.taskEndpointError) printError(response.taskEndpointError.message); }
    return "taskEndpointError" in response && response.taskEndpointError ? SESSION_EXIT.BACKEND_UNAVAILABLE : SESSION_EXIT.OK;
  } catch (error: unknown) {
    return mapOpenApiError(parsed.output, error);
  }
}

async function runSessionCreate(
  parsed: Extract<ParsedSessionCommand, { readonly action: "create" }>,
  target?: VerifiedMachineTarget,
): Promise<number> {
  const initialPrompt = await materializeInitialPrompt(parsed);
  if (typeof initialPrompt === "number") return initialPrompt;
  const taskWorkerPolicy = await materializeTaskWorkerPolicy(parsed.taskWorkerPolicyFile, parsed.output);
  if (typeof taskWorkerPolicy === "number") return taskWorkerPolicy;

  try {
    const response = await call("/api/session-create", {
      method: "POST",
      body: JSON.stringify({
        ...projectSelectorRequest(parsed.selector),
        ...(parsed.autonomous !== undefined && { autonomous: parsed.autonomous }),
        ...(parsed.restricted && { restricted: true }),
        ...(parsed.chatgptApproval && { chatgptApproval: parsed.chatgptApproval }),
        ...(parsed.harness !== undefined && { harness: parsed.harness }),
        ...(parsed.taskWorker && { taskWorker: true }),
        ...(taskWorkerPolicy !== undefined && { taskWorkerPolicy }),
        ...(parsed.taskWorkerDryRun && { taskWorkerDryRun: true }),
        ...(parsed.readinessTimeoutMs !== undefined && { readinessTimeoutMs: parsed.readinessTimeoutMs }),
        ...(initialPrompt !== undefined && { initialPrompt }),
        ...planRequest(parsed),
      }),
    }, target, launchRequestTimeoutMs(parsed.taskWorker === true, parsed.readinessTimeoutMs)) as SessionLaunchResponse | TaskWorkerDryRunResponse;
    if (parsed.output === "json") jsonOut(response, target);
    else if ("session" in response) { print(response.session); if (response.taskEndpointError) printError(response.taskEndpointError.message); }
    return "taskEndpointError" in response && response.taskEndpointError ? SESSION_EXIT.BACKEND_UNAVAILABLE : SESSION_EXIT.OK;
  } catch (error: unknown) {
    return mapCreateApiError(parsed.output, error);
  }
}

function defaultNotifyParentMessage(): string {
  const session = process.env.WOLFPACK_SESSION_NAME?.trim() || "Wolfpack sub-agent";
  return `${session} finished or blocked; ready for parent review`;
}

type ParentInboxDelivery = { readonly queued: true; readonly seq: number } | { readonly queued: false; readonly reason: "no_parent" | "parent_not_found" };

type NotifyParentResult =
  | (NotifyDelivery & { readonly failed: number; readonly parentInbox?: ParentInboxDelivery })
  | { readonly invalid: string };

/**
 * The delivery fields of a `/api/notify` success body. Older servers answer
 * `ok: true` without `delivered` (undefined: reported as notified, like
 * before). A body with `delivered` must agree with the shared contract for
 * its own counts; anything else is a protocol error, never trusted or repaired.
 */
function notifyParentResult(value: unknown): NotifyParentResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { invalid: "body is not an object" };
  const body = value as Record<string, unknown>;
  if (body.ok !== true) return { invalid: "ok is not true" };
  let parentInbox: ParentInboxDelivery | undefined;
  if (body.parentInbox !== undefined) {
    const inbox = body.parentInbox;
    if (!inbox || typeof inbox !== "object" || Array.isArray(inbox)) return { invalid: "parentInbox is not an object" };
    const entry = inbox as Record<string, unknown>;
    if (entry.queued === true && entry.reason === undefined && Number.isSafeInteger(entry.seq) && (entry.seq as number) > 0) {
      parentInbox = { queued: true, seq: entry.seq as number };
    } else if (entry.queued === false && entry.seq === undefined && (entry.reason === "no_parent" || entry.reason === "parent_not_found")) {
      parentInbox = { queued: false, reason: entry.reason };
    } else return { invalid: "invalid parentInbox outcome" };
  }
  if (body.delivered === undefined) return parentInbox === undefined ? undefined : { invalid: "missing delivered with parentInbox" };
  if (typeof body.delivered !== "boolean") return { invalid: "delivered is not a boolean" };
  if (
    !Number.isSafeInteger(body.sent) || (body.sent as number) < 0
    || !Number.isSafeInteger(body.failed) || (body.failed as number) < 0
  ) {
    return { invalid: "sent and failed are not non-negative integers" };
  }
  const failed = body.failed as number;
  const expected = notifyDelivery({ sent: body.sent as number, failed });
  if (body.delivered !== expected.delivered) return { invalid: "delivered contradicts sent" };
  if (body.reason !== expected.reason) return { invalid: "reason contradicts sent and failed" };
  return { ...expected, failed, ...(parentInbox !== undefined && { parentInbox }) };
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function notifyParentExit(result: NotifyParentResult | undefined, output: OutputMode): number {
  const plain = output !== "json";
  if (result && "invalid" in result) {
    printError(red(`invalid /api/notify response: ${result.invalid}`));
    return SESSION_EXIT.GENERAL;
  }
  if (result?.parentInbox) {
    const inbox = result.parentInbox;
    if (plain) print(inbox.queued ? `parent inbox queued (seq ${inbox.seq})` : `parent inbox not queued: ${inbox.reason}`);
    if (inbox.queued) {
      if (plain && !result.delivered) {
        printError(yellow(result.reason === NOTIFY_UNDELIVERED_REASON.NO_SUBSCRIPTIONS
          ? "warning: no push subscriptions on this host"
          : `warning: push delivery failed (${plural(result.failed, "endpoint")})`));
      } else if (plain && result.failed > 0) printError(yellow(`warning: ${plural(result.failed, "push subscription")} failed`));
      return SESSION_EXIT.OK;
    }
  }
  if (!result || result.delivered) {
    if (plain) print("notified");
    if (plain && result && result.failed > 0) printError(yellow(`warning: ${plural(result.failed, "push subscription")} failed`));
    return SESSION_EXIT.OK;
  }
  if (result.reason === NOTIFY_UNDELIVERED_REASON.NO_SUBSCRIPTIONS) {
    if (plain) printError(yellow("not delivered: no push subscriptions on this host"));
    return SESSION_EXIT.NOT_DELIVERED;
  }
  if (plain) printError(yellow(`not delivered: push delivery failed (${plural(result.failed, "endpoint")})`));
  return SESSION_EXIT.BACKEND_UNAVAILABLE;
}

async function runNotifyParent(
  parsed: Extract<ParsedAgentCommand, { readonly action: "notify-parent" }>,
): Promise<number> {
  const message = parsed.message ?? defaultNotifyParentMessage();
  const parentSessionId = process.env.WOLFPACK_PARENT_SESSION_ID?.trim();
  const parentSessionName = process.env.WOLFPACK_PARENT_SESSION_NAME?.trim();
  try {
    const response = await call("/api/notify", {
      method: "POST",
      body: JSON.stringify({
        message,
        ...(process.env.WOLFPACK_SESSION_NAME && { from: process.env.WOLFPACK_SESSION_NAME }),
        ...(parentSessionId && parentSessionName && {
          sessionId: parentSessionId,
          sessionName: parentSessionName,
        }),
      }),
    });
    if (parsed.output === "json") jsonOut(response);
    return notifyParentExit(notifyParentResult(response), parsed.output);
  } catch (error: unknown) {
    return mapApiError(error, parsed.output);
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface ChildWaitEventLine {
  readonly seq: number;
  readonly childName: string;
  readonly event: string;
  readonly message?: string;
}

/** The fields the CLI prints; the JSON output passes the whole response through. */
function isChildWaitResponse(value: unknown, expectedSessionId?: string): value is Record<string, unknown> & {
  readonly outcome: string; readonly bootId: string; readonly cursor: number; readonly events: readonly ChildWaitEventLine[];
} {
  if (!isObjectRecord(value) || value.ok !== true || typeof value.bootId !== "string" || !isSafeCount(value.cursor)) return false;
  if (!CHILD_WAIT_OUTCOMES.includes(value.outcome as typeof CHILD_WAIT_OUTCOMES[number])) return false;
  if (expectedSessionId !== undefined && value.sessionId !== expectedSessionId) return false;
  return Array.isArray(value.events) && value.events.length <= 100 && value.events.every(event => isObjectRecord(event)
    && isSafeCount(event.seq) && typeof event.childName === "string" && typeof event.event === "string");
}

function isChildrenResponse(value: unknown, expectedSessionId?: string): value is Record<string, unknown> & {
  readonly children: readonly { readonly session: string; readonly state: string; readonly settled: boolean; readonly lastEvent?: { readonly event: string } }[];
} {
  if (!isObjectRecord(value) || value.ok !== true || !Array.isArray(value.children)) return false;
  if (expectedSessionId !== undefined && value.sessionId !== expectedSessionId) return false;
  return value.children.every(child => isObjectRecord(child) && typeof child.session === "string"
    && typeof child.state === "string" && typeof child.settled === "boolean"
    && (child.lastEvent === undefined || (isObjectRecord(child.lastEvent) && typeof child.lastEvent.event === "string")));
}

/** Terminal-safe single line: server text never moves the cursor or starts an escape sequence. */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");

async function runAgentWait(
  parsed: Extract<ParsedAgentCommand, { readonly action: "wait" }>,
  session: string,
  expectedSessionId?: string,
): Promise<number> {
  const query = new URLSearchParams({ session, children: parsed.mode, timeoutMs: String(parsed.timeoutMs) });
  if (parsed.since !== undefined) query.set("since", String(parsed.since));
  if (parsed.bootId !== undefined) query.set("bootId", parsed.bootId);
  try {
    // The server answers at its timeout; the grace bounds a lost response.
    const data = await call(`/api/session-control/children/wait?${query}`, longRequestInit({}, parsed.timeoutMs + CHILD_WAIT_LIMITS.CLIENT_GRACE_MS));
    if (!isChildWaitResponse(data, expectedSessionId)) {
      return writeOpenError(parsed.output, "INVALID_CHILD_WAIT_RESPONSE", "invalid /api/session-control/children/wait response", SESSION_EXIT.GENERAL);
    }
    if (parsed.output === "json") jsonOut(data);
    else {
      print(`${data.outcome === CHILD_WAIT_OUTCOME.SETTLED ? CHILD_RUNTIME_SETTLED_TEXT : data.outcome} (cursor ${data.cursor}, boot ${data.bootId})`);
      for (const event of data.events) print(oneLine(`${event.seq} ${event.childName} ${childEventLabel(event.event)}${event.message ? `: ${event.message}` : ""}`));
    }
    // Every outcome, including timeout, is a result: the caller decides what to do next.
    return SESSION_EXIT.OK;
  } catch (error: unknown) {
    return mapApiError(error, parsed.output);
  }
}

async function runAgentChildren(
  parsed: Extract<ParsedAgentCommand, { readonly action: "children" }>,
  session: string,
  expectedSessionId?: string,
): Promise<number> {
  try {
    const data = await call(`/api/session-control/children?${new URLSearchParams({ session })}`, {}, undefined, 10_000);
    if (!isChildrenResponse(data, expectedSessionId)) {
      return writeOpenError(parsed.output, "INVALID_CHILDREN_RESPONSE", "invalid /api/session-control/children response", SESSION_EXIT.GENERAL);
    }
    if (parsed.output === "json") jsonOut(data);
    else for (const child of data.children) {
      print(oneLine(`${child.session} ${child.state}${child.settled ? ` ${CHILD_RUNTIME_SETTLED_TEXT}` : ""}${child.lastEvent ? ` (last: ${childEventLabel(child.lastEvent.event)})` : ""}`));
    }
    return SESSION_EXIT.OK;
  } catch (error: unknown) {
    return mapApiError(error, parsed.output);
  }
}

export async function runAgentCommand(
  argv: readonly string[],
  target?: VerifiedMachineTarget,
): Promise<number> {
  if (argv.length === 1 && HELP_ALIASES.has(argv[0])) {
    print(agentUsage());
    return SESSION_EXIT.OK;
  }
  if (argv.length === 2 && argv[0] === "spawn" && HELP_ALIASES.has(argv[1])) {
    print(agentUsage());
    return SESSION_EXIT.OK;
  }
  if (argv.length === 2 && ["notify-parent", "inbox", "wait", "children"].includes(argv[0]!) && HELP_ALIASES.has(argv[1])) {
    print(agentUsage());
    return SESSION_EXIT.OK;
  }
  const parsed = parseAgentCommand(argv);
  if (!parsed.ok) {
    printError(red(parsed.message));
    return SESSION_EXIT.USAGE;
  }
  if (parsed.action === "notify-parent") {
    if (target) {
      printError(red("--machine is not supported for agent notify-parent"));
      return SESSION_EXIT.USAGE;
    }
    return runNotifyParent(parsed);
  }
  if (parsed.action === "inbox") {
    const context = resolveSessionOpenContext(process.env);
    if (!context.ok) return writeOpenError(parsed.output, context.code, context.message, SESSION_EXIT.NOT_FOUND);
    const selfId = process.env.WOLFPACK_SESSION_ID?.trim() || undefined;
    return runTargetSessionCommand({ ...parsed, session: selfId || context.parentSession }, target, selfId);
  }
  if (parsed.action === "wait" || parsed.action === "children") {
    if (target) {
      printError(red(`--machine is not supported for agent ${parsed.action}`));
      return SESSION_EXIT.USAGE;
    }
    const context = resolveSessionOpenContext(process.env);
    if (!context.ok) return writeOpenError(parsed.output, context.code, context.message, SESSION_EXIT.NOT_FOUND);
    const selfId = process.env.WOLFPACK_SESSION_ID?.trim() || undefined;
    const session = selfId || context.parentSession;
    return parsed.action === "wait" ? runAgentWait(parsed, session, selfId) : runAgentChildren(parsed, session, selfId);
  }
  return runSessionOpen(parsed, target);
}

async function runCurrentContext(
  parsed: Extract<ParsedSessionCommand, { readonly action: "current-context" }>,
  target?: VerifiedMachineTarget,
): Promise<number> {
  if (target) {
    printError(red("--machine is not supported for session current-context"));
    return SESSION_EXIT.USAGE;
  }
  const unavailable = (message: string): number => {
    if (parsed.output === "json") jsonOut({ ok: false, error: { code: "CURRENT_CONTEXT_UNAVAILABLE", message } });
    else printError(yellow(message));
    return SESSION_EXIT.NOT_FOUND;
  };
  const sessionId = process.env.WOLFPACK_SESSION_ID ?? "";
  const session = process.env.WOLFPACK_SESSION_NAME ?? "";
  const projectDir = process.env.WOLFPACK_PROJECT_DIR ?? "";
  const harness = process.env.WOLFPACK_AGENT_KIND ?? "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sessionId)
    || !isBoundedSessionStatusIdentity(session) || !isAbsolute(projectDir) || !isKnownAgentKind(harness)) {
    return unavailable("Missing broker-injected session identity; start a new Wolfpack session after upgrading the broker.");
  }
  try {
    const value = await call(`/api/session-control/status?session=${encodeURIComponent(sessionId)}`, {}, undefined, 5_000);
    if (!value || typeof value !== "object" || Array.isArray(value)) return unavailable("Invalid current-session response.");
    const status = value as Record<string, unknown>;
    const terminal = parseSessionTerminalLiveness(status.terminal);
    if (status.ok !== true || status.sessionId !== sessionId || status.session !== session
      || status.projectDir !== projectDir || status.harness !== harness || status.state !== "active"
      || !terminal?.exists || !terminal.alive || terminal.status !== SESSION_TERMINAL_STATUS.READY) {
      return unavailable("Current-session identity does not match a live Wolfpack terminal.");
    }
    const context = { ok: true, verified: true, sessionId, session, projectDir, harness };
    if (parsed.output === "json") jsonOut(context);
    else if (parsed.output === SHELL_OUTPUT_MODE) {
      for (const [key, value] of [["WOLFPACK_SESSION_ID", sessionId], ["WOLFPACK_SESSION_NAME", session], ["WOLFPACK_PROJECT_DIR", projectDir], ["WOLFPACK_AGENT_KIND", harness]] as const) {
        process.stdout.write(`${key}=${shellQuote(value)}\n`);
      }
    } else {
      print(sessionId);
      print(session);
      print(projectDir);
    }
    return SESSION_EXIT.OK;
  } catch (error) {
    return mapApiError(error, parsed.output);
  }
}

interface SessionInboxResponse {
  readonly session: string;
  readonly sessionId: string;
  readonly notifications: ReadonlyArray<{ readonly seq: number; readonly at: string; readonly message: string; readonly from?: string }>;
}

function isSessionInboxResponse(value: unknown, since: number, expectedSessionId?: string): value is SessionInboxResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (!isBoundedSessionStatusIdentity(body.session) || !isValidSessionName(body.session)
    || !isBoundedSessionStatusIdentity(body.sessionId)
    || (expectedSessionId !== undefined && body.sessionId !== expectedSessionId)
    || !Array.isArray(body.notifications) || body.notifications.length > 100) return false;
  let previousSeq = since;
  for (const value of body.notifications) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const entry = value as Record<string, unknown>;
    if (typeof entry.seq !== "number" || !Number.isSafeInteger(entry.seq) || entry.seq <= previousSeq
      || typeof entry.message !== "string" || unicodeCodePointLength(entry.message) > 500
      || (entry.from !== undefined && (typeof entry.from !== "string" || unicodeCodePointLength(entry.from) > 100))) return false;
    const timestamp = typeof entry.at === "string" ? Date.parse(entry.at) : NaN;
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== entry.at) return false;
    previousSeq = entry.seq;
  }
  return true;
}

async function runTargetSessionCommand(
  parsed: Extract<ParsedSessionCommand, { readonly action: TargetSessionAction }>,
  target?: VerifiedMachineTarget,
  expectedInboxSessionId?: string,
): Promise<number> {
  try {
    if (parsed.action === "inbox") {
      const query = new URLSearchParams({ session: parsed.session });
      if (parsed.since !== undefined) query.set("since", String(parsed.since));
      const data = await call(`/api/session-control/inbox?${query}`, {}, target);
      const selfId = process.env.WOLFPACK_SESSION_ID?.trim();
      const expectedId = expectedInboxSessionId ?? (selfId === parsed.session ? selfId : undefined);
      if (!isSessionInboxResponse(data, parsed.since ?? 0, expectedId)) {
        return writeOpenError(parsed.output, "INVALID_INBOX_RESPONSE", "invalid /api/session-control/inbox response", SESSION_EXIT.GENERAL);
      }
      if (parsed.output === "json") jsonOut(data, target);
      else for (const entry of data.notifications) print(`${entry.seq} ${entry.at}${entry.from !== undefined ? ` [${entry.from}]` : ""} ${entry.message}`.replace(/[\r\n\u2028\u2029]/g, " "));
      return SESSION_EXIT.OK;
    }
    if (parsed.action === "organization") {
      const status = await call(`/api/session-control/status?session=${encodeURIComponent(parsed.session)}`, {}, target) as { sessionId?: unknown };
      if (typeof status.sessionId !== "string" || !SESSION_ORGANIZATION_ID.test(status.sessionId) || (SESSION_ORGANIZATION_ID.test(parsed.session) && status.sessionId !== parsed.session)) return writeOpenError(parsed.output, "INVALID_ORGANIZATION_RESPONSE", "invalid session identity", SESSION_EXIT.GENERAL);
      const sessionId = status.sessionId;
      let data: { sessionId: string; organization: unknown };
      try { data = await call(`/api/session-control/organization?sessionId=${sessionId}`, {}, target) as typeof data; }
      catch (error) {
        if ((error as ApiError).status === 404 && (error as ApiError).code !== "SESSION_NOT_FOUND") return writeOpenError(parsed.output, "ORGANIZATION_UNSUPPORTED", "selected host does not support session organization", SESSION_EXIT.GENERAL);
        throw error;
      }
      if (data.sessionId !== sessionId || !isSessionOrganization(data.organization)) return writeOpenError(parsed.output, "INVALID_ORGANIZATION_RESPONSE", "invalid organization response", SESSION_EXIT.GENERAL);
      if (parsed.group !== undefined || parsed.addTags.length || parsed.removeTags.length) {
        const additions = normalizeOrganizationUpdate({ expectedRevision: 0, tags: parsed.addTags }).tags!;
        const removals = new Set(normalizeOrganizationUpdate({ expectedRevision: 0, tags: parsed.removeTags }).tags!.map(tag => tag.toLowerCase()));
        const update = normalizeOrganizationUpdate({ expectedRevision: parsed.revision ?? data.organization.revision,
          ...(parsed.group !== undefined && { group: parsed.group }),
          ...((parsed.addTags.length || parsed.removeTags.length) && { tags: [...data.organization.tags.filter(tag => !removals.has(tag.toLowerCase())), ...additions] }),
        });
        // Exactly one guarded write. A failed response may have committed: never replay.
        data = await call("/api/session-control/organization", { method: "POST", body: JSON.stringify({ sessionId, ...update }) }, target) as typeof data;
        if (data.sessionId !== sessionId || !isSessionOrganization(data.organization)) return writeOpenError(parsed.output, "INVALID_ORGANIZATION_RESPONSE", "save response uncertain; read before retrying", SESSION_EXIT.GENERAL);
      }
      if (parsed.output === "json") jsonOut(data, target);
      else print(JSON.stringify(data.organization));
      return SESSION_EXIT.OK;
    }
    if (parsed.action === "status") {
      const data = await call(
        `/api/session-control/status?session=${encodeURIComponent(parsed.session)}`,
        {},
        target,
      ) as SessionStatusResponse;
      if (parsed.output === "json") jsonOut(data, target);
      else {
        print(`${data.session} (${data.sessionId})`);
        print(`${data.state} ${data.harness}${data.restricted ? " (restricted)" : ""} ${data.projectPath}`);
        if (data.taskEndpointError) printError(data.taskEndpointError.message);
      }
      return data.taskEndpointError ? SESSION_EXIT.BACKEND_UNAVAILABLE : SESSION_EXIT.OK;
    }
    if (parsed.action === "read") {
      const data = await call(`/api/session-control/read?session=${encodeURIComponent(parsed.session)}`, {}, target) as {
        session: string;
        sessionId: string;
        output: string;
      };
      if (parsed.output === "json") jsonOut(data, target);
      else process.stdout.write(data.output);
      return SESSION_EXIT.OK;
    }
    if (parsed.action === "send") {
      let data: SessionSendResponse;
      try {
        data = await call("/api/session-control/send", {
          method: "POST",
          body: JSON.stringify({
            session: parsed.session,
            text: parsed.text,
            noEnter: parsed.noEnter,
            ...(parsed.ensureSubmitted && { ensureSubmitted: true }),
            ...(parsed.observeMs !== undefined && { observeMs: parsed.observeMs }),
          }),
        }, target) as SessionSendResponse;
      } catch (e: unknown) {
        const failure = parsed.output === "json" ? sessionSendFailure(e) : undefined;
        if (failure === undefined) throw e;
        const { code, message } = SESSION_API_FAILURES[503];
        jsonOut({ ...failure, error: { code, message } }, target);
        return sessionSendExit(failure);
      }
      if (parsed.output === "json") jsonOut(data, target);
      else {
        const summary = sessionSendSummary(data);
        if (summary !== undefined) print(yellow(summary));
      }
      return sessionSendExit(data);
    }
    if (parsed.action === "prompt") {
      const data = await call("/api/session-control/prompt", longRequestInit({
        method: "POST",
        body: JSON.stringify({
          session: parsed.session,
          prompt: parsed.prompt,
          outputContains: parsed.outputContains,
          noEnter: parsed.noEnter,
          timeoutMs: parsed.timeoutMs,
        }),
      }, parsed.timeoutMs + LONG_REQUEST_GRACE_MS), target) as SessionPromptResponse;
      if (parsed.output === "json") jsonOut(data, target);
      else if (data.outcome !== SESSION_PROMPT_OUTCOME.MATCHED) print(yellow(data.outcome));
      return SESSION_PROMPT_EXIT[data.outcome] ?? SESSION_EXIT.GENERAL;
    }
    const data = await call("/api/session-control/wait", longRequestInit({
      method: "POST",
      body: JSON.stringify({ session: parsed.session, text: parsed.text, timeoutMs: parsed.timeoutMs }),
    }, parsed.timeoutMs + LONG_REQUEST_GRACE_MS), target);
    if (parsed.output === "json") jsonOut(data, target);
    return SESSION_EXIT.OK;
  } catch (e: unknown) {
    if (parsed.action === "organization") {
      const error = e as Partial<ApiError>;
      if (e instanceof SessionOrganizationError) return writeOpenError(parsed.output, e.code, e.message, SESSION_EXIT.USAGE);
      const messages: Record<string, string> = {
        ORGANIZATION_CONFLICT: "organization revision conflict; reload and review before saving",
        ORGANIZATION_UNAVAILABLE: "organization storage unavailable; read before retrying an uncertain save",
        INVALID_ORGANIZATION: "invalid organization labels or revision",
      };
      if (error.code && messages[error.code]) return writeOpenError(parsed.output, error.code, messages[error.code]!, error.status === 503 ? SESSION_EXIT.BACKEND_UNAVAILABLE : SESSION_EXIT.GENERAL);
      if (error.status === 0) return writeOpenError(parsed.output, "ORGANIZATION_UNCERTAIN", "request failed; a save may have committed; read before retrying", SESSION_EXIT.GENERAL);
    }
    return mapApiError(e, parsed.output);
  }
}

export async function runSessionCommand(
  argv: readonly string[],
  target?: VerifiedMachineTarget,
): Promise<number> {
  if (argv.length === 1 && HELP_ALIASES.has(argv[0])) {
    print(sessionUsage());
    return SESSION_EXIT.OK;
  }
  if (argv.length === 2 && argv[0] === "create" && HELP_ALIASES.has(argv[1])) {
    print(sessionCreateUsage());
    return SESSION_EXIT.OK;
  }
  if (argv.length === 2 && argv[0] === "open" && HELP_ALIASES.has(argv[1])) {
    print(sessionOpenUsage());
    return SESSION_EXIT.OK;
  }
  if (
    argv.length === 2
    && isTargetSessionAction(argv[0] ?? "")
    && HELP_ALIASES.has(argv[1] ?? "")
  ) {
    print(sessionUsage());
    return SESSION_EXIT.OK;
  }

  const parsed = parseSessionCommand(argv);
  if (!parsed.ok) {
    printError(red(parsed.message));
    return SESSION_EXIT.USAGE;
  }

  if (parsed.action === "create") return runSessionCreate(parsed, target);
  if (parsed.action === "open") return runSessionOpen(parsed, target);
  if (parsed.action === "current-context") return runCurrentContext(parsed, target);
  return runTargetSessionCommand(parsed, target);
}
