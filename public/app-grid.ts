// ── Grid UI Functions ──
// Extracted from app.ts — imported back via bundler (inlined at build time)
// Uses dependency injection to avoid circular imports with app.ts

import {
  esc, escAttr, state, setState, wpSettings,
  TERM_PRESETS, isDesktop,
} from "./app-state";
import { gridTerminalScrollbackBudget } from "../src/grid-scrollback-policy";
import { __wfTraceEvent, __wfTraceGet, __wfTraceStart, wfCursorBlinkDisabled } from "./app-debug";
import {
  createTerminalSlowPathIndicator,
  revealTerminalConflict,
  setTerminalLoadLabel,
  setTerminalLoadVisualState,
} from "./terminal-loading-ui";
import { scheduleTakeControlFallback } from "./take-control-coordinator";
import { TERMINAL_PREFILL_MODE } from "../src/terminal-prefill";
import { createReconnectStatusTicker, type ReconnectStatus } from "../src/connection-status";
import type { TerminalPrefillMode } from "../src/terminal-prefill";
import {
  addToGridState,
  gridArrowNav,
  removeFromGridState,
  resumeGridState,
  suspendGridState,
} from "../src/grid-logic";
import {
  classifyDisconnect,
  handleControlGranted,
  handleDisplaced,
  handleViewerConflict,
} from "../src/take-control-logic";
import type { OrderedResizeSettlement } from "./ordered-resize";
import type { SessionInspectorTarget } from "./session-inspector";
import {
  applyTerminalLayoutGeometry,
  nearestPaneInDirection,
  TerminalLayoutRegistry,
} from "./terminal-layout-registry";
import type { TerminalLayout } from "../src/extensions/layout-contract";

// ── Dependency injection ──

interface GridTerminalController {
  readonly isConnected: boolean;
  readonly hydration?: { readonly pending: boolean; cancel(): void } | null;
  readonly term?: { options: { disableStdin: boolean; cursorBlink: boolean } };
  mount(cell: HTMLElement): Promise<void>;
  connect(opts?: { readonly takeControl?: boolean }): void;
  reconnect(opts?: { readonly takeControl?: boolean }): void;
  scheduleReconnect(): void;
  sendTakeControl(): void;
  forceRepaint(): void;
  focus(): void;
  readonly supportsOrderedResize: boolean;
  resize(): void | Promise<OrderedResizeSettlement>;
  dispose(): void;
}

interface GridSession {
  readonly session: string;
  readonly machine: string;
  readonly sessionId?: string;
  controller?: GridTerminalController | null;
  _cellElement?: HTMLElement | null;
  _displaced?: boolean;
  _autoTakeControl?: boolean;
  _slowLoad?: ReturnType<typeof createTerminalSlowPathIndicator> | null;
  _delegation?: boolean;
  _delegationRole?: "root" | "child";
  _statusClass?: string;
  _statusLabel?: string;
  _idle?: boolean;
  _collapsed?: boolean;
  _gridIsolationFailed?: boolean;
  [field: string]: unknown;
}

export interface DelegationGridMember {
  readonly session: string;
  readonly sessionId: string | null;
  readonly machine: string;
  readonly role: "root" | "child";
  readonly statusClass: string;
  readonly statusLabel: string;
  readonly idle: boolean;
}

interface GridDeps {
  showView: (name: string, skipAnimation?: boolean) => void;
  openSession: (name: string, machineUrl?: string) => void;
  destroyTerminal: () => void;
  initTerminal: (prefillMode?: TerminalPrefillMode, inspectionTarget?: SessionInspectorTarget | null) => void;
  backToSessions: () => void;
  renderSidebar: () => void;
  createPtyTerminalController: (opts: { session: string; machine?: string; scrollback: number; [k: string]: unknown }) => GridTerminalController;
  createConflictOverlay: (
    message: string,
    buttonLabel: string,
    onClick: (e: Event) => void,
    inspection?: { readonly label: string; readonly onClick: (event: Event) => void },
  ) => HTMLElement;
  sessionIdFor: (session: string, machine: string) => string | null;
  termTarget: () => SessionInspectorTarget | null;
  acknowledge: (sessionId: string, machine: string) => void;
  inspectSession: (session: string, sessionId: string, machine: string | undefined, invoker: HTMLElement) => void;
  showNotice: (title: string, message: string) => void;
  canUseWasmTerminal?: () => boolean;
  isGhosttyRendererReady?: () => boolean;
  ensureGridIsolation?: () => Promise<boolean>;
  focusDelegationSession?: (session: string, machine: string) => void;
  leaveDelegationWorkspace?: () => void;
  terminalMachineLabel?: (machine: string | undefined) => string | undefined;
  invalidateMachineSessions?: (machine: string) => void;
}

let deps: GridDeps;
let workspaceTerminalLayouts: TerminalLayoutRegistry | null = null;
interface AppliedTerminalGeometry {
  readonly paneIds: readonly string[];
  readonly layout: TerminalLayout;
}
let manualAppliedGeometry: AppliedTerminalGeometry | null = null;
let delegationAppliedGeometry: AppliedTerminalGeometry | null = null;
let reportedGridIsolationFailure = false;

/** Host-only seam for phase 2 contribution registration. */
export function initWorkspaceTerminalLayouts(registry: TerminalLayoutRegistry): void {
  workspaceTerminalLayouts = registry;
}

export function selectWorkspaceTerminalLayout(id: string): void {
  workspaceTerminalLayouts?.select(id);
  applyWorkspaceTerminalGeometry();
  scheduleGridStabilizedFit();
}
const pendingGridMountCells = new WeakMap<GridSession, HTMLElement>();

export function initGridDeps(d: GridDeps) {
  deps = d;
}

// ── Relayout transition helpers ──

function setGridCellLoading(gs, loading) {
  gs._loading = loading;
  const cell = getGridCellElement(gs);
  if (cell) cell.classList.toggle("grid-loading", loading);
}

function cancelGridRelayoutTransition() {
  state.gridRelayoutTransitionId += 1;
  if (_gridRelayoutFitRaf != null) {
    cancelAnimationFrame(_gridRelayoutFitRaf);
    _gridRelayoutFitRaf = null;
  }
  if (_gridRelayoutRevealRaf != null) {
    cancelAnimationFrame(_gridRelayoutRevealRaf);
    _gridRelayoutRevealRaf = null;
  }
  for (const gs of _gridRelayoutHiddenSessions) gs._cellElement?.classList.remove("transitioning");
  _gridRelayoutHiddenSessions.clear();
  settleGridRelayout(false);
}

function settleGridRelayout(acknowledged: boolean): void {
  // Release ownership before notifying callers: callbacks can schedule another fit.
  const callbacks = [..._gridRelayoutSettlementCallbacks];
  _gridRelayoutSettlementCallbacks.clear();
  for (const callback of callbacks) {
    try { callback(acknowledged); }
    catch (error: unknown) { console.warn("[grid] relayout settlement callback failed:", error); }
  }
}

// ── Multi-terminal grid state ──
let _gridRelayoutFitRaf: number | null = null;
let _gridRelayoutRevealRaf: number | null = null;
const _gridRelayoutHiddenSessions = new Set<GridSession>();
// Replacement fits inherit waiting callers, not the superseded transition closure.
const _gridRelayoutSettlementCallbacks = new Set<(acknowledged: boolean) => void>();
const MAX_GRID_CELLS = 6;

export function isGridActive() {
  return !state.activeDelegationRoot && (
    state.gridSessions.length >= 2 || state.gridSessions[0]?._retainedSingle === true
  );
}

