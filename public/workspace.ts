import { sessionTier } from "../src/agent-runtime-ui";
import type { Continuation } from "../src/continuation/domain";
import { reminderKind } from "../src/continuation-actions";
import { esc, escAttr } from "../src/html-escape";
import type { InboxHost, Pinned, Surface, View } from "./inbox";
import { ageText, resolveTarget, sameTarget, statusTime } from "./inbox-model";
import type { InboxGroup, InboxSession, InboxTarget } from "./inbox-model";
import { recordSection } from "./plan-progress";
import { loadPreview } from "./screen-preview";
import type { PreviewSlot } from "./screen-preview";
import { atPrompt, formatSnapshot } from "./snapshot-view";
import { sessionIdentityId, sessionParentReference } from "./session-reference";
import { sessionSection } from "./session-triage";
import { activityFeed, inboxFeed, landingProject, planOwner, projectOf, projects, workSection } from "./workspace-model";
import type { Project, WorkSection } from "./workspace-model";
import type { createTree } from "./tree";

/** The Inbox renders the one review surface, keeps its decisions and owns every acknowledgement. */
export interface ReviewActions {
  pin(target: InboxTarget): Pinned | null;
  /** The reader asked for exactly this item, so its result or prompt counts as seen. */
  show(view: Surface, target: InboxTarget, replace: boolean): void;
  update(): void;
  openTerminal(target: InboxTarget): void;
  openSheet(view: View, focusAfter: string): void;
  openBrief(target: InboxTarget, focusAfter: string): void;
}

export interface Workspace {
  /** Reconcile. Tells whether the review is on screen, or undefined while the session list owns it. */
  place(): boolean | undefined;
  formatSnapshot: typeof formatSnapshot;
  /** Review a session from the list. False while the list is its own view. */
  review(target: InboxTarget): boolean;
  /** The reader closed the review. False while the session list owns it. */
  close(): boolean;
}

type Tab = "overview" | "plan" | "terminals" | "activity";
/** Where the reader is in one project. An undefined target follows the first request; null means closed. */
interface Spot { tab: Tab; target: InboxTarget | null | undefined; terminal?: InboxTarget }
interface Route { readonly at: "home" | "project"; readonly key: string; readonly fromHome?: boolean }
interface PlanRead { readonly key: string; stamp: string; at: number; busy: boolean; record?: Continuation; failed?: boolean }

const HOME_KEY = "wolfpack-home", PROJECT_KEY = "wolfpack-project", KEYS_KEY = "wolfpack-shortcuts";
const PHONE = "(max-width: 768px)", WIDE = "(min-width: 1280px)";
const MAX_PINS = 3, SCREEN_LINES = 40, HOME_RESULTS = 5, PLAN_REFRESH_MS = 15_000;
const HOUR_MS = 3_600_000;
const TABS: readonly (readonly [Tab, string])[] = [["overview", "Overview"], ["plan", "Plan"], ["terminals", "Terminals"], ["activity", "Activity"]];
const HEADINGS: readonly (readonly [WorkSection, string])[] = [
  ["need", "Needs you"], ["held", "Seen or kept for later"], ["work", "In progress"], ["fail", "Failed"], ["result", "Results"],
];

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const plural = (count: number, one: string, many = one + "s"): string => `${count} ${count === 1 ? one : many}`;
const keyOf = (target: InboxTarget): string => JSON.stringify([target.machine, target.sessionId]);
const targetOf = (project: Project, session: InboxSession): InboxTarget | null => {
  const sessionId = sessionIdentityId(session);
  return sessionId ? { machine: project.machine, sessionId } : null;
};

function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* The choice then lasts for this visit only. */ }
}

