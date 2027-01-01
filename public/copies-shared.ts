import { LOCAL_MACHINE_IDENTITY } from "../src/tailnet-peer-registry";
import { authenticatedFetchWithTimeout } from "./browser-auth";
import { fetchWithTimeout } from "./fetch-timeout";

/** What Pi wants from outside the copy. Its words, so text only. */
export interface Ask { id: string; kind: "package" | "skill" | "page"; name: string; version?: string; dev?: true; folder?: string; reason: string; state: string }
export interface Copy { id: string; ask?: Ask; project: string; from?: string; createdAt: number; skills?: string[]; session?: { name: string; id: string; working: boolean }; shells?: { name: string; id: string }[] }

export const MINUTES = 60_000;
/** Copying, and installing packages, can take minutes for a large project. */
export const LONG_MS = 12 * MINUTES;
/** Machine name to address; "" is this machine. */
export const machines = new Map<string, string>([["", ""]]);

/** Shows characters that are invisible or reorder text, so a name or diff cannot look like something else. */
export const visible = (text: string) => text.replace(/[\p{Cc}\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}/gu, character => character === "\t" ? character : `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Every name and diff here comes from project files or an agent: build text nodes only, never HTML. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, properties: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

/** No answer at all, as opposed to a refusal. */
export class Unreachable extends Error {}

export async function call<T>(path: string, body?: object, on = "", timeoutMs = MINUTES): Promise<T> {
  const base = machines.get(on);
  if (base === undefined) throw new Unreachable(`${on} is not reachable from this page.`);
  const response = await authenticatedFetchWithTimeout(`${base}/api${path}`, body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}, { timedFetch: (input, init, _timeout, fetcher) => fetchWithTimeout(input, init, timeoutMs, fetcher) })
    .catch((error: unknown) => { throw new Unreachable(message(error)); });
  const reply = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new Error(reply.error ?? (response.status === 404 ? `Wolfpack on ${on || "this machine"} does not support isolated copies yet.` : `Request failed (HTTP ${response.status}).`));
  return reply as T;
}

/** The main page opens this session's terminal, like a tapped notification. */
export const sessionPath = (session: string, sessionId: string) => `/?${new URLSearchParams({ session, sessionId, machine: LOCAL_MACHINE_IDENTITY })}`;

/** Finds the other machines. Returns this machine's own name, if it has one. */
export async function findMachines(): Promise<string | undefined> {
  const [own, found] = await Promise.all([
    call<{ machine: { origin: string } }>("/machine").catch(() => undefined),
    call<{ peers: { hostname: string; url: string }[] }>("/discover").catch(() => ({ peers: [] })),
  ]);
  const name = own && new URL(own.machine.origin).hostname.split(".")[0];
  if (!name) return undefined;
  for (const { url } of found.peers) machines.set(new URL(url).hostname.split(".")[0]!, new URL(url).origin);
  machines.delete(name);
  return name;
}

/** Asks first. */
export async function discardCopy(copy: Copy): Promise<boolean> {
  const running = [...(copy.session ? ["Pi"] : []), ...(copy.shells ? ["the shell"] : [])].join(" and ");
  if (!confirm(`Delete this copy of ${copy.project}?${running ? ` This stops ${running}.` : ""} Changes you have not applied, and your saved original files, are deleted.`)) return false;
  await call("/copies/discard", { id: copy.id, only: "stop" });
  // Then where the project is: it refuses while an unfinished Apply still needs its record.
  try { await call("/copies/forget", { id: copy.id }, copy.from ?? ""); } catch (error) {
    const known = /no longer exists/.test(message(error));
    if (!known && !(copy.from && error instanceof Unreachable && confirm(`${copy.from} cannot be reached. Delete only the copy here?`))) throw error;
  }
  await call("/copies/discard", { id: copy.id });
  return true;
}
