import { lstatSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ApprovalError, cancelPlanApprovals, createPlanApproval, discoverPiPackageDir, PLAN_APPROVAL_TTL_MS } from "../chatgpt/approval";
import { AuthorizationError } from "../chatgpt/authorization";
import { AccountError, credentialStore, manageChatGPT, PROFILE_NAME, withPlanAccess, type AccountAction, type AccountResult } from "../chatgpt/host";
import { listPlanModels, ModelError, MODEL_SLUG, probePlanModel } from "../chatgpt/models";
import { WOLFPACK_DIR } from "../config";
import { PLAN_MAX_REQUESTS, PLAN_MINUTES } from "../session-create-contract";
import { print, printError } from "../terminal-output";

const APPROVAL_MINUTES = PLAN_APPROVAL_TTL_MS / 60_000;
const USAGE = `Usage: wolfpack chatgpt login <profile>
       wolfpack chatgpt status <profile>
       wolfpack chatgpt logout <profile>
       wolfpack chatgpt models <profile>
       wolfpack chatgpt probe <profile> <model> --confirm-plan-usage
       wolfpack chatgpt approve <profile> <model> --project-dir <dir> [--pi-package-dir <dir>] --confirm-plan-usage
       wolfpack chatgpt cancel

Experimental local account and model checks. Only approve connects an account to Pi:
it allows one restricted Pi session for one project on this Linux host within ${APPROVAL_MINUTES} minutes.
probe sends one fixed prompt; an approved session sends checkout data. Both can consume ChatGPT plan usage.
The Pi package defaults to the realpath of pi on PATH (<package>/dist/bundle/cli.js); it is not run.
cancel removes a pending approval. It does not stop a running session.
Use a unique lowercase profile name for each account or workspace.
Sign in on the same computer as your browser, outside a Wolfpack session.
Credentials stay in macOS Keychain or Linux Secret Service. Status is local only.`;

const messages: Record<AccountResult, string> = {
  saved: "ChatGPT plan grant saved locally. Use models to check current access.",
  "plan-disabled": "Signed in without ChatGPT plan access. To request access, run login again for this profile.",
  expired: "Saved access token expired. Use models to request renewal.",
  "refresh-uncertain": "Renewal could not be confirmed. Disconnect the app in ChatGPT settings, then sign in again.",
  "signed-out": "No saved credentials for this profile.",
  revoked: "Signed out locally and revoked the renewable session.",
  unconfirmed: "Signed out locally. Remote revocation was not confirmed; disconnect the app in ChatGPT settings.",
};

async function openBrowser(url: URL) {
  print("Continue with ChatGPT in your system browser. Signing in does not run inference.");
  const opener = process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const proc = Bun.spawn([opener, url.href], {
    cwd: "/", stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  proc.unref();
  if (await proc.exited !== 0) throw Error("Browser unavailable");
}

const APPROVE_VALUES = new Set(["--project-dir", "--pi-package-dir"]);

/** `approve` options after the profile and model: each at most once, values never another option. */
function approveOptions(args: readonly string[]): { projectDir: string; piPackageDir?: string } | undefined {
  const values = new Map<string, string>();
  let confirmed = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--confirm-plan-usage" && !confirmed) {
      confirmed = true;
      continue;
    }
    const value = args[i + 1];
    if (!APPROVE_VALUES.has(flag) || values.has(flag) || !value || value.startsWith("-")) return undefined;
    values.set(flag, value);
    i++;
  }
  const projectDir = values.get("--project-dir");
  return confirmed && projectDir ? { projectDir, piPackageDir: values.get("--pi-package-dir") } : undefined;
}

/**
 * Resolves relative input but never follows a symlink: the operator must name the canonical directory.
 * `resolve` and Bun's realpath treat `..` lexically, so the kernel's own walk of the raw input must reach the same inode.
 */
export function operatorDirectory(path: string, kind: string): string {
  const selected = resolve(path);
  let canonical: string;
  let same: boolean;
  try {
    canonical = realpathSync(selected);
    const [raw, named] = [statSync(path, { bigint: true }), lstatSync(selected, { bigint: true })];
    same = raw.dev === named.dev && raw.ino === named.ino;
  } catch {
    throw new ApprovalError(`The ${kind} directory is unavailable.`);
  }
  if (canonical !== selected || !same) {
    throw new ApprovalError(`The ${kind} directory path contains a symlink. Use ${canonical} if intended.`);
  }
  return selected;
}

const isAccountAction = (action: string): action is AccountAction => action === "login" || action === "status" || action === "logout";
const shellWord = (value: string) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/**
 * What `approve` prints. The printed command is the supported way to use a CLI approval: the picker's
 * Start creates its own approval, and a pending CLI approval makes it refuse until used or cancelled.
 */
