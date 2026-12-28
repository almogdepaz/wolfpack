import { readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { discoverPiPackageDir } from "../chatgpt/approval.js";
import { createLogger, errMsg } from "../log.js";
import { IsolatedCopyError } from "./copy-package.js";
import { macNode } from "./mac-sandbox.js";
import script from "./pi-model-host.mjs.txt" with { type: "text" };
import type { PiModelEntry } from "./restricted-pi.js";
import { LOCAL_TOOLS, need, object, openModelTrial, type ModelDialect, type ModelTurn } from "./restricted-plan.js";

const log = createLogger("auth");
/** Pi providers offered to isolated copies. The bridge is the same for all; each is tried before it is listed here. */
export const PI_PROVIDERS = ["anthropic", "openai"] as const;
type PiProvider = typeof PI_PROVIDERS[number];
const PROVIDER_NAMES: Record<PiProvider, string> = { anthropic: "Anthropic", openai: "OpenAI" };
const START_TIMEOUT_MS = 30_000;
/** Time for the helper to save a login it is renewing. */
const EXIT_TIMEOUT_MS = 10_000;
const LIST_CACHE_MS = 60_000;
/** One line of the helper: an event with at most one full answer in it. */
const MAX_LINE = 32 * 1024 * 1024;
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

export interface PiModelList { readonly provider: string; readonly name: string; readonly cost: string; /** The model Pi itself starts with. */ readonly usual?: string; readonly models: readonly { readonly id: string; readonly name: string }[] }

/** Overridden by tests; the real one is the Pi on the owner's PATH. */
const installedPi = () => discoverPiPackageDir(name => Bun.which(name, { PATH: process.env.PATH }));

function start(packageDir: string, ...args: string[]) {
  return Bun.spawn([process.platform === "darwin" ? macNode() : "/usr/bin/node", "--input-type=module", "--eval", script, packageDir, ...args], {
    cwd: "/", stdin: "pipe", stdout: "pipe", stderr: "pipe", env: process.env,
  });
}
type Helper = ReturnType<typeof start>;

/** Only for the host log: a library's error text, one line and short. */
async function stderrOf(helper: Helper): Promise<string> {
  return (await new Response(helper.stderr).text().catch(() => "")).replace(/\s+/g, " ").trim().slice(-300);
}

let cached: { at: number; list: Promise<PiModelList[]> } | undefined;
/** Models of the providers that Pi is signed in to on this machine. Sends nothing to a provider but a login renewal. */
export function piModels(packageDir: () => string = installedPi, settingsFile = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"), "settings.json")): Promise<PiModelList[]> {
  if (packageDir === installedPi && cached && Date.now() - cached.at < LIST_CACHE_MS) return cached.list;
  const list = listModels(packageDir, settingsFile);
  if (packageDir === installedPi) {
    cached = { at: Date.now(), list };
    list.catch(() => { cached = undefined; });
  }
  return list;
}

function piDefault(settingsFile: string): { defaultProvider?: unknown; defaultModel?: unknown } {
  try { return (JSON.parse(readFileSync(settingsFile, "utf8")) ?? {}) as object; } catch { return {}; }
}

async function listModels(packageDir: () => string, settingsFile: string): Promise<PiModelList[]> {
  const helper = start(packageDir(), "list", ...PI_PROVIDERS);
  const timer = setTimeout(() => helper.kill("SIGKILL"), START_TIMEOUT_MS);
  try {
    void helper.stdin.end();
    const [text, reason, code] = await Promise.all([new Response(helper.stdout).text(), stderrOf(helper), helper.exited]);
    if (code !== 0) throw new Error(`helper exited with ${code}: ${reason}`);
    const { providers } = JSON.parse(text) as { providers: { provider: PiProvider; subscription: boolean; models: (PiModelEntry & { id: string })[] }[] };
    const { defaultProvider, defaultModel } = piDefault(settingsFile);
    return providers.map(({ provider, subscription, models }) => ({
      ...(provider === defaultProvider && models.some(({ id }) => id === defaultModel) && { usual: defaultModel as string }),
      provider, name: PROVIDER_NAMES[provider], cost: costOf(provider, subscription),
      // A dated name is the same model as the one without a date.
      models: models.filter(({ id }) => !/-(\d{8}|\d{4}-\d\d-\d\d)$/.test(id)).map(({ id, name }) => ({ id, name })),
    }));
  } finally { clearTimeout(timer); }
}

export function costOf(provider: PiProvider, subscription: boolean): string {
  const name = PROVIDER_NAMES[provider];
  // Pi's own warning for this sign-in: use outside Anthropic's apps is not covered by the plan.
  if (provider === "anthropic" && subscription) return "What Pi reads is sent to Anthropic. With your Claude sign-in this is billed per token as extra usage, not covered by your plan.";
  if (provider === "openai" && subscription) return "What Pi reads is sent to OpenAI and counts toward your ChatGPT plan.";
  return `What Pi reads is sent to ${name} and billed to the account Pi uses there.`;
}

export interface PiTurn extends ModelTurn { readonly messages: readonly Record<string, unknown>[]; readonly reasoning?: string }

const string = (value: unknown, at: string): string => { need(typeof value === "string", `${at} is not text`); return value; };
const OMITTED = { type: "text", text: "[An image was left out: images are not supported here.]" };

/** Text parts only. Unknown fields are dropped, because the host rebuilds every message. */
function texts(value: unknown, at: string): { type: string; text: string }[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  need(Array.isArray(value), `${at} is not a list`);
  return value.map((part: unknown, index) => {
    need(object(part), `${at}[${index}] is not an object`);
    if (part.type === "image") return OMITTED;
    need(part.type === "text", `${at}[${index}] is not text`);
    return { type: "text", text: string(part.text, `${at}[${index}].text`) };
  });
}

/**
 * For OpenAI, Pi's library parses this text and puts it into the request as it is. Written by the sandbox, it could be
 * any other item, for example an image whose address OpenAI then fetches: a way out for data. So rebuild it.
 */
function openAiReasoning(signature: string, at: string): string {
  const refuse = (condition: unknown) => need(condition, `${at} is not a reasoning record`);
  let item: unknown;
  try { item = JSON.parse(signature); } catch { /* refused below */ }
  if (!object(item) || item.type !== "reasoning" || typeof item.id !== "string") return refuse(false) as never;
  const { id, summary = [], encrypted_content } = item;
  refuse(encrypted_content == null || typeof encrypted_content === "string");
  if (!Array.isArray(summary)) return refuse(false) as never;
  return JSON.stringify({ type: "reasoning", id, summary: summary.map((part: unknown) => {
    if (!object(part) || part.type !== "summary_text" || typeof part.text !== "string") return refuse(false) as never;
    return { type: "summary_text", text: part.text };
  }), ...(encrypted_content !== undefined && { encrypted_content }) });
}

function assistantPart(part: unknown, at: string, tools: ReadonlySet<string>, provider: PiProvider): Record<string, unknown> {
  need(object(part), `${at} is not an object`);
  if (part.type === "text") return { type: "text", text: string(part.text, `${at}.text`) };
  if (part.type === "thinking") {
    const signature = part.thinkingSignature === undefined ? undefined : string(part.thinkingSignature, `${at}.thinkingSignature`);
    return { type: "thinking", thinking: string(part.thinking, `${at}.thinking`),
      ...(signature !== undefined && { thinkingSignature: provider === "openai" && signature ? openAiReasoning(signature, `${at}.thinkingSignature`) : signature }),
      ...(part.redacted === true && { redacted: true }) };
  }
  need(part.type === "toolCall", `${at} has an unsupported type`);
  const name = string(part.name, `${at}.name`);
  need(tools.has(name), `${at}.name is not a declared tool`);
  need(object(part.arguments), `${at}.arguments is not an object`);
  return { type: "toolCall", id: string(part.id, `${at}.id`), name, arguments: part.arguments };
}

/** Pi's `pi-messages` request, rebuilt from known fields. The sandbox chooses no address, header, model or option but the thinking level. */
export function piTurn(raw: Record<string, unknown>, model: string, provider: PiProvider): PiTurn {
  need(raw.model === model, "request.model is not the approved model");
  need(object(raw.context) && Array.isArray(raw.context.messages) && raw.context.messages.length, "request.context.messages is not a non-empty list");
  const options = object(raw.options) ? raw.options : {};
  need(options.reasoning === undefined || LEVELS.includes(options.reasoning as string), "request.options.reasoning is not supported");
  const tools = new Set<string>();
  const messages = raw.context.messages.map((message: unknown, index): Record<string, unknown> => {
    const at = `messages[${index}]`;
    need(object(message), `${at} is not an object`);
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : 0;
    switch (message.role) {
      case "system": {
        const sections = message.sections === undefined ? undefined : object(message.sections) ? message.sections : need(false, `${at}.sections is not an object`) as never;
        need(!sections || Object.values(sections).every(section => section === null || typeof section === "string"), `${at}.sections has a value that is not text`);
        const added = message.toolsAdded ?? [], removed = message.toolsRemoved ?? [];
        need(Array.isArray(added) && Array.isArray(removed), `${at} has invalid tools`);
        for (const tool of removed) if (object(tool) && typeof tool.name === "string") tools.delete(tool.name);
        const declared = added.map((tool: unknown, place) => {
          need(object(tool) && typeof tool.name === "string" && LOCAL_TOOLS.has(tool.name), `${at}.toolsAdded[${place}].name is not one of ${[...LOCAL_TOOLS].join(", ")}`);
          need(object(tool.parameters) && tool.parameters.type === "object", `${at}.toolsAdded[${place}].parameters is not an object schema`);
          tools.add(tool.name);
          return { name: tool.name, description: string(tool.description, `${at}.toolsAdded[${place}].description`), parameters: tool.parameters };
        });
        return { role: "system", content: texts(message.content, `${at}.content`), ...(sections && { sections }), ...(declared.length && { toolsAdded: declared }),
          ...(removed.length && { toolsRemoved: removed.map((tool: unknown) => ({ name: string(object(tool) ? tool.name : undefined, `${at}.toolsRemoved`) })) }), timestamp };
      }
      case "user": return { role: "user", content: texts(message.content, `${at}.content`), timestamp };
      case "assistant":
        need(Array.isArray(message.content), `${at}.content is not a list`);
        need(["stop", "length", "toolUse", "error", "aborted"].includes(message.stopReason as string), `${at}.stopReason is not supported`);
        return { role: "assistant", content: message.content.map((part: unknown, place) => assistantPart(part, `${at}.content[${place}]`, tools, provider)), stopReason: message.stopReason, timestamp };
      case "toolResult":
        return { role: "toolResult", toolCallId: string(message.toolCallId, `${at}.toolCallId`), toolName: string(message.toolName, `${at}.toolName`),
          content: texts(message.content, `${at}.content`), isError: message.isError === true, timestamp };
      default: return need(false, `${at}.role is not supported`) as never;
    }
  });
  return { messages, tools, fromOwner: messages.at(-1)?.role === "user", ...(options.reasoning !== undefined && { reasoning: options.reasoning as string }) };
}

/** What Pi may say about a provider's failure: what to do, never the provider's own text. */
function advice(provider: PiProvider, error: string): string {
  const name = PROVIDER_NAMES[provider];
  if (/not supported when using|model_not_found|not_in_accessible_catalog/i.test(error)) return "This model is not available to Pi's login on this machine. Start Pi in this copy again with another model.";
  if (/\b401\b|authentication|invalid.*(token|key)|No API key|expired/i.test(error)) return `${name} did not accept Pi's login on this machine. Run pi there, use /login, then start Pi again.`;
  if (/credit|billing|extra usage|quota|\b402\b/i.test(error)) return `${name} refused because of billing or usage limits. Check the account's usage settings.`;
  // Pi compacts the conversation when it reads this.
  if (/prompt is too long|context.*(length|window|overflow)|\b413\b/i.test(error)) return "prompt is too long";
  if (/\b429\b|rate.?limit/i.test(error)) return `${name} rate limit reached. Try again later.`;
  if (/overloaded|\b5\d\d\b/i.test(error)) return `${name} is overloaded or unavailable. Try again.`;
  return `The request to ${name} failed. The Wolfpack server log on the host has the reason.`;
}

class ProviderFailure extends Error {}
class HelperGone extends Error {}

/** One approved session's access to one model, through the owner's own Pi. */
export async function openPiModelTrial({ projectDir, provider, model, signal, packageDir = installedPi }: {
  projectDir: string; provider: string; model: string; signal: AbortSignal; packageDir?: () => string;
}) {
  const known = PI_PROVIDERS.find(name => name === provider);
  if (!known) throw new IsolatedCopyError("This provider is not available for isolated copies.");
  const piPackageDir = packageDir();
  const helper = start(piPackageDir, "serve", known, model, crypto.randomUUID());
  const turns = new Map<number, { event: (event: Record<string, unknown>) => void; end: (error?: Error) => void }>();
  const ready = Promise.withResolvers<PiModelEntry & { id: string }>();
  ready.promise.catch(() => undefined);
  let gone = false, broken = false;
  let closeTrial: (() => void) | undefined;
  const lines = createInterface({ input: Readable.fromWeb(helper.stdout as never) });
  lines.on("line", line => {
    // Lines that were on their way when it was given up do not count: whether they arrive is chance.
    if (broken) return;
    const giveUp = () => { broken = true; helper.kill("SIGKILL"); };
    if (line.length > MAX_LINE) return giveUp();
    let message: { ready?: PiModelEntry & { id: string }; turn?: number; event?: Record<string, unknown>; end?: true };
    // Killed in the middle of a line, or something printed there: this helper is of no use any more. Its exit ends the turn.
    try { message = JSON.parse(line); } catch { return giveUp(); }
    if (message.ready) return ready.resolve(message.ready);
    const turn = turns.get(message.turn!);
    if (message.event) turn?.event(message.event);
    if (message.end) turn?.end();
  });
  void Promise.all([helper.exited, stderrOf(helper)]).then(([code, reason]) => {
    gone = true;
    if (code !== 0 && code !== null) log.warn("the Pi model helper stopped", { provider, code, reason });
    ready.reject(new HelperGone());
    for (const turn of [...turns.values()]) turn.end(new HelperGone());
    // Also when idle, so Settings does not show access that is gone. Graceful: the last answer is still being written.
    closeTrial?.();
  });
  /** A helper that has just died cannot be written to; its exit ends the turn. */
  const tell = (message: object) => {
    const ignore = () => undefined;
    try {
      Promise.resolve(helper.stdin.write(`${JSON.stringify(message)}\n`)).catch(ignore);
      Promise.resolve(helper.stdin.flush()).catch(ignore);
    } catch { /* same */ }
  };
  const dispose = () => {
    try { void helper.stdin.end(); } catch { /* already gone */ }
    setTimeout(() => helper.kill("SIGKILL"), EXIT_TIMEOUT_MS).unref();
  };
  const timer = setTimeout(() => helper.kill("SIGKILL"), START_TIMEOUT_MS);
  const abort = () => helper.kill("SIGKILL");
  signal.addEventListener("abort", abort, { once: true });
  let entry: PiModelEntry;
  try {
    const { id: _, ...found } = await ready.promise;
    entry = found;
    signal.throwIfAborted();
  } catch (error) {
    dispose();
    log.warn("could not start the Pi model helper", { provider, error: errMsg(error) });
    throw new IsolatedCopyError("Pi could not open this model on the host. Check that Pi is signed in there, then try again.");
  } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }

  let last = 0;
  const dialect: ModelDialect<PiTurn> = {
    path: "/v1/messages",
    history: raw => object(raw.context) ? raw.context.messages : undefined,
    parse: raw => piTurn(raw, model, known),
    run: ({ messages, reasoning }, turnSignal, emit) => new Promise<void>((resolve, reject) => {
      if (gone) return reject(new HelperGone());
      const turn = ++last;
      const cancel = () => { tell({ cancel: turn }); finish(new Error("cancelled")); };
      const finish = (error?: Error) => {
        turns.delete(turn);
        turnSignal.removeEventListener("abort", cancel);
        if (error) reject(error); else resolve();
      };
      turns.set(turn, {
        event(event) {
          if (event.type === "error") return finish(new ProviderFailure(String(event.errorMessage ?? "unknown")));
          try { emit(event); } catch (error) { cancel(); finish(error as Error); }
        },
        end: error => { if (turns.has(turn)) finish(error); },
      });
      turnSignal.addEventListener("abort", cancel, { once: true });
      tell({ turn, messages, ...(reasoning && { reasoning }) });
    }),
    calledTool: event => event.type === "toolcall_start" ? event.toolName : event.type === "toolcall_end" ? (object(event.toolCall) ? event.toolCall.name : null) : undefined,
    completed: event => event.type === "done",
    failure(error) {
      if (error instanceof ProviderFailure) return { log: error.message.replace(/\s+/g, " ").slice(0, 300), message: advice(known, error.message) };
      if (error instanceof HelperGone) return { log: "the helper is gone", message: "Model access for this session has ended. Start Pi again; this conversation does not carry over.", ended: true };
      return { log: errMsg(error), message: "The model request failed." };
    },
    failed: message => ({ type: "error", reason: "error", usage: NO_USAGE, errorMessage: message }),
    dispose,
  };
  let dev: bigint, ino: bigint, pkg: BigIntStats;
  try {
    ({ dev, ino } = statSync(projectDir, { bigint: true }));
    pkg = statSync(realpathSync(piPackageDir), { bigint: true });
  } catch (error) {
    dispose();
    throw error;
  }
  const trial = openModelTrial({ projectDir, model, profile: `Pi · ${PROVIDER_NAMES[known]}`, limits: { entry }, signal, api: "pi-messages" }, dialect);
  closeTrial = () => trial.close(true);
  if (gone) closeTrial();
  return { trial, binding: { ...trial.claim(), piPackageDir, projectIdentity: `${dev}:${ino}`, packageIdentity: `${pkg.dev}:${pkg.ino}` } };
}
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
