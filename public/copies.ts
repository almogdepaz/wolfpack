import { chatgptRequest } from "./chatgpt-request";
import { showReview } from "./copies-review";
import { listSkills, skillPicker } from "./copy-skills";
import { call, discardCopy, el, findMachines, LONG_MS, machines, message, sessionPath, visible, type Copy } from "./copies-shared";

interface Preview { commit: string; included: string[]; leftOut: { path: string; reason: "secret" | "unsupported" | "large" }[]; fingerprint: string }

const REASONS = { secret: "looks like a secret", unsupported: "link or special file", large: "larger than 16 MB" };

const field = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const machine = field<HTMLSelectElement>("machine");
const project = field<HTMLSelectElement>("project");
const model = field<HTMLSelectElement>("model");
const start = field<HTMLButtonElement>("start");
/** The "Start with" choice that starts no agent. */
const SHELL = "shell";
const cost = field("cost");
const CHATGPT = "chatgpt";
/** What each provider does with the project's data and who pays, in the host's words. */
const costs = new Map([[CHATGPT, "What Pi reads is sent to ChatGPT and counts toward your plan."]]);
/** Choices are "provider/model"; a model's own name can contain slashes. */
const providerOf = (choice: string) => choice.slice(0, choice.indexOf("/"));
const modelOf = (choice: string) => choice.slice(choice.indexOf("/") + 1);
const nameInput = field<HTMLInputElement>("name");
const status = field("new-status");
let preview: Preview | undefined;
let profile: string | undefined;
/** A copy is being made; nothing may start another one meanwhile. */
let busy = false;
/** "Start Pi" buttons of existing copies. */
let launchers: HTMLButtonElement[] = [];


const options = (select: HTMLSelectElement, values: readonly (readonly [string, string])[]) =>
  select.replaceChildren(...values.map(([value, label]) => el("option", { value, textContent: label })));
const ready = () => {
  start.disabled = busy || !preview || !model.value;
  for (const launcher of launchers) launcher.disabled = busy || !model.value || model.value === SHELL;
  start.textContent = model.value === SHELL ? "Open a shell in a copy" : "Start Pi in a copy";
  cost.textContent = model.value === SHELL ? "The shell has no network and cannot see your home folder." : costs.get(providerOf(model.value)) ?? "";
};

/** Counts choices of machine or project; an answer for an earlier choice is ignored. */
let choice = 0;
/** What the owner picked on the new session page; only the first lists use it. */
const params = new URLSearchParams(location.search);
let picked = { project: params.get("projectDir") || params.get("project") || "" };
/** A browsed folder is a full path; any other project is a name. */
const target = (value: string) => value.startsWith("/") ? { projectDir: value } : { project: value };
/** Never picks something else silently: the owner chooses again. */
function chooseAgain(select: HTMLSelectElement, text: string): void {
  select.prepend(el("option", { value: "", textContent: "Choose…", disabled: true, selected: true }));
  field("sent").replaceChildren(el("p", { className: "warn", textContent: text }));
}
async function loadProjects(): Promise<void> {
  const current = ++choice;
  const sent = field("sent");
  preview = undefined;
  options(project, []);
  sent.replaceChildren(el("p", { className: "soft", textContent: "Loading projects…" }));
  ready();
  try {
    const { projects } = await call<{ projects: string[] }>("/projects", undefined, machine.value);
    if (current !== choice) return;
    const wanted = picked.project;
    picked = { project: "" };
    options(project, [...(wanted.startsWith("/") ? [wanted] : []), ...projects].map(name => [name, name]));
    if (wanted) project.value = wanted;
    if (wanted && project.value !== wanted) chooseAgain(project, `${visible(wanted)} is not in the list. Choose a project.`);
    else if (project.value) await loadPreview();
    else sent.replaceChildren(el("p", { className: "soft", textContent: "No projects on this machine." }));
  } catch (error) { if (current === choice) sent.replaceChildren(el("p", { className: "warn", textContent: message(error) })); }
}

async function loadPreview(): Promise<void> {
  // Without a project, a list is still loading and will ask for the preview itself.
  if (!project.value) return;
  const current = ++choice;
  const sent = field("sent");
  preview = undefined;
  ready();
  sent.replaceChildren(el("p", { className: "soft", textContent: "Checking for uncommitted files…" }));
  try {
    const result = await call<Preview>("/copies/preview", target(project.value), machine.value);
    if (current !== choice) return;
    preview = result;
    const { included, leftOut } = result;
    sent.replaceChildren(
      el("details", { open: included.length > 0 && included.length <= 10 },
        el("summary", { textContent: included.length ? `${included.length} uncommitted ${included.length === 1 ? "file" : "files"} will be included` : "No uncommitted files will be included. The copy starts from the last commit." }),
        el("ul", { className: "files" }, ...included.map(path => el("li", { textContent: visible(path) })))),
      ...(leftOut.length ? [el("p", { className: "warn", textContent: "Left out:" }),
        el("ul", { className: "files" }, ...leftOut.map(({ path, reason }) => el("li", { textContent: `${visible(path)} (${REASONS[reason]})` })))] : []));
  } catch (error) {
    if (current === choice) sent.replaceChildren(el("p", { className: "warn", textContent: message(error) }));
  }
  ready();
}