export function approvalSummary(approval: { profile: string; model: string; projectDir: string; piPackageDir: string; id: string; expiresAt: number }): string[] {
  const { profile, model, projectDir, piPackageDir, id } = approval;
  return [
    `${profile}: approved one restricted Pi session with ${model} for ${projectDir}`,
    `Pi package: ${piPackageDir}`,
    `Approval ${id} expires at ${new Date(approval.expiresAt).toLocaleTimeString()} (${APPROVAL_MINUTES} minutes) or when used.`,
    "Any authorized Wolfpack client can start it once, for this project only, with:",
    `  wolfpack session create --project-dir ${shellWord(projectDir)} --harness pi --restricted --chatgpt-approval ${id}`,
    `The session can send checkout data to ChatGPT and consume plan usage until it stops: at most ${PLAN_MAX_REQUESTS}`
      + ` model requests in any ${PLAN_MINUTES} minutes, including tool turns.`,
    "Remove it before use: wolfpack chatgpt cancel",
    "Check usage: https://chatgpt.com/settings/usage",
  ];
}

export async function chatGPTCommand(args: readonly string[]): Promise<number> {
  const [action, profile, model, confirmation] = args;
  if (args.length === 1 && ["help", "--help", "-h"].includes(action)) {
    print(USAGE);
    return 0;
  }
  const approval = action === "approve" ? approveOptions(args.slice(3)) : undefined;
  const validArgs = action === "cancel" ? args.length === 1
    : action === "approve" ? approval !== undefined && MODEL_SLUG.test(model) && PROFILE_NAME.test(profile)
    : action === "probe" ? args.length === 4 && MODEL_SLUG.test(model) && confirmation === "--confirm-plan-usage"
      && PROFILE_NAME.test(profile)
    : args.length === 2 && PROFILE_NAME.test(profile)
      && (isAccountAction(action) || action === "models");
  if (!validArgs) {
    printError(USAGE);
    return 2;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.WOLFPACK_SESSION_ID || process.env.WOLFPACK_SESSION_NAME
    || process.env.SSH_CONNECTION || process.env.WOLFPACK_SERVICE || !["darwin", "linux"].includes(process.platform)) {
    printError("Run this in a local terminal on Linux or macOS, outside Wolfpack and SSH.");
    return 1;
  }
  if (action === "approve" && process.platform !== "linux") {
    printError("Restricted Pi approvals require Linux.");
    return 1;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = ["SIGINT", "SIGHUP", "SIGTERM"] as const;
  for (const signal of signals) process.on(signal, cancel);
  try {
    const options = {
      directory: join(WOLFPACK_DIR, "chatgpt"), secrets: credentialStore(join(WOLFPACK_DIR, "chatgpt")), open: openBrowser, signal: controller.signal,
    };
    if (action === "cancel") {
      const removed = cancelPlanApprovals(options.directory);
      print(removed ? "Removed the pending ChatGPT approval. Running sessions are not stopped." : "No pending ChatGPT approval.");
      return 0;
    }
    if (action === "approve" && approval) {
      const projectDir = operatorDirectory(approval.projectDir, "project");
      const piPackageDir = approval.piPackageDir ? operatorDirectory(approval.piPackageDir, "Pi package") : discoverPiPackageDir();
      const created = await createPlanApproval({ profile, model, projectDir, piPackageDir }, options);
      for (const line of approvalSummary({ ...created, piPackageDir })) print(line);
      return 0;
    }
    if (action === "models") {
      const models = await withPlanAccess(profile, options, token => listPlanModels(token, options));
      if (!models.length) print(`${profile}: no listed ChatGPT models.`);
      for (const entry of models) print(`${entry.slug}\t${entry.displayName}`);
      return 0;
    }
    if (action === "probe") {
      print(`${profile}: checking ${model} with one fixed prompt. This can consume ChatGPT plan usage.`);
      await withPlanAccess(profile, options, token => probePlanModel(token, model, options));
      print(`${profile}: ${model} replied OK and completed. Check usage: https://chatgpt.com/settings/usage`);
      return 0;
    }
    if (!isAccountAction(action)) throw Error("Unvalidated ChatGPT action");
    const result = await manageChatGPT(action, profile, options);
    print(`${profile}: ${messages[result]}`);
    print("Manage usage: https://chatgpt.com/settings/usage");
    return result === "unconfirmed" ? 1 : 0;
  } catch (error) {
    // Only curated messages and validated diagnostic IDs may cross the CLI boundary.
    printError(error instanceof AuthorizationError || error instanceof AccountError || error instanceof ModelError
      || error instanceof ApprovalError ? error.message
      : "ChatGPT account operation failed or cancelled. Check the browser and Wolfpack credential storage. No API key fallback.");
    return 1;
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}
