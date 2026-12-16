import { join } from "node:path";
import { AuthorizationError } from "../chatgpt/authorization";
import { AccountError, manageChatGPT, PROFILE_NAME, withPlanAccess, type AccountResult } from "../chatgpt/host";
import { listPlanModels, ModelError, MODEL_SLUG, probePlanModel } from "../chatgpt/models";
import { WOLFPACK_DIR } from "../config";
import { print, printError } from "../terminal-output";

const USAGE = `Usage: wolfpack chatgpt login <profile>
       wolfpack chatgpt status <profile>
       wolfpack chatgpt logout <profile>
       wolfpack chatgpt models <profile>
       wolfpack chatgpt probe <profile> <model> --confirm-plan-usage

Experimental local account and model checks; not connected to Pi.
Only probe sends one fixed prompt and can consume ChatGPT plan usage.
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

export async function chatGPTCommand(args: readonly string[]): Promise<number> {
  const [action, profile, model, confirmation] = args;
  if (args.length === 1 && ["help", "--help", "-h"].includes(action)) {
    print(USAGE);
    return 0;
  }
  const validArgs = action === "probe"
    ? args.length === 4 && MODEL_SLUG.test(model) && confirmation === "--confirm-plan-usage"
    : args.length === 2;
  if (!validArgs || !PROFILE_NAME.test(profile)
    || (action !== "login" && action !== "status" && action !== "logout" && action !== "models" && action !== "probe")) {
    printError(USAGE);
    return 2;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.WOLFPACK_SESSION_ID || process.env.WOLFPACK_SESSION_NAME
    || process.env.SSH_CONNECTION || process.env.WOLFPACK_SERVICE || !["darwin", "linux"].includes(process.platform)) {
    printError("Run this in a local terminal on Linux or macOS, outside Wolfpack and SSH.");
    return 1;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = ["SIGINT", "SIGHUP", "SIGTERM"] as const;
  for (const signal of signals) process.on(signal, cancel);
  try {
    const options = {
      directory: join(WOLFPACK_DIR, "chatgpt"), secrets: Bun.secrets, open: openBrowser, signal: controller.signal,
    };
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
    const result = await manageChatGPT(action, profile, options);
    print(`${profile}: ${messages[result]}`);
    print("Manage usage: https://chatgpt.com/settings/usage");
    return result === "unconfirmed" ? 1 : 0;
  } catch (error) {
    // Only curated messages and validated diagnostic IDs may cross the CLI boundary.
    printError(error instanceof AuthorizationError || error instanceof AccountError || error instanceof ModelError ? error.message
      : "ChatGPT account operation failed or cancelled. Check the browser and OS keyring. No API key fallback.");
    return 1;
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}