export function canOpenMultiTerminalGrid(): boolean {
  if (!(deps.canUseWasmTerminal ? deps.canUseWasmTerminal() : isDesktop())) {
    console.warn("[grid] WebAssembly unavailable — cannot open grid terminal");
    return false;
  }
  // Without per-Terminal WASM isolation, all grid cells share one
  // WebAssembly.Memory. Concurrent fit()/write() across cells produce
  // out-of-bounds memory accesses that crash every terminal in the tab.
  // A missing factory before the lazy renderer resolves is expected. Once the
  // renderer has resolved, though, its absence means this bundle is unsafe for
  // concurrent terminals and must remain blocked.
  if (deps.isGhosttyRendererReady?.() && typeof window.createIsolatedGhostty !== "function") {
    console.error("[grid] createIsolatedGhostty unavailable — grid mode disabled to prevent WASM OOB crash. Reload to pick up a newer ghostty-web bundle.");
    deps.showNotice(
      "Grid mode unavailable",
      "Grid mode is disabled in this tab. The terminal WASM bundle does not support per-cell isolation, which is required to safely show multiple terminals at once. Reload the page to pick up a fresh bundle.",
    );
    return false;
  }
  return true;
}

export function gridInspectionTarget(gs: GridSession | undefined): SessionInspectorTarget | null {
  return gs?.sessionId ? { session: gs.session, sessionId: gs.sessionId, machine: gs.machine } : null;
}

function sessionsForGridSession(gs: GridSession): GridSession[] {
  return gs._delegation ? state.delegationGridSessions : state.gridSessions;
}

function focusIndexForGridSession(gs: GridSession): number {
  return gs._delegation ? state.delegationGridFocusIndex : state.gridFocusIndex;
}

function gridContainerForSession(gs: GridSession): HTMLElement | null {
  return document.getElementById(gs._delegation ? "delegation-grid-container" : "desktop-grid-container");
}

function setGridSessionFocus(gs: GridSession, index: number): void {
  if (gs._delegation) setDelegationGridFocus(index);
  else setGridFocus(index);
}

function workspacePaneId(session: GridSession): string {
  return `${session.machine || "local"}|${session.sessionId || session.session}`;
}

type GridSurface = "manual" | "delegation";

function setAppliedGeometry(surface: GridSurface, geometry: AppliedTerminalGeometry): void {
  if (surface === "manual") manualAppliedGeometry = geometry;
  else delegationAppliedGeometry = geometry;
}

function appliedGeometry(surface: GridSurface): AppliedTerminalGeometry | null {
  return surface === "manual" ? manualAppliedGeometry : delegationAppliedGeometry;
}

/** The host equal-grid policy is authoritative for both rendered tracks and arrow navigation. */
function hostGridGeometry(paneIds: readonly string[], surface: GridSurface): TerminalLayout {
  const count = paneIds.length;
  const tracks = (length: number) => Array.from({ length: Math.max(1, length) }, () => ({ size: 1 }));
  const placement = (paneId: string, row: number, column: number, rowSpan?: number, columnSpan?: number) => ({ paneId, row, column, rowSpan, columnSpan });
  if (surface === "manual") {
    if (count === 3) return { version: 1, rows: tracks(2), columns: tracks(2), placements: [placement(paneIds[0]!, 0, 0), placement(paneIds[1]!, 0, 1), placement(paneIds[2]!, 1, 0, 1, 2)] };
    if (count === 5) return { version: 1, rows: tracks(2), columns: tracks(6), placements: [placement(paneIds[0]!, 0, 0, 1, 2), placement(paneIds[1]!, 0, 2, 1, 2), placement(paneIds[2]!, 0, 4, 1, 2), placement(paneIds[3]!, 1, 0, 1, 3), placement(paneIds[4]!, 1, 3, 1, 3)] };
    const columns = count === 2 ? 2 : count === 6 ? 3 : count === 4 ? 2 : 1;
    return { version: 1, rows: tracks(Math.ceil(count / columns)), columns: tracks(columns), placements: paneIds.map((paneId, index) => placement(paneId, Math.floor(index / columns), index % columns)) };
  }
  const columns = count === 3 || count >= 5 ? 3 : count === 2 || count === 4 ? 2 : 1;
  return { version: 1, rows: tracks(Math.ceil(count / columns)), columns: tracks(columns), placements: paneIds.map((paneId, index) => placement(paneId, Math.floor(index / columns), index % columns)) };
}

function visibleGridSessions(sessions: readonly GridSession[]): GridSession[] {
  return sessions.filter(session => !session._collapsed && !!session._cellElement);
}

/** Apply host geometry even during a zero-size mount; CSS used to supply this initial state. */
function applyHostGridGeometry(container: HTMLElement, panes: readonly { readonly id: string; readonly element: HTMLElement }[], layout: TerminalLayout): void {
  const tracks = (values: readonly { readonly size: number }[]) => values.map(track => `minmax(0, ${track.size}fr)`).join(" ");
  container.style.gridTemplateRows = tracks(layout.rows);
  container.style.gridTemplateColumns = tracks(layout.columns);
  const byId = new Map(panes.map(pane => [pane.id, pane.element]));
  for (const placement of layout.placements) {
    const element = byId.get(placement.paneId);
    if (!element) continue;
    element.style.gridRow = `${placement.row + 1} / span ${placement.rowSpan ?? 1}`;
    element.style.gridColumn = `${placement.column + 1} / span ${placement.columnSpan ?? 1}`;
  }
}

function applyTerminalGeometry(container: HTMLElement | null, sessions: readonly GridSession[], focusIndex: number, surface: GridSurface): AppliedTerminalGeometry | null {
  if (!container || !workspaceTerminalLayouts || sessions.length === 0) return null;
  const visible = visibleGridSessions(sessions);
  if (visible.length === 0) return null;
  const panes = visible.map(session => ({ id: workspacePaneId(session), element: session._cellElement! }));
  const focused = sessions[focusIndex];
  const selectedPaneId = focused && visible.includes(focused) ? workspacePaneId(focused) : panes[0]!.id;
  const equalGrid = workspaceTerminalLayouts.selectedId === "equal-grid";
  const layout = equalGrid
    ? hostGridGeometry(panes.map(pane => pane.id), surface)
    : workspaceTerminalLayouts.arrange(panes.map(pane => pane.id), selectedPaneId, { width: container.clientWidth, height: container.clientHeight });
  // Equal-grid rendering uses the exact same host layout as navigation. The
  // delegation policy keeps its historical 220px rows and scroll recovery;
  // extension layouts retain the generic registry renderer.
  if (equalGrid) applyHostGridGeometry(container, panes, layout);
  else applyTerminalLayoutGeometry(container, panes, layout);
  if (equalGrid && surface === "delegation" && panes.length >= 5) {
    container.style.gridTemplateRows = `repeat(${layout.rows.length}, minmax(220px, 1fr))`;
    container.style.overflow = "auto";
  } else {
    container.style.overflow = "";
  }
  const geometry = { paneIds: panes.map(pane => pane.id), layout };
  setAppliedGeometry(surface, geometry);
  return geometry;
}

function currentTerminalGeometry(container: HTMLElement | null, sessions: readonly GridSession[], focusIndex: number, surface: GridSurface): AppliedTerminalGeometry | null {
  const visibleIds = visibleGridSessions(sessions).map(workspacePaneId);
  const current = appliedGeometry(surface);
  if (current && current.paneIds.length === visibleIds.length && current.paneIds.every((id, index) => id === visibleIds[index])) return current;
  return applyTerminalGeometry(container, sessions, focusIndex, surface);
}

/** Geometry changes only style existing cells; no controller is mounted, disposed, or focused. */
export function applyWorkspaceTerminalGeometry(): void {
  if (state.activeDelegationRoot && !state.focusedDelegationSession) {
    applyTerminalGeometry(document.getElementById("delegation-grid-container"), state.delegationGridSessions, state.delegationGridFocusIndex, "delegation");
    return;
  }
  if (isGridActive()) applyTerminalGeometry(document.getElementById("desktop-grid-container"), state.gridSessions, state.gridFocusIndex, "manual");
}

function gridLayoutClass(count) {
  if (count <= 1) return "grid-1";
  if (count >= 2 && count <= 6) return "grid-" + count;
  return "grid-6";
}

