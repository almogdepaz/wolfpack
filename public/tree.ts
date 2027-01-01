import { MAX_GRID_CELLS } from "../src/grid-logic";
import type { InboxHost } from "./inbox";
import type { InboxSession, InboxTarget } from "./inbox-model";
import type { ReviewActions } from "./workspace";
import type { Project } from "./workspace-model";

type Panel = "plan" | "agents" | null;
interface SharedViews {
  esc: typeof import("../src/html-escape").esc;
  escAttr: typeof import("../src/html-escape").escAttr;
  sessionTier: typeof import("../src/agent-runtime-ui").sessionTier;
  sessionIdentityId: typeof import("./session-reference").sessionIdentityId;
  sessionParentReference: typeof import("./session-reference").sessionParentReference;
  sameTarget: typeof import("./inbox-model").sameTarget;
  updatePlan(project: Project, spot: { tab: "plan"; target: InboxTarget }, panel: HTMLElement): void;
  newSessionHere(project: Project): void;
  machinesHtml(): string;
  paint(node: HTMLElement, html: string): boolean;
  legacySession(project: Project, session: InboxSession, body: string, attrs?: string): string;
}
interface Family {
  project: Project;
  parent: InboxSession;
  id: string;
  children: InboxSession[];
}

const LAST_PARENT = "wolfpack-parents";
const MAX_RECENT = 32;
const el = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const button = (action: string, prefix: string, label: string, attrs: string): string =>
  `<button type="button" data-tree="${action}" ${attrs}>${prefix ? `<span class="visually-hidden">${prefix} </span>` : ""}${label}</button>`;

/** Most recent first. Storage can suggest a button but can never open a terminal. */
function recentParents(): Map<string, string> {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(LAST_PARENT) ?? "[]");
    if (Array.isArray(rows)) return new Map(rows.slice(0, MAX_RECENT).filter(row =>
      Array.isArray(row) && row.length === 2 && row.every(value => typeof value === "string")));
  } catch { /* Unavailable or malformed preferences: use this visit only. */ }
  return new Map();
}

