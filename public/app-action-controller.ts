export const SESSION_CARD_VIEW = {
  ALL: "all",
  NEED: "need",
  WORK: "work",
  IDLE: "idle",
  FAIL: "fail",
} as const;
export const SESSION_CARD_VIEWS = Object.values(SESSION_CARD_VIEW);
export type SessionCardView = typeof SESSION_CARD_VIEWS[number];

export function isSessionCardView(value: string): value is SessionCardView {
  return SESSION_CARD_VIEWS.some(view => view === value);
}

export interface DelegatedAppActions {
  quickSend(index: number): void;
  quickMove(index: number, offset: -1 | 1): void;
  quickEdit(index: number): void;
  quickDelete(index: number): void;
  delegationToggle(key: string, event: MouseEvent): void;
  newSession(machine?: string): void;
  openSession(session: string, machine?: string): void;
  killSession(session: string, event: MouseEvent, machine?: string): void;
  organizeSession(sessionId: string, machine: string, invoker: HTMLElement): void;
  retryMachine(machine: string, event: MouseEvent): void;
  selectProject(project: string): void;
  agentRemove(command: string): void;
  createAgentSession(command: string, restricted: boolean): void;
  chatgptLaunch(button: HTMLElement): void;
  chatgptStart(button: HTMLButtonElement): void;
  agentToggle(command: string, enabled: boolean): void;
  toggleGrid(session: string, machine: string, event: MouseEvent): void;
  setSessionCardView(view: SessionCardView): void;
  machineGroupCollapse(machine: string, surface: "main" | "sidebar"): void;
}

/** Owns dynamic data-action dispatch so the app facade does not accumulate per-render listeners. */
export function bindDelegatedAppActions(root: Document, actions: DelegatedAppActions): () => void {
  const click = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLElement>("[data-action]");
    if (!button) return;
    const action = button.dataset.action;
    const machine = button.dataset.machine || undefined;
    const session = button.dataset.session;
    const index = Number(button.dataset.index);
    if (action === "quick-send" && Number.isInteger(index)) actions.quickSend(index);
    else if (action === "quick-move" && Number.isInteger(index)) actions.quickMove(index, button.dataset.offset === "-1" ? -1 : 1);
    else if (action === "quick-edit" && Number.isInteger(index)) actions.quickEdit(index);
    else if (action === "quick-delete" && Number.isInteger(index)) actions.quickDelete(index);
    else if (action === "delegation-toggle" && button.dataset.delegationKey) actions.delegationToggle(button.dataset.delegationKey, event);
    else if (action === "new-session") { event.stopPropagation(); actions.newSession(machine); }
    else if (action === "open-session" && session) actions.openSession(session, machine);
    else if (action === "kill-session" && session) actions.killSession(session, event, machine);
    else if (action === "organize-session" && button.dataset.sessionId) { event.stopPropagation(); actions.organizeSession(button.dataset.sessionId, machine || "", button); }
    else if (action === "retry-machine") actions.retryMachine(machine || "", event);
    else if (action === "select-project" && button.dataset.project) actions.selectProject(button.dataset.project);
    else if (action === "agent-remove" && button.dataset.command) actions.agentRemove(button.dataset.command);
    else if (action === "create-agent-session" && button.dataset.command) actions.createAgentSession(button.dataset.command, button.hasAttribute("data-restricted"));
    else if (action === "chatgpt-pi") actions.chatgptLaunch(button);
    else if (action === "chatgpt-pi-start" && button instanceof HTMLButtonElement) actions.chatgptStart(button);
    else if (action === "toggle-grid" && session) actions.toggleGrid(session, machine || "", event);
    else if (action === "set-session-card-view" && button.dataset.sessionCardView && isSessionCardView(button.dataset.sessionCardView)) {
      actions.setSessionCardView(button.dataset.sessionCardView);
    } else if (action === "machine-collapse") {
      const group = button.closest<HTMLElement>(".machine-group");
      const surface = button.dataset.machineSurface;
      if (surface === "main" || surface === "sidebar") actions.machineGroupCollapse(group?.dataset.machine ?? "", surface);
    }
  };
  const change = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.dataset.action !== "agent-toggle") return;
    if (target.dataset.command) actions.agentToggle(target.dataset.command, target.checked);
  };
  root.addEventListener("click", click);
  root.addEventListener("change", change);
  return () => {
    root.removeEventListener("click", click);
    root.removeEventListener("change", change);
  };
}
