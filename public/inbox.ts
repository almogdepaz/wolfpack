import type { sessionRuntimeUi } from "../src/agent-runtime-ui";
import { esc, escAttr } from "../src/html-escape";
import { SESSION_CARD_VIEW } from "./app-action-controller";
import type { showAppDialog } from "./app-dialog";
import type { continuationBadgeHtml } from "./continuation-badge";
import type { planView, PlanView } from "./continuation-decisions";
import { outsideFold } from "./fold-focus";
import { createInboxModel, createNextRequest, observedChanges, resolveTarget, sameTarget, hasFreshStatus, statusTime } from "./inbox-model";
import type { AttentionItem, AttentionKind, InboxClassification, InboxGroup, InboxSession, InboxTarget } from "./inbox-model";
import type { SessionInspectorTarget, SessionSnapshot } from "./session-inspector";
import { sessionIdentityId, sessionParentReference, sessionReviewed } from "./session-reference";
import type { sessionRequest } from "./session-triage";

type FetchApi<T> = (path: string, options: RequestInit | undefined, machine: string, interactive?: boolean) => Promise<T>;

/** The Inbox can mark an explicitly reviewed transition seen or saved, but cannot send terminal input. */
export interface InboxHost extends InboxClassification {
  api: FetchApi<unknown>;
  fetchApi: FetchApi<Response>;
  importBundle(name: "plan"): Promise<{ planView: typeof planView }>;
  showAppDialog: typeof showAppDialog;
  refreshMachineSessions(machine: string, force: boolean): Promise<unknown>;
  /** Ordinary Stop, including its confirmation. */
  killSession(session: string, event: Event, machine: string): void;
  badge: typeof continuationBadgeHtml;
  sessionRequest: typeof sessionRequest;
  sessionRuntimeUi: typeof sessionRuntimeUi;
  groups(): readonly InboxGroup[];
  /** The focused terminal session, or null outside the terminal view. */
  current(): InboxTarget | null;
  snapshot(sessionId: string, machine: string, signal: AbortSignal): Promise<SessionSnapshot>;
  inspect(target: SessionInspectorTarget, invoker: HTMLElement): void;
  /** Ordinary terminal navigation, including its acknowledgement. */
  open(session: string, machine: string): void;
  acknowledge(sessionId: string, machine: string): void;
  refresh(): void;
}

export interface Inbox {
  openTerminal(target: InboxTarget): void;
  /** Reconcile every Inbox surface with the current session groups. */
  update(): void;
}

interface Pinned extends InboxTarget {
  /** Last verified labels, kept so an unavailable target is still named. */
  name: string;
  machineName: string;
  needed: boolean;
  reviewed?: number;
  saving?: boolean;
  /** The last Keep for later or Remove from Later was not confirmed. */
  failed?: boolean;
}
type View = Pinned | "recent";

interface Preview {
  readonly target: InboxTarget;
  stamp: string;
  requestedAt: number;
  text: string | null;
  note: string;
}

interface Surface {
  readonly root: HTMLElement;
  /** Heading, text above the decision, everything below it, and Next. Only changed parts are replaced. */
  readonly parts: readonly HTMLElement[];
  /** Never rebuilt by a refresh, so no answer or button moves to another decision. */
  readonly slot: HTMLElement;
  readonly body: HTMLElement;
  readonly stack: View[];
  html: readonly string[];
  shown?: View;
  decision?: { readonly target: InboxTarget; stamp: string; view?: PlanView };
  /** The focused decision control was removed. Give focus to the title, unless the reader already moved on. */
  adrift?: boolean;
  displayed?: Preview;
  preview: Preview | null;
  request: AbortController | null;
}

/** No search text and no selected status, as serialized by `update`. */
const NO_FILTER = JSON.stringify(["", undefined]);
const NEED_FILTER = JSON.stringify(["", SESSION_CARD_VIEW.NEED]);
const PANE_MIN_WIDTH = 1100;
const PHONE_MAX_WIDTH = 768;
const PREVIEW_LINES = 16;
const REFRESH_MS = 5_000;
const CLOCK_SKEW_MS = 60_000;

const KIND_LABEL: Readonly<Record<AttentionKind, string>> = {
  blocked: "Plan blocked", stalled: "Agent stalled",
  decision: "Plan decision", input: "Needs input", failure: "Failed",
};

/** Fixed explanations live in index.html. */
function note(id: string): string {
  return document.querySelector<HTMLTemplateElement>("#inbox-notes")!.content.getElementById("note-" + id)?.textContent ?? "";
}

function planAttention(kind: AttentionKind | null): boolean {
  return kind === "decision" || kind === "blocked" || kind === "stalled";
}

