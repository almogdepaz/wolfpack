import { esc, escAttr } from "../src/html-escape";
import type { InboxHost } from "./inbox";
import type { InboxSession, InboxTarget } from "./inbox-model";
import type { loadPreview, PreviewSlot } from "./screen-preview";
import { sessionIdentityId, sessionParentReference } from "./session-reference";
import type { formatSnapshot } from "./snapshot-view";
import type { ReviewActions } from "./workspace";
import type { Project } from "./workspace-model";

type Panel = "plan" | "agents" | "worker" | null;
interface SharedViews {
  updatePlan(project: Project, spot: { tab: "plan"; target: InboxTarget }, panel: HTMLElement): void;
  loadPreview: typeof loadPreview;
  formatSnapshot: typeof formatSnapshot;
  readingPosition(output: HTMLElement): ScrollToOptions;
  newSessionHere(project: Project): void;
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
const targetAttrs = (machine: string, id: string): string => `data-machine="${escAttr(machine)}" data-id="${escAttr(id)}"`;

/** The order comes from projectDelegationSessions. Never promote an orphan or join a child by name. */
function families(project: Project): Family[] {
  const result: Family[] = [];
  const roots = new Map<string, Family>();
  for (const { session, role } of project.rows) {
    const id = sessionIdentityId(session);
    if (!id) continue;
    if (role === "root") {
      const family: Family = { project, parent: session, id, children: [] };
      roots.set(id, family);
      result.push(family);
    } else {
      const parent = sessionParentReference(session);
      const family = parent && roots.get(parent.wolfpackSessionId);
      if (!family) continue;
      family.children.push(session);
      roots.set(id, family);
    }
  }
  return result;
}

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
  const picker = el<HTMLDialogElement>("tree-switcher"), requests = el<HTMLDialogElement>("tree-requests");
  const panel = el("tree-panel"), progress = el("tree-progress"), workers = el("tree-workers");
  const preview = el("tree-preview"), output = preview.querySelector("pre")!;
  const back = document.querySelector<HTMLButtonElement>(".tree-return")!;
  const phone = matchMedia("(max-width: 768px)"), wide = matchMedia("(min-width: 1100px)");
  const slot: PreviewSlot = { preview: null, request: null };
  const painted = new WeakMap<HTMLElement, string>();
  let recent = recentParents();
  let overview = !!history.state?.workspace;
  let projects: readonly Project[] = [];
  let active: Family | undefined;
  let selected: Panel = null;
  let watching = "";
  let choosing = "";
  let timer: ReturnType<typeof setInterval> | undefined;