export function updateGridLayout() {
  const container = document.getElementById("desktop-grid-container");
  if (!isGridActive()) {
    container.className = "";
    container.style.display = "";
    return;
  }
  // Remove old grid-N classes, add current; clear any inline style override
  container.className = "active " + gridLayoutClass(state.gridSessions.length);
  container.style.display = "";
  // Ensure single-terminal container is hidden
  document.getElementById("desktop-terminal-container").style.display = "none";
  document.getElementById("input-bar").style.display = "none";
  document.getElementById("cmd-palette").classList.remove("visible");
  document.getElementById("kb-accessory").classList.remove("visible");
  applyTerminalGeometry(container, state.gridSessions, state.gridFocusIndex, "manual");
}

function createGridCell(gs: GridSession, idx: number): HTMLElement {
  const existingTrace = __wfTraceGet(gs.session, gs.machine || "");
  const trace = existingTrace?._meta.mode === "grid" && existingTrace.events.some((event) => event.kind === "addToGrid.start")
    ? existingTrace
    : __wfTraceStart(gs.session, gs.machine || "", { mode: gs._delegation ? "delegation-grid" : "grid", gridIndex: idx });
  __wfTraceEvent(trace, "dom.cell.created", { gridIndex: idx });
  const cell = document.createElement("div");
  cell.className = "grid-cell" + (gs._delegation ? " delegation-grid-cell" : "")
    + (idx === focusIndexForGridSession(gs) ? " grid-focused" : "")
    + (gs._loading ? " grid-loading" : "")
    + (gs._collapsed ? " collapsed" : "");
  cell.dataset.gridIndex = String(idx);
  cell.dataset.session = gs.session;

  if (gs._delegation) {
    const collapseButton = gs._delegationRole === "child"
      ? `<button type="button" class="delegation-cell-collapse" aria-label="${gs._collapsed ? "Expand" : "Collapse"} ${esc(gs.session)}">${gs._collapsed ? "expand" : "collapse"}</button>`
      : "";
    cell.innerHTML = `<div class="grid-cell-header"><div class="grid-cell-label">${esc(gs.session)}</div><div class="delegation-cell-actions"><span class="triage-badge ${esc(gs._statusClass || "idle")}">${esc(gs._statusLabel || "idle")}</span>${collapseButton}<button type="button" class="delegation-cell-focus" aria-label="Focus ${esc(gs.session)}">focus</button></div></div><div class="grid-cell-loading">Loading terminal</div>`;
    cell.querySelector(".delegation-cell-collapse")?.addEventListener("click", (event) => {
      event.stopPropagation();
      gs._collapsed = !gs._collapsed;
      renderDelegationGridCells();
      deps.renderSidebar();
    });
    cell.querySelector(".delegation-cell-focus")?.addEventListener("click", (event) => {
      event.stopPropagation();
      deps.focusDelegationSession?.(gs.session, gs.machine || "");
    });
  } else {
    cell.innerHTML = '<div class="grid-cell-header"><div class="grid-cell-label">' + esc(gs.session) + '</div><span class="triage-badge needs-input" hidden>needs input</span><button type="button" class="grid-cell-close" title="Remove from grid" aria-label="Remove ' + escAttr(gs.session) + ' from grid">&times;</button></div><div class="grid-cell-loading">Loading terminal</div>';
    cell.querySelector(".grid-cell-close")?.addEventListener("click", (event) => {
      event.stopPropagation();
      const index = parseInt(cell.dataset.gridIndex || "-1", 10);
      removeFromGrid(index);
    });
  }

  // Ghostty's container key handler otherwise consumes Enter/Space from grid
  // buttons. Leave the browser default intact so keyboard activation clicks.
  cell.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " " || event.key === "Spacebar") &&
        event.target instanceof HTMLButtonElement && cell.contains(event.target)) {
      event.stopImmediatePropagation();
    }
  }, true);

  setTerminalLoadVisualState(cell, "prefill-loading");
  gs._slowLoad = createTerminalSlowPathIndicator(cell);
  gs._slowLoad.start("waiting for grid cell snapshot");
  cell.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, .grid-cell-close")) return;
    const selection = window.getSelection ? window.getSelection() : null;
    if (selection && !selection.isCollapsed) return;
    const index = parseInt(cell.dataset.gridIndex || "-1", 10);
    setGridSessionFocus(gs, index);
  });
  gs._cellElement = cell;
  return cell;
}

function ownsGridMount(gs: GridSession, cell: HTMLElement): boolean {
  return !gs._collapsed && pendingGridMountCells.get(gs) === cell &&
    sessionsForGridSession(gs).includes(gs) && gs._cellElement === cell && cell.parentNode !== null;
}

function clearPendingGridMount(gs: GridSession, cell: HTMLElement): void {
  if (pendingGridMountCells.get(gs) === cell) pendingGridMountCells.delete(gs);
}