export function createTree(host: InboxHost, inbox: ReviewActions, shared: SharedViews) {
  const home = el("tree-start"), resume = el<HTMLButtonElement>("tree-resume");
  const rail = el("tree-rail"), nav = el("tree-projects"), bar = el("tree-bar");
  const working = el("tree-working"), stop = el("tree-stop");
  const addLabel = el("new-session-content").innerHTML;
  const folderIcon = el("inbox-projects").querySelector("svg")!.outerHTML;
  const picker = el<HTMLDialogElement>("tree-switcher"), requests = el<HTMLDialogElement>("tree-requests");
  const panel = el("tree-panel"), progress = el("tree-progress"), workers = el("tree-workers");
  const back = document.querySelector<HTMLButtonElement>(".tree-return")!;
  const phone = matchMedia("(max-width: 768px)");
  let recent = recentParents();
  let overview = !!history.state?.workspace;
  let projects: readonly Project[] = [];
  let roots: Family[] = [];
  let active: ReturnType<typeof selection>;
  let selected: Panel = null;
  let choosing = "";
  let timer: ReturnType<typeof setInterval> | undefined;

  const { esc, escAttr, sessionIdentityId, sessionParentReference, sameTarget } = shared;
  const targetAttrs = (machine: string, id: string): string => `data-machine="${escAttr(machine)}" data-id="${escAttr(id)}"`;

  /** The order comes from projectDelegationSessions. Never promote an orphan or join a child by name. */
  function families(project: Project, other: string[]): Family[] {
    const result: Family[] = [];
    const byId = new Map<string, Family>();
    for (const { session, role, parent } of project.rows) {
      const id = sessionIdentityId(session);
      let family = parent && byId.get(parent.wolfpackSessionId);
      if (id && role === "root") {
        family = { project, parent: session, id, children: [] };
        result.push(family);
      } else if (id && family) family.children.push(session);
      else {
        const body = member(session, (parent ? "Missing parent · " : "") + context(project, session));
        other.push(id ? button("worker", "Open worker", body, targetAttrs(project.machine, id)) : shared.legacySession(project, session, body));
        continue;
      }
      byId.set(id, family);
    }
    return result;
  }

  function paint(node: HTMLElement, html: string): void {
    const focused = document.activeElement;
    if (shared.paint(node, html) && focused instanceof HTMLButtonElement && !focused.isConnected) {
      const key = focused.dataset;
      const button = Array.from(node.querySelectorAll("button")).find(({ dataset }) =>
        dataset.tree === key.tree && dataset.machine === key.machine && dataset.id === key.id && dataset.session === key.session && dataset.action === key.action);
      button?.focus({ preventScroll: true });
    }
  }

  function remember(family: Family): void {
    const key = family.project.key;
    if (recent.keys().next().value === key && recent.get(key) === family.id) return;
    recent.delete(key);
    recent = new Map([[key, family.id], ...recent]);
    if (recent.size > MAX_RECENT) recent.delete([...recent.keys()].pop()!);
    try { localStorage.setItem(LAST_PARENT, JSON.stringify([...recent])); } catch { /* Visit only. */ }
  }

  const icon = (session: InboxSession) => host.harnessIconHtml(session.identity?.agentKind);

  function member(session: InboxSession, detail = ""): string {
    const ui = host.sessionRuntimeUi(session);
    return `<i class="tree-dot ${ui.dot}" aria-hidden="true"></i><span>${esc(session.name)}${detail ? `<small>${esc(detail)}</small>` : ""}</span>${icon(session)}${detail ? "" : `<small>${esc(ui.label)}</small>`}${
      host.sessionAttention(session, true) ? '<b title="Needs you">!</b>' : ""}`;
  }

  // toggleGrid addresses panes by name. Never toggle an older occupant of that name.
  function gridAction(current: ReturnType<InboxHost["current"]>, target: InboxTarget, name: string) {
    if (!current || phone.matches) return "";
    const panes = host.grid() ?? [];
    const pane = panes.find(p => p.machine === target.machine && p.session === name);
    if (pane && pane.sessionId !== target.sessionId) return "";
    const count = panes.filter(p => !p._collapsed).length;
    if (pane && !pane._collapsed) return count > 1 ? "remove" : "";
    return !sameTarget(current, target) && (pane || count < MAX_GRID_CELLS) ? "add" : "";
  }

  function row(project: Project, session: InboxSession, open: string, target?: InboxTarget): string {
    const attrs = targetAttrs(project.machine, sessionIdentityId(session)!);
    const action = (kind: string, text: string, title: string) =>
      button(kind, "", text, `${attrs} title="${escAttr(title)}" aria-label="${escAttr(title)}"`);
    const mode = target && active && gridAction(active.target, target, session.name);
    const grid = !mode ? "" : mode === "remove" ? action(mode, "−", `Remove ${session.name} from grid`)
      : action(mode, "+", `Add ${session.name} to grid`);
    return `<div class="tree-row">${open}${grid}${action("stop", "×", `Close session ${session.name} on ${project.machineName}`)}</div>`;
  }

  function sessionButton(project: Project, session: InboxSession, source: "working" | "family"): string {
    const target = { machine: project.machine, sessionId: sessionIdentityId(session)! };
    const current = sameTarget(active?.target, target);
    const worker = !!sessionParentReference(session);
    const pair = source === "family" && worker && !phone.matches && active && !host.grid() && active.family.parent === active.session;
    const detail = source === "working" ? context(project, session) : "";
    return row(project, session, button(pair ? "pair" : worker ? "worker" : "parent",
      pair ? "Open alongside parent" : worker ? "Open worker" : "Open parent", member(session, detail),
      targetAttrs(target.machine, target.sessionId) + (worker ? ' class="tree-child"' : "") + (current ? ' aria-current="page"' : "")), target);
  }

  function projectName(project: Project): string {
    return project.name + (project.hint ? ` · ${project.hint}` : "");
  }

  function context(project: Project, session: InboxSession): string {
    const parent = sessionParentReference(session);
    return `${projectName(project)}${parent ? ` / ${parent.wolfpackSessionName}` : ""} · ${project.machineName}`;
  }

  function renderWorking(): void {
    const rows = projects.flatMap(project => project.rows.flatMap(({ session }) =>
      sessionIdentityId(session) && shared.sessionTier(session) === "work" ? [sessionButton(project, session, "working")] : []));
    shared.paint(working.querySelector("span")!, String(rows.length));
    paint(working.querySelector("div")!, rows.join(""));
  }

  function workspaceRow({ parent, children, project, id }: Family): string {
    const tier = shared.sessionTier(parent);
    const ui = host.sessionRuntimeUi(parent);
    const running = children.filter(session => shared.sessionTier(session) === "work");
    const active = tier === "work" || running.length > 0;
    const count = children.length;
    const workers = count ? ` <small>${count} worker${count === 1 ? "" : "s"}</small>` : "";
    const names = running.length ? `<br><span>Working: ${running.map(s => icon(s) + "&nbsp;" + esc(s.name)).join(", ")}</span>` : "";
    const attention = tier !== "need" && host.sessionAttention(parent, true) ? "<b>Needs you</b><br>" : "";
    const status = `<i class="tree-dot ${ui.dot}" aria-hidden="true"></i>${running.length ? "Parent " : ""}${esc(ui.label)}`;
    return row(project, parent, button("parent", "Open parent",
      `<span>${esc(parent.name)}${workers}${names}</span><small>${attention}${status}</small>${icon(parent)}`,
      targetAttrs(project.machine, id) + (active ? ' class="running"' : "")));
  }

  function memberById(family: Family, id?: string) {
    return family.id === id ? family.parent : family.children.find(s => sessionIdentityId(s) === id);
  }

  function projectList(groups: Family[][], launch: boolean): string {
    return groups.map(group => {
      const { project } = group[0]!;
      const expanded = (family: Family) => active?.family === family || host.grid()?.some(p =>
        !p._collapsed && p.machine === project.machine && memberById(family, p.sessionId));
      const current = group.some(expanded);
      const previous = recent.has(project.key) ? group.find(family => family.id === recent.get(project.key)) : group[0];
      const label = `<span>${esc(projectName(project))}</span><small>${esc(project.machineName)}</small>`;
      const title = `title="${escAttr(project.path)}"`;
      const heading = launch ? `<h3 ${title}>${folderIcon}${label}</h3>` :
        button(previous ? "parent" : "choose", previous ? "Open project" : "Choose parent in",
          label, `class="tree-folder" ${title} ${targetAttrs(project.machine, previous?.id ?? project.key)}`);
      const list = launch ? group.map(workspaceRow).join("") : current || choosing === project.key ? group.map(family => {
        return sessionButton(project, family.parent, "family")
          + (expanded(family) ? family.children.map(session => sessionButton(project, session, "family")).join("") : "");
      }).join("") : "";
      const add = button("new", "", addLabel, `class="machine-add-btn" ${targetAttrs(project.machine, project.key)}
        aria-label="New session in ${escAttr(projectName(project))} on ${escAttr(project.machineName)}" title="New session"`);
      return `<section><div class="tree-heading">${heading}${add}</div>${list}</section>`;
    }).join("");
  }

  function renderRequests(): void {
    const open = projects.flatMap(project => project.rows.flatMap(({ session }) => {
      const id = sessionIdentityId(session);
      return id && host.sessionAttention(session, true) ? [{ project, session, id }] : [];
    })).sort((a, b) => host.compareSessionAttention(a.session, b.session));
    for (const control of [el("tree-inbox"), home.querySelector<HTMLElement>('[data-tree="inbox"] span')!]) {
      const label = open.length ? `Inbox (${open.length})` : "Inbox";
      if (control.textContent !== label) control.textContent = label;
    }
    if (!requests.open) return;
    paint(el("tree-questions"), open.map(({ project, session, id }) => {
      const request = host.sessionRequest(session);
      const seen = host.sessionAttention(session) ? "" : "Seen, still waiting · ";
      return button("review", "Review",
        `<strong>${esc(session.name)}</strong><small>${esc(project.name)} · ${esc(project.machineName)}</small><span>${seen}${esc(request?.text || request?.label || "Needs you")}</span>`,
        targetAttrs(project.machine, id));
    }).join("") || "<p>Nothing needs you.</p>");
  }

  function renderPanel(): void {
    panel.hidden = !active || !selected;
    el("tree-plan").setAttribute("aria-expanded", String(selected === "plan"));
    el("tree-agents").setAttribute("aria-expanded", String(selected === "agents"));
    if (!active || !selected) return;
    const { family, session, target } = active;
    const { project, id, parent, children } = family;
    const request = host.sessionRequest(parent);
    panel.querySelector("strong")!.textContent = session.name;
    progress.hidden = selected !== "plan";
    if (!progress.hidden) shared.updatePlan(project, { tab: "plan", target }, progress);
    const parentLink = session !== parent ? sessionButton(project, parent, "family") : "";
    paint(workers, `<h3>Agents</h3>${parentLink}${children.map(child => sessionButton(project, child, "family")).join("") || "<p>No workers yet.</p>"}${
      request ? button("review", "Review parent request", `<strong>${esc(request.label)}</strong> ${esc(request.text || "Review request")}`, targetAttrs(project.machine, id)) : ""}${
      children.length && !phone.matches ? button("grid", "", "Open family grid", targetAttrs(project.machine, id)) : ""}`);
  }

  // Keep the root for project navigation, but track the exact terminal for input and review.
  function selection(roots: Family[], target: ReturnType<InboxHost["current"]>) {
    if (!target) return undefined;
    for (const family of roots) {
      if (family.project.machine !== target.machine) continue;
      const session = memberById(family, target.sessionId);
      if (session) return { family, session, target };
    }
    return undefined;
  }

  function update(all: readonly Project[], current: ReturnType<InboxHost["current"]>, start: boolean): boolean {
    projects = all;
    const other: string[] = [];
    const groups = all.map(project => families(project, other)).filter(group => group.length);
    const extra = other.join("") + shared.machinesHtml();
    roots = groups.flat();
    const next = selection(roots, current);
    if (next?.target.sessionId !== active?.target.sessionId || next?.family.project.key !== active?.family.project.key) {
      selected = null;
      choosing = "";
      el("tree-scroll").scrollTop = 0;
      picker.close();
      requests.close();
    }
    active = next;
    home.hidden = !start || overview || !roots.length;
    const linkParent = el(phone.matches ? "ws-scroll" : "ws-rail");
    if (back.parentElement !== linkParent) linkParent.append(back);
    back.hidden = !overview || !roots.length || phone.matches && history.state?.workspace?.at === "project";
    if (!home.hidden) {
      const [key, id] = recent.entries().next().value ?? [];
      const last = roots.find(f => f.project.key === key && f.id === id);
      resume.hidden = !last;
      if (last) {
        paint(el("tree-resume-icon"), icon(last.parent));
        el("tree-resume-name").textContent = last.parent.name;
        resume.querySelector("small")!.textContent = `${projectName(last.project)} · ${last.project.machineName}`;
        Object.assign(resume.dataset, { tree: "parent", machine: last.project.machine, id: last.id });
      }
      paint(el("tree-parents"), projectList(groups, true) + extra);
    }
    if (active || !home.hidden || requests.open) renderRequests();
    bar.hidden = !active;
    const pinned = current && inbox.pin(current);
    stop.hidden = !pinned;
    if (pinned) {
      stop.setAttribute("aria-label", stop.title = `Stop ${pinned.name} on ${pinned.machineName}`);
      Object.assign(stop.dataset, { machine: pinned.machine, id: pinned.sessionId });
    }
    document.body.classList.toggle("tree-active", !!active);
    rail.hidden = !active || phone.matches;
    renderPanel();
    if (active) {
      const { family, session } = active;
      remember(family);
      const { project } = family;
      const title = `${project.name} / ${session.name} · ${project.machineName}`;
      el("tree-title").textContent = el("tree-title").title = title;
      const mount = phone.matches ? picker : rail;
      if (nav.parentElement !== mount) { picker.close(); mount.append(working, nav); }
      renderWorking();
      paint(nav, projectList(groups, false) + extra + button("leave", "", "All workspaces", 'class="tree-actions"'));
    }
    const poll = phone.matches && !!active && (!!selected || picker.open || requests.open);
    if (!poll && timer) { clearInterval(timer); timer = undefined; }
    if (poll && !timer) {
      timer = setInterval(() => { if (!document.hidden) host.refresh(); }, 5_000);
      host.refresh();
    }
    return !home.hidden;
  }

  function act(event: MouseEvent): void {
    const control = event.target instanceof Element && event.target.closest<HTMLButtonElement>("button[data-tree]");
    if (!control) return;
    const { tree, machine, id } = control.dataset;
    const restoreFocus = event.detail === 0 && panel.contains(control);
    if ((tree === "parent" || tree === "worker") && machine !== undefined && id) {
      const target = { machine, sessionId: id };
      if (tree === "parent" && !roots.some(f => f.project.machine === machine && f.id === id)) return;
      picker.close();
      if (host.grid() && working.contains(control)) {
        const pinned = inbox.pin(target);
        if (pinned) host.open(pinned.name, machine, false, true);
        return;
      }
      if (!phone.matches) control.blur();
      inbox.openTerminal(target);
      return;
    }
    if (tree === "review" && machine !== undefined && id) {
      requests.close();
      inbox.openBrief({ machine, sessionId: id }, home.hidden ? "#tree-inbox" : '#tree-start [data-tree="inbox"]');
      return;
    }
    if ((tree === "stop" || tree === "add" || tree === "remove" || tree === "pair") && machine !== undefined && id) {
      const target = { machine, sessionId: id };
      const current = host.current();
      const pinned = inbox.pin(target);
      if (!pinned || control === stop && !sameTarget(current, target)) return;
      if (tree === "stop") host.killSession(pinned.name, event, machine, ` Machine: ${pinned.machineName}. Linked workers may also stop.`);
      else if (active && sameTarget(current, active.target)) {
        if (tree === "pair" && (host.grid() || active.session !== active.family.parent ||
          active.target.machine !== machine || !memberById(active.family, id))) return;
        if ((tree === "pair" ? "add" : tree) === gridAction(current, target, pinned.name)) host.toggleGrid(pinned.name, machine);
      }
      return;
    }
    if (tree === "new") {
      const project = projects.find(p => p.key === id && p.machine === machine);
      if (!project) return;
      picker.close();
      shared.newSessionHere(project);
      return;
    }
    if (tree === "grid" && active && active.family.id === id && active.target.machine === machine) {
      selected = null;
      host.open(active.family.parent.name, machine, true);
      return;
    }
    if (tree === "choose" && id) choosing = choosing === id ? "" : id;
    else if (tree === "inbox") { requests.showModal(); renderRequests(); }
    else if (tree === "leave") { picker.close(); overview = false; el("inbox-home").click(); return; }
    else if (tree === "projects") {
      if (phone.matches) picker.showModal();
      else el("sidebar-collapse-btn").click();
    } else if (tree === "plan" || tree === "agents") selected = selected === tree ? null : tree;
    else if (tree === "close") selected = null;
    inbox.update();
    if (restoreFocus && tree === "close") el("tree-agents").focus({ preventScroll: true });
  }

  // Pointer inspection must not move the typing target. Keyboard users can still tab into controls.
  document.addEventListener("mousedown", event => {
    if (event.target instanceof Element && event.target.closest('#tree-working summary, [data-tree="plan"], [data-tree="agents"], [data-tree="close"]')
      && document.activeElement?.closest("#desktop-terminal-container")) event.preventDefault();
  });
  document.addEventListener("click", act);
  document.addEventListener("visibilitychange", () => {
    if (timer && !document.hidden) host.refresh();
  });
  picker.addEventListener("close", inbox.update);
  requests.addEventListener("close", inbox.update);
  back.onclick = () => {
    overview = false;
    history.replaceState({ ...history.state, workspace: undefined }, "");
    inbox.update();
    home.querySelector("h2")?.focus();
  };
  return { update, get overview() { return overview; }, showOverview: () => { overview = true; } };
}
