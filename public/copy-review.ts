/**
 * The way from Pi to the review of its isolated copy: a link in the app's header, desktop bar and sidebar,
 * and a bar above the terminal that shows such a session. A script of its own, so the terminal app does
 * not carry it; it reads from the page which session is open.
 */
import { offerCopies, returnToPicker } from "./copy-card";
import { browserAuthFetch } from "./browser-auth";
import type { Ask } from "./copies-shared";
import { askView } from "./copy-ask";

interface Copy { id: string; project: string; ask?: Ask; session?: { name: string; id: string; working: boolean }; shells?: { name: string; id: string }[] }
const INTERVAL_MS = 4_000;
const links = document.querySelectorAll<HTMLAnchorElement>("[data-copy-review]");
const bar = document.querySelector<HTMLElement>("#copy-bar");
/** Copies with Pi or a shell. */
let running: Copy[] = [];

const review = (copy: Copy) => `/copies.html?review=${copy.id}`;

/** Sessions in the terminal area: the open one, which the app names on <body>, or those in the grid. */
function openSessions(): Set<string | undefined> {
  const cells = [...document.querySelectorAll<HTMLElement>("#workspace-terminal-region .grid-cell")].filter(cell => cell.offsetParent);
  return new Set([document.body.dataset.session, ...cells.map(cell => cell.dataset.session)]);
}

function draw(): void {
  const [only] = running;
  const asking = running.find(copy => copy.ask);
  const waits = running.filter(copy => copy.ask || (copy.session && !copy.session.working)).length;
  // A shell has nothing to wait for, but its copy may have something to review.
  const waiting = waits > 0 || running.length === 1 && !only!.session;
  for (const link of links) {
    link.hidden = !only;
    link.href = asking ? review(asking) : only && running.length === 1 ? review(only) : "/copies.html";
    link.textContent = asking ? "Pi asks" : running.length > 1 ? waits ? `Copies (${waits} waiting)` : `Copies (${running.length})` : waiting ? "Review" : "Pi is working";
    link.classList.toggle("waiting", waiting);
  }
  if (!bar) return;
  const names = openSessions();
  const inside = (copy: Copy) => !!copy.session && names.has(copy.session.name);
  const open = running.find(inside) ?? running.find(copy => copy.shells?.some(shell => names.has(shell.name)));
  bar.hidden = !open;
  if (request) request.hidden = !open?.session;
  if (!open) return;
  const text = `Isolated copy of ${open.project}${!open.session ? "" : ` · ${open.ask ? "Pi waits for your answer" : open.session.working ? "Pi is working" : "Pi is waiting for you"}`}`;
  const [state, link] = [bar.querySelector("span")!, bar.querySelector("a")!];
  if (state.textContent !== text) state.textContent = text;
  link.href = review(open);
  link.classList.toggle("waiting", !open.session?.working && !open.ask);
  if (open.session) drawAsk({ ...open, session: open.session });
}

const request = document.querySelector<HTMLElement>("#copy-ask");
let shown = "";
/** Drawn once per request; its answer stays until the next one or until the session changes. */
function drawAsk({ id, ask, session }: Copy & { session: NonNullable<Copy["session"]> }): void {
  const key = ask ? `${ask.id} ${ask.state === "waiting"}` : "";
  if (!request || key === shown || (!ask && request.dataset.session === session.id && request.querySelector("[role=status]")?.textContent)) return;
  shown = key;
  request.dataset.session = session.id;
  request.replaceChildren(...(ask ? [askView(ask, async answer => {
    const response = await browserAuthFetch("/api/copies/answer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, ask: ask.id, answer }) });
    const reply = await response.json() as { state?: string; detail?: string; error?: string };
    if (!response.ok) throw new Error(reply.error ?? "The answer was not accepted.");
    return reply;
  })] : []));
}

async function refresh(): Promise<void> {
  if (document.hidden) return;
  try {
    const response = await browserAuthFetch("/api/copies");
    if (!response.ok) return;
    const { copies, ...offer } = await response.json() as { copies: Copy[]; supported?: boolean; enabled?: boolean };
    offerCopies(offer);
    running = copies.filter(copy => copy.session || copy.shells);
    draw();
  } catch { /* offline: the next round tries again */ }
}

void returnToPicker();
void refresh();
setInterval(() => { void refresh(); }, INTERVAL_MS);
document.addEventListener("visibilitychange", () => { void refresh(); });
// Switching sessions shows or hides the bar at once.
new MutationObserver(draw).observe(document.body, { attributes: true, attributeFilter: ["data-session"] });
