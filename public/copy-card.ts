/** The isolated copy in the terminal app's new session page. The app is at its size budget, so this is not part of it. */

import { browserAuthFetch } from "./browser-auth";

/** What the owner picked there, as the copies page gets it and gives it back. */
const KEYS = ["machine", "project", "projectDir", "name"] as const;
const BACK = "#new-session?";
const PEER_WAIT_MS = 10_000;

const list = document.getElementById("agent-list");
const nameInput = document.querySelector<HTMLInputElement>("#session-name-input");

/** The opt-in in Settings, on a machine that can run copies. */
let offered = false;

function drawCard(): void {
  const { project, isNewProject } = list!.dataset;
  const drawn = list!.querySelector("[data-copy-card]");
  // Turned off, loading or failed; a project that does not exist yet has nothing to copy.
  if (!offered || !project || isNewProject === "true" || !list!.querySelector("[data-command]")) return drawn?.remove();
  if (drawn) return;
  const card = document.createElement("a");
  card.className = "card";
  card.dataset.copyCard = "";
  const target = () => {
    const picked: Partial<Record<string, string>> = { ...list!.dataset, name: nameInput?.value.trim() };
    card.href = `/copies.html?${new URLSearchParams(KEYS.flatMap(key => picked[key] ? [[key, picked[key]]] : []))}`;
  };
  target();
  // The name can change until the last moment.
  card.addEventListener("click", target);
  card.innerHTML = `<div class="dot green"></div><div class="card-info"><div class="card-name">Isolated copy</div>
    <div class="card-meta">Pi or a shell in a private copy. Your project changes only when you apply.</div></div>`;
  const pi = list!.querySelector("[data-command=pi]");
  if (pi) pi.after(card); else list!.append(card);
}

const toggle = document.querySelector<HTMLInputElement>("#setting-isolated-copies");
const toggleStatus = document.querySelector<HTMLElement>("#isolated-copies-status");
let saving = false;

/** What this machine last said; shows it in Settings and on the new session page. */
export function offerCopies({ supported = false, enabled = false }: { supported?: boolean; enabled?: boolean }): void {
  // An answer from before a click must not undo it on screen.
  if (saving) return;
  offered = enabled;
  if (list) drawCard();
  if (!toggle) return;
  toggle.disabled = !supported;
  toggle.checked = enabled;
  if (!supported) toggleStatus!.textContent = "Needs a Linux machine.";
}

if (list) new MutationObserver(drawCard).observe(list, { childList: true });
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
