/** Isolated sessions in the terminal app's new session page. The app is at its size budget, so this is not part of it. */

import { browserAuthFetch } from "./browser-auth";
import { call, message } from "./copies-shared";
import { createCopy, failedPackages, isNews, remember, remembered, SHELL, startIn, target, type Preview } from "./copy-start";

/** What the owner picked there, as the copies page gets it and gives it back. */
const KEYS = ["machine", "project", "projectDir", "name"] as const;
const BACK = "#new-session?";
const PEER_WAIT_MS = 10_000;
const PI = "pi";

const list = document.getElementById("agent-list");
const nameInput = document.querySelector<HTMLInputElement>("#session-name-input");
const option = document.getElementById("isolated-option");
const isolated = document.querySelector<HTMLInputElement>("#session-isolated");
const help = document.getElementById("isolated-help");
const more = document.querySelector<HTMLAnchorElement>("#isolated-more");
const status = document.getElementById("isolated-status");

/** The opt-in in Settings, on a machine that can run copies. */
let offered = remembered().offered === true;
/** A copy whose session did not start; trying again uses it. */
let made: { id: string; project: string; place: string } | undefined;
let busy = false;

const picked = () => ({ project: "", projectDir: "", machine: "", isNewProject: "", ...list!.dataset });
/** The full page, with what was picked here. */
function page(command?: string): string {
  const { project, projectDir, machine } = picked();
  if (made && made.place === (projectDir || project)) return `/copies.html?start=${made.id}`;
  const values: Record<string, string> = { machine, project, projectDir, name: nameInput!.value.trim() };
  return `/copies.html?${new URLSearchParams([...KEYS.flatMap(key => values[key] ? [[key, values[key]]] : []), ...(command === SHELL ? [["with", SHELL]] : [])])}`;
}

/** Shows what each choice does now. */
function mark(): void {
  for (const button of list!.querySelectorAll<HTMLButtonElement>("[data-command]")) {
    if (!isolated!.checked) { button.removeAttribute("aria-disabled"); continue; }
    button.disabled = false;
    button.setAttribute("aria-disabled", String(![PI, SHELL].includes(button.dataset.command!)));
  }
}

/** The app draws the list anew for each new session; each one starts isolated again. */
function draw(): void {
  if (!list || !option || !isolated) return;
  const { project, isNewProject } = picked();
  const drawn = !!list.querySelector("[data-command]");
  option.hidden = !offered || !project || !drawn;
  if (!drawn && !busy) status!.textContent = "";
  const possible = !option.hidden && isNewProject !== "true";
  if (isolated.disabled === possible || !drawn || !possible) isolated.checked = possible;
  isolated.disabled = !possible;
  more!.hidden = !possible;
  help!.textContent = isNewProject === "true" ? "A new project has nothing to copy yet, so this session is not isolated."
    : "Pi or a shell works in a private copy, away from the rest of this machine. Your project changes only when you apply.";
  more!.href = page();
  mark();
}

async function start(command: string): Promise<void> {
  const { project, projectDir, machine } = picked();
  const { pi, skills } = remembered();
  const account = command === SHELL ? { choice: SHELL } : pi;
  // Only then is there something to choose or to read first.
  if (machine || !account) return location.assign(page(command));
  const place = projectDir || project;
  const name = nameInput!.value.trim();
  const say = (text: string) => { status!.textContent = text; };
  busy = true;
  list!.setAttribute("aria-busy", "true");
  try {
    if (made?.place !== place) {
      say("Copying the project…");
      const preview = await call<Preview>("/copies/preview", target(place));
      if (isNews(preview, place, "")) return location.assign(page(command));
      const { id, dependencies } = await createCopy(place, preview.fingerprint);
      made = { id, project, place };
      say(dependencies === "failed" ? failedPackages : "Starting…");
    } else say("Starting…");
    const address = await startIn({ id: made.id, project }, account, name, skills);
    made = undefined;
    // The owner went on to something else meanwhile; the session is in the list.
    if (document.querySelector("#agent-view:not([inert])") && picked().project === project) location.assign(address);
    else say("");
  } catch (error) {
    say(`Could not start: ${message(error)}`);
    more!.href = page();
  } finally { busy = false; list!.removeAttribute("aria-busy"); }
}

if (list && option && isolated) {
  new MutationObserver(draw).observe(list, { childList: true });
  isolated.addEventListener("change", () => {
    status!.textContent = "";
    mark();
    // The app then disables again what its own choice rules out.
    if (!isolated.checked) document.getElementById("session-autonomous")?.dispatchEvent(new Event("change"));
  });
  more!.addEventListener("click", () => { more!.href = page(); });
  // Before the app's own handler, which would start the session without isolation.
  list.addEventListener("click", event => {
    const command = (event.target as Element).closest<HTMLElement>("[data-command]")?.dataset.command;
    if (!command || !isolated.checked) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (busy) return;
    if (command !== PI && command !== SHELL) { status!.textContent = `${command} cannot run isolated yet. Turn off Isolated to start it with access to this machine.`; return; }
    if (!nameInput!.value.trim() || nameInput!.checkValidity() && /^[a-zA-Z0-9_-]+$/.test(nameInput!.value.trim())) void start(command);
  }, true);
}

const toggle = document.querySelector<HTMLInputElement>("#setting-isolated-copies");
const toggleStatus = document.querySelector<HTMLElement>("#isolated-copies-status");
let saving = false;

/** What this machine last said; shows it in Settings and on the new session page. */
export function offerCopies({ supported = false, enabled = false }: { supported?: boolean; enabled?: boolean }): void {
  // An answer from before a click must not undo it on screen.
  if (saving) return;
  if (offered !== enabled) {
    offered = enabled;
    remember({ offered });
    draw();
  }
  if (!toggle) return;
  toggle.disabled = !supported;
  toggle.checked = enabled;
  if (!supported) toggleStatus!.textContent = "Needs a Linux machine.";
}

toggle?.addEventListener("change", async () => {
  const enabled = toggle.checked;
  saving = toggle.disabled = true;
  let failed = false;
  try {
    const response = await browserAuthFetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ isolatedCopies: enabled }) });
    failed = !response.ok;
  } catch { failed = true; }
  saving = false;
  toggleStatus!.textContent = failed ? "Could not save. Try again." : "";
  offerCopies({ supported: true, enabled: failed ? !enabled : enabled });
});

/** Opens the new session page again as it was left. */
export async function returnToPicker(): Promise<void> {
  if (!location.hash.startsWith(BACK)) return;
  const picked = new URLSearchParams(location.hash.slice(BACK.length));
  history.replaceState(history.state, "", location.pathname + location.search);
  const [machine, project, projectDir, name] = KEYS.map(key => picked.get(key) ?? "");
  if (!project) return;
  // Another machine can be asked only after the app has found it.
  for (const end = Date.now() + PEER_WAIT_MS; machine && !document.querySelector(`.machine-add-btn[data-machine="${CSS.escape(machine)}"]`);) {
    if (Date.now() > end) return;
    await new Promise(done => setTimeout(done, 100));
  }
  // The owner went on to something else meanwhile.
  if (document.body.dataset.session || document.querySelector("#agent-view:not([inert]), #projects-view:not([inert])")) return;
  document.dispatchEvent(new CustomEvent("restore-picker", { detail: {
    projectMachine: machine, selectedProject: project, selectedProjectDir: projectDir, isNewProject: false, newProjectParent: "",
  } }));
  // The app only fills an empty name.
  if (nameInput && name) nameInput.value = name;
}