export function createWorkspace(host: InboxHost, surface: Surface, inbox: ReviewActions): Workspace {
  const { sessionRequest, compareSessionAttention } = host;
  const pane = {
    root: surface.root, update: inbox.update, open: inbox.openTerminal,
    top(): InboxTarget | null {
      const view = surface.stack.at(-1);
      return view && view !== "recent" ? view : null;
    },
    /** Show without marking anything as seen. */
    select(target: InboxTarget | null): void {
      const pinned = target && inbox.pin(target);
      surface.stack.splice(0, surface.stack.length, ...pinned ? [pinned] : []);
    },
    focus: (): void => pane.root.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true }),
  };
  const root = el("workspace"), sessionsView = el("sessions-view"), search = el<HTMLInputElement>("dashboard-search");
  const nav = el("ws-nav"), head = el("ws-head"), tabs = el("ws-tabs"), scroller = el("ws-scroll");
  const before = el("ws-before"), after = el("ws-after"), side = el("ws-side"), planSlot = el("ws-plan");
  const crumb = el<HTMLButtonElement>("inbox-project"), keys = el<HTMLDialogElement>("ws-keys");
  const useKeys = keys.querySelector("input")!;
  const planHead = document.createElement("div"), planBody = document.createElement("div");
  const phone = matchMedia(PHONE), wide = matchMedia(WIDE);

  let route: Route | null = null;
  let all: Project[] = [];
  let shown: InboxTarget | null = null;
  let drawn = "", away = true, lastFocus = "", leaving = false;
  /** Where the terminal bar leads, when it is not the Inbox. */
  let exit: Route | null = null;
  let plan: PlanRead | null = null;
  const spots = new Map<string, Spot>();
  const scrolls = new Map<string, number>();
  const folds = new Set<string>();
  const painted = new WeakMap<Element, string>();
  /** Pins last for this visit. */
  const pins: InboxTarget[] = [];
  const screens = new Map<string, PreviewSlot & { position?: ScrollToOptions }>();
  /** A pinned terminal keeps its name after its session is gone. */
  const names = new Map<string, string>();

  const home = (): boolean => document.documentElement.dataset.home === "projects";
  const spotOf = (key: string): Spot => {
    let spot = spots.get(key);
    if (!spot) spots.set(key, spot = { tab: "overview", target: undefined });
    return spot;
  };
  const here = (): Project | undefined => route?.at === "project" ? all.find(project => project.key === route!.key) : undefined;
  const several = (): boolean => host.groups().length > 1;

  // ── Routes. A project is one history entry; its tabs and selection are not. ──

  function remember(push: boolean): void {
    if (!route) return;
    const { wolfpackTerminal: _terminal, ...rest } = history.state ?? {};
    const state = { ...rest, workspace: { ...route, ...(route.at === "project" && spots.get(route.key)) } };
    if (push) history.pushState(state, ""); else history.replaceState(state, "");
    if (route.at === "project") store(PROJECT_KEY, route.key);
  }

  function restore(value: unknown): boolean {
    const saved = value as (Route & Partial<Spot>) | undefined;
    if (saved?.at !== "home" && saved?.at !== "project" || typeof saved.key !== "string") return false;
    route = { at: saved.at, key: saved.key, fromHome: saved.fromHome === true };
    if (saved.at === "project") {
      const spot = spotOf(saved.key);
      if (TABS.some(([tab]) => tab === saved.tab)) spot.tab = saved.tab!;
      if (saved.target && typeof saved.target.sessionId === "string" && typeof saved.target.machine === "string") spot.target = saved.target;
    }
    return true;
  }

  function go(next: Route): void {
    const push = !!route && (route.at !== next.at || route.key !== next.key);
    if (push) route = { ...next, fromHome: route?.at === "home" };
    else route ??= next;
    if (next.at === "project") {
      const spot = spotOf(next.key);
      // Returning to a project offers its requests again.
      spot.target ||= undefined;
    }
    remember(push);
  }

  function select(target: InboxTarget): void {
    const spot = spotOf(route!.key);
    spot.tab = "overview";
    spot.target = spot.terminal = target;
    remember(false);
    pane.update();
  }

  function review(target: InboxTarget): boolean {
    if (!home()) return false;
    tree?.showOverview();
    const project = projectOf(all, target);
    if (search.value) {
      document.querySelector(".mobile-session-search")?.removeAttribute("open");
      search.value = "";
      search.dispatchEvent(new Event("input"));
    }
    if (project) {
      go({ at: "project", key: project.key });
      const spot = spotOf(project.key);
      spot.tab = "overview";
      spot.target = spot.terminal = target;
      remember(false);
    }
    inbox.show(surface, target, true);
    pane.focus();
    reveal();
    return true;
  }

  /** Expanding a row folds the one above it, which can move the review off the screen. */
  function reveal(): void {
    const top = pane.root.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (top < 0 || top > scroller.clientHeight / 2) scroller.scrollTop += top - 12;
  }

  function setHome(value: "projects" | "sessions"): void {
    store(HOME_KEY, value);
    if (value === "projects") document.documentElement.dataset.home = value;
    else { delete document.documentElement.dataset.home; delete document.documentElement.dataset.page; }
    el(value === "projects" ? "ws-pane" : "inbox-layout").append(pane.root);
    pane.select(null);
    shown = null;
    pane.update();
    (value === "projects" ? root.querySelector<HTMLElement>("#tree-start:not([hidden]) h2, h1") : el("inbox-projects"))?.focus({ preventScroll: true });
  }

  // ── Rendering. Only changed parts are replaced, and live text never rebuilds a row under the pointer. ──

  function paint(element: HTMLElement, html: string): boolean {
    if (painted.get(element) === html) return false;
    painted.set(element, html);
    element.innerHTML = html;
    return true;
  }

  const write = (node: Element, text: string): void => { if (node.textContent !== text) node.textContent = text; };
  function inboxTime(at: number | null): string {
    if (at === null) return "";
    const date = new Date(at);
    return ` · <time datetime="${date.toISOString()}">${esc(date.toLocaleString())}</time>`;
  }
  const time = (at: number | null): string => at === null ? "" : `<time data-at="${at}" datetime="${new Date(at).toISOString()}"></time>`;
  const attributes = (target: InboxTarget): string => `data-session-id="${escAttr(target.sessionId)}" data-machine="${escAttr(target.machine)}"`;
  const button = (act: string, content: string, attrs = "", key = act): string =>
    `<button type="button" data-act="${act}" data-k="ws:${escAttr(key)}" ${attrs}>${content}</button>`;

  function legacySession(project: Project, session: InboxSession, body: string, attrs = ""): string {
    return `<button type="button" data-action="open-session" data-session="${escAttr(session.name)}" data-machine="${escAttr(project.machine)}" ${attrs}>${body}</button>`;
  }

  function rowHtml(act: "review" | "select" | "watch", project: Project, session: InboxSession, body: string, attrs = ""): string {
    const target = targetOf(project, session);
    // Without a UUID there is nothing exact to review, so keep the ordinary terminal action.
    if (!target) return legacySession(project, session, body, attrs);
    return button(act, body, `${attributes(target)} ${attrs}`, `${act}:${keyOf(target)}`);
  }

  const dot = (section: WorkSection): string => `<i class="ws-dot" data-state="${section}" aria-hidden="true"></i>`;

  /** A request names its question first. Everything else names its session and its last known line. */
  function workRow(project: Project, session: InboxSession, scoped: boolean, indent = false): string {
    const section = workSection(session), request = section === "need" || section === "held" ? sessionRequest(session) : null;
    const target = targetOf(project, session);
    const at = (session.continuation?.openDecisions ?? 0) > 0 ? Date.parse(session.continuation!.request?.openedAt ?? "") || null : statusTime(session);
    const place = scoped ? "" : ` · ${esc(project.name)}${several() ? ` · ${esc(project.machineName)}` : ""}`;
    const title = request?.text || session.name;
    const state = stateLabel(session);
    // The section heading already names an ordinary state.
    const detail = request ? `${esc(request.label)}${request.text ? ` · ${esc(session.name)}` : ""}${place}` : [(section === "result" || section === "fail") && session.runtimeState?.unseen ? "New" : section === "quiet" || section === "work" && state !== "Working" ? state : "", place.slice(3)].filter(Boolean).join(" · ");
    const live = !request?.text && target ? `<span class="ws-line" data-line="${escAttr(keyOf(target))}"></span>` : "";
    return `<li${indent ? ' class="ws-child"' : ""}>${rowHtml(request || section === "result" || section === "fail" ? "review" : "select", project, session,
      `${dot(section)}<span class="ws-text"><strong>${esc(title)}</strong>${detail && `<span>${detail}</span>`}${live}</span>${time(at)}`, 'class="ws-row"')}</li>`;
  }

  const stateLabel = (session: InboxSession): string => host.sessionRuntimeUi(session).label.replace(/^./, letter => letter.toUpperCase());
  const listHtml = (heading: string, rows: readonly string[]): string => !rows.length ? ""
    : `${heading && `<h2>${heading}</h2>`}<ul class="ws-rows">${rows.join("")}</ul>`;

  function foldHtml(key: string, label: string, rows: readonly string[]): string {
    if (!rows.length) return "";
    const open = folds.has(key);
    return `${button("fold", `<span class="ws-chevron" aria-hidden="true"></span>${label}`, `class="ws-fold" data-fold="${escAttr(key)}" aria-expanded="${open}"`, "fold:" + key)}${open ? listHtml("", rows) : ""}`;
  }

  function summaryHtml(project: Project): string {
    const [first, ...rest] = project.summary.split(" · ");
    return `<small>${project.requests ? `<b>${first}</b>` : first}${rest.map(part => ` · ${part}`).join("")}</small>`;
  }
  const placeHtml = (project: Project): string => {
    const place = [project.hint, several() ? project.machineName : ""].filter(Boolean).join(" · ");
    return place && ` <span class="ws-place">${esc(place)}</span>`;
  };

  /** An unreachable machine says nothing about its sessions, so it is named instead of counted. */
  function machinesHtml(): string {
    const missing = host.groups().filter(group => !group.online || !group.sessions.length);
    if (!missing.length) return "";
    return `<ul class="ws-machines">${missing.map(group => {
      const machine = escAttr(group.machine.url || "");
      const status = group.online ? "No sessions" : group.pending ? "Connecting…" : "Not connected. Its sessions are not listed.";
      const action = group.online ? "new-session" : "retry-machine";
      const label = group.online ? "New session" : group.failure === "auth" ? "Authenticate" : "Retry";
      return `<li><span>${esc(group.machine.name)}<small>${status}</small></span>${
        group.pending ? "" : `<button type="button" data-action="${action}" data-machine="${machine}" data-k="ws:${action}:${machine}" aria-label="${label}${group.online ? " on" : ""} ${escAttr(group.machine.name)}">${label}</button>`}</li>`;
    }).join("")}</ul>`;
  }

  const everything = (): { project: Project; session: InboxSession }[] => all.flatMap(project => project.rows.map(({ session }) => ({ project, session })));
  const requestsOf = (entries: ReturnType<typeof everything>): ReturnType<typeof everything> => entries
    .filter(({ session }) => sessionSection(session) === "need").sort((left, right) => compareSessionAttention(left.session, right.session));

  function treeHtml(project: Project, spot: Spot): string {
    const terminals = spot.tab === "terminals", current = terminals ? spot.terminal : spot.target;
    const isCurrent = (session: InboxSession): boolean => sameTarget(targetOf(project, session), current);
    const item = (session: InboxSession): string => {
      const section = workSection(session);
      return rowHtml(terminals ? "watch" : "select", project, session,
        `${dot(section)}<span>${esc(session.name)}</span><span class="visually-hidden">, ${stateLabel(session)}</span>`,
        `class="ws-session"${isCurrent(session) ? ' aria-current="true"' : ""}`)
        // The list shows the same sessions, so each surface needs its own focus key.
        .replace('data-k="ws:', 'data-k="ws:rail:');
    };
    const families: { root: InboxSession; id: string; summary: string; children: InboxSession[] }[] = [];
    for (const row of project.rows) {
      if (row.role !== "child" || !families.length) families.push({ root: row.session, id: sessionIdentityId(row.session) ?? row.session.name, summary: row.childSummary?.text ?? "", children: [] });
      else families.at(-1)!.children.push(row.session);
    }
    const quiet = (family: typeof families[number]): boolean => [family.root, ...family.children].every(session => workSection(session) === "quiet");
    const family = ({ root: top, id, summary, children }: typeof families[number]): string => {
      const key = `family:${project.machine}:${id}`, chosen = folds.has(key) ? undefined : children.find(isCurrent);
      // A folded family still shows the member that is on screen.
      return `<li>${item(top)}${foldHtml(key, esc(summary), children.map(child => `<li>${item(child)}</li>`))}${chosen ? `<ul class="ws-rows"><li>${item(chosen)}</li></ul>` : ""}</li>`;
    };
    const still = families.filter(quiet);
    return `<ul class="ws-tree">${families.filter(entry => !quiet(entry)).map(family).join("")}</ul>${
      foldHtml("quiet-tree:" + project.key, plural(still.length, "quiet session"), still.map(family))}`;
  }

  function navHtml(requests: number): string {
    const current = here();
    return `${button("home", `<span>Inbox</span><small>${requests ? `<b>${requests} ${requests === 1 ? "needs" : "need"} you</b>` : "Nothing needs you"}</small>`, `class="ws-inbox"${route?.at === "home" ? ' aria-current="page"' : ""}`)}
      <h2>Projects</h2><ul class="ws-projects">${all.map(project => `<li>${button("project", `<span>${esc(project.name)}${placeHtml(project)}</span>${summaryHtml(project)}`,
        `class="ws-project" data-key="${escAttr(project.key)}" title="${escAttr(project.path)}"${project === current ? ' aria-current="page"' : ""}`, "project:" + project.key)}${
        project === current ? treeHtml(project, spotOf(project.key)) : ""}</li>`).join("")}</ul>${machinesHtml()}`;
  }

  function homeHtml(requests: ReturnType<typeof everything>): string {
    const entries = everything();
    const of = (section: WorkSection): ReturnType<typeof everything> => entries.filter(({ session }) => workSection(session) === section);
    const work = of("work"), held = of("held");
    const results = of("result").sort((left, right) => (statusTime(right.session) ?? 0) - (statusTime(left.session) ?? 0)).slice(0, HOME_RESULTS);
    const rows = (list: ReturnType<typeof everything>): string[] => list.map(({ project, session }) => workRow(project, session, false));
    return `<div class="ws-title"><h1 data-k="ws:title" tabindex="-1">${requests.length ? `${requests.length} ${requests.length === 1 ? "needs" : "need"} you` : "Nothing needs you"}</h1>
      <p>${work.length ? `${plural(work.length, "session")} working in ${plural(new Set(work.map(entry => entry.project)).size, "project")}.` : "No session is working."}</p></div>${
      listHtml("", rows(requests))}${foldHtml("held", `${held.length} seen or kept for later`, rows(held))}${
      phone.matches ? `<h2>Projects</h2><ul class="ws-rows">${all.map(project => `<li>${button("project", `<span class="ws-text"><strong>${esc(project.name)}${placeHtml(project)}</strong>${summaryHtml(project)}</span><span class="ws-chevron" aria-hidden="true"></span>`,
        `class="ws-row" data-key="${escAttr(project.key)}"`, "project:" + project.key)}</li>`).join("")}</ul>` : listHtml("In progress", rows(work))}${
      listHtml("Failed", rows(of("fail")))}${listHtml("Latest results", rows(results))}${machinesHtml()}${phone.matches ? `<div class="ws-links"><button type="button" data-action="new-session">New session…</button>${
        button("sessions", "All sessions", "", "all")}${button("changes", "Recent changes", "", "recent")}</div>` : ""}`;
  }

  /** The review takes the place of its own row, so everything else keeps its order around it. */
  function overviewHtml(project: Project, target: InboxTarget | null): readonly [string, string] {
    const sessions = project.rows.map(row => row.session);
    const isTarget = (session: InboxSession): boolean => sameTarget(targetOf(project, session), target);
    const html = ["", ""];
    let part = 0;
    for (const [section, title] of HEADINGS) {
      const members = sessions.filter(session => workSection(session) === section);
      if (section === "need") members.sort(compareSessionAttention);
      const ids = new Set(members.map(sessionIdentityId));
      const rows = members.map(session => workRow(project, session, true,
        section !== "need" && ids.has(sessionParentReference(session)?.wolfpackSessionId ?? "")));
      const at = members.findIndex(isTarget);
      if (at < 0) { html[part] += listHtml(title, rows); continue; }
      html[0] += section === "need" && at === 0 ? "" : listHtml(title, rows.slice(0, at)) || `<h2>${title}</h2>`;
      part = 1;
      html[1] += listHtml(section === "need" && at === 0 ? "Also needs you" : "", rows.slice(at + 1));
    }
    const quiet = sessions.filter(session => workSection(session) === "quiet");
    const rest = quiet.filter(session => !isTarget(session)).map(session => workRow(project, session, true));
    if (quiet.length > rest.length) { html[0] += html[1]; html[1] = ""; part = 1; }
    html[part] += foldHtml("quiet:" + project.key, plural(rest.length, "quiet session"), rest);
    const working = sessions.filter(session => workSection(session) === "work").length;
    const calm = project.requests ? "" : `<p class="ws-calm">Nothing in ${esc(project.name)} needs you.${working ? ` ${plural(working, "session is", "sessions are")} working.` : ""}</p>`;
    return [calm + html[0], html[1]!];
  }

  function activityHtml(project: Project): string {
    const today = new Date().setHours(0, 0, 0, 0), hour = Date.now() - HOUR_MS;
    const periods: [string, string[]][] = [["Last hour", []], ["Earlier today", []], ["Before today", []]];
    for (const event of activityFeed(project)) {
      periods[event.at >= hour ? 0 : event.at >= today ? 1 : 2]![1].push(`<li>${rowHtml("select", project, event.session,
        `${time(event.at)}<span class="ws-text"><strong>${esc(event.text)}</strong><span>${esc(event.session.name)}</span></span>`, 'class="ws-row ws-event"')
        .replace('data-k="ws:', `data-k="ws:${event.at}:`)}</li>`);
    }
    return `<p class="ws-note">Recorded times of live sessions. Wolfpack does not keep past events.</p>${periods.map(([title, rows]) => listHtml(title, rows)).join("")}`;
  }

  // ── Terminals. Bounded read-only screens that follow the selection. Nothing here attaches. ──

  function watched(project: Project, spot: Spot): InboxTarget[] {
    const targets = project.rows.map(row => ({ target: targetOf(project, row.session), section: workSection(row.session) }));
    const live = (target: InboxTarget | null | undefined): InboxTarget | undefined => target ? targets.find(entry => sameTarget(entry.target, target))?.target ?? undefined : undefined;
    spot.terminal = live(spot.terminal) ?? live(spot.target)
      ?? (targets.find(entry => entry.target && (entry.section === "need" || entry.section === "work")) ?? targets.find(entry => entry.target))?.target ?? undefined;
    return [...spot.terminal && !pins.some(pin => sameTarget(pin, spot.terminal)) ? [spot.terminal] : [], ...pins];
  }

  function terminalsHtml(project: Project, spot: Spot, targets: readonly InboxTarget[]): string {
    const chips = project.rows.map(({ session }) => rowHtml("watch", project, session, `${dot(workSection(session))}${esc(session.name)}`,
      `class="ws-chip"${sameTarget(targetOf(project, session), spot.terminal) ? ' aria-current="true"' : ""}`)).join("");
    const cells = targets.map(target => {
      const key = keyOf(target), { session, group } = resolveTarget(host.groups(), target);
      const owner = projectOf(all, target), pinned = pins.some(pin => sameTarget(pin, target));
      if (session) names.set(key, session.name);
      const name = names.get(key) ?? "Session";
      // The project in the heading already places its own sessions.
      const elsewhere = session && owner !== project ? ` · ${owner?.name}${several() ? ` · ${group.machine.name}` : ""}` : "";
      const label = `aria-label="${pinned ? "Unpin" : "Pin"} ${escAttr(name)}"${!pinned && pins.length >= MAX_PINS ? ` disabled title="Unpin another terminal first"` : ""}`;
      const tools = `<div class="ws-tools">${button("pin", pinned ? "Unpin" : "Pin", `${attributes(target)} ${label}`, "pin:" + key)}${
        session ? button("open", "Open terminal", `${attributes(target)} aria-label="Open terminal ${escAttr(name)}"`, "open:" + key) : ""}</div>`;
      return `<section class="ws-cell" data-cell="${escAttr(key)}" aria-label="${escAttr(name)}"><div class="ws-cell-head"><div><strong>${esc(name)}</strong><small><span class="ws-state"></span>${esc(elsewhere)}</small></div>${phone.matches ? "" : tools}</div>
        <p class="ws-note"></p><pre tabindex="0" data-k="ws:screen:${escAttr(key)}" aria-label="Screen of ${escAttr(name)}"></pre>${phone.matches ? tools : ""}</section>`;
    }).join("");
    return `<div class="ws-strip"><div role="group" aria-label="Terminals in ${escAttr(project.name)}">${chips}</div>${
      targets.length > 1 && !phone.matches ? button("grid", "Open as grid", 'class="ws-action"') : ""}</div><div class="ws-cells">${cells || '<p class="ws-calm">No terminal to show.</p>'}</div>`;
  }

  function readingPosition(output: HTMLElement): ScrollToOptions {
    return { left: output.scrollLeft, top: atPrompt(output) ? undefined : output.scrollTop };
  }

  function fillScreens(): void {
    for (const cell of before.querySelectorAll<HTMLElement>(".ws-cell")) {
      const slot = screens.get(cell.dataset.cell!);
      const preview = slot?.preview;
      const [machine, sessionId] = JSON.parse(cell.dataset.cell!) as [string, string];
      const { session, status } = resolveTarget(host.groups(), { machine, sessionId });
      const text = preview?.text ?? session?.lastLine ?? "";
      const output = cell.querySelector("pre")!;
      write(cell.querySelector(".ws-state")!, session ? stateLabel(session) : status === "offline" ? "Machine not connected" : "Closed or replaced");
      write(cell.querySelector(".ws-note")!, preview?.note ?? "");
      if (output.textContent === text && cell.querySelector(".snapshot-bar")) continue;
      // Follow new output, but leave a reader who scrolled back where they are.
      const position = slot?.position ?? readingPosition(output);
      output.textContent = text;
      formatSnapshot(output, preview);
      output.scrollTo({ ...position, top: position.top ?? output.scrollHeight });
      if (slot) slot.position = undefined;
    }
  }

  function readScreens(targets: readonly InboxTarget[]): void {
    const wanted = new Set(targets.map(keyOf));
    for (const [key, slot] of screens) if (!wanted.has(key)) { slot.request?.abort(); screens.delete(key); }
    for (const target of targets) {
      const { session } = resolveTarget(host.groups(), target), key = keyOf(target);
      if (!session) continue;
      let slot = screens.get(key);
      if (!slot) screens.set(key, slot = { preview: null, request: null });
      loadPreview(slot, target, session, host.snapshot, SCREEN_LINES, fillScreens);
    }
  }

  function pin(target: InboxTarget): void {
    const at = pins.findIndex(entry => sameTarget(entry, target));
    if (at >= 0) pins.splice(at, 1);
    else if (pins.length < MAX_PINS) pins.push(target);
    pane.update();
  }

  /** An explicit grid starts from a single terminal, even for a parent with workers. */
  function openGrid(project: Project): void {
    const targets = watched(project, spotOf(project.key)).flatMap(target => {
      const { session } = resolveTarget(host.groups(), target);
      return session ? [{ target, name: session.name }] : [];
    });
    const [first, ...others] = targets;
    if (!first) return;
    pane.open(first.target);
    for (const { name, target } of others) host.toggleGrid(name, target.machine);
  }

  // ── Plan context. It reads one Plan and offers no decision; the review and Full Plan do that. ──

  function readPlan(owner: InboxSession, machine: string): void {
    const continuation = owner.continuation!, sessionId = sessionIdentityId(owner);
    const { id } = continuation.records.find(record => record.openDecisions) ?? continuation.records[0]!;
    const key = JSON.stringify([machine, sessionId, id]), stamp = JSON.stringify(continuation);
    if (plan?.key !== key) plan = { key, stamp: "", at: 0, busy: false };
    if (plan.busy || plan.stamp === stamp && Date.now() - plan.at < PLAN_REFRESH_MS) return;
    const current = plan;
    Object.assign(current, { stamp, at: Date.now(), busy: true });
    void host.api(`/continuations/v1/get?id=${encodeURIComponent(id)}`, undefined, machine, false).then(response => {
      const { record } = response as { record: Continuation };
      if (record.id !== id || record.owner.sessionId !== sessionId) throw new Error("Plan owner changed");
      Object.assign(current, { record, failed: false });
    }).catch(() => { current.failed = true; }).finally(() => {
      current.busy = false;
      if (plan === current) renderPlan();
    });
  }

  function renderPlan(): void {
    const { record, failed } = plan ?? {};
    const stamp = JSON.stringify([plan?.key, record?.id, record?.revision, record?.state, failed]);
    if (painted.get(planBody) === stamp) return;
    painted.set(planBody, stamp);
    const note = document.createElement("p");
    note.className = "ws-note";
    note.textContent = failed ? record ? "Plan could not be read again. This is the last known progress." : "Plan details unavailable." : record ? "" : "Loading Plan…";
    planBody.replaceChildren(note);
    if (!record) return;
    // Decisions lead, then reminders, as in the Full Plan.
    const open = record.decisions.filter(decision => !decision.resolution)
      .sort((left, right) => Number(!!reminderKind(record, left)) - Number(!!reminderKind(record, right)));
    planBody.append(recordSection(record, open, [], false, `Revision ${record.revision}`));
  }

  function updatePlan(project: Project, spot: Spot, panel?: HTMLElement): void {
    const sessionId = spot.tab === "overview" || spot.tab === "plan" ? spot.target?.sessionId ?? null : null;
    const owner = planOwner(project, sessionId), beside = wide.matches;
    const slot = panel ?? (beside ? side : planSlot);
    if (planHead.parentElement !== slot) slot.append(planHead, planBody);
    if (!owner?.continuation) {
      plan = null;
      const name = sessionId && project.rows.find(row => sessionIdentityId(row.session) === sessionId)?.session.name;
      paint(planHead, `<h2>No Plan</h2><p>${esc(name || project.name)} ${name ? "works" : "has sessions that work"} without a Plan.</p>`);
      painted.delete(planBody);
      planBody.replaceChildren();
      return;
    }
    const { continuation } = owner, count = continuation.records.length;
    paint(planHead, `<h2>${esc(continuation.headline || "Plan")}</h2><p>Plan of ${esc(owner.name)}${count > 1 ? ` · 1 of ${count}` : ""}</p>${
      host.badge(continuation, project.machine, sessionIdentityId(owner) ?? owner.name, "Full Plan")}`);
    if (panel || beside || spot.tab === "plan") readPlan(owner, project.machine);
    renderPlan();
  }

  // ── Reconciling ──

  function drawProject(project: Project, spot: Spot): boolean {
    if (spot.tab === "plan" && wide.matches) spot.tab = "overview";
    const { tab } = spot;
    if (spot.target === undefined) {
      const first = requestsOf(project.rows.map(({ session }) => ({ project, session }))).flatMap(({ session }) => targetOf(project, session) ?? [])[0];
      // A quiet project stays quiet: nothing opens by itself.
      spot.target = first ?? null;
    }
    paint(head, `<h1 data-k="ws:title" tabindex="-1">${esc(project.name)}</h1><p>${[several() ? project.machineName : "", project.path].filter(Boolean).map(esc).join(" · ")}</p>${
      button("new", "New session", `class="ws-action" aria-label="New session in ${escAttr(project.name)}"`)}`);
    paint(tabs, `${phone.matches ? button("home", "Projects", 'class="ws-back"', "back") : ""}${TABS.filter(([id]) => id !== "plan" || !wide.matches)
      .map(([id, label]) => button("tab", label, `data-tab="${id}"${id === tab ? ' aria-current="page"' : ""}`, "tab:" + id)).join("")}`);
    const targets = tab === "terminals" ? watched(project, spot) : [];
    const [first, rest] = tab === "overview" ? overviewHtml(project, spot.target)
      : [tab === "terminals" ? terminalsHtml(project, spot, targets) : tab === "activity" ? activityHtml(project) : "", ""];
    // Pinning or changing another session rebuilds the strip and its cells.
    if (targets.length && painted.get(before) !== first) {
      for (const cell of before.querySelectorAll<HTMLElement>(".ws-cell")) {
        const slot = screens.get(cell.dataset.cell!);
        if (slot) slot.position = readingPosition(cell.querySelector("pre")!);
      }
    }
    paint(before, first);
    paint(after, rest);
    readScreens(targets);
    fillScreens();
    side.hidden = tab === "terminals" || !wide.matches || !project.rows.some(row => row.session.continuation?.records.length);
    planSlot.hidden = tab !== "plan";
    if (!side.hidden || !planSlot.hidden) updatePlan(project, spot);
    if (!sameTarget(spot.target, pane.top())) pane.select(spot.target);
    shown = pane.top();
    if (!shown) spot.target = null;
    return tab === "overview" && !!shown;
  }

  /** A project without live sessions keeps its name while the reader is in it. */
  function drawMissing(): void {
    const [machine, path] = JSON.parse(route!.key) as [string, string];
    const group = host.groups().find(candidate => (candidate.machine.url || "") === machine);
    const where = group?.machine.name ?? "Its machine";
    paint(head, `<h1 data-k="ws:title" tabindex="-1">${esc(path.slice(path.lastIndexOf("/") + 1) || "No project folder")}</h1><p>${esc(path)}</p>`);
    paint(tabs, phone.matches ? button("home", "Projects", 'class="ws-back"', "back") : "");
    paint(before, `<p class="ws-calm">${group?.online ? "No live sessions in this project." : group?.pending ? `Connecting to ${esc(where)}…` : `${esc(where)} is not connected. The state of this project is unknown.`}</p>${button("home", "Open Inbox", 'class="ws-action"', "missing")}`);
    paint(after, "");
    side.hidden = planSlot.hidden = true;
  }

  function fillLive(): void {
    const lines = new Map(everything().flatMap(({ project, session }) => {
      const target = targetOf(project, session);
      return target ? [[keyOf(target), session.lastLine ?? ""] as const] : [];
    }));
    for (const node of root.querySelectorAll<HTMLElement>("[data-line]")) {
      write(node, lines.get(node.dataset.line!) ?? "");
    }
    for (const node of root.querySelectorAll<HTMLElement>("time[data-at]")) {
      write(node, ageText(Number(node.dataset.at)).replace(" ago", ""));
    }
  }

  function focusKey(key: string): void {
    const target = root.querySelector<HTMLElement>(`[data-k="${CSS.escape(key)}"]`);
    if (target?.getClientRects().length) target.focus({ preventScroll: true });
    else root.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  }

  let tree: ReturnType<typeof createTree> | null | undefined;
  host.importBundle<typeof import("./tree")>("tree").then(module => {
    tree = module.createTree(host, inbox, { inboxFeed, inboxTime, write, esc, escAttr, sessionTier, sessionParentReference, sessionIdentityId, sameTarget, updatePlan, newSessionHere, machinesHtml, legacySession, paint });
  }).catch(error => {
    console.error("Could not load workspaces", error);
    tree = null; // Project overview remains usable.
  }).finally(pane.update);

  function place(): boolean | undefined {
    if (!home()) { tree?.update([], null, false); return undefined; }
    const groups: readonly InboxGroup[] = host.groups();
    all = projects(groups);
    const current = host.current(), currentProject = current && projectOf(all, current);
    crumb.hidden = !currentProject;
    if (currentProject && crumb.textContent !== currentProject.name) crumb.textContent = currentProject.name;
    const start = !sessionsView.inert && !search.value.trim();
    const launch = tree?.update(all, current, start);
    const owner = phone.matches && currentProject && current && planOwner(currentProject, current.sessionId);
    paint(el("plan-chip"), owner ? host.badge(owner.continuation, current.machine, sessionIdentityId(owner)!, "Plan") : "");
    if (sessionsView.inert) { away = true; readScreens([]); return undefined; }

    // Search and an empty installation use the session list, with its own rows and first-session guide.
    const local = groups.find(group => !group.machine.url);
    const view = search.value.trim() ? "list" : all.length ? "" : !local || local.pending ? "loading" : "list";
    if (view) { root.dataset.view = view; document.documentElement.dataset.page = view; readScreens([]); return false; }

    if (launch || tree === undefined) {
      root.dataset.view = document.documentElement.dataset.page = launch ? "tree" : "loading";
      readScreens([]);
      return false;
    }
    if (!route && !restore(history.state?.workspace)) {
      const requests = requestsOf(everything()).flatMap(({ project, session }) => targetOf(project, session) ?? []);
      const landing = phone.matches ? undefined : landingProject(all, requests, stored(PROJECT_KEY));
      go(landing ? { at: "project", key: landing.key } : { at: "home", key: "" });
    }
    // Next and Related move the review themselves. Follow them to the project that they opened.
    const top = pane.top();
    if (route!.at === "project" && top && shown && !sameTarget(top, shown) && !sameTarget(top, spotOf(route!.key).target)) {
      const project = projectOf(all, top);
      if (project) {
        go({ at: "project", key: project.key });
        const spot = spotOf(project.key);
        spot.target = spot.terminal = top;
        remember(false);
        queueMicrotask(reveal);
      }
    }

    const active = document.activeElement;
    const focused = root.contains(active) && !pane.root.contains(active) ? (active as HTMLElement).dataset.k : undefined;
    const requests = requestsOf(everything()), project = here();
    root.dataset.view = document.documentElement.dataset.page = route!.at;
    paint(nav, phone.matches ? "" : navHtml(requests.length));
    let visible = false;
    if (route!.at === "home") {
      paint(head, "");
      paint(tabs, "");
      paint(before, homeHtml(requests));
      paint(after, "");
      side.hidden = planSlot.hidden = true;
      readScreens([]);
    } else if (project) visible = drawProject(project, spotOf(route!.key));
    else {
      drawMissing();
      // WebKit can leave focus on the closed Stop dialog, then on body while the request completes.
      if (!pane.root.hidden && (pane.root.contains(active) || active === document.body || active?.matches("dialog:not([open])"))) {
        focusKey("ws:title");
      }
    }
    fillLive();

    const id = route!.at + route!.key + (project ? spotOf(project.key).tab : "");
    if (drawn !== id || away) scroller.scrollTop = scrolls.get(id) ?? 0;
    drawn = id;
    const returning = away && lastFocus, wanted = returning || focused;
    const refocus = (): void => {
      const active = document.activeElement;
      const lost = active === document.body || !active?.getClientRects().length;
      if (wanted && lost && !document.querySelector("dialog[open]")) focusKey(wanted);
    };
    // The review is drawn after this, and the last control can be in it.
    if (returning) queueMicrotask(refocus); else refocus();
    away = false;
    return visible;
  }

  // ── Events ──

  function act(control: HTMLElement): void {
    const { act: action, sessionId, machine = "", key } = control.dataset;
    const target = sessionId ? { sessionId, machine } : null;
    if (action === "home") {
      if (phone.matches && route?.fromHome) { history.back(); return; }
      go({ at: "home", key: "" });
      pane.update();
      focusKey("ws:title");
    }
    else if (action === "project" && key) {
      go({ at: "project", key });
      pane.update();
      if (phone.matches) focusKey("ws:title");
    } else if (action === "tab") {
      spotOf(route!.key).tab = control.dataset.tab as Tab;
      remember(false);
      pane.update();
    } else if (action === "review" && target) review(target);
    else if (action === "select" && target) { select(target); pane.focus(); reveal(); }
    else if (action === "watch" && target) { spotOf(route!.key).terminal = target; pane.update(); }
    else if (action === "pin" && target) pin(target);
    else if (action === "open" && target) pane.open(target);
    else if (action === "grid") { const project = here(); if (project) openGrid(project); }
    else if (action === "fold") {
      const { fold = "" } = control.dataset;
      if (!folds.delete(fold)) folds.add(fold);
      pane.update();
    } else if (action === "new") newSessionHere();
    else if (action === "sessions") setHome("sessions");
    else if (action === "changes") inbox.openSheet("recent", `[data-k="${control.dataset.k}"]`);
    else if (action === "keys") keys.showModal();
  }

  /** The ordinary picker, opened on this machine and at this exact folder. The reader still confirms it. */
  function newSessionHere(project = here()): void {
    if (!project) return;
    const opener = document.createElement("button");
    Object.assign(opener.dataset, { action: "new-session", machine: project.machine });
    root.append(opener);
    opener.click();
    opener.remove();
    if (!project.path) return;
    el("open-folder-action").click();
    el<HTMLInputElement>("directory-browser-path").value = project.path;
    el<HTMLFormElement>("directory-browser-path-form").requestSubmit();
  }

  /** Passive, like looking at the next row. */
  function step(offset: number): void {
    const project = here();
    if (!project) return;
    const spot = spotOf(project.key);
    if (spot.tab === "terminals") {
      const chips = [...before.querySelectorAll<HTMLElement>(".ws-chip[data-act]")];
      const next = chips[chips.findIndex(chip => chip.hasAttribute("aria-current")) + offset];
      if (next) { act(next); focusKey(next.dataset.k!); }
      return;
    }
    const rows = [...before.querySelectorAll<HTMLElement>("[data-session-id]"), ...pane.root.hidden ? [] : [pane.root], ...after.querySelectorAll<HTMLElement>("[data-session-id]")];
    const next = rows[pane.root.hidden ? offset > 0 ? 0 : rows.length - 1 : rows.indexOf(pane.root) + offset];
    if (spot.tab !== "overview" || !next?.dataset.sessionId) return;
    select({ sessionId: next.dataset.sessionId, machine: next.dataset.machine! });
    pane.focus();
    reveal();
  }

  const shortcuts: Readonly<Record<string, () => void>> = {
    j: () => step(1),
    k: () => step(-1),
    n: () => {
      const next = pane.root.hidden ? null : pane.root.querySelector<HTMLElement>(".brief-next");
      if (next) next.click();
      else {
        const [first] = requestsOf(everything()).flatMap(({ project, session }) => targetOf(project, session) ?? []);
        if (first) review(first);
      }
    },
    o: () => {
      const project = here(), spot = project && spotOf(project.key);
      const target = spot?.tab === "terminals" ? spot.terminal : spot?.tab === "overview" ? spot.target : null;
      if (target) pane.open(target);
    },
    p: () => {
      const project = here(), spot = project && spotOf(project.key);
      if (spot?.tab === "terminals" && spot.terminal) pin(spot.terminal);
    },
    i: () => act(nav.querySelector('[data-act="home"]')!),
    "/": () => search.focus(),
  };
  for (const [index, tab] of (["overview", "terminals", "activity"] as const).entries()) {
    (shortcuts as Record<string, () => void>)[index + 1] = () => tabs.querySelector<HTMLElement>(`[data-tab="${tab}"]`)?.click();
  }

  document.addEventListener("keydown", event => {
    // Single letters belong to whatever is being typed in, and to every dialog and other view.
    if (root.dataset.view === "tree" || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.repeat && event.key !== "j" && event.key !== "k"
      || !useKeys.checked || phone.matches || !home() || !root.dataset.view || root.dataset.view === "list" || sessionsView.inert
      || document.querySelector("dialog[open]") || event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches("input, textarea, select"))) return;
    const run = event.key === "?" ? () => keys.showModal() : Object.hasOwn(shortcuts, event.key) ? shortcuts[event.key] : undefined;
    if (!run) return;
    event.preventDefault();
    run();
  });

  root.addEventListener("click", event => {
    const control = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-k]") : null;
    if (control) lastFocus = control.dataset.k!;
    const action = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-act]") : null;
    if (action) act(action);
  });
  root.addEventListener("focusin", event => {
    const key = (event.target as HTMLElement).dataset.k;
    if (key) lastFocus = key;
  });
  scroller.addEventListener("scroll", () => { if (!away) scrolls.set(drawn, scroller.scrollTop); }, { passive: true });
  el("inbox-projects").addEventListener("click", () => setHome("projects"));
  useKeys.checked = stored(KEYS_KEY) === "1";
  useKeys.addEventListener("change", () => store(KEYS_KEY, useKeys.checked ? "1" : "0"));
  keys.addEventListener("keydown", event => event.stopPropagation());

  // A native modal receives clicks on its backdrop. Dismiss only terminal review surfaces,
  // never confirmations, and focus without replaying the press or enabling mobile input.
  const terminal = el("workspace-terminal-region");
  function terminalBackdrop(event: MouseEvent): HTMLElement | null {
    const overlay = event.target;
    if (!(overlay instanceof HTMLElement) || !overlay.matches("#tree-dismiss, #drawer-backdrop, #inbox-dialog, #tree-requests, .continuation-dialog")
      || el("terminal-view").inert) return null;
    const containsPress = (element: Element): boolean => {
      const box = element.getBoundingClientRect();
      return event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom;
    };
    if (overlay instanceof HTMLDialogElement && containsPress(overlay)) return null;
    return [...terminal.querySelectorAll("#desktop-terminal-container canvas, .grid-cell canvas")].some(containsPress) ? overlay : null;
  }
  // A selection that started inside the Plan can end with a click on its backdrop.
  let pressed: HTMLElement | null = null;
  document.addEventListener("pointerdown", event => { pressed = terminalBackdrop(event); }, true);
  document.addEventListener("pointercancel", () => { pressed = null; }, true);
  document.addEventListener("click", event => {
    const overlay = pressed;
    pressed = null;
    if (!overlay || terminalBackdrop(event) !== overlay) return;
    // Full Plan can sit above a review sheet. Neither close should invoke an action.
    if (overlay instanceof HTMLDialogElement) {
      overlay.close();
      el<HTMLDialogElement>("inbox-dialog").close();
      host.closeDrawer();
      if (!el("tree-panel").hidden) el("tree-close").click();
    }
    terminal.querySelector<HTMLTextAreaElement>(".grid-focused textarea, #desktop-terminal-container textarea")?.focus({ preventScroll: true });
  }, true);

  // Leaving a terminal replays the entry below it. A button that names another place must win over that entry.
  function rememberReturn(): void {
    if (tree && !tree.overview) history.replaceState({ ...history.state, workspace: undefined }, "");
    else remember(false);
  }

  function leaveTo(next: Route): void {
    leaving = history.state?.wolfpackTerminal === true;
    route = next;
    if (!leaving) rememberReturn();
  }
  for (const id of ["inbox-home", "mobile-sessions"]) {
    el(id).addEventListener("click", () => {
      if (!home()) return;
      leaveTo(exit ?? { at: "home", key: "" });
      exit = null;
      lastFocus = "ws:title";
      pane.update();
    }, true);
  }
  crumb.addEventListener("mousedown", event => event.preventDefault());
  crumb.addEventListener("click", () => {
    const current = host.current(), project = current && projectOf(all, current);
    if (!project) return;
    const spot = spotOf(project.key);
    spot.target = spot.terminal = current;
    // The Inbox button owns the way back from a terminal, so take the same one.
    tree?.showOverview();
    exit = { at: "project", key: project.key };
    el("inbox-home").click();
  });
  window.addEventListener("popstate", event => {
    if (!home()) return;
    if (leaving) { leaving = false; rememberReturn(); return; }
    if (restore(event.state?.workspace)) {
      pane.update();
      if (phone.matches && !sessionsView.inert && route?.at === "home") focusKey("ws:title");
    }
  });
  // The phone does not update the Inbox behind another view, and keeps both views visible while they slide.
  new MutationObserver(() => { if (sessionsView.inert) away = true; }).observe(sessionsView, { attributeFilter: ["inert"] });
  for (const query of [phone, wide]) query.addEventListener("change", () => pane.update());

  el("inbox-projects").hidden = false;
  if (home()) el("ws-pane").append(pane.root);
  return {
    place, review,
    formatSnapshot(output, preview) {
      if (root.contains(output)) formatSnapshot(output, preview);
    },
    close() {
      if (!home()) return false;
      const spot = route?.at === "project" ? spotOf(route.key) : null;
      const closed = spot?.target;
      if (spot) spot.target = null;
      pane.select(null);
      shown = null;
      remember(false);
      pane.update();
      if (closed) focusKey((["review", "select"].map(kind => `ws:${kind}:${keyOf(closed)}`)).find(key => root.querySelector(`[data-k="${CSS.escape(key)}"]`)) ?? "ws:title");
      return true;
    },
  };
}