async function mountGridController(gs, cell, idx) {
  if (gs.controller || pendingGridMountCells.get(gs) !== cell) return;
  let hasGridIsolation = true;
  try {
    hasGridIsolation = deps.ensureGridIsolation ? await deps.ensureGridIsolation() : true;
  } catch (error) {
    console.error("[grid] Ghostty renderer failed before isolation could be verified:", error);
    hasGridIsolation = false;
  }
  // Lazy renderer resolution yields control to topology changes. Only the
  // cell that still owns this logical session may create or activate a PTY.
  if (!ownsGridMount(gs, cell)) {
    clearPendingGridMount(gs, cell);
    return;
  }
  if (!hasGridIsolation) {
    clearPendingGridMount(gs, cell);
    gs._gridIsolationFailed = true;
    gs._slowLoad?.stop();
    setTerminalLoadVisualState(cell, "failed");
    if (!reportedGridIsolationFailure) {
      reportedGridIsolationFailure = true;
      deps.showNotice(
        "Grid mode unavailable",
        "Grid mode is disabled in this tab. The terminal WASM bundle does not support per-cell isolation, which is required to safely show multiple terminals at once. Reload the page to pick up a fresh bundle.",
      );
    }
    return;
  }
  const tp = TERM_PRESETS[wpSettings.termFontSize] || TERM_PRESETS.medium;
  // Self-stopping: quits once the cell leaves the reconnecting state or the DOM.
  const reconnectTicker = createReconnectStatusTicker((view) => {
    if (!cell.isConnected || cell.dataset.terminalLoadState !== "reconnecting") {
      reconnectTicker.stop();
      return;
    }
    setTerminalLoadLabel(cell, view.label);
  });
  const controller = deps.createPtyTerminalController({
    session: gs.session,
    machine: gs.machine || "",
    fontSize: Math.max(tp.fontSize - 2, 10),
    scrollback: gridTerminalScrollbackBudget(
      sessionsForGridSession(gs).length,
      (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
    ),
    cursorBlink: idx === focusIndexForGridSession(gs),
    disableStdin: idx !== focusIndexForGridSession(gs),
    resetPty: gs._resetPty,
    prefillMode: TERMINAL_PREFILL_MODE.VIEWPORT,
    // Selection outlives keyboard focus. Reveal must not undo a move to another control.
    shouldFocus: () => document.activeElement === document.body && sessionsForGridSession(gs)[focusIndexForGridSession(gs)] === gs,
    shouldReconnect: () => sessionsForGridSession(gs).includes(gs),
    canAcceptInput: () => !!(gs.controller && gs.controller.isConnected && sessionsForGridSession(gs)[focusIndexForGridSession(gs)] === gs),
    canSendResize: () => !!(gs.controller && gs.controller.isConnected),
    onOpen: () => {
      // Successful WS open means we have the session — clear any stale
      // conflict overlay. If the server sees a conflict, onViewerConflict
      // fires AFTER onOpen and re-shows the overlay.
      gs._displaced = false;
      removeGridCellConflictOverlay(gs);
      setTerminalLoadVisualState(cell, "prefill-loading");
      gs._slowLoad?.start("waiting for grid cell prefill");
    },
    onPtyReady: () => {
      if (pendingReview.delete(gs) && sessionsForGridSession(gs)[focusIndexForGridSession(gs)] === gs) {
        acknowledgeGridSession(gs);
      }
      // Parallel of single-terminal fix in commit 75d6ff3. Without this, the
      // canvas keeps showing the manual #0a0a0a fillRect from mount() because
      // the WASM render loop runs with forceAll=false and skips repaint when
      // dimensions/dirty-cells haven't changed. Fires on every reconnect too,
      // so post-sleep / long-background recovery also gets a fresh repaint.
      if (gs.controller) gs.controller.forceRepaint();
      // pty_ready is sent after prefill_done + broker subscribe. From here the
      // cell may still be hidden by hydration, or onHydrated may have already
      // fired with no further cycle to follow. Derive loading UI from the
      // controller's pending state rather than regressing a live cell.
      const hydrating = !!controller.hydration?.pending;
      setTerminalLoadVisualState(cell, hydrating ? "hydrating" : "live");
      if (hydrating) gs._slowLoad?.start("hydrating grid cell");
      else gs._slowLoad?.stop();
    },
    onViewerConflict: () => {

      var r = handleViewerConflict({ displaced: gs._displaced, autoTakeControl: gs._autoTakeControl });
      gs._displaced = r.newState.displaced;
      gs._autoTakeControl = r.newState.autoTakeControl;
      gs._slowLoad?.stop();
      setTerminalLoadVisualState(cell, gs._displaced ? "displaced" : "viewer-conflict");
      if (r.action === "auto-take-control") {

        gs.controller.sendTakeControl();
      } else {
        showGridCellConflictOverlay(gs);
      }
    },
    onControlGranted: () => {
      var s = handleControlGranted({ displaced: gs._displaced, autoTakeControl: gs._autoTakeControl });
      gs._displaced = s.displaced;
      gs._autoTakeControl = s.autoTakeControl;
      removeGridCellConflictOverlay(gs);
      setTerminalLoadVisualState(cell, "hydrating");
      gs._slowLoad?.start("restoring grid cell control");
      if (sessionsForGridSession(gs)[focusIndexForGridSession(gs)] === gs) gs.controller.focus();
    },
    onDisconnected: (code, reason) => {
      removeGridCellConflictOverlay(gs);
      if (!sessionsForGridSession(gs).includes(gs)) return;
      var action = classifyDisconnect(code, reason || "");
      if (action === "displaced") {
        var ns = handleDisplaced({ displaced: gs._displaced, autoTakeControl: gs._autoTakeControl });
        gs._displaced = ns.displaced;
        gs._autoTakeControl = ns.autoTakeControl;
        gs._slowLoad?.stop();
        setTerminalLoadVisualState(cell, "displaced");
        showGridCellConflictOverlay(gs);
      } else if (action === "session-ended" || action === "pty-exited") {
        deps.invalidateMachineSessions?.(gs.machine || "");
        gs._slowLoad?.stop();
        if (gs.controller?.term) gs.controller.term.options.disableStdin = true;
        setTerminalLoadVisualState(cell, "ended");
      } else {
        gs.controller.scheduleReconnect();
      }
    },
    onReconnecting: () => {
      setTerminalLoadVisualState(cell, "reconnecting");
      gs._slowLoad?.start("reconnecting grid cell");
    },
    onReconnectStatus: (status: ReconnectStatus) => {
      reconnectTicker.update(status, deps.terminalMachineLabel?.(gs.machine));
    },
    onReconnectExhausted: () => {
      gs._slowLoad?.stop();
      setTerminalLoadVisualState(cell, "failed");
    },
    onRouteUnavailable: () => {
      gs._slowLoad?.stop();
      if (gs.controller?.term) gs.controller.term.options.disableStdin = true;
      setTerminalLoadVisualState(cell, "failed");
    },
    onHydrationStart: () => {
      setTerminalLoadVisualState(cell, "hydrating");
      gs._slowLoad?.start("hydrating grid cell");
    },
    onHydrated: () => {
      gs._slowLoad?.stop();
      setTerminalLoadVisualState(cell, "live");
      // Reconnect hydration restores terminal truth, but a cancelled grid fit
      // still owns hidden siblings. Resume its ack/repaint gate, not an early reveal.
      const sessions = sessionsForGridSession(gs);
      if (gs.controller === controller && gs._cellElement === cell && cell.parentNode !== null &&
          !gs._collapsed && sessions.includes(gs) && _gridRelayoutHiddenSessions.has(gs)) {
        const visibleSessions = sessions.filter(session => !session._collapsed);
        scheduleGridRelayoutFit(visibleSessions, true,
          gs._delegation ? "delegation-grid-container" : "desktop-grid-container", visibleSessions);
      }
    },
  });
  gs.controller = controller;
  delete gs._resetPty;
  try {
    await controller.mount(cell);
  } catch (error) {
    clearPendingGridMount(gs, cell);
    if (gs.controller === controller) gs.controller = null;
    controller.dispose();
    throw error;
  }
  if (!ownsGridMount(gs, cell) || gs.controller !== controller) {
    clearPendingGridMount(gs, cell);
    controller.dispose();
    if (gs.controller === controller) gs.controller = null;
    return;
  }
  clearPendingGridMount(gs, cell);
  gs._needsConnect = true;
}

function renderGridSessionCells(
  sessions: GridSession[],
  container: HTMLElement,
  focusIndex: number,
  updateLayout: () => void,
  forceRelayout: boolean,
): void {
  // Each controller observes its own cell. Grid topology changes below use
  // one rAF relayout request; do not add a competing window-resize fan-out.
  const existingCells = container.querySelectorAll(".grid-cell");
  const existingCellSessions: GridSession[] = [];
  let topologyChanged = false;
  sessions.forEach((gs, idx) => {
    if (gs._cellElement && gs._cellElement.parentNode === container && (
      !!gs.controller || pendingGridMountCells.get(gs) === gs._cellElement || gs._gridIsolationFailed
    )) {
      gs._cellElement.dataset.gridIndex = String(idx);
      gs._cellElement.classList.toggle("grid-focused", idx === focusIndex);
      const wasCollapsed = gs._cellElement.classList.contains("collapsed");
      gs._cellElement.classList.toggle("collapsed", !!gs._collapsed);
      if (wasCollapsed !== !!gs._collapsed) topologyChanged = true;
      if (gs._collapsed) {
        // Collapse is a reversible geometry-only hide. Keep the controller,
        // canvas, broker session and buffer in its stable cell; zero-sized
        // hidden geometry is never sent because this cell is excluded below.
        clearPendingGridMount(gs, gs._cellElement);
        gs._slowLoad?.stop();
        gs._loading = false;
      }
      const statusBadge = gs._cellElement.querySelector<HTMLElement>(".triage-badge");
      if (statusBadge) {
        statusBadge.className = `triage-badge ${gs._statusClass || "idle"}`;
        statusBadge.textContent = gs._statusLabel || "idle";
      }
      const collapseButton = gs._cellElement.querySelector<HTMLButtonElement>(".delegation-cell-collapse");
      if (collapseButton) {
        collapseButton.textContent = gs._collapsed ? "expand" : "collapse";
        collapseButton.setAttribute("aria-label", `${gs._collapsed ? "Expand" : "Collapse"} ${gs.session}`);
      }
      existingCellSessions.push(gs);
    } else {
      topologyChanged = true;
      gs._loading = !gs._collapsed;
      const cell = createGridCell(gs, idx);
      container.appendChild(cell);
      if (gs._collapsed) {
        gs._slowLoad?.stop();
        return;
      }
      pendingGridMountCells.set(gs, cell);
      void mountGridController(gs, cell, idx).then(() => {
        if (!sessionsForGridSession(gs).includes(gs)) return;
        if (gs._cellElement !== cell || cell.parentNode !== container) return;
        if (gs._needsConnect && gs.controller) {
          delete gs._needsConnect;
          gs.controller.connect();
        }
        setGridCellLoading(gs, false);
      }).catch(err => {
        if (!sessionsForGridSession(gs).includes(gs)) return;
        if (gs._cellElement !== cell || cell.parentNode !== container) return;
        setGridCellLoading(gs, false);
        gs._slowLoad?.stop();
        setTerminalLoadVisualState(cell, "failed");
        console.error("[grid] mount failed:", err);
      });
    }
  });
  const activeCellElements = new Set(sessions.map(gs => gs._cellElement));
  existingCells.forEach(cell => {
    if (!activeCellElements.has(cell as HTMLElement)) {
      topologyChanged = true;
      cell.remove();
    }
  });
  const orderedCells = sessions
    .map(gs => gs._cellElement)
    .filter((cell): cell is HTMLElement => !!cell && cell.parentNode === container);
  const needsReorder = orderedCells.some((cell, index) => container.children[index] !== cell);
  if (needsReorder) {
    topologyChanged = true;
    for (const cell of orderedCells) container.appendChild(cell);
  }
  updateLayout();
  if (forceRelayout || topologyChanged) {
    scheduleGridRelayoutFit(
      existingCellSessions.filter(session => !session._collapsed),
      topologyChanged,
      container.id,
      sessions.filter(session => !session._collapsed),
    );
  }
}

export function renderGridCells(): void {
  const container = document.getElementById("desktop-grid-container");
  if (!container) return;
  renderGridSessionCells(state.gridSessions, container, state.gridFocusIndex, updateGridLayout, true);
}

function renderDelegationCollapsedStrip(): void {
  const strip = document.getElementById("delegation-collapsed-strip");
  if (!strip) return;
  const collapsedSessions = state.delegationGridSessions.filter(session => session._collapsed);
  strip.classList.toggle("visible", collapsedSessions.length > 0);
  strip.innerHTML = collapsedSessions.map(session => `
    <button type="button" class="delegation-collapsed-tab" data-session="${escAttr(session.session)}" aria-label="Expand ${escAttr(session.session)}">
      <span class="delegation-collapsed-name">${esc(session.session)}</span>
      <span class="triage-badge ${esc(session._statusClass || "idle")}">${esc(session._statusLabel || "idle")}</span>
    </button>
  `).join("");
  strip.querySelectorAll<HTMLButtonElement>(".delegation-collapsed-tab").forEach(button => {
    button.addEventListener("click", () => {
      const name = button.dataset.session || "";
      const session = state.delegationGridSessions.find(entry => entry.session === name);
      if (!session) return;
      session._collapsed = false;
      renderDelegationGridCells();
      deps.renderSidebar();
    });
  });
}

export function renderDelegationGridCells(): void {
  // Settings keeps workspace identity, not background terminal viewers.
  if (state.currentView !== "terminal" || state.focusedDelegationSession) return;
  const container = document.getElementById("delegation-grid-container");
  if (!container) return;
  renderGridSessionCells(state.delegationGridSessions, container, state.delegationGridFocusIndex, () => {
    const visibleCount = state.delegationGridSessions.filter(session => !session._collapsed).length;
    container.className = visibleCount > 0 ? `active ${gridLayoutClass(visibleCount)}` : "";
    applyTerminalGeometry(container, state.delegationGridSessions, state.delegationGridFocusIndex, "delegation");
    renderDelegationCollapsedStrip();
  }, false);
}

function gridSessionKey(session: string, machine: string, sessionId: string | null = null): string {
  return `${machine}|${sessionId ?? session}`;
}

export function setDelegationGridMembers(members: readonly DelegationGridMember[]): void {
  const previouslyFocused = state.delegationGridSessions[state.delegationGridFocusIndex];
  const previousFocusKey = previouslyFocused ? gridSessionKey(previouslyFocused.session, previouslyFocused.machine || "", previouslyFocused.sessionId ?? null) : null;
  const previous = new Map(
    state.delegationGridSessions.map(gs => [gridSessionKey(gs.session, gs.machine || "", gs.sessionId ?? null), gs]),
  );
  const next = members.map(member => {
    const key = gridSessionKey(member.session, member.machine || "", member.sessionId);
    const existing = previous.get(key);
    previous.delete(key);
    const gridSession = existing || {
      session: member.session,
      sessionId: member.sessionId ?? undefined,
      machine: member.machine || "",
      controller: null,
      _delegation: true,
      _collapsed: false,
    };
    gridSession._delegation = true;
    gridSession._delegationRole = member.role;
    gridSession._statusClass = member.statusClass;
    gridSession._statusLabel = member.statusLabel;
    gridSession._idle = member.idle;
    return gridSession;
  });

  for (const removed of previous.values()) {
    clearGridCellTakeControlTimer(removed);
    removed._slowLoad?.stop();
    removed.controller?.dispose();
    removed._cellElement?.remove();
    removed._cellElement = null;
  }
  state.delegationGridSessions = next;
  state.delegationGridFocusIndex = Math.max(0, Math.min(state.delegationGridFocusIndex, next.length - 1));
  const focused = next[state.delegationGridFocusIndex];
  const focusKey = focused ? gridSessionKey(focused.session, focused.machine || "", focused.sessionId ?? null) : null;
  if (focusKey !== previousFocusKey) document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
}

export function suspendDelegationGridTerminals(): void {
  cancelGridRelayoutTransition();
  for (const session of state.delegationGridSessions) {
    clearGridCellTakeControlTimer(session);
    session._slowLoad?.stop();
    session.controller?.dispose();
    session.controller = null;
    session._cellElement?.remove();
    session._cellElement = null;
    session._loading = false;
  }
  const container = document.getElementById("delegation-grid-container");
  if (container) container.innerHTML = "";
}

export function disposeDelegationGrid(): void {
  suspendDelegationGridTerminals();
  state.delegationGridSessions = [];
  state.delegationGridFocusIndex = 0;
  const container = document.getElementById("delegation-grid-container");
  if (container) container.className = "";
  const strip = document.getElementById("delegation-collapsed-strip");
  if (strip) {
    strip.classList.remove("visible");
    strip.innerHTML = "";
  }
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
}

export function getGridCellElement(gs: GridSession): HTMLElement | null {
  if (gs._cellElement) return gs._cellElement;
  const sessions = sessionsForGridSession(gs);
  const idx = sessions.indexOf(gs);
  if (idx < 0) return null;
  return gridContainerForSession(gs)?.querySelector<HTMLElement>('.grid-cell[data-grid-index="' + idx + '"]') ?? null;
}

/** Reclaim control of a single grid cell. */
function takeControlOfCell(gs) {
  if (!gs.controller) return;
  if (gs.controller.isConnected) {
    // Socket still open (viewer_conflict path) — send take_control directly
    gs.controller.sendTakeControl();
    // Safety net: if control_granted stalls, retry through an authoritative
    // takeover attach. Single-terminal mode uses the same coordinator.
    if (gs._takeControlTimer) clearTimeout(gs._takeControlTimer);
    gs._takeControlTimer = scheduleTakeControlFallback({
      getTransport: () => gs.controller ?? null,
      isPending: () => {
        const cell = getGridCellElement(gs);
        return !!cell?.querySelector(".viewer-conflict-overlay");
      },
      prepareRetry: () => {
        gs._takeControlTimer = null;
        gs._autoTakeControl = true;
      },
    });
  } else {
    // Socket closed (displaced) — reconnect with takeControl flag in attach.
    // Server sees takeControl=true and does immediate takeover, no extra
    // viewer_conflict → take_control round trip needed.
    // Set autoTakeControl so the viewer_conflict callback (which still fires
    // before control_granted) doesn't flash the conflict overlay.
    gs._autoTakeControl = true;
    gs.controller.connect({ takeControl: true });
  }
}

function clearGridCellTakeControlTimer(gs) {
  if (gs._takeControlTimer) { clearTimeout(gs._takeControlTimer); gs._takeControlTimer = null; }
}

function removeGridCellConflictOverlay(gs) {
  clearGridCellTakeControlTimer(gs);
  const cell = getGridCellElement(gs);
  if (!cell) return;
  cell.querySelectorAll(".viewer-conflict-overlay").forEach(el => el.remove());
}

function showGridCellConflictOverlay(gs) {
  const cell = getGridCellElement(gs);
  if (!cell) return;
  revealTerminalConflict(cell, gs.controller?.hydration);
  removeGridCellConflictOverlay(gs);
  const inspectionTarget = gridInspectionTarget(gs);
  const overlay = deps.createConflictOverlay("Active on another device", "Take Control", (e) => {
    e.stopPropagation();
    takeControlOfCell(gs);
  }, inspectionTarget ? {
    label: `Inspect ${inspectionTarget.session}`,
    onClick: (event) => {
      event.stopPropagation();
      const invoker = event.currentTarget;
      if (invoker instanceof HTMLElement) {
        deps.inspectSession(inspectionTarget.session, inspectionTarget.sessionId, inspectionTarget.machine || undefined, invoker);
      }
    },
  } : undefined);
  overlay.dataset.conflictType = "conflict";
  cell.appendChild(overlay);
}

export function hasPreservedGrid() {
  return state.preservedGridSessions.length >= 2;
}

export function clearPreservedGrid() {
  state.preservedGridSessions = [];
  state.preservedGridFocusIndex = 0;
}

export function retirePreservedGridSessionsForMachine(machine: string): boolean {
  const previous = state.preservedGridSessions;
  if (!previous.some(session => session.machine === machine)) return false;
  const focused = previous[state.preservedGridFocusIndex];
  const remaining = previous.filter(session => session.machine !== machine);
  if (remaining.length <= 1) {
    clearPreservedGrid();
    return true;
  }
  state.preservedGridSessions = remaining;
  state.preservedGridFocusIndex = focused && remaining.includes(focused)
    ? remaining.indexOf(focused)
    : Math.min(state.preservedGridFocusIndex, remaining.length - 1);
  return true;
}

export type GridRetirementResult = "unaffected" | "grid" | "single" | "empty";

export function retireGridSessionsForMachine(machine: string): GridRetirementResult {
  const previous = state.gridSessions;
  if (!previous.some(session => session.machine === machine)) return "unaffected";
  const focused = previous[state.gridFocusIndex];
  const remaining = previous.filter(session => session.machine !== machine);
  for (const session of previous) {
    if (session.machine !== machine) continue;
    clearGridCellTakeControlTimer(session);
    session._slowLoad?.stop();
    session.controller?.dispose();
    session.controller = null;
    session._cellElement?.remove();
    session._cellElement = null;
  }
  state.gridSessions = remaining;
  state.gridFocusIndex = focused && remaining.includes(focused)
    ? remaining.indexOf(focused)
    : Math.min(state.gridFocusIndex, Math.max(0, remaining.length - 1));
  if (remaining.length >= 2) {
    renderGridCells();
    restoreGridFocus();
    return "grid";
  }
  if (remaining.length === 1) {
    // Keep the mounted controller/socket authoritative rather than remounting
    // it as a single terminal during peer retirement. This marker makes the
    // exceptional live one-cell grid participate in the normal grid lifecycle.
    remaining[0]._retainedSingle = true;
    renderGridCells();
    restoreGridFocus();
    return "grid";
  }
  updateGridLayout();
  return "empty";
}

export function setCurrentSessionFromGridFocus(sessions, focusIndex) {
  if (!sessions.length) return;
  const idx = Math.max(0, Math.min(focusIndex, sessions.length - 1));
  const focused = sessions[idx];
  if (!focused) return;
  setState({ currentSession: focused.session, currentMachine: focused.machine || "" });
}

export function returnToTerminalView() {
  deps.showView("terminal");
  if (state.activeDelegationRoot) {
    if (state.focusedDelegationSession) {
      if (!state.terminalController) deps.initTerminal();
    } else renderDelegationGridCells();
    return true;
  }
  if (restorePreservedGrid()) return true;
  if (!state.currentSession) return false;
  if (!state.terminalController) deps.initTerminal();
  return true;
}

// Grid mounts also attach background cells. Only the explicitly selected cell is read.
const pendingReview = new WeakSet<GridSession>();
export function acknowledgeGridSession(gs: GridSession | undefined): void {
  if (!gs?.sessionId || gs._collapsed || state.currentView !== "terminal") return;
  if (gs.controller?.isConnected) deps.acknowledge(gs.sessionId, gs.machine || "");
  else pendingReview.add(gs);
}

function applyGridFocus(
  sessions: GridSession[],
  idx: number,
  containerSelector: string,
  setFocusIndex: (index: number) => void,
): void {
  if (idx < 0 || idx >= sessions.length) return;
  setFocusIndex(idx);
  sessions.forEach((gs, index) => {
    if (!gs.controller?.term) return;
    const focused = index === idx;
    gs.controller.term.options.disableStdin = !focused;
    gs.controller.term.options.cursorBlink = focused && !wfCursorBlinkDisabled;
  });
  document.querySelectorAll(`${containerSelector} .grid-cell`).forEach((cell, index) => {
    cell.classList.toggle("grid-focused", index === idx);
  });
  const focusedSession = sessions[idx];
  if (!focusedSession) return;
  setState({ currentSession: focusedSession.session, currentMachine: focusedSession.machine || "" });
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  deps.renderSidebar();
  focusedSession.controller?.focus();
}

function restoreGridFocus(idx = state.gridFocusIndex): void {
  applyGridFocus(state.gridSessions, idx, "#desktop-grid-container", index => { state.gridFocusIndex = index; });
}

export function setGridFocus(idx: number): void {
  restoreGridFocus(idx);
  acknowledgeGridSession(state.gridSessions[idx]);
}

export function setDelegationGridFocus(idx: number): void {
  applyGridFocus(state.delegationGridSessions, idx, "#delegation-grid-container", index => {
    state.delegationGridFocusIndex = index;
  });
  acknowledgeGridSession(state.delegationGridSessions[idx]);
}

function geometryFocusIndex(
  sessions: readonly GridSession[],
  focusIndex: number,
  surface: GridSurface,
  container: HTMLElement | null,
  direction: "left" | "right" | "up" | "down",
): number | null {
  const visible = visibleGridSessions(sessions);
  if (visible.length === 0) return null;
  const focused = sessions[focusIndex];
  const selected = focused && visible.includes(focused) ? focused : visible[0]!;
  const geometry = currentTerminalGeometry(container, sessions, focusIndex, surface);
  const targetPane = geometry ? nearestPaneInDirection(geometry.layout, workspacePaneId(selected), direction) : null;
  if (targetPane) {
    const target = sessions.findIndex(session => workspacePaneId(session) === targetPane && visible.includes(session));
    if (target >= 0) return target;
  }
  const selectedVisibleIndex = visible.indexOf(selected);
  const fallback = visible[gridArrowNav(direction, selectedVisibleIndex, visible.length)];
  return fallback ? sessions.indexOf(fallback) : null;
}

export function moveGridFocusByArrow(direction: "left" | "right" | "up" | "down"): boolean {
  if (state.currentView !== "terminal") return false;
  if (state.activeDelegationRoot && !state.focusedDelegationSession) {
    const target = geometryFocusIndex(state.delegationGridSessions, state.delegationGridFocusIndex, "delegation", document.getElementById("delegation-grid-container"), direction);
    if (target === null) return false;
    setDelegationGridFocus(target);
    return true;
  }
  if (!isGridActive()) return false;
  const target = geometryFocusIndex(state.gridSessions, state.gridFocusIndex, "manual", document.getElementById("desktop-grid-container"), direction);
  if (target === null) return false;
  setGridFocus(target);
  return true;
}

export function suspendGridMode() {
  const preserved = suspendGridState(state.gridSessions, state.gridFocusIndex);
  if (preserved.sessions.length >= 2) {
    state.preservedGridSessions = preserved.sessions;
    state.preservedGridFocusIndex = preserved.focusIndex;
  } else {
    clearPreservedGrid();
  }
  cancelGridRelayoutTransition();
  for (const gs of state.gridSessions) {
    clearGridCellTakeControlTimer(gs);
    if (gs.controller) gs.controller.dispose();
    if (gs._cellElement) { gs._cellElement.remove(); gs._cellElement = null; }
  }
  state.gridSessions = [];
  state.gridFocusIndex = 0;
  const container = document.getElementById("desktop-grid-container");
  container.className = "";
  container.style.display = "";
  container.innerHTML = "";
  const dtc = document.getElementById("desktop-terminal-container");
  dtc.style.display = "none";
  dtc.innerHTML = "";
  state.terminalController = null;
  if (preserved.focusedSession) {
    setState({
      currentSession: preserved.focusedSession.session,
      currentMachine: preserved.focusedSession.machine || "",
    });
  }
}

export function restorePreservedGrid() {
  if (!hasPreservedGrid()) return false;
  // Stale sessions (broker session exited while grid was suspended) are
  // handled gracefully: each cell's controller will receive
  // CLOSE_CODE_SESSION_UNAVAILABLE (4001) and transition to "session-ended"
  // state without crashing the grid.
  const restored = resumeGridState(state.preservedGridSessions, state.preservedGridFocusIndex);
  state.gridSessions = restored.sessions.map(gs => ({
    session: gs.session,
    sessionId: gs.sessionId,
    machine: gs.machine || "",
    controller: null,
  }));
  state.gridFocusIndex = restored.focusIndex;
  clearPreservedGrid();
  setCurrentSessionFromGridFocus(state.gridSessions, state.gridFocusIndex);
  renderGridCells();
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  deps.renderSidebar();
  return true;
}

export function backFromSettings() {
  if (state.viewBeforeSettings === "terminal") {
    if (returnToTerminalView()) return;
    deps.backToSessions();
    return;
  }
  if (state.viewBeforeSettings === "sessions") {
    deps.backToSessions();
    return;
  }
  deps.showView(state.viewBeforeSettings || "sessions");
}

export function addToGrid(session: string, machine?: string): void {
  if (state.activeDelegationRoot) deps.leaveDelegationWorkspace?.();
  const trace = __wfTraceStart(session, machine || "", { mode: "grid" });
  __wfTraceEvent(trace, "addToGrid.start");
  if (!canOpenMultiTerminalGrid()) return;
  const targetMachine = machine || "";
  if (state.currentView !== "terminal" && hasPreservedGrid()) {
    const result = addToGridState(
      state.preservedGridSessions,
      session,
      targetMachine,
      state.currentSession || "",
      state.currentMachine || "",
      deps.sessionIdFor(session, targetMachine) ?? undefined,
      state.currentSession ? deps.sessionIdFor(state.currentSession, state.currentMachine || "") ?? undefined : undefined,
    );
    if (!result) return;
    state.preservedGridSessions = result.sessions;
    state.preservedGridFocusIndex = result.focusIndex;
    setCurrentSessionFromGridFocus(state.preservedGridSessions, state.preservedGridFocusIndex);
    deps.showView("terminal", true);
    restorePreservedGrid();
    return;
  }
  if (state.gridSessions.length >= MAX_GRID_CELLS) return;
  // Must be on terminal view to build a grid — switch if needed
  if (state.currentView !== "terminal") {
    deps.showView("terminal", true);
  }
  // If sidebar is auto-expanded (hover), force it collapsed synchronously so
  // the grid sizes against the final layout. Without this, grid cells fit to
  // the expanded width and leave a gap on the right after the sidebar closes.
  if (state.sidebarAutoExpanded) {
    const sb = document.getElementById("desktop-sidebar");
    if (sb) {
      sb.style.transition = "none";
      sb.classList.add("collapsed");
      void sb.offsetHeight;
      sb.style.transition = "";
    }
    state.sidebarCollapsed = true;
    state.sidebarAutoExpanded = false;
  }
  // Already in grid?
  if (state.gridSessions.some(gs => gs.session === session && (gs.machine || "") === (machine || ""))) return;
  // Track which session had a full-width PTY (needs reset on grid connect)
  const singleTermSession = (state.terminalController?.term && state.currentSession) ? state.currentSession : null;
  const singleTermMachine = singleTermSession ? (state.currentMachine || "") : "";
  const termTarget = deps.termTarget();
  const gs = {
    session,
    sessionId: deps.sessionIdFor(session, targetMachine) ?? undefined,
    machine: machine || "",
    controller: null,
  };
  state.gridSessions.push(gs);
  // If transitioning from single to grid, add current session too
  if (state.gridSessions.length === 1 && state.currentSession) {
    const alreadyAdded = session === state.currentSession && (machine || "") === state.currentMachine;
    if (!alreadyAdded) {
      state.gridSessions.unshift({
        session: state.currentSession,
        sessionId: termTarget?.session === state.currentSession
          && termTarget.machine === (state.currentMachine || "")
          ? termTarget.sessionId
          : undefined,
        machine: state.currentMachine,
        controller: null,
      });
    }
  }
  // Mark sessions that had a full-width PTY for reset
  if (singleTermSession) {
    for (const g of state.gridSessions) {
      if (g.session === singleTermSession && (g.machine || "") === singleTermMachine) {
        g._resetPty = true;
      }
    }
  }
  if (isGridActive()) {
    // Destroy single-terminal mode
    deps.destroyTerminal();
    state.gridFocusIndex = state.gridSessions.length - 1;
    renderGridCells();
    acknowledgeGridSession(gs);
    document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
    deps.renderSidebar();
  } else {
    // Only 1 session queued — no current session to pair with.
    // Fall back to just opening it as a single terminal.
    state.gridSessions = [];
    deps.openSession(session, machine || undefined);
  }
}

export function removeFromGrid(idx) {
  if (idx < 0 || idx >= state.gridSessions.length) return;
  const gs = state.gridSessions[idx];
  // Cleanup controller before removing DOM (dispose needs container for removeEventListener)
  clearGridCellTakeControlTimer(gs);
  if (gs.controller) gs.controller.dispose();
  if (gs._cellElement) { gs._cellElement.remove(); gs._cellElement = null; }
  state.gridSessions.splice(idx, 1);
  // Adjust focus — shift left when a cell before the focused one is removed
  if (idx < state.gridFocusIndex) {
    state.gridFocusIndex--;
  } else if (state.gridFocusIndex >= state.gridSessions.length) {
    state.gridFocusIndex = Math.max(0, state.gridSessions.length - 1);
  }
  if (state.gridSessions.length <= 1) {
    // Exit grid mode → single terminal
    exitGridMode();
  } else {
    // Update layout and indices without full renderGridCells
    state.gridSessions.forEach((g, i) => {
      if (g._cellElement) {
        g._cellElement.dataset.gridIndex = i;
        g._cellElement.classList.toggle("grid-focused", i === state.gridFocusIndex);
      }
    });
    updateGridLayout();
    // Topology changes may not trigger an observer in every browser.
    scheduleGridRelayoutFit(state.gridSessions, true);
    restoreGridFocus();
  }
  deps.renderSidebar();
}

// skipRestore: when true, preserves session identity state but does NOT call
// initTerminal(). Pass true when navigating AWAY from terminal view so
// the caller controls when the terminal is next initialized.
export function exitGridMode(skipRestore?) {
  cancelGridRelayoutTransition();
  // Determine which session to restore before destroying
  const remaining = state.gridSessions.length >= 1 ? state.gridSessions[0] : null;
  const restoreSession = remaining ? remaining.session : state.currentSession;
  const restoreMachine = remaining ? (remaining.machine || "") : state.currentMachine;
  const restoreInspectionTarget = remaining ? gridInspectionTarget(remaining) : null;
  // Destroy all grid sessions
  for (const gs of state.gridSessions) {
    clearGridCellTakeControlTimer(gs);
    if (gs._cellElement) { gs._cellElement.remove(); gs._cellElement = null; }
    if (gs.controller) gs.controller.dispose();
  }
  state.gridSessions = [];
  state.gridFocusIndex = 0;
  clearPreservedGrid();
  // Fully clean up grid container
  const container = document.getElementById("desktop-grid-container");
  container.className = "";
  container.style.display = "";
  container.innerHTML = "";
  // Ensure single-terminal container is reset
  const dtc = document.getElementById("desktop-terminal-container");
  dtc.style.display = "none";
  dtc.innerHTML = "";
  // Clear state.terminalController reference in case it's stale
  state.terminalController = null;
  // Preserve which session to restore when returning to terminal view
  if (restoreSession) {
    setState({ currentSession: restoreSession, currentMachine: restoreMachine });
  }
  // Restore single-terminal mode (skip when navigating away from terminal view)
  if (!skipRestore && restoreSession) {
    deps.initTerminal(undefined, restoreInspectionTarget);
    deps.renderSidebar();
  }
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
}

function scheduleGridRelayoutFit(
  sessions: GridSession[] = state.gridSessions,
  hideUntilRepaint = false,
  containerId = "desktop-grid-container",
  activeSessions: GridSession[] = state.gridSessions,
  onSettled?: (acknowledged: boolean) => void,
): void {
  if (onSettled) _gridRelayoutSettlementCallbacks.add(onSettled);
  if (_gridRelayoutFitRaf != null) cancelAnimationFrame(_gridRelayoutFitRaf);
  if (_gridRelayoutRevealRaf != null) {
    cancelAnimationFrame(_gridRelayoutRevealRaf);
    _gridRelayoutRevealRaf = null;
  }
  const cells = sessions.filter(gs => !!gs.controller);
  if (hideUntilRepaint) {
    for (const gs of cells) {
      gs._cellElement?.classList.add("transitioning");
      _gridRelayoutHiddenSessions.add(gs);
    }
  }
  const transitionId = ++state.gridRelayoutTransitionId;
  _gridRelayoutFitRaf = requestAnimationFrame(() => {
    _gridRelayoutFitRaf = null;
    if (transitionId !== state.gridRelayoutTransitionId) return;
    if (activeSessions.length < 1) { settleGridRelayout(true); return; }
    const container = document.getElementById(containerId);
    if (container) void container.offsetWidth;
    const revealAfterRepaint = () => {
      if (transitionId !== state.gridRelayoutTransitionId) return;
      if (_gridRelayoutHiddenSessions.size === 0) { settleGridRelayout(true); return; }
      _gridRelayoutRevealRaf = requestAnimationFrame(() => {
        if (transitionId !== state.gridRelayoutTransitionId) return;
        for (const gs of _gridRelayoutHiddenSessions) {
          if (activeSessions.includes(gs) && gs.controller) {
            try { gs.controller.forceRepaint(); } catch (e) { console.warn("[grid] cell repaint failed:", e); }
          }
        }
        _gridRelayoutRevealRaf = requestAnimationFrame(() => {
          if (transitionId !== state.gridRelayoutTransitionId) return;
          _gridRelayoutRevealRaf = null;
          for (const gs of _gridRelayoutHiddenSessions) {
            gs._cellElement?.classList.remove("transitioning");
          }
          _gridRelayoutHiddenSessions.clear();
          settleGridRelayout(true);
        });
      });
    };
    const orderedSettlements: Promise<OrderedResizeSettlement>[] = [];
    for (const gs of cells) {
      if (!activeSessions.includes(gs) || !gs.controller) continue;
      const controller = gs.controller;
      const supportsOrderedResize = controller.supportsOrderedResize;
      try {
        const settlement = controller.resize();
        if (supportsOrderedResize) {
          orderedSettlements.push(Promise.resolve(settlement).then((outcome) => {
            return outcome === "acknowledged" || outcome === "cancelled" ? outcome : "cancelled";
          }, (error: unknown) => {
            console.warn("[grid] cell resize settlement failed:", error);
            return "cancelled" as const;
          }));
        }
      } catch (error: unknown) {
        console.warn("[grid] cell resize failed:", error);
        if (supportsOrderedResize) orderedSettlements.push(Promise.resolve("cancelled"));
      }
    }
    if (orderedSettlements.length === 0) {
      revealAfterRepaint();
      return;
    }
    void Promise.all(orderedSettlements).then((outcomes) => {
      if (transitionId !== state.gridRelayoutTransitionId) return;
      if (outcomes.some((outcome) => outcome === "cancelled")) {
        settleGridRelayout(false);
        return;
      }
      revealAfterRepaint();
    });
  });
}

/** Hide terminal canvases + show loading overlay (before sidebar CSS transition). */
export function hideGridCellsForTransition() {
  const activeSessions = state.activeDelegationRoot && !state.focusedDelegationSession
    ? state.delegationGridSessions
    : (isGridActive() ? state.gridSessions : null);
  if (activeSessions) {
    for (const gs of activeSessions) gs._cellElement?.classList.add("transitioning");
  } else {
    document.getElementById("desktop-terminal-container")?.classList.add("transitioning");
  }
}

/** Remove loading overlay + reveal canvases (no PTY resize). */
export function revealGridCellsWithoutResize() {
  const activeSessions = state.activeDelegationRoot && !state.focusedDelegationSession
    ? state.delegationGridSessions
    : (isGridActive() ? state.gridSessions : null);
  if (activeSessions) {
    for (const gs of activeSessions) gs._cellElement?.classList.remove("transitioning");
  } else {
    document.getElementById("desktop-terminal-container")?.classList.remove("transitioning");
  }
}

export function scheduleGridStabilizedFit(onSettled?: (acknowledged: boolean) => void) {
  if (state.activeDelegationRoot && !state.focusedDelegationSession) {
    applyWorkspaceTerminalGeometry();
    scheduleGridRelayoutFit(
      state.delegationGridSessions,
      true,
      "delegation-grid-container",
      state.delegationGridSessions,
      onSettled,
    );
    return;
  }
  if (isGridActive()) {
    applyWorkspaceTerminalGeometry();
    scheduleGridRelayoutFit(state.gridSessions, true, "desktop-grid-container", state.gridSessions, onSettled);
  }
  else onSettled?.(true);
}

function isSessionVisibleInDelegationGrid(session, machine): boolean {
  if (!state.activeDelegationRoot || state.focusedDelegationSession) return false;
  return state.delegationGridSessions.some(gs =>
    !gs._collapsed && gs.session === session && (gs.machine || "") === (machine || ""),
  );
}

export function isSessionInGrid(session, machine) {
  if (state.activeDelegationRoot) {
    return isSessionVisibleInDelegationGrid(session, machine);
  }
  const sessions = isGridActive() ? state.gridSessions : state.preservedGridSessions;
  return sessions.some(gs => gs.session === session && (gs.machine || "") === (machine || ""));
}

export function toggleGrid(session, machine, event?) {
  if (event) { event.stopPropagation(); event.preventDefault(); }
  if (state.activeDelegationRoot && !state.focusedDelegationSession) {
    const match = state.delegationGridSessions.find(gs => gs.session === session && (gs.machine || "") === (machine || ""));
    if (match) {
      match._collapsed = !match._collapsed;
      renderDelegationGridCells();
      deps.renderSidebar();
      return;
    }
  }
  if (!isGridActive() && hasPreservedGrid() && state.currentView !== "terminal") {
    const idx = state.preservedGridSessions.findIndex(gs => gs.session === session && (gs.machine || "") === (machine || ""));
    if (idx !== -1) {
      const result = removeFromGridState(state.preservedGridSessions, idx, state.preservedGridFocusIndex);
      if (result.exitGrid) {
        state.preservedGridSessions = [];
        state.preservedGridFocusIndex = 0;
        if (result.restoreSession) {
          setState({
            currentSession: result.restoreSession.session,
            currentMachine: result.restoreSession.machine || "",
          });
        }
      } else {
        state.preservedGridSessions = result.sessions;
        state.preservedGridFocusIndex = result.focusIndex;
        setCurrentSessionFromGridFocus(state.preservedGridSessions, state.preservedGridFocusIndex);
      }
      deps.renderSidebar();
      return;
    }
  }
  if (isSessionInGrid(session, machine)) {
    const idx = state.gridSessions.findIndex(gs => gs.session === session && (gs.machine || "") === (machine || ""));
    if (idx !== -1) removeFromGrid(idx);
  } else {
    addToGrid(session, machine);
  }
}