  function paint(node: HTMLElement, html: string): void {
    if (painted.get(node) === html) return;
    const focused = document.activeElement;
    const key = focused instanceof HTMLButtonElement && node.contains(focused) ? focused.dataset : null;
    painted.set(node, html);
    node.innerHTML = html;
    if (key) {
      const button = Array.from(node.querySelectorAll("button")).find(({ dataset }) =>
        dataset.tree === key.tree && dataset.machine === key.machine && dataset.id === key.id);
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

  function member(session: InboxSession): string {
    const ui = host.sessionRuntimeUi(session);
    return `<i class="tree-dot ${ui.dot}" aria-hidden="true"></i><span>${esc(session.name)}</span><small>${esc(ui.label)}</small>${
      host.sessionAttention(session, true) ? '<b title="Needs you">!</b>' : ""}`;
  }

  function child(session: InboxSession): string {
    const id = sessionIdentityId(session)!;
    return button("watch", "Watch", member(session),
      `${targetAttrs(active!.project.machine, id)} class="tree-child" aria-pressed="${watching === id}"`);
  }

  function projectList(groups: Family[][], launch: boolean): string {
    return groups.map(group => {
      const { project } = group[0]!;
      const current = active?.project.key === project.key;
      const previous = recent.has(project.key) ? group.find(family => family.id === recent.get(project.key)) : group[0];
      const name = project.name + (project.hint ? ` · ${project.hint}` : "");
      const label = `<span>${esc(name)}</span><small>${esc(project.machineName)}</small>`;
      const title = `title="${escAttr(project.path)}"`;
      const heading = launch ? `<h3 ${title}>${label}</h3>` :
        button(previous ? "parent" : "choose", previous ? "Open project" : "Choose parent in",
          label, `class="tree-folder" ${title} ${targetAttrs(project.machine, previous?.id ?? project.key)}`);
      const list = launch || current || choosing === project.key ? group.map(family => {
        const chosen = active === family;
        return button("parent", "Open parent", member(family.parent),
          `${targetAttrs(project.machine, family.id)}${chosen ? ' aria-current="page"' : ""}`)
          + (chosen ? family.children.map(child).join("") : "");
      }).join("") : "";
      return `<section>${heading}${list}</section>`;
    }).join("");
  }

  function renderRequests(): void {
    const open = projects.flatMap(project => project.rows.flatMap(({ session }) => {
      const id = sessionIdentityId(session);
      return id && host.sessionAttention(session, true) ? [{ project, session, id }] : [];
    })).sort((a, b) => host.compareSessionAttention(a.session, b.session));
    for (const control of [el("tree-inbox"), home.querySelector<HTMLElement>('[data-tree="inbox"]')!]) {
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

  function clearPreview(): void {
    slot.request?.abort();
    slot.request = slot.preview = null;
    output.replaceChildren();
    output.scrollTo(0, 0);
    output.classList.remove("original");
    preview.hidden = true;
    watching = "";
  }

  function showPreview(worker: InboxSession): void {
    const target = { machine: active!.project.machine, sessionId: watching };
    shared.loadPreview(slot, target, worker, host.snapshot, 40, () => {
      if (!slot.preview) return;
      const position = shared.readingPosition(output);
      preview.querySelector("p")!.textContent = slot.preview.note;
      output.textContent = slot.preview.text ?? worker.lastLine ?? "";
      shared.formatSnapshot(output, slot.preview);
      output.scrollTo({ ...position, top: position.top ?? output.scrollHeight });
    });
    if (preview.hidden) {
      preview.hidden = false;
      preview.querySelector("p")!.textContent = slot.preview!.note;
      output.textContent = worker.lastLine ?? "";
      shared.formatSnapshot(output, slot.preview);
      output.scrollTop = output.scrollHeight;
    }
  }

  function renderPanel(): void {
    const worker = selected === "worker" && active?.children.find(session => sessionIdentityId(session) === watching);
    if (!worker) {
      if (watching) clearPreview();
      if (selected === "worker") selected = "agents";
    }
    panel.hidden = !active || !selected;
    el("tree-plan").setAttribute("aria-expanded", String(selected === "plan"));
    el("tree-agents").setAttribute("aria-expanded", String(selected === "agents"));
    if (!active || !selected) return;
    const { project, id, parent, children } = active;
    const request = host.sessionRequest(parent);
    panel.querySelector("strong")!.textContent = worker ? `${worker.name} · Read only` : parent.name;
    progress.hidden = selected !== "plan";
    workers.hidden = !!worker;
    if (worker) { showPreview(worker); return; }
    if (!progress.hidden) shared.updatePlan(project, { tab: "plan", target: { machine: project.machine, sessionId: id } }, progress);
    paint(workers, `<h3>Agents</h3>${children.map(child).join("") || "<p>No workers yet.</p>"}${
      request ? button("review", "Review parent request", `<strong>${esc(request.label)}</strong> ${esc(request.text || "Review request")}`, targetAttrs(project.machine, id)) : ""}${
      children.length && !phone.matches ? button("grid", "", "Open family grid", targetAttrs(project.machine, id)) : ""}`);
  }

  function update(all: readonly Project[], current: ReturnType<InboxHost["current"]>, start: boolean): boolean {
    projects = all;
    const groups = all.map(families).filter(group => group.length);
    const roots = groups.flat();
    const next = current && !current.grid ? roots.find(f => f.id === current.sessionId && f.project.machine === current.machine) : undefined;
    if (next?.id !== active?.id || next?.project.key !== active?.project.key) {
      clearPreview();
      selected = next && wide.matches ? "plan" : null;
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
        resume.textContent = `Resume ${last.parent.name} · ${last.project.name} on ${last.project.machineName}`;
        Object.assign(resume.dataset, { tree: "parent", machine: last.project.machine, id: last.id });
      }
      paint(el("tree-parents"), projectList(groups, true));
    }
    if (active || !home.hidden || requests.open) renderRequests();
    bar.hidden = !active;
    document.body.classList.toggle("tree-active", !!active);
    rail.hidden = !active || phone.matches;
    if (active) {
      remember(active);
      const { project, parent } = active;
      const title = `${project.name} / ${parent.name} · ${project.machineName}`;
      el("tree-title").textContent = el("tree-title").title = title;
      const mount = phone.matches ? picker : rail;
      if (nav.parentElement !== mount) { picker.close(); mount.append(nav); }
      paint(nav, projectList(groups, false) + `<div class="tree-actions"><button type="button" data-tree="leave">All workspaces</button>${
        button("new", "", `New session in ${esc(project.name)}…`, targetAttrs(project.machine, active.id))}</div>`);
    }
    renderPanel();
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
    if (tree === "parent" && machine !== undefined && id) {
      const family = projects.filter(p => p.machine === machine).flatMap(families).find(f => f.id === id);
      if (!family) return;
      picker.close();
      if (active?.project.machine !== machine || active.id !== id) host.open(family.parent.name, machine);
      return;
    }
    if (tree === "review" && machine !== undefined && id) {
      requests.close();
      inbox.openBrief({ machine, sessionId: id }, home.hidden ? "#tree-inbox" : '#tree-start [data-tree="inbox"]');
      return;
    }
    if ((tree === "new" || tree === "grid") && active && active.id === id && active.project.machine === machine) {
      picker.close();
      if (tree === "new") shared.newSessionHere(active.project);
      else host.open(active.parent.name, machine, true);
      return;
    }
    if (tree === "brief" && active) {
      inbox.openBrief({ machine: active.project.machine, sessionId: active.id }, "#tree-brief");
      return;
    }
    if (tree === "choose" && id) choosing = choosing === id ? "" : id;
    else if (tree === "inbox") { requests.showModal(); renderRequests(); }
    else if (tree === "leave") { picker.close(); overview = false; el("inbox-home").click(); return; }
    else if (tree === "projects") {
      if (phone.matches) picker.showModal();
      else el("sidebar-collapse-btn").click();
    } else if (tree === "watch" && id && active?.project.machine === machine && active?.children.some(s => sessionIdentityId(s) === id)) {
      picker.close();
      if (watching !== id) clearPreview();
      watching = id;
      selected = "worker";
    } else if (tree === "plan" || tree === "agents") selected = selected === tree ? null : tree;
    else if (tree === "close") selected = null;
    inbox.update();
    if (restoreFocus && tree === "watch") output.focus({ preventScroll: true });
    if (restoreFocus && tree === "close") el("tree-agents").focus({ preventScroll: true });
  }

  // Pointer inspection must not move the typing target. Keyboard users can still tab into controls.
  document.addEventListener("mousedown", event => {
    if (event.target instanceof Element && event.target.closest('[data-tree="watch"], [data-tree="plan"], [data-tree="agents"], [data-tree="close"]')
      && document.activeElement?.closest("#desktop-terminal-container")) event.preventDefault();
  });
  document.addEventListener("click", act);
  document.addEventListener("visibilitychange", () => {
    if (timer && !document.hidden) host.refresh();
  });
  picker.addEventListener("close", inbox.update);
  requests.addEventListener("close", inbox.update);
  el("tree-overview").onclick = () => {
    overview = true;
    inbox.update();
    el("workspace").querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  };
  back.onclick = () => {
    overview = false;
    history.replaceState({ ...history.state, workspace: undefined }, "");
    inbox.update();
    home.querySelector("h2")?.focus();
  };
  return { update, get overview() { return overview; }, showOverview: () => { overview = true; } };
}