function required<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing Inbox element: ${id}`);
  return element as T;
}

function ageText(time: number): string {
  const elapsed = Date.now() - time;
  // Machine clocks can differ. Do not turn a future time into an age.
  if (elapsed < -CLOCK_SKEW_MS) return `at ${new Date(time).toLocaleString()}`;
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  return minutes < 1_440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1_440)}d ago`;
}

function timeHtml(time: number): string {
  const date = new Date(time);
  return `<time datetime="${date.toISOString()}" title="${escAttr(date.toLocaleString())}">${esc(ageText(time))}</time>`;
}

function button(key: string, label: string, attributes = "", content = esc(label)): string {
  return `<button type="button" data-k="${escAttr(key)}" ${attributes}>${content}</button>`;
}

function targetAttributes(target: InboxTarget): string {
  return `data-session-id="${escAttr(target.sessionId)}" data-machine="${escAttr(target.machine)}"`;
}

function readTarget(element: HTMLElement): InboxTarget | null {
  const { sessionId, machine } = element.dataset;
  return sessionId ? { sessionId, machine: machine ?? "" } : null;
}

export function createInbox(host: InboxHost): Inbox {
  const { sessionRequest, sessionRuntimeState, sessionRuntimeUi } = host;
  const { attentionItems, attentionKind } = createInboxModel(host);
  function stateLabel(session: InboxSession): string {
    if (!hasFreshStatus(session)) return "Status unavailable";
    const label = sessionRuntimeUi(session).label;
    return label.charAt(0).toUpperCase() + label.slice(1);
  }

  /** What the session asks for, else what it reports. A reviewed request keeps its name. */
  function askLabel(session: InboxSession): string {
    return sessionRequest(session)?.label ?? stateLabel(session);
  }

  const list = required("session-list");
  const status = required("inbox-status");
  const home = required("inbox-home");
  const now = required("inbox-now");
  const plan = required("inbox-plan");
  const review = required<HTMLButtonElement>("inbox-review");
  const next = required<HTMLButtonElement>("inbox-next");
  const phone = required<HTMLButtonElement>("inbox-mobile");
  const recent = required<HTMLButtonElement>("inbox-recent");
  const dialog = document.createElement("dialog");
  dialog.id = "inbox-dialog";
  dialog.setAttribute("aria-labelledby", "inbox-dialog-title");
  document.body.append(dialog);

  const surface = (root: HTMLElement): Surface => {
    root.append(document.querySelector<HTMLTemplateElement>("#inbox-brief")!.content.cloneNode(true));
    const part = (name: string): HTMLElement => root.querySelector(`.brief-${name}`)!;
    return { root, parts: ["head", "top", "rest", "foot"].map(part), slot: part("plan"), body: part("body"), stack: [], html: [], preview: null, request: null };
  };
  const pane = surface(required("inbox-detail"));
  const sheet = surface(dialog);
  const requests = createNextRequest();
  let items: AttentionItem[] = [];
  /** The terminal under an open sheet. A review must not outlive it. */
  let anchor: InboxTarget | null = null;
  let returnTo = "";
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let choosing = false;
  let lastBadge = "";
  let lastScope = "";
  let wasDashboard = false;

  const announce = (message: string): void => { status.textContent = message; };
  const dashboard = (): boolean => required("sessions-view").classList.contains("visible") && !list.hidden;
  const paneFits = (): boolean => innerWidth >= PANE_MIN_WIDTH && dashboard();
  const multiMachine = (): boolean => host.groups().length > 1;

  function pin(target: InboxTarget): Pinned | null {
    const { session, group } = resolveTarget(host.groups(), target);
    return session ? { machine: target.machine, sessionId: target.sessionId, name: session.name,
      machineName: group.machine.name, needed: attentionKind(session) !== null } : null;
  }

  // ── Actions. Each one resolves its machine and UUID again before it acts. ──

  function openTerminal(target: InboxTarget, name = "The session"): void {
    const { session } = resolveTarget(host.groups(), target);
    if (!session) { update(); announce(`${name} is no longer available.`); return; }
    if (dialog.open) dialog.close();
    if (!sameTarget(host.current(), target)) host.open(session.name, target.machine);
  }

  /** The label named this request, so a finished or replaced one must not open. */
  function openNext(control: HTMLElement): void {
    const target = readTarget(control);
    items = attentionItems(host.groups());
    const item = items.find(candidate => sameTarget(candidate, target));
    if (!item) { update(); announce("That request is no longer waiting."); return; }
    requests.visit(items, item);
    openTerminal(item, item.session.name);
  }

  // Only explicit review navigation comes here. Auto-selection and refresh stay passive.
  function viewed(pinned: Pinned, item: AttentionItem | undefined): void {
    const session = item?.session ?? resolveTarget(host.groups(), pinned).session;
    if (!session?.runtimeState?.unseen || planAttention(attentionKind(session, true))) return;
    // Recent changes also lists non-requests. Only explicit result reviews retire those updates.
    const state = sessionRuntimeState(session);
    if (!item && state !== "done" && state !== "failed") return;
    pinned.reviewed = session.runtimeState.transitionSequence;
    host.acknowledge(pinned.sessionId, pinned.machine);
  }

  function show(view: Surface, target: InboxTarget, replace: boolean): void {
    const pinned = pin(target);
    if (!pinned) { update(); announce("That session is no longer available."); return; }
    const previous = view.stack.at(-1);
    if (replace && previous && previous !== "recent") {
      // Leaving the initial selection counts for navigation, not acknowledgement.
      const item = items.find(candidate => sameTarget(candidate, previous));
      if (item) requests.seen(item, items);
    }
    if (replace) view.stack.length = 0;
    const prior = view.stack.findIndex(entry => entry !== "recent" && sameTarget(entry, target));
    if (prior >= 0) view.stack.length = prior;
    view.stack.push(pinned);
    const item = items.find(candidate => sameTarget(candidate, target));
    if (item) requests.visit(items, item);
    update();
    viewed(pinned, item);
    announce(`Showing ${pinned.name} on ${pinned.machineName}.`);
  }

  function openSheet(view: View, focusAfter: string): void {
    sheet.stack.splice(0, sheet.stack.length, view);
    anchor = host.current();
    returnTo = focusAfter;
    render(sheet);
    dialog.showModal();
    focusTitle(sheet);
    clearInterval(refreshTimer);
    if (anchor && innerWidth <= PHONE_MAX_WIDTH) {
      // The dashboard already polls. Phones do not poll behind a terminal.
      host.refresh();
      refreshTimer = setInterval(() => { if (document.visibilityState === "visible") host.refresh(); }, REFRESH_MS);
    }
  }

  function openBrief(target: InboxTarget, focusAfter: string): void {
    const pinned = pin(target);
    if (!pinned) { update(); announce("That session is no longer available."); return; }
    const item = items.find(candidate => sameTarget(candidate, target));
    if (item) requests.seen(item, items);
    openSheet(pinned, focusAfter);
    viewed(pinned, item);
  }

  /** Save or remove only the reviewed transition, on its own machine. */
  async function keep(top: Pinned, saved: boolean): Promise<void> {
    const { session } = resolveTarget(host.groups(), top);
    const transitionSequence = session?.runtimeState?.transitionSequence;
    if (top.saving || !session || !sessionReviewed(session)) return;
    top.saving = true;
    top.failed = false;
    update();
    try {
      await host.api("/agent-runtime-state/ack", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: top.sessionId, transitionSequence, keep: saved }) }, top.machine, false);
    } catch { top.failed = true; }
    // Supersede a list read that started before the write. An uncertain write is never repeated.
    await host.refreshMachineSessions(top.machine, true).catch(() => { top.failed = true; });
    top.saving = false;
    update();
  }

  /** Keep one mounted decision per request. Once its controls are shown, a changed request disables them instead of
   * swapping them under the reader. Without a live owner that still asks, nothing here can be approved, even from an
   * open confirmation. */
  function updateDecision(view: Surface, target: Pinned | null, session?: InboxSession): void {
    const plan = session && attentionKind(session) === "decision" ? session.continuation : undefined;
    const current = view.decision;
    // The first Plan here is the one that the heading asks for.
    const open = plan?.records.filter(record => record.openDecisions) ?? [];
    const stamp = JSON.stringify([open.map(record => [record.id, record.openDecisions]), plan?.request]);
    if (current && plan && sameTarget(current.target, target) && (current.stamp === stamp || current.view?.changed())) return;
    // A confirmation above this surface returns focus to the control that is removed here.
    view.adrift = !!target && (view.adrift || view.slot.contains(document.activeElement) || !!current && !!otherDialog(view));
    view.slot.replaceChildren();
    view.decision = undefined;
    if (!target || !plan) return;
    const mounted: NonNullable<Surface["decision"]> = view.decision = { target, stamp };
    const { machine, sessionId } = target;
    const refreshSessions = (): Promise<unknown> => host.refreshMachineSessions(machine, true).catch(() => {});
    view.slot.textContent = note("loading");
    host.importBundle("plan").then(module => {
      if (view.decision !== mounted) return;
      const root = document.querySelector<HTMLTemplateElement>("#plan-inline")!.content.firstElementChild!.cloneNode(true) as HTMLElement;
      const latest = root.querySelector("button")!;
      latest.onclick = async () => {
        // The heading comes from the session list, so read that first.
        await refreshSessions();
        if (view.decision !== mounted) return;
        view.decision = undefined;
        view.adrift = true;
        update();
      };
      view.slot.replaceChildren(root);
      mounted.view = module.planView({ root, home: root.querySelector("p")!, asked: plan.request?.decisionId ?? null, isOpen: () => root.isConnected,
        recorded: message => { announce(message); void refreshSessions(); }, outdated: () => { latest.hidden = false; } },
        { machine, sessionId, continuationRecords: open.map(record => record.id).join() },
        host.api, host.showAppDialog, resolveTarget(host.groups(), target).group, host.fetchApi);
    }).catch(() => { if (view.decision === mounted) view.slot.textContent = note("unavailable"); });
  }

  function otherDialog(view: Surface): Element | undefined {
    return [...document.querySelectorAll("dialog[open]")].find(open => open !== view.root);
  }

  /** Focus the first of these that can take it. */
  function returnFocus(preventScroll: boolean, ...targets: (HTMLElement | null)[]): void {
    for (const target of targets) {
      const control = outsideFold(target);
      control?.focus({ preventScroll: preventScroll && control === target });
      if (control && document.activeElement === control) return;
    }
  }

  function focusTitle(view: Surface): void {
    view.root.querySelector<HTMLElement>('[data-k="title"]')?.focus({ preventScroll: true });
  }

  function act(view: Surface, control: HTMLButtonElement, event: Event): void {
    const action = control.dataset.k!.split(":")[0]!;
    const top = view.stack.at(-1);
    const target = readTarget(control);
    if (action === "close") closeSurface(view);
    else if (action === "back") { view.stack.pop(); update(); focusTitle(view); }
    else if (action === "open" && top && top !== "recent") openTerminal(top, top.name);
    else if (action === "open-next") openNext(control);
    else if (action === "later" && top && top !== "recent") void keep(top, control.dataset.keep === "true");
    else if (action === "stop" && top && top !== "recent") {
      const { session } = resolveTarget(host.groups(), top);
      if (session) host.killSession(session.name, event, top.machine);
    }
    else if (action === "inspect" && target) {
      const { session } = resolveTarget(host.groups(), target);
      if (session) host.inspect({ session: session.name, sessionId: target.sessionId, machine: target.machine }, control);
      else update();
    } else if ((action === "show" || action === "next") && target) {
      show(view, target, action === "next");
      focusTitle(view);
    }
  }

  function closeSurface(view: Surface): void {
    if (view === sheet) { dialog.close(); return; }
    const top = view.stack.at(-1);
    view.stack.length = 0;
    update();
    if (top && top !== "recent") {
      // Next can open a folded child with no row of its own.
      const session = resolveTarget(host.groups(), top).session;
      const parent = session && sessionParentReference(session)?.wolfpackSessionId;
      returnFocus(false, rowFor(top), parent ? rowFor({ machine: top.machine, sessionId: parent }) : null, required("dashboard-search"));
    }
  }

  function rowSelector(target: InboxTarget): string {
    return `#session-list .card-open[data-session-id="${CSS.escape(target.sessionId)}"][data-machine="${CSS.escape(target.machine)}"]`;
  }
  const rowFor = (target: InboxTarget): HTMLElement | null => document.querySelector<HTMLElement>(rowSelector(target));

  const visibleRow = (item: InboxTarget): boolean => !!rowFor(item)?.closest(".attention .card:not([hidden])");

  // ── Rendering ──

  function previewStamp(session: InboxSession): string {
    return JSON.stringify([session.lastLine, session.runtimeState?.transitionSequence]);
  }

  /** One bounded read per change. A snapshot neither attaches nor acknowledges. */
  function loadPreview(view: Surface, target: InboxTarget, session: InboxSession): void {
    const stamp = previewStamp(session);
    let preview = view.preview;
    if (!preview || !sameTarget(preview.target, target)) {
      view.request?.abort();
      view.request = null;
      preview = view.preview = { target, stamp: "", requestedAt: 0, text: null, note: "Loading screen preview…" };
    }
    if (view.request || preview.stamp === stamp || Date.now() - preview.requestedAt < REFRESH_MS) return;
    const current = preview;
    const request = view.request = new AbortController();
    current.requestedAt = Date.now();
    void host.snapshot(target.sessionId, target.machine, request.signal).then(snapshot => {
      if (snapshot.sessionId !== target.sessionId) throw new Error("snapshot identity mismatch");
      current.stamp = stamp;
      current.text = snapshot.text.trimEnd().split("\n").slice(-PREVIEW_LINES).join("\n");
      const captured = Date.parse(snapshot.capturedAt);
      current.note = Number.isFinite(captured) ? `Screen at ${new Date(captured).toLocaleTimeString()}, not live` : "Screen preview, not live";
    }).catch(() => {
      current.text = null;
      current.note = "Screen preview unavailable. Last known line:";
    }).finally(() => {
      if (view.request !== request) return;
      view.request = null;
      if (view.preview === current) render(view);
    });
  }

  function previewHtml(preview: Preview | null, session: InboxSession): string {
    const text = preview?.text ?? session.lastLine ?? "";
    return `<section class="brief-preview"><h3>Screen</h3><p class="brief-note">${esc(preview?.note ?? "")}</p>${text
      ? `<pre tabindex="0" data-k="preview" aria-label="Screen preview">${esc(text)}</pre>`
      : `<p class="brief-note">No output seen.</p>`}</section>`;
  }

  function relatedHtml(group: InboxGroup, session: InboxSession, target: InboxTarget): string {
    const parent = sessionParentReference(session)?.wolfpackSessionId;
    const related = group.sessions.flatMap(candidate => {
      const sessionId = sessionIdentityId(candidate);
      if (!sessionId || sessionId === target.sessionId) return [];
      const relation = sessionId === parent ? "Parent" : sessionParentReference(candidate)?.wolfpackSessionId === target.sessionId ? "Child" : "";
      return relation ? [{ candidate, relation, id: { machine: target.machine, sessionId } }] : [];
    });
    if (!related.length) return "";
    return `<section><h3>Related sessions</h3><ul class="brief-related">${related.map(({ candidate, relation, id }) => {
      return `<li>${button(`show:${id.sessionId}`, "", `class="brief-link" ${targetAttributes(id)}`,
        `<strong>${esc(candidate.name)}</strong><small>${relation} · ${esc(askLabel(candidate))}</small>`)}${
        button(`inspect:${id.sessionId}`, "Peek", `${targetAttributes(id)} aria-label="Peek at ${escAttr(candidate.name)}"`)}</li>`;
    }).join("")}</ul></section>`;
  }

  // Folded requests have no row. Search unfolds matches.
  function inScope(item: AttentionItem): boolean {
    return lastScope === NEED_FILTER || visibleRow(item);
  }

  function nextHtml(from: InboxTarget): string {
    const item = requests.peek(dashboard() && lastScope !== NO_FILTER ? items.filter(inScope) : items, from);
    if (!item) return "";
    // Under a terminal, Next means the next terminal. On the dashboard it means the next brief.
    const [key, label] = anchor && dialog.open || host.current() ? ["open-next", "Open next: "] : ["next", "Next: "];
    const ask = sessionRequest(item.session)!;
    return button(key!, "", `class="brief-next" ${targetAttributes(item)}`,
      `<span>${label}<strong>${esc(ask.text || item.session.name)}</strong></span><small>${ask.label} · ${ask.text ? `${esc(item.session.name)} · ` : ""}${esc(item.machineName)}</small>`);
  }

  function titleHtml(view: Surface, title: string, subtitle: string): string {
    return `<h2 id="${view.root.id}-title" data-k="title" tabindex="-1">${esc(title)}</h2><p class="brief-where">${subtitle}</p>`;
  }

  /** Always in view. A request can be long, so its title scrolls with the rest instead. */
  function headHtml(view: Surface, content: string): string {
    return `${view.stack.length > 1 ? button("back", "Back") : ""}<div>${content}</div>${
      button("close", "Close", 'class="brief-close" aria-label="Close"', '<span aria-hidden="true">×</span>')}`;
  }

  function briefHtml(view: Surface, pinned: Pinned): string[] {
    const { status: availability, session, group } = resolveTarget(host.groups(), pinned);
    const foot = nextHtml(pinned);
    const actions = (primary: string, disabled = ""): string => `${button("open", "Open terminal", `${primary && 'class="primary"'}${disabled}`)}${
      button("inspect", "Inspect screen", `${targetAttributes(pinned)}${disabled}`)}`;
    if (!session) {
      view.request?.abort();
      view.request = view.preview = null;
      return [headHtml(view, '<p class="brief-kind">Unavailable</p>'),
        `${titleHtml(view, pinned.name, esc(pinned.machineName))}<p class="brief-why">${availability === "offline" ? `${esc(pinned.machineName)} ${note("offline")}` : note("gone")}</p>`,
        `<div class="brief-actions">${actions("primary", " disabled")}</div>`, foot];
    }
    pinned.name = session.name;
    pinned.machineName = group.machine.name;
    const kind = attentionKind(session, true);
    const decision = kind === "decision";
    if (decision || kind === "input") pinned.needed = true;
    // The terminal under this sheet already shows its screen, so only add what it does not.
    const underneath = view === sheet && sameTarget(anchor, pinned);
    if (!underneath) loadPreview(view, pinned, session);
    const ask = sessionRequest(session);
    const reviewed = sessionReviewed(session);
    const asked = decision ? Date.parse(session.continuation?.request?.openedAt ?? "") : statusTime(session);
    // A decision can wait behind any runtime state, so name both.
    const label = `${ask?.label ?? (kind ? KIND_LABEL[kind] : stateLabel(session))}${planAttention(kind) ? ` · Agent ${stateLabel(session).toLowerCase()}`
      : ask && reviewed ? " · Seen, still waiting" : ""}`;
    const eyebrow = `<p class="brief-kind" data-kind="${kind ?? "none"}">${esc(label)}</p>`;
    const agent = session.identity?.agentKind;
    const where = `${ask?.text ? `<strong>${esc(session.name)}</strong> · ` : ""}${esc(group.machine.name)}${agent ? ` · ${esc(agent)}` : ""}${
      asked ? ` · ${decision ? "Asked" : "Status changed"} ${timeHtml(asked)}` : ""}`;
    const why = kind === "input" ? note(!ask?.text ? "snapshot" : reviewed ? "seen" : "input")
      : kind ? note(kind)
      : session.continuation?.unavailable ? note("plan")
      : !hasFreshStatus(session) ? note("stale")
      : pinned.reviewed && pinned.reviewed === session.runtimeState?.transitionSequence ? note("reviewed")
      : pinned.needed ? `${session.name} no longer needs you.` : note("quiet");
    const goal = session.continuation?.headline;
    // Each card then names its own Plan.
    const several = decision && session.continuation!.records.filter(record => record.openDecisions).length > 1;
    const badge = host.badge(session.continuation, pinned.machine, pinned.sessionId, "Full Plan");
    const kept = session.runtimeState?.laterSequence === session.runtimeState?.transitionSequence;
    const later = !decision && reviewed && (kept || kind || sessionRuntimeState(session) === "done")
      ? button("later", kept ? "Remove from Later" : "Keep for later", `data-keep="${!kept}"${pinned.saving ? " disabled" : ""}`) : "";
    const controls = (underneath ? badge : planAttention(kind) ? badge + actions("") : actions("primary") + badge) + later;
    return [headHtml(view, eyebrow),
      `${titleHtml(view, ask?.text || session.name, where)}${why && `<p class="brief-why">${esc(why)}</p>`}${goal && goal !== ask?.text && !several ? `<p class="brief-goal"><span>Plan</span> ${esc(goal)}</p>` : ""}`,
      `${controls && `<div class="brief-actions">${controls}</div>`}${pinned.failed ? `<p class="brief-why" role="alert">${note("later")}</p>` : ""}${
        underneath ? "" : previewHtml(view.preview, session)}${relatedHtml(group, session, pinned)}${button("stop", "Stop session…", 'class="brief-stop"')}`, foot];
  }

  function recentHtml(view: Surface): string[] {
    const offline = host.groups().filter(group => !group.online);
    const rows = observedChanges(host.groups()).map(change => {
      const facts = change.latest === null ? ["No time recorded"] : [
        change.status === null ? "Status time not available" : `Status changed ${timeHtml(change.status)}`,
        change.output !== null ? `Last output seen ${timeHtml(change.output)}`
          : change.outputAvailable ? "Output time unavailable" : "Output time not available from this machine",
      ];
      return `<li>${button(`show:${change.machine}:${change.sessionId}`, "", `class="brief-link" ${targetAttributes(change)}`,
        `<strong class="recent-name">${esc(change.session.name)}</strong><small class="brief-kind" data-kind="${attentionKind(change.session) ?? "none"}">${
          esc(askLabel(change.session))} · ${esc(change.machineName)}</small><small>${facts.join(" · ")}</small>`)}</li>`;
    }).join("");
    return [headHtml(view, titleHtml(view, "Recent changes", note("recent"))), offline.map(group => `<p class="brief-why">${esc(group.machine.name)} ${note("unlisted")}</p>`).join(""),
      rows ? `<ul class="brief-related">${rows}</ul>` : `<p class="brief-why">${note("none")}</p>`, ""];
  }

  function render(view: Surface): void {
    const top = view.stack.at(-1);
    const pinned = top && top !== "recent" ? top : null;
    // Check the mounted decision even under its own confirmation.
    updateDecision(view, pinned, pinned ? resolveTarget(host.groups(), pinned).session : undefined);
    // Do not replace the control that owns focus return for a dialog above this surface.
    if (otherDialog(view)) return;
    const active = document.activeElement;
    // A button in a dialog that just closed can still be the active element.
    const adrift = view.adrift && (!active?.getClientRects().length || active === document.body || active === view.root);
    view.adrift = false;
    const html = !top ? [] : top === "recent" ? recentHtml(view) : briefHtml(view, top);
    const focused = view.root.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const key = focused?.dataset.k ? `[data-k="${CSS.escape(focused.dataset.k)}"]` : ".continuation-badge";
    const offset = view.displayed === view.preview ? view.body.querySelector(".brief-preview pre")?.scrollTop : undefined;
    const screenChanged = html[2] !== view.html[2];
    for (const [index, part] of view.parts.entries()) if (html[index] !== view.html[index]) part.innerHTML = html[index] ?? "";
    view.html = html;
    view.displayed = view.preview?.text ? view.preview : undefined;
    if (view.shown !== top) view.body.scrollTop = 0;
    view.shown = top;
    // Start at the prompt, then leave the reader in control across status refreshes.
    const screen = screenChanged && view.body.querySelector(".brief-preview pre");
    if (screen) screen.scrollTop = offset ?? screen.scrollHeight;
    if (adrift) { focusTitle(view); return; }
    if (!focused || focused === view.root || focused.isConnected) return;
    const target = view.root.querySelector<HTMLElement>(key);
    if (target && !target.matches(":disabled")) target.focus({ preventScroll: true });
    else focusTitle(view);
  }

  /** Rows are rendered by the dashboard. Only their Inbox-specific labels belong here. */
  function updateRows(): void {
    // Search hides rows without a new list. Every row in Seen or Later is one request of its own.
    for (const toggle of list.querySelectorAll<HTMLElement>(".attention .session-group-toggle")) {
      const count = document.getElementById(toggle.getAttribute("aria-controls")!)!.querySelectorAll(".card:not([hidden])").length;
      toggle.setAttribute("aria-description", `${count} ${count === 1 ? "session" : "sessions"}`);
      toggle.querySelector<HTMLElement>("small")!.dataset.count = String(count);
    }
    const selected = pane.root.hidden ? null : pane.stack.at(-1);
    for (const card of list.querySelectorAll<HTMLElement>(".attention .card")) {
      const open = card.querySelector<HTMLElement>(".card-open");
      const target = open && readTarget(open);
      if (!open || !target) continue;
      // A reviewed or quiet family member has no request, but its brief can be open.
      if (selected !== "recent" && sameTarget(selected, target)) open.setAttribute("aria-current", "true");
      else open.removeAttribute("aria-current");
      let age = card.querySelector<HTMLElement>(".card-age");
      const { session } = resolveTarget(host.groups(), target);
      if (!session || !sessionRequest(session)) { age?.remove(); continue; }
      if (!age) {
        age = document.createElement("span");
        age.className = "card-age";
        card.querySelector(".card-info")?.append(age);
      }
      const asked = attentionKind(session) === "decision" ? Date.parse(session.continuation?.request?.openedAt ?? "") : statusTime(session);
      const text = asked ? ageText(asked).replace(" ago", "") : "";
      if (age.textContent !== text) age.textContent = text;
    }
  }

  function updateBar(current: InboxTarget | null): void {
    const count = items.length;
    home.querySelector("b")!.textContent = count ? String(count) : "";
    home.setAttribute("aria-label", count ? `Inbox, ${count} need you` : "Inbox");
    const { session, group } = current ? resolveTarget(host.groups(), current) : { session: undefined, group: undefined };
    phone.hidden = review.hidden = !session;
    const kind = session ? attentionKind(session) : null;
    now.dataset.kind = kind ?? "none";
    now.textContent = session && group ? [session.name, multiMachine() ? group.machine.name : "", askLabel(session)].filter(Boolean).join(" · ") : "";
    const badge = session && current ? host.badge(session.continuation, current.machine, current.sessionId) : "";
    if (lastBadge !== badge) {
      const focused = plan.contains(document.activeElement);
      plan.innerHTML = lastBadge = badge;
      if (focused) home.focus({ preventScroll: true });
    }
    // A new UUID at the old name cannot use the attached terminal controller.
    if (current && !session) now.textContent = "Session unavailable. Reopen from Inbox.";
    const following = current && !session ? null : requests.peek(items, current);
    next.hidden = !following;
    if (!following) return;
    next.dataset.sessionId = following.sessionId;
    next.dataset.machine = following.machine;
    next.querySelector("strong")!.textContent = following.session.name;
    next.querySelector("small")!.textContent = multiMachine() ? following.machineName : "";
    const ask = sessionRequest(following.session);
    next.title = `${ask?.label}: ${ask?.text || following.session.name} · ${following.session.name} on ${following.machineName}`;
  }

  /** On entry, show the most urgent request. Afterwards only the user moves the selection. */
  function choosePane(): void {
    const onDashboard = dashboard();
    if (onDashboard && !wasDashboard) choosing = true;
    wasDashboard = onDashboard;
    if (!onDashboard || !choosing || !host.groups().some(group => group.online)) return;
    choosing = false;
    const top = pane.stack.at(-1);
    if (top && top !== "recent" && items.some(item => sameTarget(item, top))) return;
    const item = items.find(visibleRow);
    const first = item && pin(item);
    pane.stack.splice(0, pane.stack.length, ...(first ? [first] : []));
  }

  function update(): void {
    items = attentionItems(host.groups());
    const current = host.current();
    const seen = current && items.find(item => sameTarget(item, current));
    if (seen) requests.seen(seen, items);
    if (dialog.open && (anchor ? !sameTarget(anchor, current) : current !== null)) dialog.close();
    choosePane();
    const scope = JSON.stringify([required<HTMLInputElement>("dashboard-search").value.trim(),
      document.querySelector<HTMLElement>("#dashboard-session-filter .selected")?.dataset.sessionCardView]);
    // The list row that opened this pane. Related sessions above it need no row of their own.
    const opened = pane.stack[0];
    if (opened && opened !== "recent" && !visibleRow(opened)) {
      const { session } = resolveTarget(host.groups(), opened);
      // Reading the last filtered item removes its row, not the brief being read.
      const read = opened.reviewed && opened.reviewed === session?.runtimeState?.transitionSequence
        && opened.reviewed === session.runtimeState.acknowledgedSequence;
      const folded = items.some(item => sameTarget(item, opened) && inScope(item));
      if (scope !== lastScope || (scope !== NO_FILTER && session && !read && !folded)) pane.stack.length = 0;
    }
    lastScope = scope;
    const visible = paneFits() && pane.stack.length > 0;
    pane.root.hidden = !visible;
    pane.root.parentElement!.classList.toggle("with-detail", visible);
    if (visible) render(pane);
    else if (!pane.stack.length) updateDecision(pane, null);
    if (dialog.open) render(sheet);
    updateRows();
    updateBar(current);
  }

  // ── Events. No keyboard shortcuts: the terminal owns its keys. ──

  for (const view of [pane, sheet]) view.root.addEventListener("click", event => {
    const control = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-k]") : null;
    if (control) act(view, control, event);
    else if (event.target === dialog) dialog.close();
  });
  list.addEventListener("click", event => {
    const open = event.target instanceof Element ? event.target.closest<HTMLElement>(".attention .card-open") : null;
    const target = open && readTarget(open);
    // Without a UUID, keep the ordinary terminal action.
    if (!target) return;
    event.stopPropagation();
    if (paneFits()) {
      show(pane, target, true);
      if (event.detail === 0) focusTitle(pane);
    } else openBrief(target, rowSelector(target));
  });
  // Keep Escape and typing away from the view under the sheet.
  dialog.addEventListener("keydown", event => event.stopPropagation());
  dialog.addEventListener("close", () => {
    // This event is queued. The reader can reopen the sheet first, and it must not clear that one.
    if (dialog.open) return;
    clearInterval(refreshTimer);
    sheet.request?.abort();
    sheet.request = sheet.preview = anchor = null;
    sheet.stack.length = 0;
    updateDecision(sheet, null);
    if (returnTo && (document.activeElement === document.body || dialog.contains(document.activeElement))) {
      returnFocus(true, document.querySelector<HTMLElement>(returnTo), recent);
    }
  });
  // `close` does not bubble. Catch up after any dialog that covered these surfaces.
  document.addEventListener("close", () => queueMicrotask(update), true);
  document.addEventListener("wolfpack-extension-scope-change", update);
  for (const control of [home, plan, review, next, phone]) {
    // Clicking the bar must not take focus from the terminal.
    control.addEventListener("mousedown", event => event.preventDefault());
  }
  const reviewCurrent = (event: Event): void => {
    const current = host.current();
    if (current) openBrief(current, `#${(event.currentTarget as HTMLElement).id}`);
  };
  review.addEventListener("click", reviewCurrent);
  phone.addEventListener("click", reviewCurrent);
  next.addEventListener("click", () => openNext(next));
  recent.addEventListener("click", () => openSheet("recent", "#inbox-recent"));
  recent.hidden = false;
  update();
  return { update, openTerminal };
}
