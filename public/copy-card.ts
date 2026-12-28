/** The isolated copy in the terminal app's new session page. The app is at its size budget, so this is not part of it. */

/** What the owner picked there, as the copies page gets it and gives it back. */
const KEYS = ["machine", "project", "projectDir", "name"] as const;
const BACK = "#new-session?";
const PEER_WAIT_MS = 10_000;

const list = document.getElementById("agent-list");
const nameInput = document.querySelector<HTMLInputElement>("#session-name-input");

function drawCard(): void {
  const { project, isNewProject } = list!.dataset;
  // Loading, failed, drawn, or Pi is turned off; a project that does not exist yet has nothing to copy.
  if (!project || isNewProject === "true" || !list!.querySelector("[data-command=pi]") || list!.querySelector("[data-copy-card]")) return;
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
  card.innerHTML = `<div class="dot green"></div><div class="card-info"><div class="card-name">Pi · Isolated copy</div>
    <div class="card-meta">Works in a private copy. Your project changes only when you apply.</div></div>`;
  list!.querySelector("[data-command=pi]")!.after(card);
}

/** Called once this machine is known to run copies. */
export const offerCopies = (() => {
  let offered = false;
  return () => {
    if (offered || !list) return;
    offered = true;
    new MutationObserver(drawCard).observe(list, { childList: true });
    drawCard();
  };
})();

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