/** One launch at a time, from either kind of Start button. */
async function exclusively(action: () => Promise<void>): Promise<void> {
  busy = true;
  ready();
  try { await action(); } finally { busy = false; ready(); }
}

/** Skills for the next new copy; undefined until the owner changes the usual ones. */
let skills: string[] | undefined;
const saveSkills = (id: string, names: readonly string[]) => call("/copies/skills", { id, names: names.join(",") });

/** Opens a new sandboxed shell in an existing copy. */
async function openShell(id: string, name?: string): Promise<void> {
  const shell = await call<{ session: string; sessionId: string }>("/copies/shell", { id, ...(name && { name }) });
  location.assign(sessionPath(shell.session, shell.sessionId));
}

/** Starts restricted Pi in an existing copy and opens its terminal. */
async function openPi(copy: Pick<Copy, "id" | "project">, account: { choice: string; profile: string | undefined }, sessionName?: string): Promise<void> {
  const provider = providerOf(account.choice), name = modelOf(account.choice);
  if (provider !== CHATGPT) {
    const pi = await call<{ session: string; sessionId: string }>("/copies/pi", { id: copy.id, provider, model: name, ...(sessionName && { name: sessionName }) });
    return location.assign(sessionPath(pi.session, pi.sessionId));
  }
  const { id } = await chatgptRequest({ action: "launch", copy: copy.id, confirm: true, model: name, profile: account.profile });
  const { projectDir } = await call<{ projectDir: string }>("/copies/folder", { id: copy.id });
  const label = copy.project.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
  const created = await call<{ session: string; sessionId: string }>("/create", {
    projectDir, cmd: "pi", restricted: true, chatgptApproval: id, sessionName: sessionName || `${label}-copy-${copy.id.slice(0, 4)}`,
  });
  location.assign(sessionPath(created.session, created.sessionId));
}

field("new").addEventListener("submit", event => {
  event.preventDefault();
  const shown = preview;
  if (!shown || start.disabled) return;
  // What the owner saw when pressing Start; the form can change while the copy is made.
  const [name, source, account, chosen, sessionName] = [project.value, machine.value, { choice: model.value, profile }, skills, nameInput.value.trim()];
  status.className = "soft";
  status.textContent = "Copying the project and installing its packages…";
  void exclusively(async () => {
    const here = field("host").dataset.name;
    let made: { id: string; dependencies: string } | undefined;
    try {
      made = await call("/copies/create", { ...target(name), fingerprint: shown.fingerprint, ...(source && here && { machine: here }) }, source, LONG_MS);
      status.textContent = made!.dependencies === "failed" ? "The packages could not be installed; starting without them…" : "Starting…";
      if (account.choice === SHELL) return await openShell(made!.id, sessionName);
      if (chosen) await saveSkills(made!.id, chosen);
      await openPi({ id: made!.id, project: name.split("/").at(-1)! }, account, sessionName);
    } catch (error) {
      status.className = "warn";
      status.textContent = made ? `The copy is ready below, but the session did not start: ${message(error)}` : message(error);
      await Promise.all([loadPreview(), loadCopies()]);
    }
  });
});

