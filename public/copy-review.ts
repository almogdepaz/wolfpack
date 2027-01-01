/**
 * The way from Pi to the review of its isolated copy: a link in the app's header, desktop bar and sidebar,
 * and a bar above the terminal that shows such a session. The review itself opens as a panel over the terminal.
 * A script of its own, so the terminal app does not carry it; it reads from the page which session is open.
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

/** What there is to review in each copy whose Pi waits: a number of files, or unknown. Asked once each time Pi stops. */
const counts = new Map<string, number | undefined>();
const SHORT: Partial<Record<string, string>> = { "Pi is working": "Working", "Nothing new": "Review" };
const DONE_MS = 4_000;
/** What the panel has just done, shown for a moment. */
let done: { id: string; short: string; text: string } | undefined;
/** Applied but not committed, where that is known. */
const uncommitted = new Map<string, number>();
const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

const review = (copy: Copy) => `/copies.html?review=${copy.id}`;

/** Sessions in the terminal area: the open one, which the app names on <body>, or those in the grid. */
function openSessions(): Set<string | undefined> {
  const cells = [...document.querySelectorAll<HTMLElement>("#workspace-terminal-region .grid-cell")].filter(cell => cell.offsetParent);
  return new Set([document.body.dataset.session, ...cells.map(cell => cell.dataset.session)]);
}

function label(copy: Copy, unknown: string): string {
  if (done?.id === copy.id) return done.short;
  const count = counts.get(copy.id);
  return count === undefined ? unknown : count ? `Review ${files(count)}` : uncommitted.get(copy.id) ? `Commit ${files(uncommitted.get(copy.id)!)}` : "Nothing new";
}

async function post<T>(path: string, body: object): Promise<T> {
  const response = await browserAuthFetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const reply = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(reply.error ?? "The request was not accepted.");
  return reply;
}

/** Only for a Pi that waits: while it works, the number would be old at once. A shell never says that it is done. */
function count({ id, session }: Copy): void {
  if (!session || session.working) { counts.delete(id); return; }
  if (counts.has(id)) return;
  counts.set(id, undefined);
  void post<{ count?: number; uncommitted?: number }>("/api/copies/review", { id, only: "count" }).then(({ count: found, uncommitted: left }) => {
    if (!counts.has(id) || typeof found !== "number") return;
    uncommitted.set(id, left ?? 0);
    counts.set(id, found);
    draw();
  }, () => undefined);
}

let opening = false;
/** Over the terminal, which stays connected. Anything but a plain click, or a panel that cannot load, uses the page. */
document.addEventListener("click", event => {
  const link = (event.target as Element).closest<HTMLAnchorElement>("a.copy-review");
  const id = link && new URL(link.href).searchParams.get("review");
  const copy = running.find(candidate => candidate.id === id);
  if (!copy || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (opening) return;
  opening = true;
  void (async () => {
    try {
      const { openReview } = await import(document.querySelector<HTMLMetaElement>('meta[name="wolfpack-copy-panel-src"]')!.content) as typeof import("./copy-panel");
      const result = await openReview(copy.id, copy.project);
      if (result) {
        done = { id: copy.id, ...result };
        setTimeout(() => { done = undefined; draw(); }, DONE_MS);
      }
      // Also after a mere look: a commit may have been made.
      if (counts.get(copy.id) === 0 || result) { counts.delete(copy.id); count(copy); }
      draw();
      void refresh();
    } catch { location.assign(link!.href); } finally { opening = false; }
  })();
});

function draw(): void {
  const [only] = running;
  const asking = running.find(copy => copy.ask);
  const waits = running.filter(copy => copy.ask || (copy.session && !copy.session.working)).length;
  // A shell has nothing to wait for, but its copy may have something to review.
  const waiting = waits > 0 || running.length === 1 && !only!.session;
  for (const link of links) {
    link.hidden = !only;
    link.href = asking ? review(asking) : only && running.length === 1 ? review(only) : "/copies.html";
    const text = asking ? "Pi asks" : running.length > 1 ? waits ? `Copies (${waits} waiting)` : `Copies (${running.length})` : waiting && only ? label(only, "Review") : "Pi is working";
    // A phone's header has room for a word; more would push the page wider than the screen.
    link.textContent = link.closest("header") ? SHORT[text] ?? text.replace(/ files?$/, "").replace(/^Applied.*/, "Applied").replace(/^Commit .*/, "Commit").replace(/^Copies \((\d+).*/, "Copies $1") : text;
    link.ariaLabel = text;
    link.classList.toggle("waiting", waiting && !(running.length === 1 && counts.get(only!.id) === 0));
  }
  if (!bar) return;
  const names = openSessions();
  const inside = (copy: Copy) => !!copy.session && names.has(copy.session.name);
  const open = running.find(inside) ?? running.find(copy => copy.shells?.some(shell => names.has(shell.name)));
  bar.hidden = !open;
  if (request) request.hidden = !open?.session;
  if (!open) return;
  const text = done?.id === open.id ? done.text : `Isolated copy of ${open.project}${!open.session ? "" : ` · ${open.ask ? "Pi waits for your answer" : open.session.working ? "Pi is working" : "Pi is waiting for you"}`}`;
  const [state, link] = [bar.querySelector("span")!, bar.querySelector("a")!];
  if (state.textContent !== text) state.textContent = text;
  link.href = review(open);
  const name = open.session?.working ? "Review changes" : label(open, "Review changes");
  if (link.textContent !== name) link.ariaLabel = link.textContent = name;
  link.classList.toggle("waiting", !open.session?.working && !open.ask && counts.get(open.id) !== 0);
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
    return post<{ state?: string; detail?: string }>("/api/copies/answer", { id, ask: ask.id, answer });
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
    running.forEach(count);
    draw();
  } catch { /* offline: the next round tries again */ }
}

void returnToPicker();
void refresh();
setInterval(() => { void refresh(); }, INTERVAL_MS);
document.addEventListener("visibilitychange", () => { void refresh(); });
// Switching sessions shows or hides the bar at once.
new MutationObserver(draw).observe(document.body, { attributes: true, attributeFilter: ["data-session"] });
