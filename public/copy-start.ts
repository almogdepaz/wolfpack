/** Starting a session in an isolated copy: the same steps from the new session page and from the copies page. */
import { chatgptRequest } from "./chatgpt-request";
import { call, LONG_MS, sessionPath, type Copy } from "./copies-shared";

/** The choice that starts no agent. */
export const SHELL = "shell";
export const CHATGPT = "chatgpt";
/** "provider/model"; a model's own name can contain slashes. */
export const providerOf = (choice: string) => choice.slice(0, choice.indexOf("/"));
export const modelOf = (choice: string) => choice.slice(choice.indexOf("/") + 1);

export interface Account { choice: string; profile?: string | undefined }
export interface LeftOut { path: string; reason: "secret" | "unsupported" | "large" }
export interface Preview { commit: string; included: string[]; leftOut: LeftOut[]; fingerprint: string }

/** Kept in this browser, so the next start needs one tap. It chooses; every start is still its own approval on the host. */
interface Memory {
  /** The host offered copies last time; until it answers again, a new session is isolated and not the opposite. */
  offered?: boolean;
  pi?: Account;
  skills?: readonly string[];
  /** Per project, the files the owner has been told are left out. */
  leftOut?: Record<string, readonly string[]>;
}
const KEY = "wolfpack-isolated-start";
export function remembered(): Memory {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return stored && typeof stored === "object" ? stored : {};
  } catch { return {}; }
}
export function remember(change: Memory): void {
  try { localStorage.setItem(KEY, JSON.stringify({ ...remembered(), ...change })); } catch { /* full or blocked: ask again next time */ }
}

/** A browsed folder is a full path; any other project is a name. */
export const target = (value: string) => value.startsWith("/") ? { projectDir: value } : { project: value };
const placeKey = (project: string, machine: string) => `${machine}|${project}`;
export const isNews = ({ leftOut }: Preview, project: string, machine: string) => {
  const known = remembered().leftOut?.[placeKey(project, machine)] ?? [];
  return leftOut.some(({ path }) => !known.includes(path));
};
export const rememberLeftOut = ({ leftOut }: Preview, project: string, machine: string) =>
  remember({ leftOut: { ...remembered().leftOut, [placeKey(project, machine)]: leftOut.map(({ path }) => path) } });

/** `here` names this machine for a project that is on another one (`machine`). */
export const createCopy = (project: string, fingerprint: string, machine = "", here?: string) =>
  call<{ id: string; dependencies: string }>("/copies/create", { ...target(project), fingerprint, ...(machine && here && { machine: here }) }, machine, LONG_MS);
export const failedPackages = "The packages could not be installed; starting without them…";

/** Starts Pi or a shell in an existing copy. Returns the address of its terminal. */
export async function startIn(copy: Pick<Copy, "id" | "project">, account: Account, sessionName?: string, skills?: readonly string[]): Promise<string> {
  const { id } = copy;
  const name = sessionName ? { name: sessionName } : {};
  type Created = { session: string; sessionId: string };
  const open = ({ session, sessionId }: Created) => sessionPath(session, sessionId);
  if (account.choice === SHELL) return open(await call<Created>("/copies/shell", { id, ...name }));
  if (skills) await call("/copies/skills", { id, names: skills.join(",") });
  const provider = providerOf(account.choice), model = modelOf(account.choice);
  if (provider !== CHATGPT) return open(await call<Created>("/copies/pi", { id, provider, model, ...name }));
  const approval = await chatgptRequest({ action: "launch", copy: id, confirm: true, model, profile: account.profile });
  const { projectDir } = await call<{ projectDir: string }>("/copies/folder", { id });
  const label = copy.project.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
  return open(await call<Created>("/create", {
    projectDir, cmd: "pi", restricted: true, chatgptApproval: approval.id, sessionName: sessionName || `${label}-copy-${id.slice(0, 4)}`,
  }));
}