function copyCard(copy: Copy): HTMLElement {
  const note = el("p", { role: "status" });
  const button = (label: string, action: () => Promise<void>) => {
    const node = el("button", { type: "button", textContent: label });
    node.addEventListener("click", () => {
      node.disabled = true;
      note.className = "soft";
      note.textContent = "Working…";
      action().then(() => { note.textContent = ""; }, error => { note.className = "warn"; note.textContent = message(error); }).finally(() => { node.disabled = false; ready(); });
    });
    return node;
  };
  const launcher = button("Start Pi", () => exclusively(() => openPi(copy, { choice: model.value, profile })));
  // Off in Settings: what exists can be reviewed, applied and discarded, but nothing new starts.
  const offers = !field("new").hidden;
  if (!copy.session) launchers.push(launcher);
  const picker = el("div");
  void listSkills().then(all => picker.replaceChildren(skillPicker(all, copy.skills, names => {
    saveSkills(copy.id, names).then(() => { note.className = "soft"; note.textContent = copy.session ? "Saved. Stop Pi and start it again to use this choice." : "Saved for the next start of Pi."; },
      (error: unknown) => { note.className = "warn"; note.textContent = message(error); });
  })), () => undefined);
  const state = !copy.session ? "Pi is not running" : copy.session.working ? "Pi is working" : "Pi is waiting for you";
  return el("section", { className: "box" },
    el("h2", { textContent: copy.project }),
    el("p", { className: "soft", textContent: `From ${copy.from ?? "this machine"} · ${new Date(copy.createdAt).toLocaleString()} · ${state}` }),
    el("div", { className: "row" },
      el("a", { className: "button main", href: `/copies.html?review=${copy.id}`, textContent: "Review changes" }),
      copy.session ? el("a", { className: "button", href: sessionPath(copy.session.name, copy.session.id), textContent: "Open Pi" }) : offers ? launcher : "",
      ...(copy.shells ?? []).map(shell => el("a", { className: "button", href: sessionPath(shell.name, shell.id), textContent: copy.shells!.length > 1 ? `Open ${visible(shell.name)}` : "Open shell" })),
      ...(copy.shells || !offers ? [] : [button("New shell", () => openShell(copy.id))]),
      button("Discard", async () => { if (await discardCopy(copy)) await loadCopies(); })),
    note, picker);
}

async function loadCopies(): Promise<void> {
  try {
    const { copies, enabled } = await call<{ copies: Copy[]; enabled: boolean }>("/copies");
    field("new").hidden = !enabled;
    field("off").hidden = enabled;
    launchers = [];
    field("copies").replaceChildren(...copies.map(copyCard));
    ready();
  } catch (error) { field("copies").replaceChildren(el("p", { className: "warn", textContent: message(error) })); }
}

model.addEventListener("change", ready);

interface PiModels { providers: { provider: string; name: string; cost: string; models: { id: string; name: string }[] }[] }
async function loadModels(): Promise<void> {
  const problems: Node[] = [];
  const [chatgpt, pi] = await Promise.all([
    chatgptRequest({ action: "models" }).then(reply => { profile = reply.profile; return reply.models ?? []; }, (error: unknown) => {
      problems.push(el("p", { className: "soft" }, `ChatGPT: ${message(error)} `, el("a", { href: "/#settings-chatgpt", textContent: "Open ChatGPT settings" })));
      return [];
    }),
    call<PiModels>("/copies/models").then(reply => reply.providers ?? [], (error: unknown) => {
      problems.push(el("p", { className: "soft", textContent: `Models of Pi on this machine: ${message(error)}` }));
      return [];
    }),
  ]);
  for (const { provider, cost: words } of pi) costs.set(provider, words);
  const group = (label: string, provider: string, entries: readonly { id: string; name: string }[]) => entries.length
    ? [el("optgroup", { label }, ...entries.map(({ id, name }) => el("option", { value: `${provider}/${id}`, textContent: `Pi · ${name}` })))] : [];
  model.replaceChildren(
    ...group("ChatGPT plan", CHATGPT, chatgpt.map(id => ({ id, name: id }))),
    ...pi.flatMap(({ provider, name, models }) => group(name, provider, models)),
    el("option", { value: SHELL, textContent: "Shell, no agent" }));
  model.after(...problems);
  ready();
}

async function loadMachines(): Promise<void> {
  const name = await findMachines();
  field("host").textContent = name ?? "this machine";
  if (name) field("host").dataset.name = name;
  options(machine, [...machines.keys()].map(key => [key, key || `${name ?? "This machine"} (this machine)`]));
}

/** Selects the machine by its address in the app; returns its name if this page cannot reach it. */
function pickMachine(address: string): string | undefined {
  if (!URL.canParse(address)) return undefined;
  const name = new URL(address).hostname.split(".")[0]!;
  if (name === field("host").dataset.name) return undefined;
  if (!machines.has(name)) { picked = { project: "" }; return name; }
  machine.value = name;
  return undefined;
}

const reviewed = params.get("review");
if (reviewed) void showReview(field("page"), reviewed);
else {
  field("list").hidden = false;
  machine.addEventListener("change", () => { void loadProjects(); });
  project.addEventListener("change", () => { void loadPreview(); });
  nameInput.value = params.get("name") ?? "";
  if (params.has("project")) Object.assign(field<HTMLAnchorElement>("back"), { textContent: "← New session", href: `/#new-session?${params}` });
  void loadMachines().then(() => {
    const away = pickMachine(params.get("machine") ?? "");
    if (away) chooseAgain(machine, `${visible(away)} is not reachable from this page. Choose a machine.`);
    return Promise.all([away ? undefined : loadProjects(), loadCopies(), loadModels()]);
  });
  void listSkills().then(all => field("skills").replaceChildren(skillPicker(all, undefined, names => { skills = names; })), () => undefined);
}
