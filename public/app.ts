import { sessionMetaHtml } from "./session-meta";
import { continuationBadgeHtml } from "./continuation-badge";
import type { SessionMeta } from "../src/session-meta-contract";
import {
  esc, escAttr, loadStoredJson, isDesktop,
  wpSettings, TERM_PRESETS, toggleSetting,
  initSettings, haptic,
  QC_STORAGE_KEY, RECENTS_STORAGE_KEY, MAX_RECENTS,
  state, setState,
  DESKTOP_TERMINAL_SCROLLBACK,
} from "./app-state";

import {
  initGridDeps, acknowledgeGridSession,
  isGridActive,
  hasPreservedGrid, clearPreservedGrid, retireGridSessionsForMachine,
  retirePreservedGridSessionsForMachine,
  moveGridFocusByArrow, returnToTerminalView, setGridFocus, suspendGridMode,
  backFromSettings, addToGrid, removeFromGrid, exitGridMode,
  hideGridCellsForTransition, revealGridCellsWithoutResize,
  scheduleGridStabilizedFit, isSessionInGrid, toggleGrid,
  canOpenMultiTerminalGrid, disposeDelegationGrid, gridInspectionTarget,
  renderDelegationGridCells, setDelegationGridMembers, suspendDelegationGridTerminals,
  initWorkspaceTerminalLayouts, selectWorkspaceTerminalLayout,
} from "./app-grid";
import type { DelegationGridMember } from "./app-grid";
import { TerminalLayoutRegistry } from "./terminal-layout-registry";
import { createWorkspaceShell, loadWorkspaceShellPreferences } from "./workspace-shell";
import { WidgetLayout, SESSIONS_PANEL, TERMINALS_PANEL } from "./widget-layout";
import { createWorkspaceDocking } from "./workspace-docking";
import { ExtensionHost } from "./extension-host";
import { createExtensionAccessPrompt } from "./extension-access-prompt";
import { WidgetVisibility, WIDGET_VISIBILITY_PREFIX } from "./widget-visibility";
import { createWidgetManager } from "./widget-manager";
import { resolveWorkspaceExtensionScope } from "./extension-scope";

import { bindDelegatedAppActions, SESSION_CARD_VIEW } from "./app-action-controller";
import type { SessionCardView } from "./app-action-controller";
import { setupTouchScrollHandler } from "./app-touch";
import { showAppDialog } from "./app-dialog";
import { cleanupWarning, type CascadeReport } from "../src/session-cascade-contract";
import { captureSessionActionFocus, showOrganizationEditor } from "./session-organization";
import type { OrganizationEditorOptions } from "./session-organization";
import { isSessionOrganization, SESSION_ORGANIZATION_ID } from "../src/session-organization-contract";
import type { SessionOrganization } from "../src/session-organization-contract";
import { createSessionInspector } from "./session-inspector";
import { rankProjectNames } from "./project-picker";
import { createPickerLaunchFlow } from "./picker-launch-flow";
import { authenticatedFetchWithTimeout, browserAuthFetch, getBrowserAuthToken } from "./browser-auth";
import { SessionLifecycleStreamError, startSessionLifecycleStream } from "./session-lifecycle-stream";
import { isRequestTimeout } from "./fetch-timeout";
import { probeBackendStatus } from "./backend-probe";
import { createReconnectBanner } from "./reconnect-banner";
import { keyboardOcclusionHeight } from "./viewport-geometry";
import type { OrderedResizeSettlement } from "./ordered-resize";
import { RESIZE_SEND_DEBOUNCE_MS } from "./pty-socket-client";
import {
  createPtyTerminalController as createStrictPtyTerminalController,
  INITIAL_HYDRATION_SETTLE_MS,
  INITIAL_HYDRATION_SILENCE_MS,
  INITIAL_HYDRATION_MIN_PENDING_MS,
  type PtyTerminalController,
  type PtyTerminalControllerOpts,
  type TerminalInstance,
  type TerminalInstanceOptions,
} from "./pty-terminal-controller";
import {
  GhosttyPrewarmPool,
  scheduleGhosttyPrewarmRefill,
} from "./ghostty-prewarm-pool";

import {
  __wfTraceStart, __wfTraceEvent, __wfTraceGet, wfTraceEnabled, wfCursorBlinkDisabled,
} from "./app-debug";
import {
  createTerminalSlowPathIndicator,
  revealTerminalConflict,
  setTerminalLoadVisualState,
  type TerminalLoadVisualState,
} from "./terminal-loading-ui";
import {
  canParkTerminal,
  createParkedTerminalExpiry,
  createTerminalPool,
  createTerminalShellSlot,
  HIDDEN_PARKED_EVICT_MS,
  MOBILE_TERMINAL_POOL_SIZE,
  PARKED_TERMINAL_TTL_MS,
  shouldEvictParkedTerminal,
  showAfterReleasingStaleVisible,
  TERMINAL_POOL_SIZE,
  type ParkedTerminalEvent,
  type TerminalPoolKey,
} from "./terminal-pool";
import { resolveParkedTerminalDebugTtlMs, resolveTerminalPoolDebugSize } from "../src/terminal-pool-debug";
import { createTerminalLiveGate, mountAndConnectTerminal } from "./terminal-bootstrap";
import type { TerminalLiveGate } from "./terminal-bootstrap";
import { scheduleTakeControlFallback } from "./take-control-coordinator";
import {
  resolveGhosttyPrewarmDebugPoolSize,
  resolveGhosttyPrewarmDebugTiming,
} from "../src/ghostty-prewarm-debug";
import { DEFAULT_GHOSTTY_PREWARM_POOL_SIZE } from "../src/ghostty-prewarm-policy";
import { resumeMobileTerminal } from "../src/mobile-foreground";
import { AGENT_KIND, supportsAutonomy } from "../src/agent-kind";
import {
  FIRST_SESSION_GUIDE_URL,
  PHONE_PWA_NOTIFICATIONS_GUIDE_URL,
  SECURITY_AND_TRUST_URL,
  SESSION_CONTROL_CREATE_URL,
} from "../src/documentation-links";
import { sessionRuntimeState, sessionRuntimeUi, sessionTier } from "../src/agent-runtime-ui";
import type { SessionInspectorTarget, SessionSnapshot } from "./session-inspector";
import type { Inbox } from "./inbox";
import {
  delegationGridMembers,
  delegationRootSession,
  projectDelegationSessions,
  sessionIdentityId,
  sessionParentReference,
} from "./delegation-sessions";
import { loadSessionGroupCollapse, projectSessionGroups, saveSessionGroupCollapse, sessionGroupKey, sessionGroupLabel, sessionGroupRoot } from "./session-grouping";
import { harnessIconHtml as knownHarnessIconHtml } from "./harness-icon";
import type {
  DelegationSessionLike as BaseDelegationSessionLike,
  DelegationSessionRow,
} from "./delegation-sessions";
type DelegationSessionLike = BaseDelegationSessionLike & {
  readonly meta?: SessionMeta;
  readonly footer?: string;
};
import {
  loadSessionOrder,
  moveSessionRelative,
  orderDelegationSessionRows,
  reconcileSessionOrder,
  recordManualSessionMove,
  replaceMachineSessionOrder,
  resetMachineSessionOrder,
  saveSessionOrder,
  type SessionOrderIdentity,
} from "./session-order";
import { compareSessionAttention, inboxSectionRoots, sessionRequest, sessionSection, type InboxSection, orderTriageSessionRows, sessionAttention, sessionTriagePriorities } from "./session-triage";
import {
  bindSessionOrderEvents,
  type SessionOrderCardReference,
} from "./session-order-ui";
import {
  loadMachineGroupPreferences,
  moveMachineRelative,
  orderMachineGroups,
  reconcileMachineOrder,
  saveMachineGroupPreferences,
  setMachineGroupCollapsed,
  type MachineGroupSurface,
} from "./machine-group-preferences";
import {
  bindMachineGroupEvents,
  type MachineGroupEventController,
  type MachineGroupReference,
} from "./machine-group-ui";
import { AGENT_STATUS_STATE } from "../src/agent-status-contract";
import { TERMINAL_PREFILL_MODE } from "../src/terminal-prefill";
import type { TerminalPrefillMode } from "../src/terminal-prefill";
import { WOLFPACK_TERMINAL_THEME } from "../src/terminal-theme";
import { nextMenuSelection } from "../src/menu-navigation";
import { parseSessionNotificationRoute } from "../src/session-notification-route";
import {
  DEFAULT_QUIET_ALERT_POLICY,
  isQuietAlertFact,
  isQuietAlertPolicy,
  QUIET_ALERT_MAX_SECONDS,
  QUIET_ALERT_MIN_SECONDS,
  QUIET_ALERT_MODE,
} from "../src/quiet-alert-policy";
import type { QuietAlertPolicy } from "../src/quiet-alert-policy";
import type { TaskWorkerExtensionPolicy } from "../src/task-worker-policy-contract";
import {
  createTailnetDiscoveryAutoRefresh,
} from "../src/tailnet-discovery-auto-refresh";
import {
  LOCAL_MACHINE_IDENTITY,
  retainedStaleMachines,
  TailnetPeerRegistry,
  isStableMachineIdentity,
  probeTailnetCandidates,
} from "../src/tailnet-peer-registry";
import type {
  TailnetPeerEntry,
  TailnetPeerIdentityReplacement,
} from "../src/tailnet-peer-registry";
import { candidateEnumerationCandidates } from "../src/tailnet-machine-contract";
import { serializeBufferTail } from "../src/terminal-buffer";
import {
  encodeTerminalBinary,
  sendMessageDraftAttempt,
  shouldInsertMessageNewlineFromAccessoryKey,
  shouldInterceptCopy,
  shouldInterceptBacktab,
  shouldSubmitMessageInputOnEnter,
} from "../src/terminal-input";
import {
  fetchTimeoutMs as peerHealthTimeoutMs,
  recordFailure as peerHealthRecordFailure,
  recordSuccess as peerHealthRecordSuccess,
} from "../src/peer-health";
import {
  classifyDisconnect,
  handleControlGranted,
  handleDisplaced,
  handleTakeControlClick,
  handleViewerConflict,
  prepareAutoTakeControl,
} from "../src/take-control-logic";
import {
  BACKEND_PROBE_TIMEOUT_MS,
  type BackendProbeResult,
  type ReconnectStatus,
} from "../src/connection-status";

// ── WASM capability guard ──

const GHOSTTY_PREWARM_POOL_SIZE = resolveGhosttyPrewarmDebugPoolSize({
  debugEnabled: wfTraceEnabled,
  storage: safeLocalStorage(),
  defaultPoolSize: DEFAULT_GHOSTTY_PREWARM_POOL_SIZE,
});
const GHOSTTY_PREWARM_DELAY_MS = 0;

function safeLocalStorage(): Storage | null {
  try { return window.localStorage; }
  catch { return null; }
}

const collapsedSessionGroups = loadSessionGroupCollapse(safeLocalStorage());
let sessionOrder = loadSessionOrder(safeLocalStorage());
// Stable server-order fallback is not a user-authored manual position.
let automaticSessionOrder: SessionOrderIdentity[] = [];
const manuallyOrderedMachines = new Set(sessionOrder.map(identity => identity.machineUrl));
let machineGroupPreferences = loadMachineGroupPreferences(safeLocalStorage());
let machineGroupEventController: MachineGroupEventController | null = null;

interface GhosttyPrewarmDebugEvent {
  readonly t: number;
  readonly kind: string;
  readonly slot?: number;
  readonly delayMs?: number;
  readonly readyCount?: number;
  readonly poolSize?: number;
}

interface GhosttyPrewarmDebugState {
  readonly startPerf: number;
  readonly events: GhosttyPrewarmDebugEvent[];
  readyCount: number;
}

function ghosttyPrewarmDebugState(): GhosttyPrewarmDebugState | null {
  if (!wfTraceEnabled) return null;
  const target = window as unknown as { __wfGhosttyPrewarm?: GhosttyPrewarmDebugState };
  target.__wfGhosttyPrewarm ??= { startPerf: 0, events: [], readyCount: 0 };
  return target.__wfGhosttyPrewarm;
}

function recordGhosttyPrewarmEvent(kind: string, fields?: Omit<GhosttyPrewarmDebugEvent, "kind" | "t">): void {
  const state = ghosttyPrewarmDebugState();
  if (!state) return;
  state.events.push({
    t: +(performance.now() - state.startPerf).toFixed(3),
    kind,
    ...(fields || {}),
  });
}

const ghosttyPrewarmPool = new GhosttyPrewarmPool<unknown>({
  maxSize: GHOSTTY_PREWARM_POOL_SIZE,
  create: async () => {
    if (typeof window.createIsolatedGhostty !== "function") {
      throw new Error("createIsolatedGhostty unavailable");
    }
    return window.createIsolatedGhostty();
  },
  onReady: () => {
    const state = ghosttyPrewarmDebugState();
    if (!state) return;
    state.readyCount++;
    recordGhosttyPrewarmEvent("prewarm.ready", { readyCount: state.readyCount });
  },
  onError: (error) => {
    recordGhosttyPrewarmEvent("prewarm.error");
    console.debug("[wf] ghostty prewarm failed:", error);
  },
});

let ghosttyLoadPromise: Promise<void> | null = null;
let ghosttyRendererReady = false;

function ensureGhosttyLoaded(): Promise<void> {
  if (typeof window.Terminal === "function" && typeof window.FitAddon === "function") {
    return (window.ghosttyReady ?? Promise.resolve()).then(() => {
      ghosttyRendererReady = true;
    });
  }
  if (ghosttyLoadPromise) return ghosttyLoadPromise;
  ghosttyLoadPromise = new Promise<void>((resolve, reject) => {
    const source = document.querySelector<HTMLMetaElement>('meta[name="wolfpack-ghostty-src"]')?.content;
    if (!source) return reject(new Error("Ghostty asset URL is unavailable"));
    const script = document.createElement("script");
    // WebKit can transfer a fetch preload twice. Hand the matching request
    // directly to this script, without a global cache or a second fetch.
    const wasm = document.querySelector<HTMLMetaElement>('meta[name="wolfpack-wasm-src"]')?.content;
    if (wasm && typeof WebAssembly !== "undefined") {
      const url = new URL(wasm, location.href).href;
      const response = fetch(url);
      // The request can fail before the renderer starts awaiting it.
      response.catch(error => console.debug("[wf] terminal WASM request failed:", error));
      Object.assign(script, { ghosttyWasm: { url, response } });
    }
    script.src = source;
    script.async = true;
    script.onload = () => {
      const ready = window.ghosttyReady ?? Promise.resolve();
      ready.then(() => {
        ghosttyRendererReady = true;
        resolve();
      }, reject);
    };
    script.onerror = () => {
      script.remove(); // Release the unused binary response before a retry.
      reject(new Error("Failed to load terminal renderer"));
    };
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    ghosttyLoadPromise = null;
    throw error;
  });
  return ghosttyLoadPromise;
}

function canUseWasmTerminal(): boolean {
  return !window.wasmFailed;
}

function ensureGridIsolation(): Promise<boolean> {
  return ensureGhosttyLoaded().then(() => typeof window.createIsolatedGhostty === "function");
}

function scheduleGhosttyPrewarm(): void {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (connection?.saveData || (deviceMemory !== undefined && deviceMemory < 4)) return;
  const timing = resolveGhosttyPrewarmDebugTiming({
    debugEnabled: wfTraceEnabled,
    storage: safeLocalStorage(),
    defaults: { delayMs: GHOSTTY_PREWARM_DELAY_MS },
  });
  const warm = (): void => {
    recordGhosttyPrewarmEvent("schedule", { delayMs: timing.delayMs, poolSize: GHOSTTY_PREWARM_POOL_SIZE });
    void ensureGhosttyLoaded().then(() => {
      for (let i = 0; i < GHOSTTY_PREWARM_POOL_SIZE; i++) {
        const task = ghosttyPrewarmPool.prewarm();
        recordGhosttyPrewarmEvent(task ? "prewarm.start" : "prewarm.skip", { slot: i + 1 });
      }
    }).catch((error: unknown) => console.debug("[wf] ghostty prewarm skipped:", error));
  };
  const idle = window.requestIdleCallback;
  if (idle) window.setTimeout(() => idle(warm, { timeout: 2_000 }), timing.delayMs);
  else window.setTimeout(warm, timing.delayMs);
}

let ghosttyPrewarmRefillPending = false;

function scheduleGhosttyPrewarmRefillForConsumedInstance(): void {
  if (typeof window.createIsolatedGhostty !== "function") return;
  scheduleGhosttyPrewarmRefill({
    prewarm: () => ghosttyPrewarmPool.prewarm(),
    schedule: (task) => {
      requestAnimationFrame(() => {
        if (window.requestIdleCallback) window.requestIdleCallback(task, { timeout: 2_000 });
        else window.setTimeout(task, 0);
      });
    },
    waitUntilReady: () => window.ghosttyReady,
    onError: (error) => console.debug("[wf] ghostty prewarm refill skipped:", error),
  });
}

// ── Performance Metrics (UX-16) ──

const wpMetrics = {
  latencySamples: [],     // rolling window of render times (ms)
  maxLatencySamples: 200,
  reconnectCount: 0,
  sendFailCount: 0,
  sendCount: 0,
  wsMessagesReceived: 0,
  sessionOpenedAt: 0,
  lastUpdateAt: 0,
  recordLatency(ms) {
    this.latencySamples.push(ms);
    if (this.latencySamples.length > this.maxLatencySamples) this.latencySamples.shift();
    this.lastUpdateAt = Date.now();
  },
  percentile(p) {
    const s = this.latencySamples.slice().sort((a, b) => a - b);
    if (!s.length) return 0;
    const i = Math.ceil(s.length * p / 100) - 1;
    return s[Math.max(0, i)];
  },
  avg() {
    if (!this.latencySamples.length) return 0;
    return this.latencySamples.reduce((a, b) => a + b, 0) / this.latencySamples.length;
  },
  reset() {
    this.latencySamples = [];
    this.reconnectCount = 0;
    this.sendFailCount = 0;
    this.sendCount = 0;
    this.wsMessagesReceived = 0;
    this.sessionOpenedAt = Date.now();
    this.lastUpdateAt = 0;
  }
};

let debugPanelTimer = null;

function toggleDebugPanel() {
  const panel = document.getElementById("debug-panel");
  if (!panel) return;
  if (wpSettings.debugPanel) {
    panel.style.display = "block";
    renderDebugPanel();
    if (!debugPanelTimer) debugPanelTimer = setInterval(renderDebugPanel, 1000);
  } else {
    panel.style.display = "none";
    if (debugPanelTimer) { clearInterval(debugPanelTimer); debugPanelTimer = null; }
  }
}

function renderDebugPanel() {
  if (!wpSettings.debugPanel) return;
  const fmt = (v) => v > 0 ? v.toFixed(2) + "ms" : "—";
  const el = (id) => document.getElementById(id);
  const p50 = el("dbg-p50"); if (p50) p50.textContent = fmt(wpMetrics.percentile(50));
  const p95 = el("dbg-p95"); if (p95) p95.textContent = fmt(wpMetrics.percentile(95));
  const avg = el("dbg-avg"); if (avg) avg.textContent = fmt(wpMetrics.avg());
  const samples = el("dbg-samples"); if (samples) samples.textContent = String(wpMetrics.latencySamples.length);
  const wsMsgs = el("dbg-ws-msgs"); if (wsMsgs) wsMsgs.textContent = String(wpMetrics.wsMessagesReceived);
  const reconnects = el("dbg-reconnects"); if (reconnects) reconnects.textContent = String(wpMetrics.reconnectCount);
  const sends = el("dbg-sends"); if (sends) sends.textContent = String(wpMetrics.sendCount);
  const fails = el("dbg-send-fails"); if (fails) {
    fails.textContent = String(wpMetrics.sendFailCount);
    fails.style.color = wpMetrics.sendFailCount > 0 ? "#ff4444" : "#00ff41";
  }
  const uptime = el("dbg-uptime");
  if (uptime) {
    if (wpMetrics.sessionOpenedAt > 0) {
      const sec = Math.floor((Date.now() - wpMetrics.sessionOpenedAt) / 1000);
      const m = Math.floor(sec / 60), s = sec % 60;
      uptime.textContent = m > 0 ? m + "m " + s + "s" : s + "s";
    } else {
      uptime.textContent = "—";
    }
  }
}

// ── Quick Commands (UX-08) ──

function saveQuickCmds() {
  localStorage.setItem(QC_STORAGE_KEY, JSON.stringify(state.quickCmds));
}

function renderCmdPalette() {
  const el = document.getElementById("cmd-palette");
  if (!el) return;
  if (state.quickCmds.length === 0) {
    el.classList.remove("visible");
    el.innerHTML = "";
    return;
  }
  el.innerHTML = state.quickCmds.map((c, i) =>
    `<button type="button" class="cmd-chip" data-action="quick-send" data-index="${i}">${esc(c.label)}</button>`
  ).join("");
  el.classList.toggle("visible", state.kbAccessoryOpen);
}

function sendQuickCmd(index: number): void {
  const cmd = state.quickCmds[index];
  if (!cmd || !state.currentSession) return;
  haptic([30]);
  wpMetrics.sendCount++;
  if (!_sendTerminalInput(_textEncoder.encode(cmd.cmd + "\r"))) {
    wpMetrics.sendFailCount++;
  }
}

function renderQuickCmdSettings() {
  const list = document.getElementById("quick-cmds-list");
  if (!list) return;
  const last = state.quickCmds.length - 1;
  list.innerHTML = state.quickCmds.map(({ label, cmd }, index) => fillTemplate("quick-cmd", {
    label, cmd, index, first: index ? "data-up" : "hidden", last: index < last ? "data-down" : "hidden" })).join("");
}

async function addQuickCmd(): Promise<void> {
  const values = await showAppDialog({
    title: "Add quick command",
    fields: [
      { name: "label", label: "Label", placeholder: "Deploy" },
      { name: "command", label: "Command", placeholder: "bun run deploy" },
    ],
    confirmLabel: "Add command",
  });
  if (!values?.label || !values.command) return;
  state.quickCmds.push({ label: values.label, cmd: values.command });
  saveQuickCmds();
  renderQuickCmdSettings();
  renderCmdPalette();
}

async function editQuickCmd(index: number): Promise<void> {
  const quickCommand = state.quickCmds[index];
  if (!quickCommand) return;
  const values = await showAppDialog({
    title: "Edit quick command",
    fields: [
      { name: "label", label: "Label", value: quickCommand.label },
      { name: "command", label: "Command", value: quickCommand.cmd },
    ],
    confirmLabel: "Save changes",
  });
  if (!values?.label || !values.command) return;
  state.quickCmds[index] = { label: values.label, cmd: values.command };
  saveQuickCmds();
  renderQuickCmdSettings();
  renderCmdPalette();
}

function deleteQuickCmd(index: number): void {
  state.quickCmds.splice(index, 1);
  saveQuickCmds();
  renderQuickCmdSettings();
  renderCmdPalette();
}

function moveQuickCmd(index: number, direction: 1 | -1): void {
  const target = index + direction;
  if (target < 0 || target >= state.quickCmds.length) return;
  const tmp = state.quickCmds[index];
  state.quickCmds[index] = state.quickCmds[target];
  state.quickCmds[target] = tmp;
  saveQuickCmds();
  renderQuickCmdSettings();
  renderCmdPalette();
}

// ── Session Recents ──

function sessionKey(machine: string | null | undefined, name: string): string {
  return (machine || "") + "|" + name;
}

function saveRecents() {
  localStorage.setItem(RECENTS_STORAGE_KEY, JSON.stringify(state.sessionRecents));
}

function recordRecent(machine: string | null | undefined, name: string): void {
  const key = sessionKey(machine, name);
  state.sessionRecents = state.sessionRecents.filter(r => r.key !== key);
  state.sessionRecents.unshift({ key, name, machine: machine || "", ts: Date.now() });
  if (state.sessionRecents.length > MAX_RECENTS) state.sessionRecents.length = MAX_RECENTS;
  saveRecents();
}
/**
 * Creates a configured ghostty-web Terminal with addons, copy/paste, and stdin wired up.
 * @param {object} opts
 * @param {number} opts.fontSize
 * @param {number} opts.scrollback
 * @param {boolean} [opts.cursorBlink=true]
 * @param {boolean} [opts.disableStdin=false]
 * @param {(data: Uint8Array) => void} opts.sendInput - send raw bytes to the backend
 * @param {(msg: string) => void} opts.sendMessage - send a string message (e.g. resize JSON)
 * @param {() => boolean} opts.canAcceptInput - guard for stdin (may include focus check)
 * @param {() => boolean} [opts.canSendResize] - guard for resize messages (defaults to canAcceptInput)
 * @param {boolean} [opts.forwardResizeEvents=true] - whether terminal onResize events directly forward backend resize messages
 * @returns {{ term: Terminal, fitAddon: FitAddon }}
 */
async function createTerminalInstance({ fontSize, scrollback, cursorBlink = true, disableStdin = false, sendInput, sendMessage, canAcceptInput, canSendResize, forwardResizeEvents = true, alwaysForwardWheel = false, trace = null }: TerminalInstanceOptions): Promise<TerminalInstance> {
  await ensureGhosttyLoaded();
  const shouldSendResize = canSendResize || canAcceptInput;
  const tp = TERM_PRESETS[wpSettings.termFontSize] || TERM_PRESETS.medium;
  const termFontFamily = wpSettings.termFont === "alt"
    ? '"JetBrains Mono", "Fira Code", "Source Code Pro", "Cascadia Code", monospace'
    : '"SF Mono", "Menlo", "Consolas", "DejaVu Sans Mono", "Liberation Mono", monospace';
  // Per-Terminal WASM isolation — each Terminal gets its own Ghostty instance
  // (separate WebAssembly.Memory) to avoid shared-allocator OOB across grid cells.
  // See scripts/bundle-ghostty.ts for context. Falls back to shared singleton if
  // createIsolatedGhostty isn't available (e.g. older bundle).
  //
  // When isolation is unavailable AND grid mode is in use, concurrent
  // fit()/write() across cells can OOB on the shared WebAssembly.Memory.
  // addToGrid() refuses to enter grid mode in that state, so any path
  // reaching here without isolation is a single-cell terminal where the
  // shared singleton is safe.
  let isolatedGhostty: unknown = null;
  let usedPrewarmedGhostty = false;
  const prewarmedGhostty = await ghosttyPrewarmPool.take();
  if (prewarmedGhostty.instance) {
    isolatedGhostty = prewarmedGhostty.instance;
    usedPrewarmedGhostty = true;
    ghosttyPrewarmRefillPending = true;
  } else if (typeof window.createIsolatedGhostty === "function") {
    try { isolatedGhostty = await window.createIsolatedGhostty(); }
    catch (e) { console.error("[wf] createIsolatedGhostty failed, falling back to shared singleton (grid mode will be disabled):", e); }
  } else {
    console.error("[wf] createIsolatedGhostty is not available — falling back to shared singleton (grid mode will be disabled). This usually means the ghostty-web bundle is out of date.");
  }
  const term = new Terminal({
    cursorBlink: cursorBlink && !wfCursorBlinkDisabled,
    disableStdin,
    macOptionClickForcesSelection: true,
    fontSize: fontSize != null ? fontSize : tp.fontSize,
    lineHeight: tp.lineHeight,
    fontFamily: termFontFamily,
    ...(isolatedGhostty ? { ghostty: isolatedGhostty } : {}),
    theme: WOLFPACK_TERMINAL_THEME,
    scrollback,
  });
  __wfTraceEvent(trace, "terminal.instance.created", { isolatedGhostty: !!isolatedGhostty, prewarmed: usedPrewarmedGhostty });

  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  // Copy (ghostty renders to canvas, so native copy doesn't work)
  // ghostty-web: true = "handled, stop", false = "not handled, continue"
  term.attachCustomKeyEventHandler((e) => {
    if (shouldInterceptCopy(e, term.hasSelection())) {
      navigator.clipboard.writeText(term.getSelection()).catch((e) => { console.debug("[clipboard] copy failed:", e); });
      return true;
    }
    // Ghostty's plain/Shift Tab fast path otherwise emits a literal tab.
    if (shouldInterceptBacktab(e) && !term.options.disableStdin && canAcceptInput()) {
      term.input("\x1b[Z", true);
      return true;
    }
    return false;
  });

  // Mouse wheel routing. Two destinations:
  //   (a) TUIs with mouse mode (1000/1002/1003) on — forward as SGR scroll
  //       sequences over stdin so the app (vim/htop/claude UI/etc) handles
  //       scrollback in its own buffer. Client-side scrollback would just
  //       fight the app's redraws.
  //   (b) Plain shell — scroll ghostty's client-side scrollback.
  //
  // Both paths accumulate trackpad delta into integer line counts BEFORE
  // dispatching, so we never trigger ghostty's smoothScrollTo with a
  // fractional viewportY (the renderer has an off-by-one at fractional g
  // that paints stale pixels at the boundary row — visible as a duplicate
  // first row when scrolling up by less than a full line).
  let _mouseModeScrollAccum = 0;
  let _clientScrollAccum = 0;
  const MOUSE_MODE_THRESHOLD = 60; // px per emitted scroll-line sequence (trackpad-tuned)
  term.attachCustomWheelEventHandler((ev) => {
    // Read deltaMode first: Firefox can normalize deltaY on access.
    const mode = ev.deltaMode;

    let forwardToApp = alwaysForwardWheel;
    if (!forwardToApp) {
      try { forwardToApp = !!(term.getMode(1000) || term.getMode(1002) || term.getMode(1003)); }
      catch { forwardToApp = false; }
    }

    if (forwardToApp) {
      _mouseModeScrollAccum += ev.deltaY;
      const lines = Math.trunc(_mouseModeScrollAccum / MOUSE_MODE_THRESHOLD);
      if (lines === 0) return true; // accumulate more before emitting
      _mouseModeScrollAccum -= lines * MOUSE_MODE_THRESHOLD;
      const btn = lines > 0 ? 65 : 64;
      const seq = `\x1b[<${btn};1;1M`;
      const encoded = new TextEncoder().encode(seq);
      const count = Math.min(Math.abs(lines), 5);
      for (let i = 0; i < count; i++) {
        if (canAcceptInput()) sendInput(encoded);
      }
      return true;
    }

    // Client-side scrollback. Accumulate pixel delta until it crosses one
    // char-row, then dispatch `term.scrollLines(±N)` directly with an
    // integer. This bypasses ghostty's wheel handler entirely so we never
    // reach the smoothScrollTo path that converges to a fractional viewportY.
    const metrics = term.renderer && typeof term.renderer.getMetrics === "function"
      ? term.renderer.getMetrics()
      : null;
    const charHeight = metrics && metrics.height > 0 ? metrics.height : 17;
    const unit = mode === WheelEvent.DOM_DELTA_PAGE ? term.rows * charHeight
      : mode === WheelEvent.DOM_DELTA_LINE ? charHeight : 1;
    _clientScrollAccum += ev.deltaY * unit;
    const lines = Math.trunc(_clientScrollAccum / charHeight);
    if (lines === 0) return true; // consume + accumulate, don't let ghostty smooth-scroll
    _clientScrollAccum -= lines * charHeight;
    // term.scrollLines(A) sets viewportY := viewportY - A. Positive deltaY
    // (scroll down) shrinks viewportY toward 0; negative deltaY grows it
    // into scrollback. Sign matches.
    if (typeof term.scrollLines === "function") term.scrollLines(lines);
    return true;
  });

  // Stdin forwarding
  let _terminalInputAccepted = false;
  term.onData((data) => {
    if (canAcceptInput()) {
      if (!_terminalInputAccepted) {
        _terminalInputAccepted = true;
        __wfTraceEvent(trace, "first.input.accepted", { source: "onData" });
      }
      sendInput(new TextEncoder().encode(data));
    }
  });
  if (term.onBinary) {
    term.onBinary((data) => {
      if (canAcceptInput()) {
        if (!_terminalInputAccepted) {
          _terminalInputAccepted = true;
          __wfTraceEvent(trace, "first.input.accepted", { source: "onBinary" });
        }
        sendInput(encodeTerminalBinary(data));
      }
    });
  }

  // Resize forwarding (debounced to prevent resize storms). Controlled
  // terminal instances disable this path because their controller calls
  // sendFitResize() after fit(); forwarding both doubles backend resize churn.
  let _termResizeTimer = null;
  if (forwardResizeEvents) {
    term.onResize(({ cols, rows }) => {
      if (!shouldSendResize()) return;
      if (_termResizeTimer) clearTimeout(_termResizeTimer);
      _termResizeTimer = setTimeout(() => {
        _termResizeTimer = null;
        if (shouldSendResize()) sendMessage(JSON.stringify({ type: "resize", cols, rows }));
      }, RESIZE_SEND_DEBOUNCE_MS);
    });
  }

  return { term, fitAddon };
}

function createPtyTerminalController(opts: PtyTerminalControllerOpts): PtyTerminalController {
  return createStrictPtyTerminalController({
    ...opts,
    onHydrated: () => {
      opts.onHydrated?.();
      if (ghosttyPrewarmRefillPending) {
        ghosttyPrewarmRefillPending = false;
        scheduleGhosttyPrewarmRefillForConsumedInstance();
      }
    },
  }, {
    createTerminalInstance,
    shouldSuppressContainerResize: () => {
      if (!isDesktop()) return false;
      if (state.sidebarLayoutTransitioning) return true;
      return !state.sidebarPinned &&
        !state.sessionsExpanded &&
        (state.sidebarTransitionIsHover || state.sidebarAutoExpanded);
    },
    getDebugStorage: safeLocalStorage,
    socket: {
      resolveReadyMachineOrigin,
      requestWebSocketTicket: async (machine) => {
        const response = await api<{ readonly ticket?: string }>("/auth/ws-ticket", { method: "POST" }, machine);
        if (!response.ticket) throw new Error("server did not issue a WebSocket ticket");
        return response.ticket;
      },
      getBrowserAuthToken,
      getDebugStorage: safeLocalStorage,
      probeBackend: probeTerminalBackend,
    },
  });
}

const KEY_TO_ESCAPE = {
  Enter: "\r", Tab: "\t", Escape: "\x1b",
  Up: "\x1b[A", Down: "\x1b[B", Right: "\x1b[C", Left: "\x1b[D",
  Home: "\x1b[H", End: "\x1b[F", PPage: "\x1b[5~", NPage: "\x1b[6~",
  BSpace: "\x7f", DC: "\x1b[3~",
  y: "y", n: "n",
  "C-a": "\x01", "C-b": "\x02", "C-c": "\x03", "C-d": "\x04",
  "C-e": "\x05", "C-f": "\x06", "C-g": "\x07", "C-h": "\x08",
  "C-k": "\x0b", "C-l": "\x0c", "C-n": "\x0e", "C-p": "\x10",
  "C-r": "\x12", "C-u": "\x15", "C-w": "\x17", "C-z": "\x1a",
};
const _textEncoder = new TextEncoder();

function _sendTerminalInput(bytes) {
  // In grid mode, route to the focused grid cell's controller
  if (isGridActive()) {
    const gs = state.gridSessions[state.gridFocusIndex];
    if (gs?.controller?.isConnected) return gs.controller.send(bytes);
    return false;
  }
  if (state.terminalController?.isConnected) return state.terminalController.send(bytes);
  return false;
}

function syncMobileGhosttyKeyboardUi(open: boolean): void {
  state.kbAccessoryOpen = open;
  document.getElementById("kb-open-btn")?.classList.toggle("active", open);
  const cmd = document.getElementById("cmd-palette");
  if (cmd && cmd.innerHTML) cmd.classList.toggle("visible", open);
}

function setMobileGhosttyKeyboardOpen(open: boolean): boolean {
  const term = state.terminalController?.term;
  const input = term?.textarea;
  if (!term || !input) return false;

  if (open) {
    state.terminalController?.scrollToBottom();
    term.options.disableStdin = false;
    input.readOnly = false;
    input.tabIndex = 0;
    input.setAttribute("inputmode", "text");
    input.blur();
    input.focus({ preventScroll: true });
  } else {
    input.blur();
    input.readOnly = true;
    input.tabIndex = -1;
    input.setAttribute("inputmode", "none");
    term.options.disableStdin = true;
  }

  syncMobileGhosttyKeyboardUi(open);
  return true;
}

interface ConflictInspectionAction {
  readonly label: string;
  readonly onClick: (event: Event) => void;
}

function createConflictOverlay(message, buttonLabel, onClick, inspection?: ConflictInspectionAction) {
  const overlay = document.createElement("div");
  overlay.className = "viewer-conflict-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", message);
  const inspectButton = inspection
    ? '<button class="conflict-btn conflict-inspect-btn" type="button" aria-label="' + escAttr(inspection.label) + '">' + esc(inspection.label) + "</button>"
    : "";
  overlay.innerHTML = '<div class="conflict-msg">' + esc(message) + '</div><div class="conflict-actions"><button class="conflict-btn conflict-take-control-btn" type="button">' + esc(buttonLabel) + "</button>" + inspectButton + "</div>";
  overlay.querySelector(".conflict-take-control-btn")?.addEventListener("click", onClick);
  if (inspection) overlay.querySelector(".conflict-inspect-btn")?.addEventListener("click", inspection.onClick);
  overlay.addEventListener("click", (e) => e.stopPropagation());
  return overlay;
}




// ── Per-session draft persistence (UX-03) ──

function draftKey(machine, session) {
  return "wp-draft|" + (machine || "") + "|" + session;
}
function saveDraft() {
  if (!state.currentSession) return;
  const val = (document.getElementById("msg-input") as HTMLTextAreaElement).value;
  const key = draftKey(state.currentMachine, state.currentSession);
  if (val) localStorage.setItem(key, val);
  else localStorage.removeItem(key);
}
function restoreDraft() {
  if (!state.currentSession) return;
  const val = localStorage.getItem(draftKey(state.currentMachine, state.currentSession)) || "";
  const input = document.getElementById("msg-input") as HTMLTextAreaElement;
  input.value = val;
  autoResizeInput();
}
function clearDraft() {
  if (!state.currentSession) return;
  localStorage.removeItem(draftKey(state.currentMachine, state.currentSession));
}

// ── Legacy browser recovery-cache cleanup ──

const LEGACY_TERMINAL_RECOVERY_KEY_PREFIX = "wp-snap|";

function purgeLegacyTerminalRecoverySnapshots(): void {
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(LEGACY_TERMINAL_RECOVERY_KEY_PREFIX)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch { /* storage unavailable */ }
}
function serializeXtermTail(term, maxLines) {
  return serializeBufferTail(term.buffer.active, maxLines);
}

// ── Machine registry ──

const tailnetPeers = new TailnetPeerRegistry();
const TRANSIENT_MACHINE_KEY_PREFIX = "candidate:";

function machineKey(peer: TailnetPeerEntry): string {
  return peer.identity ?? `${TRANSIENT_MACHINE_KEY_PREFIX}${peer.tailnetNodeId}`;
}

function legacyMachineDisplayMetadata(): readonly { readonly url: unknown; readonly name: unknown }[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem("wolfpack-machines") || "[]");
    return Array.isArray(stored)
      ? stored.flatMap((entry) => entry && typeof entry === "object" ? [entry as { readonly url: unknown; readonly name: unknown }] : [])
      : [];
  } catch {
    return [];
  }
}

function getMachines(): readonly { readonly url: string; readonly name: string; readonly version: string; readonly ready: boolean; readonly diagnostic: string | undefined }[] {
  return tailnetPeers.entries().map((peer) => ({
    url: machineKey(peer),
    name: peer.displayName,
    version: peer.version ?? "",
    ready: peer.status === "ready" && peer.identity !== undefined,
    diagnostic: peer.diagnostic,
  }));
}

function getWorkspaceMachines(): readonly { readonly url: string; readonly name: string; readonly version: string }[] {
  return getMachines().filter((machine) => machine.ready);
}

function resolveReadyMachineOrigin(machineIdentity: string | undefined): string | undefined {
  if (!machineIdentity || machineIdentity === LOCAL_MACHINE_IDENTITY) return undefined;
  return isStableMachineIdentity(machineIdentity)
    ? tailnetPeers.resolveReadyOrigin(machineIdentity)
    : undefined;
}

/** Display name for a terminal's machine; undefined for the local server. */
function terminalMachineLabel(machineIdentity: string | undefined): string | undefined {
  if (!machineIdentity || machineIdentity === LOCAL_MACHINE_IDENTITY) return undefined;
  return getMachines().find((machine) => machine.url === machineIdentity)?.name || "remote machine";
}

/** Reconnect cause probe: never prompts for credentials; any HTTP answer means reachable. */
function probeTerminalBackend(machineIdentity: string | undefined): Promise<BackendProbeResult> {
  const origin = resolveReadyMachineOrigin(machineIdentity);
  const url = origin ? new URL("/api/backend", origin).href : "/api/backend";
  return probeBackendStatus(url, browserAuthFetch, BACKEND_PROBE_TIMEOUT_MS);
}

async function showMachineUnavailable(): Promise<void> {
  // This best-effort refresh may fail; the dialog reports unavailable state.
  void tailnetDiscoveryAutoRefresh.requestRefresh().catch(() => undefined);
  await showAppDialog({
    title: "Machine unavailable",
    message: "This Tailnet machine is no longer ready. Refresh Tailnet discovery and try again.",
    confirmLabel: "Close",
    cancelLabel: null,
  });
}

let tailnetPeerRefreshGeneration = 0;
let discoveryAbort: AbortController | null = null;
let tailnetPeerSessionRefreshScheduled = false;
let tailnetPeerSessionRefreshGeneration: number | undefined;
const pendingPeerSessionRefreshes = new Set<string>();

function scheduleTailnetPeerSessionRefresh(generation: number, identity: string): void {
  if (tailnetPeerSessionRefreshGeneration !== generation) pendingPeerSessionRefreshes.clear();
  tailnetPeerSessionRefreshGeneration = generation;
  pendingPeerSessionRefreshes.add(identity);
  if (tailnetPeerSessionRefreshScheduled) return;
  tailnetPeerSessionRefreshScheduled = true;
  queueMicrotask(() => {
    tailnetPeerSessionRefreshScheduled = false;
    const identities = [...pendingPeerSessionRefreshes];
    pendingPeerSessionRefreshes.clear();
    if (tailnetPeerSessionRefreshGeneration !== tailnetPeerRefreshGeneration) return;
    for (const identity of identities) {
      void refreshMachineSessions(identity, true).catch(error => console.warn("[tailnet] session refresh failed:", error));
    }
  });
}

function retireReplacedPeerIdentity(replacement: TailnetPeerIdentityReplacement): void {
  const { oldIdentity } = replacement;
  interactiveMachineAuth.get(oldIdentity)?.abort();
  interactiveMachineAuth.delete(oldIdentity);
  const manualGridAffected = state.gridSessions.some(session => session.machine === oldIdentity);
  const activeDelegationAffected = state.activeDelegationRoot !== null && (
    state.delegationMachine === oldIdentity
    || state.delegationGridSessions.some(session => session.machine === oldIdentity)
  );
  const singleTerminalAffected = state.currentMachine === oldIdentity;
  const { [oldIdentity]: _retiredPeerHealth, ...peerHealth } = state.peerHealth;

  retirePreservedGridSessionsForMachine(oldIdentity);
  singleTerminalPool.evictMachine(oldIdentity);
  if (activeDelegationAffected) {
    if (state.terminalController) destroyTerminal();
    teardownDelegationWorkspace();
  } else if (manualGridAffected) {
    const result = retireGridSessionsForMachine(oldIdentity);
    if (result === "grid" || result === "single") {
      setState({ peerHealth });
      return;
    }
  } else if (!singleTerminalAffected) {
    setState({ peerHealth });
    return;
  } else {
    destroyTerminal();
  }
  setState({
    currentSession: null,
    currentMachine: "",
    peerHealth,
  });
  backToSessions();
}

type TailnetPeerRefreshResult = "applied" | "stale";

async function refreshTailnetPeers(): Promise<TailnetPeerRefreshResult> {
  const generation = ++tailnetPeerRefreshGeneration;
  const owner = new AbortController();
  discoveryAbort = owner;
  const isCurrentGeneration = (): boolean => generation === tailnetPeerRefreshGeneration && !owner.signal.aborted;
  try {
    const response = await api<unknown>("/tailnet/v1/candidates", { signal: owner.signal }, undefined, false);
    if (!isCurrentGeneration()) return "stale";
    const knownNodes = new Set(tailnetPeers.entries().filter(peer => peer.identity).map(peer => peer.tailnetNodeId));
    const candidates = [...candidateEnumerationCandidates(response)]
      .sort((left, right) => Number(knownNodes.has(right.tailnetNodeId)) - Number(knownNodes.has(left.tailnetNodeId)));
    tailnetPeers.reconcileCandidates(candidates);
    reconcileMachineSessionGroups();
    syncLifecycleStreams();
    void extensionHost?.refresh();
    await probeTailnetCandidates(candidates, fetch, {
      signal: owner.signal,
      onSettled: (probe) => {
        if (!isCurrentGeneration()) return;
        const affectedReadyPeer = probe.status === "ready"
          || tailnetPeers.entries().some((entry) => entry.tailnetNodeId === probe.candidate.tailnetNodeId && entry.status === "ready");
        const applied = tailnetPeers.applyProbe(probe);
        if (applied.kind === "identity-replaced") retireReplacedPeerIdentity(applied.replacement);
        reconcileMachineSessionGroups();
        syncLifecycleStreams();
        renderMachinesList();
        if (affectedReadyPeer) void extensionHost?.refresh();
        const identity = tailnetPeers.entries().find(peer => peer.tailnetNodeId === probe.candidate.tailnetNodeId)?.identity;
        if (identity && resolveReadyMachineOrigin(identity)) scheduleTailnetPeerSessionRefresh(generation, identity);
      },
    });
    if (!isCurrentGeneration()) return "stale";
    tailnetPeers.applyLegacyDisplayMetadata(legacyMachineDisplayMetadata());
    return "applied";
  } catch (error: unknown) {
    if (!isCurrentGeneration()) return "stale";
    const retainedEntries = tailnetPeers.entries().length > 0;
    tailnetPeers.markCandidateEnumerationUnavailable();
    reconcileMachineSessionGroups();
    syncLifecycleStreams();
    void extensionHost?.refresh();
    if (retainedEntries) renderMachinesList();
    throw error;
  } finally {
    if (discoveryAbort === owner) discoveryAbort = null;
  }
}

function renderUpdatedLocalMachineMetadata(): void {
  if (state.lastSessionGroups.length === 0) return;
  const localName = state.selfName || "this machine";
  state.lastSessionGroups = state.lastSessionGroups.map(group => group.machine.url
    ? group
    : { ...group, machine: { ...group.machine, name: localName, version: state.selfVersion } });
  state.allSessions = state.allSessions.map(session => session.machineUrl
    ? session
    : { ...session, machineName: localName });
  state.lastSessionsHtml = "";
  renderSessionListFromState();
  renderSidebar();
  if (state.drawerOpen) renderDrawerList();
}

const discoveryHealth: { inProgress: boolean; lastSuccess?: number; lastError?: string } = { inProgress: false };
const tailnetDiscoveryAutoRefresh = createTailnetDiscoveryAutoRefresh({
  refresh: async () => {
    discoveryHealth.inProgress = true;
    renderDiscoveryHealth();
    try {
      if (await refreshTailnetPeers() === "applied") {
        discoveryHealth.lastSuccess = Date.now();
        discoveryHealth.lastError = undefined;
      }
    } catch (error) {
      discoveryHealth.lastError = errorMessage(error);
      throw error;
    } finally {
      discoveryHealth.inProgress = false;
      renderDiscoveryHealth();
    }
  },
  isVisible: () => document.visibilityState === "visible",
});

void (async (): Promise<void> => {
  try {
    const info = await api<{ readonly name?: string; readonly version?: string }>("/info", undefined, undefined, false);
    state.selfName = info.name || "this machine";
    state.selfVersion = info.version || "";
    updateProjectMachineLabels();
    renderUpdatedLocalMachineMetadata();
    const version = document.getElementById("settings-version");
    if (version && state.selfVersion) version.textContent = "wolfpack v" + state.selfVersion;
  } catch {
    state.selfName = "this machine";
    updateProjectMachineLabels();
    renderUpdatedLocalMachineMetadata();
  }
})();

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err || "unknown error");
}

interface SessionsResponse {
  readonly sessions?: Array<Record<string, unknown>>;
}

interface DirectoryBrowseEntry {
  readonly name: string;
  readonly path: string;
}

interface DirectoryBrowseResponse {
  readonly current: string;
  readonly parent: string | null;
  readonly breadcrumbs?: readonly DirectoryBrowseEntry[];
  readonly directories: readonly DirectoryBrowseEntry[];
}

interface AgentCommandSetting {
  readonly cmd: string;
  readonly enabled: boolean;
}

interface SettingsResponse {
  readonly settings?: {
    readonly cmds?: AgentCommandSetting[];
    readonly quietAlerts?: unknown;
    readonly autonomousDefault?: boolean;
  };
  readonly effective?: {
    readonly cmds?: string[];
    readonly agentCmd?: string;
  };
}

interface InstalledProviderReadiness {
  readonly id: string;
  readonly displayName: string;
  readonly command: string;
  readonly status: "installed";
  readonly executablePath: string;
  readonly version: string | null;
  readonly authStatus: "unknown";
  readonly loginCommand: string;
}

interface MissingProviderReadiness {
  readonly id: string;
  readonly displayName: string;
  readonly command: string;
  readonly status: "missing";
  readonly installGuidance: string;
}

type ProviderReadiness = InstalledProviderReadiness | MissingProviderReadiness;

interface ProviderReadinessResponse {
  readonly providers?: ProviderReadiness[];
}

interface TaskWorkerExtensionPolicySettingsResponse {
  readonly extensionPolicy?: TaskWorkerExtensionPolicy;
}

interface AgentRuntimeStateAcknowledgementResponse {
  readonly runtimeState?: DelegationSessionLike["runtimeState"];
}

function fetchApi(path: string, opts?: RequestInit, machineIdentity?: string, interactive = true): Promise<Response> {
  const origin = resolveReadyMachineOrigin(machineIdentity);
  if (machineIdentity && machineIdentity !== LOCAL_MACHINE_IDENTITY && !origin) throw new Error("selected peer is not ready");
  const base = origin ? new URL("/api" + path, origin).href : "/api" + path;
  return authenticatedFetchWithTimeout(base, opts, { interactive });
}

async function api<TResponse = unknown>(path: string, opts?: RequestInit, machineIdentity?: string, interactive = true): Promise<TResponse> {
  const res = await fetchApi(path, opts, machineIdentity, interactive);
  const body = await res.text();
  let data: unknown = {};
  if (body) {
    try { data = JSON.parse(body); } catch { /* non-json response body */ }
  }
  if (!res.ok) {
    const errorText = data && typeof data === "object" && "error" in data
      ? (data as Record<string, unknown>).error
      : undefined;
    const message = typeof errorText === "string"
      ? errorText
      : (body ? body.slice(0, 200) : `HTTP ${res.status}`);
    const err = new Error(message) as Error & { status: number; data: unknown };
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data as TResponse;
}

/** Static markup lives in index.html. Every value is escaped, so none can add markup. */
function fillTemplate(id: string, values: Readonly<Record<string, unknown>>): string {
  return document.getElementById(id)!.innerHTML.replace(/\{(\w+)\}/g, (_match, key: string) => escAttr(values[key]));
}

async function importBundle<T>(name: "plan" | "inbox"): Promise<T> {
  const src = document.querySelector<HTMLMetaElement>(`meta[name="wolfpack-${name}-src"]`)?.content;
  if (!src || !new RegExp(`^/${name}\\.bundle\\.js\\?v=[a-f0-9]{16}$`).test(src)) throw new Error(`Missing ${name} bundle`);
  return import(src);
}

function sessionGroup(machine = "") {
  return state.lastSessionGroups.find(group => (group.machine.url || "") === machine);
}

// Load the decision UI only on demand. Hold one lock from click through native close.
let planOpen = false;
let refreshOpenPlan: import("./continuation-decisions").PlanRefresh | undefined;
document.addEventListener("click", async event => {
  const invoker = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-continuation-records]") : null;
  if (!invoker || planOpen) return;
  event.stopPropagation();
  planOpen = true;
  const surface = invoker.closest("#inbox-dialog, #inbox-detail, #inbox-plan, #session-list, #sidebar-session-list, #drawer-list");
  const { machine, sessionId, continuationRecords } = invoker.dataset;
  // WebKit pointer clicks don't focus buttons. The terminal bar deliberately keeps terminal focus.
  const bar = surface?.id === "inbox-plan";
  if (!bar) invoker.focus({ preventScroll: true });
  const focus = document.activeElement;
  // Repaints can replace a focused badge. Never follow it to another surface or plan.
  const currentBadge = () => {
    const current = bar && focus === document.activeElement ? surface.querySelector(".continuation-badge") : document.activeElement;
    if (!(current instanceof HTMLButtonElement) || !surface?.contains(current) || current.disabled
      || current.closest("[inert], [hidden]") || !current.getClientRects().length) return null;
    if (current.dataset.machine !== machine || current.dataset.sessionId !== sessionId
      || current.dataset.continuationRecords !== continuationRecords) return null;
    return current;
  };
  let restore: (() => void) | undefined;
  try {
    const plan = await importBundle<typeof import("./continuation-decisions")>("plan");
    const current = currentBadge();
    if (!current) return;
    restore = captureSessionActionFocus(current);
    const group = sessionGroup(machine);
    const proceed = await plan.showPlan(current, api, showAppDialog, group, refresh => {
      refreshOpenPlan = refresh;
    }, fetchApi);
    if (proceed && sessionId) {
      restore = undefined;
      const view = state.currentView;
      await refreshMachineSessions(machine || "", true);
      if (view !== state.currentView) return;
      if (inbox) inbox.openTerminal({ machine: machine || "", sessionId });
      else {
        const target = onlineSession(machine || "", sessionId);
        if (target) await openSession(target.name, machine);
      }
    }
  } catch (error) {
    console.error("Could not open plan", error);
    const current = currentBadge();
    if (!current) return;
    restore = captureSessionActionFocus(current);
    await showAppDialog({ title: "Plan unavailable", message: "Reload the page to try again.", confirmLabel: "Close", cancelLabel: null });
  } finally {
    refreshOpenPlan = undefined;
    planOpen = false;
    restore?.();
  }
});

const requestSnapshot = (sessionId: string, machine: string | undefined, signal: AbortSignal, interactive = true) => api<SessionSnapshot>(
  "/session-control/snapshot?sessionId=" + encodeURIComponent(sessionId),
  { signal },
  machine,
  interactive,
);
const sessionInspector = createSessionInspector({
  requestSnapshot,
  isMachineReady: (machine) => !machine || machine === LOCAL_MACHINE_IDENTITY || resolveReadyMachineOrigin(machine) !== undefined,
});

function inspectSession(session: string, sessionId: string, machine: string | undefined, invoker: HTMLElement): void {
  sessionInspector.open({ session, sessionId, machine }, invoker);
}

function organizationMoveOptions(sourceId: string, machine: string, invoker: HTMLElement): OrganizationEditorOptions | null {
  const findGroup = () => sessionGroup(machine);
  const findSource = () => findGroup()?.sessions.find(candidate => sessionIdentityId(candidate) === sourceId);
  const findRoot = () => { const source = findSource(); return source ? sessionGroupRoot(findGroup()!.sessions, source) : null; };
  const source = findSource();
  const session = findRoot();
  const sessionId = session && sessionIdentityId(session);
  const origin = resolveReadyMachineOrigin(machine);
  if (!source || !SESSION_ORGANIZATION_ID.test(sourceId) || !sessionId || !SESSION_ORGANIZATION_ID.test(sessionId) || !isSessionOrganization(session?.organization) || !findGroup()?.online) return null;
  const isCurrent = () => {
    const root = findRoot();
    return Boolean(findGroup()?.online && root && sessionIdentityId(root) === sessionId && isSessionOrganization(root.organization)
      && (!machine || resolveReadyMachineOrigin(machine) === origin && origin !== undefined));
  };
  const request = async (opts?: RequestInit): Promise<SessionOrganization> => {
    if (!isCurrent()) throw new Error("Organization unavailable");
    const response = await api<{ sessionId: string; organization: SessionOrganization }>("/session-control/organization" + (opts?.method === "POST" ? "" : `?sessionId=${encodeURIComponent(sessionId)}`), opts, machine || undefined, false);
    if (!isCurrent() || response.sessionId !== sessionId || !isSessionOrganization(response.organization)) throw new Error("Organization unavailable");
    return response.organization;
  };
  const restoreFocus = captureSessionActionFocus(invoker);
  return {
    session: source.name, tree: findGroup()!.sessions.some(candidate => sessionParentReference(candidate)?.wolfpackSessionId === sessionId) ? session.name : undefined,
    initial: session.organization,
    groups: findGroup()!.sessions.flatMap(({ organization }) => isSessionOrganization(organization) && organization.group ? [organization.group] : []),
    isCurrent,
    read: signal => request({ signal }),
    save: (update, signal) => request({ method: "POST", signal, body: JSON.stringify({ sessionId, ...update }) }),
    saved: organization => {
      if (!isCurrent()) return;
      const group = findGroup()!;
      group.sessions = group.sessions.map(candidate => sessionIdentityId(candidate) === sessionId ? { ...candidate, organization } : candidate);
      collapsedSessionGroups.delete(sessionGroupKey(machine, "group", organization.group));
      saveSessionGroupCollapse(safeLocalStorage(), collapsedSessionGroups);
      publishSessionProjection();
      void refreshMachineSessions(machine, true);
    },
    returnFocus: () => { if (isCurrent()) requestAnimationFrame(() => restoreFocus?.()); },
  };
}

function organizeSession(sessionId: string, machine: string, invoker: HTMLElement): void {
  const options = organizationMoveOptions(sessionId, machine, invoker);
  if (options) showOrganizationEditor(options);
}

function organizationHtml(session: DelegationSessionLike, machine: string): string {
  const id = sessionIdentityId(session);
  if (!id) return "";
  const inventory = sessionGroup(machine)?.sessions ?? [];
  const root = sessionGroupRoot(inventory, session);
  const organization = root?.organization;
  const attributes = `data-action="organize-session" data-session-id="${escAttr(id)}" data-machine="${escAttr(machine)}"`;
  const ready = isSessionOrganization(organization) && SESSION_ORGANIZATION_ID.test(id) && SESSION_ORGANIZATION_ID.test(root && sessionIdentityId(root) || "");
  const explanation = root && organization === undefined ? "Organization unsupported on this host" : "Organization unavailable";
  return `<button type="button" class="organize-btn" ${attributes} aria-label="Move ${escAttr(session.name)} to group" title="${ready ? "Move to group" : explanation}"${ready ? "" : " disabled"}>${ORGANIZE_ICON}</button>`;
}

function pinnedSessionInspectionTarget(session: string, machine: string): SessionInspectorTarget | null {
  const group = sessionGroup(machine);
  const selected = group?.sessions.find(candidate => candidate.name === session);
  const sessionId = selected && sessionIdentityId(selected);
  return sessionId ? { session, sessionId, machine } : null;
}

// set by swipe engine so showView() skips animation after gesture already handled it

// navigation hierarchy — higher depth = "deeper" (forward = left, back = right)
const VIEW_DEPTH = {
  sessions: 0,
  projects: 1,
  agent: 2,
  settings: 1,
  terminal: 1,
};

function exposeActiveView(activeView: HTMLElement): void {
  document.querySelectorAll<HTMLElement>(".view").forEach((view) => {
    const active = view === activeView;
    view.toggleAttribute("inert", !active);
    if (active) view.removeAttribute("aria-hidden");
    else view.setAttribute("aria-hidden", "true");
  });
}

function stopDebugPanelRefresh(previousView: string, nextView: string): void {
  if (previousView === "settings" && nextView !== "settings" && debugPanelTimer) {
    clearInterval(debugPanelTimer); debugPanelTimer = null;
  }
}

function teardownTerminalForViewChange(previousView: string, nextView: string): void {
  // Prevents background WS from auto-reconnecting and stealing control from other instances.
  if (previousView !== "terminal" || nextView === "terminal") return;
  // The pool serves terminal-to-terminal switches only.
  evictParkedSingleTerminals();
  if (state.activeDelegationRoot) {
    destroyTerminal(nextView === "settings");
    // Preserve the existing Settings return priority for a suspended manual grid.
    if (nextView === "settings" && !hasPreservedGrid()) suspendDelegationGridTerminals();
    else teardownDelegationWorkspace();
    if (isGridActive()) suspendGridMode();
  } else if (isGridActive()) {
    suspendGridMode();
  } else {
    // A suspended viewer must return to its UUID, not a replacement with the same name.
    destroyTerminal(nextView === "settings" || isPickerView(nextView) || (nextView === "sessions" && state.sessionsExpanded));
  }
}

let cancelViewTransition: (() => void) | null = null;

function applyViewVisibility(
  previousView: HTMLElement | null,
  nextView: HTMLElement,
  animate: boolean,
  goingForward: boolean,
): void {
  // A prior animation's timeout or transitionend must not hide a newer view.
  cancelViewTransition?.();
  cancelViewTransition = null;
  if (animate && previousView) {
    const fg = goingForward ? nextView : previousView;
    const bg = goingForward ? previousView : nextView;

    bg.style.transition = "none";
    bg.style.transform = goingForward ? "translate3d(0,0,0)" : "translate3d(-30%,0,0)";
    bg.classList.add("visible");
    bg.style.zIndex = "0";

    fg.style.transition = "none";
    fg.style.transform = goingForward ? "translate3d(100%,0,0)" : "translate3d(0,0,0)";
    fg.classList.add("visible", "swiping");
    fg.style.zIndex = "2";

    fg.offsetHeight;

    const dur = "0.3s";
    const ease = "cubic-bezier(0.2, 0.9, 0.3, 1)";
    fg.style.transition = `transform ${dur} ${ease}`;
    bg.style.transition = `transform ${dur} ${ease}`;

    fg.style.transform = goingForward ? "translate3d(0,0,0)" : "translate3d(100%,0,0)";
    bg.style.transform = goingForward ? "translate3d(-30%,0,0)" : "translate3d(0,0,0)";

    let cleaned = false;
    const resetStyles = (): void => {
      [fg, bg].forEach(el => {
        el.style.transition = "";
        el.style.zIndex = "";
        el.style.transform = "";
        el.classList.remove("swiping");
      });
    };
    const cancel = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      fg.removeEventListener("transitionend", cleanup);
      resetStyles();
    };
    const cleanup = (): void => {
      if (cleaned) return;
      cancel();
      if (cancelViewTransition === cancel) cancelViewTransition = null;
      document.querySelectorAll(".view").forEach(view => {
        if (view !== nextView) view.classList.remove("visible");
      });
      nextView.classList.add("visible");
    };
    fg.addEventListener("transitionend", cleanup, { once: true });
    const timer = setTimeout(cleanup, 350);
    cancelViewTransition = cancel;
    return;
  }

  // never remove .visible from target — prevents black flash
  document.querySelectorAll(".view").forEach(view => {
    if (view !== nextView) view.classList.remove("visible", "animating", "swiping");
  });
  nextView.classList.add("visible");
  nextView.style.transform = "";
}

function expandSessionDashboard(): void {
  state.sessionsExpanded = true;
  state.sidebarAutoExpanded = false;
  document.body.classList.add("sessions-expanded");
  document.getElementById("sidebar-expand-btn")?.classList.add("active");
  setSidebarCollapsedImmediately(true);
}

function applyDesktopViewNavigation(viewName: string): void {
  // With no focused workspace, Sessions is the full menu, not a sidebar beside a blank Main.
  if (viewName === "sessions" && !state.currentSession && !hasPreservedGrid()) {
    expandSessionDashboard();
  }
  // Exit expanded sessions mode when navigating away from sessions.
  if (viewName !== "sessions" && state.sessionsExpanded) {
    state.sessionsExpanded = false;
    document.body.classList.remove("sessions-expanded");
    const expandBtn = document.getElementById("sidebar-expand-btn");
    if (expandBtn) expandBtn.classList.remove("active");
    // Restore sidebar based on pin state.
    if (state.sidebarPinned) {
      const sidebar = document.getElementById("desktop-sidebar");
      if (sidebar) { sidebar.classList.remove("collapsed"); state.sidebarCollapsed = false; }
    }
  }
  const settingsBackBtn = document.getElementById("settings-back-btn");
  if (settingsBackBtn) settingsBackBtn.style.display = viewName === "settings" ? "block" : "none";
  if (viewName === "settings") {
    const advancedSettings = document.getElementById("settings-advanced") as HTMLDetailsElement | null;
    if (advancedSettings) advancedSettings.open = true;
    renderQuickCmdSettings();
    loadAgentsSettings();
    void loadTaskWorkerExtensionPolicySettings();
  }
  renderSidebar();
  // Focused menu cards can scroll the shared viewport while the sidebar is reparented.
  // Scrolling belongs to the individual views/terminals, never this horizontal viewport.
  document.getElementById("view-container").scrollLeft = 0;
  syncSessionRefreshTimer();
}

function applyMobileViewNavigation(viewName: string): void {
  const back = document.getElementById("back-btn");
  const title = document.getElementById("header-title");
  const gear = document.getElementById("gear-btn");
  const chip = document.getElementById("session-chip");
  const headerCenter = document.getElementById("header-center");

  // Always start with kb-accessory closed on view change.
  document.getElementById("kb-accessory").classList.remove("visible");
  state.kbAccessoryOpen = false;
  chip.style.display = "none";
  closeDrawer(true);
  back.textContent = "← Back";
  title.style.display = "";
  title.style.cursor = "";
  title.onclick = null;
  document.getElementById("header-machine-label").style.display = "none";
  headerCenter.style.transform = "";

  if (viewName === "sessions") {
    back.style.display = "none";
    back.onclick = null;
    gear.style.display = "";
    title.textContent = "Wolfpack";
  } else if (viewName === "projects") {
    back.style.display = "block";
    back.onclick = () => { returnFromProjectPicker(); };
    gear.style.display = "none";
    title.textContent = "select project";
    syncProjectPickerMobileHeader();
  } else if (viewName === "agent") {
    back.style.display = "block";
    back.onclick = () => { showView("projects"); };
    gear.style.display = "none";
    title.textContent = "select agent";
  } else if (viewName === "settings") {
    back.style.display = "block";
    back.onclick = () => { returnFromSettingsWithFocus(); };
    gear.style.display = "none";
    title.textContent = "settings";
    renderQuickCmdSettings();
    loadAgentsSettings();
    void loadTaskWorkerExtensionPolicySettings();
  } else if (viewName === "terminal") {
    back.style.display = "block";
    back.onclick = backToSessions;
    gear.style.display = "none";
    title.style.display = "none";
    loadSessionSwitcher();
    chip.style.display = "flex";
    headerCenter.style.transform = "";
    const machineLabel = document.getElementById("header-machine-label");
    if (getWorkspaceMachines().length > 0) {
      const machineName = state.currentMachine
        ? (getWorkspaceMachines().find(machine => machine.url === state.currentMachine)?.name || "remote")
        : (state.selfName || "local");
      machineLabel.textContent = machineName;
      machineLabel.style.display = "block";
    }
  }
}

// One history entry per Inbox → terminal visit, not per switch. Never replay a terminal on Forward.
let inboxReturn: { key: string; scroll: number } | undefined;
window.addEventListener("popstate", () => {
  if (inboxReturn && state.currentView === "terminal" && !history.state?.wolfpackTerminal) backToSessions();
});

function showView(name: string, skipAnimation?: boolean, refreshSessions = true): void {
  const previousView = state.currentView;
  const previousElement = document.getElementById(previousView + "-view");
  const isMobile = !isDesktop();

  // Desktop: "sessions" view is hidden — redirect to terminal if active (unless sessions expanded).
  const viewName = (!isMobile && name === "sessions" && state.currentSession && !state.sessionsExpanded) ? "terminal" : name;
  const nextElement = document.getElementById(viewName + "-view");
  if (!nextElement) return;
  if (previousView === "sessions" && viewName === "terminal") {
    const target = state.termTarget;
    inboxReturn = {
      key: target ? previewKey(target.machine || "", target.session, target.sessionId) : "",
      scroll: document.getElementById("session-list").scrollTop,
    };
    if (!history.state?.wolfpackTerminal) history.pushState({ wolfpackTerminal: true }, "");
  }
  exposeActiveView(nextElement);
  if (state.swipeNavigated) { skipAnimation = true; state.swipeNavigated = false; }
  const animate = isMobile && !skipAnimation && previousView !== viewName && !!previousElement;
  const goingForward = (VIEW_DEPTH[viewName] || 0) > (VIEW_DEPTH[previousView] || 0);

  stopDebugPanelRefresh(previousView, viewName);
  teardownTerminalForViewChange(previousView, viewName);
  pickerLaunch.updateLifetime(previousView, viewName);
  setState({ currentView: viewName });
  // Desktop and mobile: a session may have gained or lost ChatGPT model access since Settings last showed it.
  if (viewName === "settings") document.dispatchEvent(new Event("settings-open"));
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  applyViewVisibility(previousElement, nextElement, animate, goingForward);
  if (viewName === "sessions" && inboxReturn) {
    const { key, scroll } = inboxReturn;
    inboxReturn = undefined;
    if (history.state?.wolfpackTerminal) history.back();
    const card = renderedCards.dashboard.find(row => row.key === key)?.card;
    document.getElementById("session-list").scrollTop = scroll;
    if (!document.querySelector("dialog[open]")) card?.querySelector<HTMLElement>(".card-open")?.focus({ preventScroll: true });
  }

  // Stop timers immediately (don't defer these).
  if (state.sessionRefreshTimer) { clearInterval(state.sessionRefreshTimer); state.sessionRefreshTimer = null; }
  if (!isMobile) {
    applyDesktopViewNavigation(viewName);
    return;
  }
  applyMobileViewNavigation(name);
  if (name === "sessions" && refreshSessions) void loadSessions(); // immediate refresh on entering sessions view
  syncSessionRefreshTimer();
}


// ── Sessions ──

/** Only acknowledge the observed machine, UUID and transition, never a reused display name. */
async function acknowledgeRuntimeState(sessionId: string, machine = ""): Promise<void> {
  const session = sessionGroup(machine)?.sessions.find(candidate => sessionIdentityId(candidate) === sessionId);
  const transitionSequence = session?.runtimeState?.transitionSequence;
  if (!session?.runtimeState?.unseen || !Number.isInteger(transitionSequence) || transitionSequence < 1) return;
  try {
    const { runtimeState } = await api<AgentRuntimeStateAcknowledgementResponse>("/agent-runtime-state/ack", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, transitionSequence }),
    }, machine, false);
    if (runtimeState?.transitionSequence !== transitionSequence || runtimeState.unseen !== false) {
      throw new Error("Unconfirmed runtime acknowledgement");
    }
    // A list request sent before this write may still return the unread transition.
    if (machineSessionRefreshes.get(machine)?.promise) void refreshMachineSessions(machine, true);
    state.lastSessionGroups = state.lastSessionGroups.map(group => (group.machine.url || "") === machine
      ? { ...group, sessions: group.sessions.map(current =>
        sessionIdentityId(current) === sessionId && current.runtimeState?.transitionSequence === transitionSequence
          ? { ...current, runtimeState } : current) } : group);
    renderSessionProjection();
  } catch (error: unknown) {
    console.warn("Runtime transition acknowledgement failed", { sessionId, machine, error: errorMessage(error) });
  }
}

function harnessIconHtml(agentKind: unknown): string {
  // Unknown/custom harnesses still reserve the icon column, without claiming an agent identity.
  return knownHarnessIconHtml(agentKind) || '<span class="harness-icon" data-harness="shell" role="img" aria-label="Terminal" title="Terminal"></span>';
}

function sessionStatusContent(label: string): string {
  return `<i aria-hidden="true"></i>${esc(label.charAt(0).toUpperCase() + label.slice(1))}`;
}

function sessionActivityHtml(session: DelegationSessionLike): string {
  return session.runtimeState?.unseen ? '<div class="session-activity">changed since review</div>' : "";
}

function activityHtml(session: DelegationSessionLike): string {
  return sessionMetaHtml(session) + sessionActivityHtml(session);
}

// A continuation can need a decision while the agent is still working (or failed).
function sessionNeedsYou(session: DelegationSessionLike): boolean {
  return sessionAttention(session) === "need";
}

/** The Inbox section that shows this dashboard card instead of its machine group. */
function promotedSection(session: DelegationSessionLike): InboxSection | null {
  return state.sessionCardView === SESSION_CARD_VIEW.ALL ? sessionSection(session)
    : state.sessionCardView === SESSION_CARD_VIEW.NEED ? sessionAttention(session) : null;
}

function matchesSessionCardView(session: DelegationSessionLike): boolean {
  if (state.sessionCardView === SESSION_CARD_VIEW.ALL) return true;
  if (state.sessionCardView === SESSION_CARD_VIEW.NEED) return sessionNeedsYou(session);
  return sessionTier(session) === state.sessionCardView;
}

function syncSessionCardViewControls(): void {
  const counts = { need: 0, work: 0, idle: 0, fail: 0 };
  for (const group of state.lastSessionGroups) {
    if (!group.online) continue;
    for (const session of group.sessions) {
      const tier = sessionTier(session);
      if (tier !== "need") counts[tier]++;
      if (sessionNeedsYou(session)) counts.need++;
    }
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>(".session-card-view-button")) {
    const view = button.dataset.sessionCardView as keyof typeof counts;
    const selected = view === state.sessionCardView;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    button.setAttribute("aria-description", counts[view] + " sessions");
    button.querySelector<HTMLElement>(".n")!.dataset.count = String(counts[view]);
  }
}

function setSessionCardView(view: SessionCardView): void {
  setState({ sessionCardView: state.sessionCardView === view ? SESSION_CARD_VIEW.ALL : view, lastSessionsHtml: "" });
  renderSessionListFromState();
  renderSidebar();
}

function delegationCardAttributes(row: ChooserRow): { readonly className: string; readonly dataAttribute: string } {
  return {
    className: `${row.childSummary ? " delegation-parent-card" : ""}${row.role === "child" && !row.detached ? " sub-session-card" : row.role === "orphan" ? " orphan-session-card" : ""}`,
    dataAttribute: row.parent ? ` data-parent-session="${esc(row.parent.wolfpackSessionName)}"` : "",
  };
}

// Absent = automatic (surface unread Inbox rows), false = the user folded the entire subtree.
const delegationExpansion = new Map<string, boolean>();
type ChooserRow = DelegationSessionRow<DelegationSessionLike> & { readonly disclosure?: { key: string; expanded: boolean; shown: number };
  /** Its parent is listed in Seen or Later. */
  readonly detached?: boolean };

function sidebarDelegationToggleHtml(row: ChooserRow, full = false): string {
  if (!row.childSummary) return "";
  const expanded = row.disclosure?.expanded;
  const count = row.childSummary.total;
  const { status, text } = row.childSummary;
  const agents = count === 1 ? "agent" : "agents";
  const shown = row.disclosure?.shown;
  const partial = shown && shown < count;
  const visibleLabel = full ? text + (partial ? ` · ${shown} of ${count} shown` : "") : `${partial ? `${shown} of ` : ""}${count} ${agents}`;
  const action = expanded === undefined ? "" : expanded ? "Collapse " : "Expand ";
  const label = escAttr(`${action}${count} child ${agents}: ${text}${partial ? `; ${shown} shown` : ""}`);
  const attrs = `class="delegation-sidebar-toggle descendant-${status}${expanded ? " expanded" : ""}" aria-label="${label}" title="${label}"`;
  if (!row.disclosure) return `<span ${attrs} role="img">${visibleLabel}</span>`;
  return `<button type="button" ${attrs} data-group-key="${escAttr(row.disclosure.key)}" aria-expanded="${expanded}"><span class="delegation-sidebar-toggle-icon" aria-hidden="true"></span><span>${esc(visibleLabel)}</span></button>`;
}

function visibleDelegationRows(rows: readonly ChooserRow[], machineUrl: string, query: string | undefined, attention = false): ChooserRow[] {
  // Search exposes matches irrespective of expansion. Do not offer inert toggles.
  if (query) return [...rows];

  // Rows are parent-first. Propagate automatic visibility from the leaves so
  // one visible descendant, even through a hidden parent, makes the first click fold.
  const shown = new Map<string, boolean>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.role !== "child" || !row.parent) continue;
    const parent = row.parent.wolfpackSessionId;
    shown.set(parent, attention && !!(shown.get(parent) || promotedSection(row.session) || shown.get(sessionIdentityId(row.session)!)));
  }

  // Parent-first order. Automatic hiding lets urgent descendants through, but
  // explicit collapse folds the whole branch, preserving nested choices.
  const branches = new Map<string, boolean | undefined>();
  const disclosures = new Map<string, NonNullable<ChooserRow["disclosure"]>>();
  const visible: ChooserRow[] = [];
  for (const row of rows) {
    const parent = row.parent?.wolfpackSessionId;
    const id = sessionIdentityId(row.session);
    if (parent && branches.has(parent)) {
      const open = branches.get(parent);
      if (open === false || (open === undefined && !(attention && promotedSection(row.session)))) {
        if (id) branches.set(id, open);
        continue;
      }
    }
    const owner = parent && disclosures.get(parent);
    if (owner) owner.shown++;
    if (id && shown.has(id)) {
      const key = `${machineUrl}\u001f${id}`;
      const choice = delegationExpansion.get(key);
      branches.set(id, choice);
      const disclosure = { key, expanded: choice ?? shown.get(id)!, shown: 0 };
      disclosures.set(id, disclosure);
      visible.push({ ...row, disclosure });
    } else {
      visible.push(row);
    }
  }
  return visible;
}

// Never make a review tap open a terminal just because its module is still loading.
let inbox: Inbox | null | undefined;

type SessionSurface = "dashboard" | "sidebar";
interface RenderedSessionCard {
  readonly card: HTMLElement;
  readonly preview: HTMLElement;
  readonly key: string;
}
const renderedCards: Record<SessionSurface, RenderedSessionCard[]> = { dashboard: [], sidebar: [] };

function previewKey(machine: string, name: string, id: string | null): string {
  return JSON.stringify([machine, name, id]);
}

function renderSessionSurface(surface: SessionSurface, list: HTMLElement, html: string): void {
  const changed = html !== (surface === "dashboard" ? state.lastSessionsHtml : _lastSidebarHtml);
  const focused = document.activeElement;
  const restoreFocus = changed && list.contains(focused) ? captureSessionActionFocus(focused) : undefined;
  if (changed) {
    const machine = focused instanceof HTMLElement && list.contains(focused) && focused.matches(".machine-add-btn") ? focused.dataset.machine : undefined;
    machineGroupEventController?.cancelForRender();
    list.innerHTML = html;
    if (surface === "dashboard") state.lastSessionsHtml = html;
    else _lastSidebarHtml = html;
    // Keep bindings when a drag temporarily moves a card or machine outside the list.
    renderedCards[surface] = Array.from(list.querySelectorAll<HTMLElement>(".card"), card => {
      const open = card.querySelector<HTMLButtonElement>(".card-open")!;
      const preview = card.querySelector<HTMLElement>(".card-preview")!;
      const { machine, session, sessionId } = open.dataset;
      return { card, preview, key: previewKey(machine ?? "", session ?? "", sessionId ?? null) };
    });
    if (machine !== undefined) list.querySelector<HTMLElement>(`.machine-add-btn[data-machine="${CSS.escape(machine)}"]`)?.focus({ preventScroll: true });
  }
  // Changing terminal output alone must not rebuild the chooser or steal focus.
  const previews = new Map(state.allSessions.map(session => [
    previewKey(session.machineUrl || "", session.name, sessionIdentityId(session)), session.lastLine || "",
  ]));
  for (const { key, preview } of renderedCards[surface]) {
    const text = previews.get(key) ?? "";
    if (preview.textContent !== text) preview.textContent = text;
  }
  filterSessionSurface(surface);
  restoreFocus?.();
}

function renderSessionListFromState(): void {
  syncSessionCardViewControls();
  const online = state.lastSessionGroups.filter(group => group.online);
  const sessions = online.flatMap(group => group.sessions);
  const machineCount = document.getElementById("online-machine-count");
  const countText = `● ${online.length} ${online.length === 1 ? "machine" : "machines"} online`;
  if (machineCount && machineCount.textContent !== countText) machineCount.textContent = countText;
  const summary = document.getElementById("session-summary");
  const summaryHtml = `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"} across ${online.length} ${online.length === 1 ? "machine" : "machines"} · <strong>${sessions.filter(session => sessionNeedsYou(session)).length} need you</strong>`;
  if (summary && summary.innerHTML !== summaryHtml) summary.innerHTML = summaryHtml;
  const el = document.getElementById("session-list");
  if (!el || !state.lastSessionGroups.length) return;
  renderSessionSurface("dashboard", el, sessionChooserHtml("main", machineGroupsInPresentationOrder(state.lastSessionGroups)));
}

// Use one machine scope for the Inbox families and the remaining inventory.
function sessionChooserHtml(surface: MachineGroupSurface, groups: typeof state.lastSessionGroups): string {
  const multiMachine = groups.some(group => group.machine.url);
  const local = state.lastSessionGroups.find(group => group.machine.url === "");
  const shown = multiMachine ? groups : local ? [local] : [];
  const inventory = shown.map((group, index) => renderMachineGroupHtml(group, multiMachine, surface, index)).join("");
  return surface === "main" ? renderAttentionHtml(shown) + inventory : inventory;
}

function delegationParentMissingHtml(row: ChooserRow): string {
  const label = row.role === "orphan" ? "missing parent: " : row.detached ? "child of " : "";
  return label && `<div class="delegation-parent-missing">${label}${esc(row.parent!.wolfpackSessionName)}</div>`;
}

function sessionOrderIdentity(session: DelegationSessionLike, machineUrl: string): SessionOrderIdentity | null {
  const sessionId = sessionIdentityId(session);
  return sessionId ? { machineUrl, sessionId } : null;
}

function sessionOrderRows(
  sessions: readonly DelegationSessionLike[],
  machineUrl: string,
): DelegationSessionRow<DelegationSessionLike>[] {
  const rows = projectDelegationSessions(sessions);
  const visible = rows.flatMap(row => {
    const identity = sessionOrderIdentity(row.session, machineUrl);
    return identity ? [identity] : [];
  });
  const fallbackOrder = reconcileSessionOrder(
    automaticSessionOrder.filter(identity => identity.machineUrl === machineUrl),
    visible,
  );
  automaticSessionOrder = replaceMachineSessionOrder(automaticSessionOrder, machineUrl, fallbackOrder);
  // Older writers had no tier metadata: bind once to the first observed effective tier.
  const priorities = sessionTriagePriorities(rows);
  const observedTiers = new Map(rows.map(row => [sessionIdentityId(row.session), sessionTier(priorities.get(row)!)]));
  const manualOrder = sessionOrder.filter(identity => identity.machineUrl === machineUrl
    && visible.some(candidate => candidate.sessionId === identity.sessionId))
    .map(identity => identity.tier === undefined ? { ...identity, tier: observedTiers.get(identity.sessionId)! } : identity);
  sessionOrder = replaceMachineSessionOrder(sessionOrder, machineUrl, manualOrder);
  return orderTriageSessionRows(orderDelegationSessionRows(rows, fallbackOrder, machineUrl), manualOrder, machineUrl);
}

function sessionOrderCardHtml(row: DelegationSessionRow<DelegationSessionLike>, machineUrl: string, pinned = false): {
  readonly attributes: string;
  readonly openAttributes: string;
} {
  const identity = sessionOrderIdentity(row.session, machineUrl);
  if (!identity) return { attributes: "", openAttributes: "" };
  const owner = ` data-session-id="${escAttr(identity.sessionId)}"`;
  if (pinned) return { attributes: "", openAttributes: owner };
  const parentId = row.role === "child" ? row.parent?.wolfpackSessionId ?? "" : "";
  return {
    attributes: ` data-session-order-id="${escAttr(identity.sessionId)}" data-session-order-machine="${escAttr(machineUrl)}" data-session-order-parent="${escAttr(parentId)}"`,
    openAttributes: `${owner} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" aria-describedby="session-order-instructions"`,
  };
}

function hasStoredSessionOrder(machineUrl: string): boolean {
  return manuallyOrderedMachines.has(machineUrl);
}

function saveManualSessionOrder(): boolean {
  return saveSessionOrder(
    safeLocalStorage(),
    sessionOrder.filter(identity => manuallyOrderedMachines.has(identity.machineUrl)),
  );
}

function sessionOrderResetButtonHtml(machineUrl: string): string {
  if (!hasStoredSessionOrder(machineUrl)) return "";
  return `<button type="button" class="session-order-reset" data-session-order-machine="${escAttr(machineUrl)}" aria-label="Reset session order" title="Reset session order">↺</button>`;
}

function sessionKillButtonHtml(name: string, machineUrl: string, tier: ReturnType<typeof sessionTier>): string {
  const action = tier === "fail" ? "Close" : "Stop";
  const nameAttr = escAttr(name);
  return `<button type="button" class="kill-btn" data-action="kill-session" data-session="${nameAttr}" data-machine="${escAttr(machineUrl)}" aria-label="${action} ${nameAttr}" title="${action} session">${tier === "fail" ? "Close" : "&times;"}</button>`;
}

// Shared visual treatment; actions and machine routing stay on the parent button.
const ORGANIZE_ICON = document.getElementById("organize-icon").innerHTML;
const NEW_SESSION_CONTENT = document.getElementById("new-session-content").innerHTML;
const GRID_ICON = document.getElementById("grid-icon").innerHTML;

function machineNameHandleHtml(name: string): string {
  return `<span class="machine-name-handle" title="Drag to reorder ${escAttr(name)}"><span class="machine-header-name" title="${escAttr(name)}">${esc(name)}</span></span>`;
}

function machineAddButtonHtml(machineUrl: string, machineName: string, disabled: boolean): string {
  return `<button type="button" class="machine-add-btn" data-action="new-session" data-machine="${escAttr(machineUrl)}" aria-label="New session on ${escAttr(machineName)}" title="New session"${disabled ? " disabled" : ""}>${NEW_SESSION_CONTENT}</button>`;
}

function machineGroupIdentity(group): string {
  return group.machine.url || LOCAL_MACHINE_IDENTITY;
}

function machineGroupsInPresentationOrder(groups) {
  const nextOrder = reconcileMachineOrder(
    machineGroupPreferences.order,
    groups.map(machineGroupIdentity),
  );
  machineGroupPreferences = { ...machineGroupPreferences, order: nextOrder };
  return orderMachineGroups(groups, nextOrder, machineGroupIdentity);
}

function machineGroupIsCollapsed(group, surface: MachineGroupSurface): boolean {
  return machineGroupPreferences.collapsed[surface].includes(machineGroupIdentity(group));
}

function machineGroupBodyId(surface: MachineGroupSurface, index: number): string {
  return `${surface}-machine-group-body-${index}`;
}

function machineRetryButtonHtml(group): string {
  if (group.online || group.pending) return "";
  const label = group.failure === "auth" ? "Authenticate" : "Retry";
  return `<button type="button" class="machine-retry-btn" data-action="retry-machine" data-machine="${escAttr(group.machine.url || "")}" aria-label="${label} ${escAttr(group.machine.name)}">${label}</button>`;
}

function machineHeaderHtml(
  group,
  surface: MachineGroupSurface,
  bodyId: string,
  multiMachine: boolean,
  collapsed: boolean,
  statusDot: string,
  statusTitle: string,
  versionWarning: string,
): string {
  const machineUrl = multiMachine ? group.machine.url || "" : "";
  const compactCreateButton = group.online && group.sessions.length === 0 && !collapsed && surface !== "sidebar" && isDesktop()
    ? ""
    : machineAddButtonHtml(machineUrl, group.machine.name, !group.online);
  const retryButton = machineRetryButtonHtml(group);
  const status = group.pending
    ? '<span class="machine-header-status">Connecting…</span>'
    : !group.online
      ? `<span class="machine-header-status" title="${escAttr(machineHealthDetail(group))}">${esc(machineFailureLabel(group.failure || "unknown"))}</span>`
      : "";
  const count = group.online ? `<span class="machine-session-count">${group.sessions.length} ${group.sessions.length === 1 ? "session" : "sessions"}</span>` : "";
  const action = collapsed ? "Expand" : "Collapse";
  const nameHandle = machineNameHandleHtml(group.machine.name);
  const collapseToggle = fillTemplate("machine-collapse", { surface, expanded: !collapsed, body: bodyId, label: `${action} ${group.machine.name}` });
  if (collapsed) return `<div class="machine-header">${nameHandle}${isDesktop() ? "" : compactCreateButton}${collapseToggle}</div>`;
  return `<div class="machine-header"><div class="dot ${statusDot}" title="${statusTitle}"></div>${nameHandle}${count}${collapseToggle}${versionWarning}${status}<div class="machine-header-btns">${retryButton}${sessionOrderResetButtonHtml(machineUrl)}${compactCreateButton}</div></div>`;
}

function idleSessionEmptyHtml(): string {
  const label = { all: "available", idle: "idle", need: "waiting for you", work: "working", fail: "failed" }[state.sessionCardView];
  return `<section class="idle-session-empty" aria-label="No ${label} sessions">
    <h2>No sessions are currently ${label}</h2>
    <p>${state.sessionCardView === SESSION_CARD_VIEW.NEED ? "Matches: awaiting input or a decision on a plan." : "Sessions will appear here when their runtime status matches this view."}</p>
  </section>`;
}

function zeroSessionOnboardingHtml(machineUrl: string): string {
  const template = document.querySelector<HTMLTemplateElement>("#empty-inbox")!;
  const card = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  card.querySelector("button")!.dataset.machine = machineUrl;
  card.querySelector<HTMLAnchorElement>("[data-guide]")!.href = FIRST_SESSION_GUIDE_URL;
  card.querySelector<HTMLAnchorElement>("[data-cli]")!.href = SESSION_CONTROL_CREATE_URL;
  card.querySelector<HTMLAnchorElement>("[data-trust]")!.href = SECURITY_AND_TRUST_URL;
  return card.outerHTML;
}

function restrictedLabel(session: DelegationSessionLike): string {
  return session.identity?.restricted === true ? '<span class="machine-chip">Restricted</span>' : "";
}

function renderDashboardSessionCardHtml(
  row: ChooserRow,
  machineUrl: string,
  rowIndex: number,
  machineName?: string,
  nested = false,
): string {
  const s = row.session;
  const pinned = machineName !== undefined;
  const tier = sessionTier(s);
  const ui = sessionChooserUi(s, machineUrl);
  const grouping = pinned ? { className: nested ? " sub-session-card" : "", dataAttribute: "" } : delegationCardAttributes(row);
  const ordering = sessionOrderCardHtml(row, machineUrl, pinned);
  const chip = pinned ? `<span class="machine-chip">${esc(machineName)}</span>` : "";
  // An attention row opens its brief, so it needs a separate one-click Open. A failed Inbox
  // import or a missing UUID keeps the ordinary terminal row.
  const reviewable = pinned && inbox !== null && sessionIdentityId(s) !== null;
  const open = (className: string, action: string, label: string, attributes = "", text = "") =>
    `<button type="button" class="${className}" data-action="${action}" data-session="${escAttr(s.name)}" data-machine="${escAttr(machineUrl)}" aria-label="${escAttr(label)}"${ordering.openAttributes}${attributes}>${text}</button>`;
  const ask = pinned && sessionRequest(s);
  return `<div class="card tier-${tier} card-stagger ${state.firstLoad ? "animate-in" : ""} ${ui.card}${grouping.className}" data-machine="${escAttr(machineUrl)}"${grouping.dataAttribute}${ordering.attributes} style="${state.firstLoad ? 'animation-delay:' + rowIndex * 30 + 'ms' : ''}">
    ${reviewable ? open("card-open", "review-session", `Review ${s.name} on ${machineName}${ask ? `. ${ask.label}${ask.text && `: ${ask.text}`}` : ""}`, inbox ? "" : " disabled") : open("card-open", "open-session", `Open ${s.name}`)}
    ${harnessIconHtml(s.identity?.agentKind)}
    <div class="card-info${ask ? " card-ask" : ""}">
      ${ask ? `<div class="card-kind">${ask.label}</div>${ask.text ? `<div class="card-request">${esc(ask.text)}</div>` : '<div class="card-kind card-snapshot">No prompt reported. Last screen line:</div>'}` : ""}
      <div class="card-name"><span class="card-name-text">${esc(s.name)}</span>${restrictedLabel(s)}${chip}${sidebarDelegationToggleHtml(row, true)}</div>
      ${pinned ? "" : delegationParentMissingHtml(row)}
      <div class="card-preview"></div>
      <div class="card-meta"><span class="status st-${tier}" title="${escAttr(ui.title)}">${sessionStatusContent(ui.label)}</span>${continuationBadgeHtml(s.continuation, machineUrl, sessionIdentityId(s) ?? s.name)}${activityHtml(s)}</div>
    </div>
    ${organizationHtml(s, machineUrl)}
    ${reviewable ? "" : '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>'}
    ${sessionKillButtonHtml(s.name, machineUrl, tier)}${reviewable ? open("card-terminal", "open-session", `Open ${s.name}`, "", "Open") : ""}
  </div>`;
}

function renderAttentionHtml(groups: typeof state.lastSessionGroups): string {
  const query = sessionQuery("dashboard");
  // A family follows its most urgent promoted member, even when explicitly folded.
  const families = groups.filter(group => group.online).flatMap(group => {
    const machine = group.machine;
    const rows = sessionOrderRows(group.sessions, machine.url || "");
    const claims = inboxSectionRoots(rows, promotedSection);
    return rows.filter(root => claims.get(root)?.root === root).map(root => {
      const members = rows.filter(row => claims.get(row)?.root === root);
      const lead = members.map(row => row.session).filter(session => promotedSection(session)).sort(compareSessionAttention)[0]!;
      const matching = members.filter(row => promotedSection(root.session) !== "need" || matchesSessionCardView(row.session));
      const visible = visibleDelegationRows(matching, machine.url || "", query, true);
      return { section: claims.get(root)!.section, machine, root, visible, lead };
    });
  }).sort((left, right) => compareSessionAttention(left.lead, right.lead));
  const html = ([["need", "Needs you"], ["seen", "Seen, still waiting"], ["later", "Later"]] as const).map(([section, title]) => {
    const own = families.filter(family => family.section === section);
    const cards = own.flatMap(({ machine, root, visible }) => visible.map(row =>
      ({ row, machine, nested: row.session !== root.session }))).map(({ row, machine, nested }, index) =>
      renderDashboardSessionCardHtml(row, machine.url || "", index, machine.name, nested)).join("");
    if (!cards) return "";
    // Folded by default. The stored preference is the exception, as for session groups.
    const key = "inbox-" + section;
    const collapsed = section !== "need" && !query && !collapsedSessionGroups.has(key);
    return `<section class="machine-group attention ${section === "need" ? "needs-you" : key}" aria-label="${title}"><h2 class="machine-header needs-you-header">${section === "need"
      ? '<span class="dot yellow" aria-hidden="true"></span>Needs you' : groupToggleHtml(key, key, title, own.length, collapsed, !!query)}</h2><div id="${key}" class="machine-group-body"${collapsed ? " hidden inert" : ""}>${cards}</div></section>`;
  }).join("");
  return html && html + '<h2 class="inventory-heading">All sessions</h2>';
}

function groupToggleHtml(key: string, bodyId: string, label: string, count: number, collapsed: boolean, filtering: boolean): string {
  return fillTemplate("group-toggle", { key, body: bodyId, label, count, sessions: count === 1 ? "session" : "sessions", expanded: !collapsed,
    action: collapsed ? "Expand" : "Collapse", state: filtering ? "disabled" : "data-ready", title: filtering ? "Expanded while filtering" : "" });
}

function sessionLabelGroupsHtml(inventory: readonly DelegationSessionLike[], rows: readonly DelegationSessionRow<DelegationSessionLike>[], machine: string, surface: "main" | "sidebar" | "drawer"): string {
  const query = surface === "drawer" ? "" : sessionQuery(surface === "main" ? "dashboard" : surface);
  const filtering = !!query || surface !== "drawer" && state.sessionCardView !== SESSION_CARD_VIEW.ALL;
  return projectSessionGroups(inventory, rows).map(group => {
    const key = sessionGroupKey(machine, group.kind, group.label);
    const label = group.kind === "group" ? sessionGroupLabel(group.label) : group.kind === "unsupported" ? "Grouping unsupported" : "Grouping unavailable";
    const named = group.kind === "group" && group.label !== null;
    // Obsolete null/unknown collapse preferences must never hide these rows.
    const collapsed = named && !filtering && collapsedSessionGroups.has(key);
    const bodyId = `${surface}-session-group-${encodeURIComponent(key)}`;
    const visible = visibleDelegationRows(group.rows, machine, query);
    const cards = visible.map((row, index) => surface === "drawer"
      ? drawerItemHtml(row, machine)
      : surface === "sidebar" ? sidebarCardHtml(row, machine) : renderDashboardSessionCardHtml(row, machine, index)).join("");
    const count = group.rows.length;
    const header = named ? groupToggleHtml(key, bodyId, label, count, collapsed, filtering) : group.kind === "group" ? "" : `<div class="group-status">${esc(label)}</div>`;
    return `<section class="session-label-group" data-group="${escAttr(group.label ?? "")}" data-group-kind="${group.kind}" data-machine="${escAttr(machine)}">${header}<div id="${escAttr(bodyId)}" class="session-label-body"${surface === "drawer" ? ` role="list" aria-label="${escAttr(label)}"` : ""}${collapsed ? " hidden inert" : ""}>${cards}</div></section>`;
  }).join("");
}

document.addEventListener("click", event => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-group-key]") : null;
  if (!button?.dataset.groupKey) return;
  event.preventDefault(); event.stopPropagation();
  const key = button.dataset.groupKey;
  const restore = captureSessionActionFocus(button);
  let saved = true;
  if (button.matches(".delegation-sidebar-toggle")) {
    // Only an explicit Inbox fold may override automatic disclosure of urgent rows.
    const expand = button.getAttribute("aria-expanded") !== "true";
    if (expand || button.closest(".attention")) delegationExpansion.set(key, expand);
    else delegationExpansion.delete(key);
  } else {
    if (collapsedSessionGroups.has(key)) collapsedSessionGroups.delete(key); else collapsedSessionGroups.add(key);
    saved = saveSessionGroupCollapse(safeLocalStorage(), collapsedSessionGroups);
  }
  renderSessionListFromState(); renderSidebar(); if (state.drawerOpen) renderDrawerList();
  // Rendering is synchronous. A later frame could override the user's next focus.
  restore?.();
  if (!saved) announceSessionOrder("Group preference could not be saved");
});

// Shared session groups cache for switcher reuse
function renderMachineGroupHtml(g, multiMachine, surface: MachineGroupSurface, index: number) {
  const mUrlAttr = multiMachine ? escAttr(g.machine.url) : "";
  const statusDot = g.online ? "green" : (g.pending ? "gray" : "red");
  const statusTitle = g.online ? "online" : (g.pending ? "connecting" : "offline");
  const outdated = surface !== "sidebar" && g.online && Boolean(g.machine.version) && state.lastSessionGroups.some(group =>
    group.online && group.machine.version
    && group.machine.version.localeCompare(g.machine.version, undefined, { numeric: true }) > 0);
  const versionWarning = multiMachine && outdated ? `<span class="version-warning" title="Running v${escAttr(g.machine.version || "?")} — newer version available on another machine">⚠ UPDATE</span>` : "";
  const offlineClass = !g.online && !g.pending ? " offline" : "";
  const failureAttribute = surface !== "sidebar" && g.failure ? ` data-failure="${escAttr(g.failure)}"` : "";
  const machineKey = multiMachine ? g.machine.url || "" : "";
  const bodyId = machineGroupBodyId(surface, index);
  const collapsed = machineGroupIsCollapsed(g, surface);
  let bodyHtml = surface === "sidebar" && !multiMachine ? '<div class="sidebar-no-sessions">No active sessions</div>' : "";
  if (g.pending) {
    bodyHtml = `<div class="${surface === "sidebar" ? "sidebar-conn-status" : "group-status"}">Connecting...</div>`;
  } else if (g.online) {
    const ordered = g.sessions.length ? sessionOrderRows(g.sessions, machineKey) : [];
    const rows = ordered.filter(row => matchesSessionCardView(row.session));
    if (!rows.length && state.sessionCardView !== SESSION_CARD_VIEW.ALL) {
      bodyHtml = idleSessionEmptyHtml();
    } else if (rows.length) {
      // Count all matches above, but show each dashboard card in only one section, with its family.
      const claimed: ReturnType<typeof inboxSectionRoots> = surface === "main" ? inboxSectionRoots(ordered, promotedSection) : new Map();
      const away = new Set([...claimed.keys()].map(row => sessionIdentityId(row.session)));
      const regular = rows.filter(row => !claimed.has(row)).map(row =>
        row.role === "child" && away.has(row.parent!.wolfpackSessionId) ? { ...row, detached: true } : row);
      bodyHtml = sessionLabelGroupsHtml(g.sessions, regular, machineKey, surface);
    } else if (surface !== "sidebar") {
      bodyHtml = zeroSessionOnboardingHtml(machineKey);
    }
  } else if (surface === "sidebar") {
    bodyHtml = `<div class="sidebar-conn-status" role="status">${esc(machineFailureLabel(g.failure || "unknown"))}. ${esc(machineHealthDetail(g))}</div>`;
  } else {
    const failure = machineFailureLabel(g.failure || "unknown");
    bodyHtml += `<div class="group-status machine-failure" role="status">${esc(failure)}. ${esc(machineHealthDetail(g))}. Live terminal actions require this machine to reconnect.</div>`;
  }
  return `<div class="machine-group${offlineClass}" data-machine="${mUrlAttr}" data-machine-surface="${surface}"${failureAttribute}>${machineHeaderHtml(g, surface, bodyId, multiMachine, collapsed, statusDot, statusTitle, versionWarning)}<div id="${bodyId}" class="machine-group-body"${collapsed ? " hidden inert" : ""}>${bodyHtml}</div></div>`;
}

interface DelegationWorkspaceContext {
  readonly root: DelegationSessionLike;
  readonly members: DelegationSessionRow<DelegationSessionLike>[];
}

function delegationWorkspaceContext(sessionName: string, machineUrl: string): DelegationWorkspaceContext | null {
  const group = sessionGroup(machineUrl || "");
  if (!group) return null;
  const target = group.sessions.find(session => session.name === sessionName);
  if (!target) return null;
  const root = delegationRootSession(group.sessions, target);
  if (!root) return null;
  const members = delegationGridMembers(group.sessions, root);
  return members.length > 1 ? { root, members } : null;
}

function delegationGridMember(row: DelegationSessionRow<DelegationSessionLike>, machine: string): DelegationGridMember {
  const ui = sessionRuntimeUi(row.session);
  const idle = sessionRuntimeState(row.session) === AGENT_STATUS_STATE.IDLE;
  return {
    session: row.session.name,
    sessionId: sessionIdentityId(row.session),
    machine,
    role: row.role === "root" ? "root" : "child",
    statusClass: ui.badge,
    statusLabel: ui.label,
    idle,
  };
}

function setDelegationWorkspaceDisplay(mode: "grid" | "focus" | "off"): void {
  document.body.classList.toggle("delegation-workspace", mode !== "off");
  document.body.classList.toggle("delegation-grid-active", mode === "grid");
  document.body.classList.toggle("delegation-focus-active", mode === "focus");
}

function teardownDelegationWorkspace(): void {
  disposeDelegationGrid();
  setDelegationWorkspaceDisplay("off");
  setState({
    activeDelegationRoot: null,
    focusedDelegationSession: null,
    delegationMachine: "",
  });
}

function leaveDelegationWorkspaceForManualGrid(): void {
  if (state.terminalController) destroyTerminal();
  teardownDelegationWorkspace();
  clearPreservedGrid();
}

function syncDelegationWorkspace(): void {
  if (!state.activeDelegationRoot) return;
  const context = delegationWorkspaceContext(state.activeDelegationRoot, state.delegationMachine || "");
  if (!context) {
    if (state.focusedDelegationSession) destroyTerminal();
    teardownDelegationWorkspace();
    setState({ currentSession: null, currentMachine: "" });
    if (state.currentView === "terminal") backToSessions();
    return;
  }

  const members = context.members.map(row => delegationGridMember(row, state.delegationMachine || ""));
  const focusedStillExists = !state.focusedDelegationSession
    || members.some(member => member.session === state.focusedDelegationSession);
  setDelegationGridMembers(members);

  if (!focusedStillExists) {
    destroyTerminal();
    setState({
      focusedDelegationSession: null,
      currentSession: context.root.name,
      currentMachine: state.delegationMachine || "",
    });
    setDelegationWorkspaceDisplay("grid");
  }
  if (!state.focusedDelegationSession) renderDelegationGridCells();
}

function prepareDelegationWorkspace(rootSession: string, machineUrl: string): DelegationWorkspaceContext | null {
  const context = delegationWorkspaceContext(rootSession, machineUrl);
  if (!context) return null;
  if (state.activeDelegationRoot !== context.root.name || state.delegationMachine !== machineUrl) {
    disposeDelegationGrid();
  }
  setState({
    activeDelegationRoot: context.root.name,
    delegationMachine: machineUrl,
  });
  setDelegationGridMembers(context.members.map(row => delegationGridMember(row, machineUrl)));
  return context;
}

function openDelegationGrid(rootSession: string, machineUrl = ""): void {
  if (!canOpenMultiTerminalGrid()) return;
  if (isGridActive()) suspendGridMode();
  const context = prepareDelegationWorkspace(rootSession, machineUrl);
  if (!context) return;
  destroyTerminal();
  evictParkedSingleTerminals();
  collapseAutoExpandedSidebarImmediately();
  setState({
    termTarget: gridInspectionTarget(state.delegationGridSessions[0]),
    focusedDelegationSession: null,
    currentSession: context.root.name,
    currentMachine: machineUrl,
  });
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  setDelegationWorkspaceDisplay("grid");
  showView("terminal", true);
  revealWorkspaceTerminals();
  renderDelegationGridCells();
  acknowledgeGridSession(state.delegationGridSessions[0]);
  renderSidebar();
}

function focusDelegationSession(sessionName: string, machineUrl = ""): void {
  if (isGridActive()) suspendGridMode();
  const context = prepareDelegationWorkspace(sessionName, machineUrl);
  const focusedMember = context?.members.find(row => row.session.name === sessionName);
  if (!focusedMember) return;
  const sessionId = sessionIdentityId(focusedMember.session);
  if (state.terminalController) destroyTerminal();
  evictParkedSingleTerminals();
  state.termTarget = sessionId
    ? { session: focusedMember.session.name, sessionId, machine: machineUrl }
    : null;
  suspendDelegationGridTerminals();
  collapseAutoExpandedSidebarImmediately();
  setState({
    focusedDelegationSession: sessionName,
    currentSession: sessionName,
    currentMachine: machineUrl,
  });
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  const label = document.getElementById("delegation-focus-label");
  if (label) label.textContent = `${sessionName} terminal`;
  setDelegationWorkspaceDisplay("focus");
  showView("terminal", true);
  revealWorkspaceTerminals();
  void initTerminal(TERMINAL_PREFILL_MODE.FULL);
  renderSidebar();
}

function returnToDelegationGrid(): void {
  if (!state.activeDelegationRoot) return;
  openDelegationGrid(state.activeDelegationRoot, state.delegationMachine || "");
}

type MachineFailureCategory = "auth" | "timeout" | "server" | "network" | "unknown" | "incompatible" | "broker";

function classifyMachineFailure(error: unknown): MachineFailureCategory {
  if (isRequestTimeout(error) || (error instanceof DOMException && error.name === "AbortError")) return "timeout";
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { readonly status?: unknown }).status;
    if (status === 401 || status === 403) return "auth";
    if ("data" in error && /^(broker|backend) unavailable$/i.test(String((error.data as { error?: unknown })?.error))) return "broker";
    if (typeof status === "number" && status >= 500) return "server";
  }
  if (error instanceof TypeError) return "network";
  return "unknown";
}

function machineFailureLabel(category: MachineFailureCategory): string {
  if (category === "auth") return "Authentication required";
  if (category === "incompatible") return "Incompatible installation";
  if (category === "broker") return "Broker unavailable";
  if (category === "timeout") return "Timed out";
  if (category === "server") return "Server unavailable";
  if (category === "network") return "Unreachable";
  return "Connection failed";
}

function fetchMachine(machineIdentity, machineMeta, isCurrentLoad, refreshSignal: AbortSignal) {
  const isRemote = machineIdentity !== "";
  const currentMachineMeta = () => isRemote
    ? { ...machineMeta, version: machineMeta.version || "" }
    : { ...machineMeta, name: state.selfName || "this machine", version: state.selfVersion };
  if (isRemote && !resolveReadyMachineOrigin(machineIdentity)) {
    return Promise.resolve({
      machine: { ...machineMeta, url: machineIdentity, version: machineMeta.version || "" },
      sessions: [], online: false, pending: false,
      failure: "network" as const,
    });
  }
  const timeoutMs = isRemote ? peerHealthTimeoutMs(state.peerHealth, machineIdentity) : 0;
  const signal = isRemote
    ? AbortSignal.any([refreshSignal, AbortSignal.timeout(timeoutMs)])
    : refreshSignal;
  const options = { signal };
  return api<SessionsResponse>("/sessions", options, machineIdentity || undefined, false).then(async (sessions) => {
    const sessionRows = sessions.sessions || [];
    if (sessionRows.some(session => sessionRuntimeState(session) === AGENT_STATUS_STATE.UNKNOWN)) {
      return { machine: { ...currentMachineMeta(), url: machineIdentity }, sessions: [], online: false, pending: false, failure: "broker" as const };
    }
    if (sessionRows.length === 0) {
      const backendUrl = isRemote ? new URL("/api/backend", resolveReadyMachineOrigin(machineIdentity)).href : "/api/backend";
      const backend = await probeBackendStatus(backendUrl, (url, init) => browserAuthFetch(url, { signal: AbortSignal.any([signal, init.signal]) }), 1_000);
      if (backend.kind === "responded" && backend.brokerReady === false) {
        return { machine: { ...currentMachineMeta(), url: machineIdentity }, sessions: [], online: false, pending: false, failure: "broker" as const };
      }
    }
    if (isRemote && isCurrentLoad()) state.peerHealth = peerHealthRecordSuccess(state.peerHealth, machineIdentity);
    if (isRemote) for (const session of sessionRows) session.activity = undefined;
    return {
      machine: { ...currentMachineMeta(), url: machineIdentity },
      sessions: sessionRows,
      online: true,
      pending: false,
    };
  }).catch((error: unknown) => {
    if (isRemote && isCurrentLoad()) state.peerHealth = peerHealthRecordFailure(state.peerHealth, machineIdentity);
    return {
      machine: { ...currentMachineMeta(), url: machineIdentity },
      sessions: [], online: false, pending: false,
      failure: classifyMachineFailure(error),
    };
  });
}

interface MachineSessionRefresh {
  promise: Promise<void> | null;
  controller: AbortController | null;
  dirty: boolean;
}
const machineSessionRefreshes = new Map<string, MachineSessionRefresh>();
const interactiveMachineAuth = new Map<string, AbortController>();

function reconcileMachineSessionGroups(): void {
  for (const [identity, slot] of machineSessionRefreshes) {
    if (!identity || resolveReadyMachineOrigin(identity)) continue;
    slot.dirty = false;
    slot.controller?.abort();
    machineSessionRefreshes.delete(identity);
  }
  for (const [identity, owner] of interactiveMachineAuth) {
    if (!identity || resolveReadyMachineOrigin(identity)) continue;
    owner.abort();
    interactiveMachineAuth.delete(identity);
  }
  const peers = tailnetPeers.entries().filter(peer => peer.identity);
  const byIdentity = new Map(peers.map(peer => [peer.identity, peer]));
  state.lastSessionGroups = state.lastSessionGroups.filter(group => !group.machine.url || byIdentity.has(group.machine.url));
  for (const peer of peers) {
    if (peer.status === "ready") continue;
    const previous = state.lastSessionGroups.find(group => group.machine.url === peer.identity);
    const group = {
      machine: { url: peer.identity, name: peer.displayName, version: peer.version || "" },
      sessions: [], online: false, pending: false,
      failure: peer.status === "incompatible" ? "incompatible" : "network",
      lastSuccessAt: previous?.lastSuccessAt,
      staleSince: previous?.staleSince ?? peer.staleSince ?? Date.now(),
    };
    state.lastSessionGroups = [...state.lastSessionGroups.filter(candidate => candidate.machine.url !== peer.identity), group];
  }
  // This is a presentation cache, not a source of route/session authority.
  const stale = state.lastSessionGroups.filter(group => group.machine.url && !group.online).map(group => ({
    group,
    lastVerifiedAt: byIdentity.get(group.machine.url)?.lastVerifiedAt,
    lastSessionSuccessAt: byIdentity.get(group.machine.url)?.lastSessionSuccessAt,
  }));
  const retained = new Set([...retainedStaleMachines(stale, Date.now())].map(entry => entry.group));
  state.lastSessionGroups = state.lastSessionGroups.filter(group => !group.machine.url || group.online || retained.has(group));
  publishSessionProjection();
}

function renderSessionProjection(): void {
  state.allSessions = state.lastSessionGroups.flatMap(group => group.online
    ? group.sessions.map(session => ({ ...session, machineUrl: group.machine.url, machineName: group.machine.name }))
    : []);
  renderSessionListFromState();
  renderSidebar();
  if (state.drawerOpen) renderDrawerList();
}

function publishSessionProjection(): void {
  renderSessionProjection();
  syncDelegationWorkspace();
  refreshOpenPlan?.(state.allSessions);
  checkStateTransitions(state.lastSessionGroups);
  renderDiscoveryHealth();
}

function refreshMachineSessions(machineIdentity: string, force = false): Promise<void> {
  if (document.visibilityState !== "visible") return Promise.resolve();
  const origin = resolveReadyMachineOrigin(machineIdentity);
  if (machineIdentity && !origin) return Promise.resolve();
  let slot = machineSessionRefreshes.get(machineIdentity);
  if (!slot) {
    slot = { promise: null, controller: null, dirty: false };
    machineSessionRefreshes.set(machineIdentity, slot);
  }
  if (slot.promise) {
    if (force) {
      slot.dirty = true;
      slot.controller?.abort(new DOMException("superseded", "AbortError"));
    }
    return slot.promise;
  }
  const owner = slot;
  owner.promise = (async () => {
    do {
      owner.dirty = false;
      const loadEpoch = state.loadSessionsEpoch;
      const controller = new AbortController();
      owner.controller = controller;
      const current = () => !controller.signal.aborted
        && machineSessionRefreshes.get(machineIdentity) === owner
        && resolveReadyMachineOrigin(machineIdentity) === origin;
      const meta = machineIdentity
        ? getWorkspaceMachines().find(machine => machine.url === machineIdentity)
        : { name: state.selfName || "this machine" };
      if (!meta) return;
      const group = await fetchMachine(machineIdentity, meta, current, controller.signal);
      if (current()) {
        const previous = state.lastSessionGroups.find(candidate => candidate.machine.url === machineIdentity);
        const updated = { ...group, lastSuccessAt: group.online ? Date.now() : previous?.lastSuccessAt,
          staleSince: group.online ? undefined : previous?.staleSince ?? Date.now() };
        state.lastSessionGroups = [...state.lastSessionGroups.filter(candidate => candidate.machine.url !== machineIdentity), updated];
        if (group.online) {
          tailnetPeers.recordSessionSuccess(machineIdentity);
          reconcileStoppingSessions(machineIdentity, group.sessions);
        }
        state.firstLoad = false;
        reconcileMachineSessionGroups();
        await openSessionFromNotificationRoute(loadEpoch);
      }
    } while (owner.dirty && document.visibilityState === "visible" && (!machineIdentity || resolveReadyMachineOrigin(machineIdentity) === origin));
  })().finally(() => {
    owner.controller = null;
    owner.promise = null;
  });
  return owner.promise;
}

const machineInvalidations = new Map<string, ReturnType<typeof setTimeout>>();
function invalidateMachineSessions(identity = ""): void {
  if (document.visibilityState !== "visible" || machineInvalidations.has(identity)) return;
  machineInvalidations.set(identity, setTimeout(() => {
    machineInvalidations.delete(identity);
    if (document.visibilityState === "visible") void refreshMachineSessions(identity, true);
  }, 100));
}

function loadSessions(force = false): Promise<void> {
  if (document.visibilityState !== "visible") return Promise.resolve();
  state.loadSessionsEpoch++;
  const machines = ["", ...getWorkspaceMachines().map(machine => machine.url)];
  if (!state.lastSessionGroups.some(group => !group.machine.url)) {
    state.lastSessionGroups.unshift({
      machine: { url: "", name: state.selfName || "this machine", version: state.selfVersion },
      sessions: [], online: false, pending: true,
    });
  }
  // Reconciliation publishes the pending projection once, before any machine responds.
  reconcileMachineSessionGroups();
  syncLifecycleStreams();
  // Each machine owns its flight: waiting for one caller's aggregate never
  // prevents a later poll/event from refreshing other machines.
  return Promise.all(machines.map(identity => refreshMachineSessions(identity, force))).then(() => undefined);
}

function onlineSession(machine: string, id: string) {
  const group = sessionGroup(machine);
  return group?.online && group.sessions.find(session => sessionIdentityId(session) === id);
}

async function openSessionFromNotificationRoute(expectedLoadEpoch: number): Promise<void> {
  if (expectedLoadEpoch !== state.loadSessionsEpoch) return;
  const route = parseSessionNotificationRoute(location.search);
  if (!route) return;
  const machineIdentity = route.machineIdentity === LOCAL_MACHINE_IDENTITY ? "" : route.machineIdentity;
  const session = onlineSession(machineIdentity, route.sessionId);
  if (!session) {
    console.warn("notification target is unavailable; refresh Tailnet discovery and retry");
    return;
  }
  if (expectedLoadEpoch !== state.loadSessionsEpoch || (machineIdentity && !resolveReadyMachineOrigin(machineIdentity))) return;

  // Claim this exact route before an asynchronous terminal switch yields to
  // another machine's completion. Never clear a newer route after that await.
  const cleanUrl = new URL(location.href);
  cleanUrl.searchParams.delete("sessionId");
  cleanUrl.searchParams.delete("session");
  cleanUrl.searchParams.delete("machine");
  history.replaceState(history.state, "", cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
  await openSession(session.name, machineIdentity || undefined);
}

async function retryMachine(machineIdentity: string, event?: Event): Promise<void> {
  event?.stopPropagation();
  try {
    const previous = state.lastSessionGroups.find(candidate => candidate.machine.url === machineIdentity);
    if (previous?.failure !== "auth" || (machineIdentity && !resolveReadyMachineOrigin(machineIdentity))) {
      await tailnetDiscoveryAutoRefresh.requestRefresh();
    }
    const origin = resolveReadyMachineOrigin(machineIdentity);
    if (machineIdentity && !origin) return;
    const group = state.lastSessionGroups.find(candidate => candidate.machine.url === machineIdentity);
    if (group?.failure === "auth") {
      interactiveMachineAuth.get(machineIdentity)?.abort();
      const owner = new AbortController();
      interactiveMachineAuth.set(machineIdentity, owner);
      try {
        await api("/sessions", { signal: owner.signal }, machineIdentity || undefined, true);
        if (owner.signal.aborted || resolveReadyMachineOrigin(machineIdentity) !== origin) return;
      } finally {
        if (interactiveMachineAuth.get(machineIdentity) === owner) interactiveMachineAuth.delete(machineIdentity);
      }
    }
    await refreshMachineSessions(machineIdentity, true);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) console.warn("[sessions] explicit retry failed:", error);
  }
}

const SESSION_REFRESH_INTERVAL_MS = 5_000;

const lifecycleStreams = new Map<string, { origin: string; stop: () => void }>();
function syncLifecycleStreams(): void {
  const targets = new Map<string, string>();
  if (document.visibilityState === "visible") {
    targets.set("", location.origin);
    for (const machine of getWorkspaceMachines()) {
      const origin = resolveReadyMachineOrigin(machine.url);
      if (origin) targets.set(machine.url, origin);
    }
  }
  for (const [identity, stream] of lifecycleStreams) {
    if (targets.get(identity) === stream.origin) continue;
    stream.stop();
    lifecycleStreams.delete(identity);
  }
  for (const [identity, origin] of targets) {
    if (lifecycleStreams.has(identity)) continue;
    const stream = { origin, stop: () => {} };
    lifecycleStreams.set(identity, stream);
    stream.stop = startSessionLifecycleStream({
      origin, fetch: browserAuthFetch,
      onError: error => {
        const detail = error instanceof SessionLifecycleStreamError ? error.message
          : error instanceof SyntaxError ? "invalid event data"
          : error instanceof DOMException && error.name === "TimeoutError" ? "stream timed out"
          : "transport failure";
        console.debug("[sessions] lifecycle stream:", identity || LOCAL_MACHINE_IDENTITY, detail);
      },
      reconcile: () => {
        if (lifecycleStreams.get(identity) === stream && targets.get(identity) === origin
          && (!identity || resolveReadyMachineOrigin(identity) === origin)) invalidateMachineSessions(identity);
      },
    });
  }
}

function syncSessionRefreshTimer(refreshNow = false): void {
  syncLifecycleStreams();
  if (state.sessionRefreshTimer) {
    clearInterval(state.sessionRefreshTimer);
    state.sessionRefreshTimer = null;
  }
  if (document.visibilityState !== "visible") return;
  if (!isDesktop() && state.currentView !== "sessions" && !state.drawerOpen) return;
  if (refreshNow) void loadSessions(true);
  state.sessionRefreshTimer = setInterval(() => { void loadSessions(); }, SESSION_REFRESH_INTERVAL_MS);
}

function setSidebarCollapsedImmediately(collapsed: boolean): void {
  const sidebar = document.getElementById("desktop-sidebar");
  if (!sidebar) return;
  sidebar.style.transition = "none";
  if (collapsed) sidebar.classList.add("collapsed");
  else sidebar.classList.remove("collapsed");
  void sidebar.offsetHeight;
  sidebar.style.transition = "";
  state.sidebarCollapsed = collapsed;
}

function collapseAutoExpandedSidebarImmediately(): void {
  if (!state.sidebarAutoExpanded) return;
  setSidebarCollapsedImmediately(true);
  state.sidebarAutoExpanded = false;
  if (sidebarAutoCollapseTimer) {
    clearTimeout(sidebarAutoCollapseTimer);
    sidebarAutoCollapseTimer = null;
  }
}

async function openSession(name, machineUrl) {
  const targetMachine = machineUrl || "";
  if (targetMachine && !resolveReadyMachineOrigin(targetMachine)) {
    singleTerminalPool.evictMachine(targetMachine);
    await showMachineUnavailable();
    return;
  }
  if (isDesktop()) {
    revealWorkspaceTerminals();
    const delegation = delegationWorkspaceContext(name, targetMachine);
    if (delegation) {
      if (delegation.root.name === name) openDelegationGrid(name, targetMachine);
      else focusDelegationSession(name, targetMachine);
      return;
    }
  }
  const inspectionTarget = pinnedSessionInspectionTarget(name, targetMachine);
  const trace = __wfTraceStart(name, targetMachine, { mode: "single" });
  __wfTraceEvent(trace, "openSession.start");
  if (state.activeDelegationRoot) {
    teardownDelegationWorkspace();
    clearPreservedGrid();
  }
  if (state.currentView !== "terminal" && hasPreservedGrid()) clearPreservedGrid();
  // Exit expanded sessions mode when opening a session
  if (state.sessionsExpanded) {
    state.sessionsExpanded = false;
    document.body.classList.remove("sessions-expanded");
    const expandBtn = document.getElementById("sidebar-expand-btn");
    if (expandBtn) expandBtn.classList.remove("active");
    // Settle the terminal-width layout before mounting Ghostty. Animating the
    // pinned sidebar here makes the initial attach use an obsolete column count.
    if (state.sidebarPinned) setSidebarCollapsedImmediately(false);
  }
  // On desktop with grid active, clicking a card focuses or exits grid
  if (isDesktop() && isGridActive()) {
    const gridIdx = state.gridSessions.findIndex(gs => gs.session === name && (gs.machine || "") === (machineUrl || ""));
    if (gridIdx !== -1) {
      setGridFocus(gridIdx);
      return;
    }
    // Not in grid — exit grid mode and open normally
    exitGridMode();
  }
  // On desktop, if already in terminal view, do a session switch
  if (isDesktop() && state.currentView === "terminal" && state.currentSession) {
    const switching = name !== state.currentSession || (machineUrl || "") !== state.currentMachine;
    if (switching && !singleTerminalPool.has(singleTerminalKey(name, targetMachine))) {
      hideTerminalCanvasForTeardown();
    }
    // If sidebar is auto-expanded (hover), instantly collapse it before
    // switching so the new terminal fits to full width. Without this,
    // initTerminal() fits to the narrow width, triggering a PTY
    // resize that causes Claude Code's TUI to redraw with · fill dots.
    collapseAutoExpandedSidebarImmediately();
    await switchSession(machineUrl ? machineUrl + "|" + name : name);
    renderSidebar();
    return;
  }
  destroyTerminal();
  state.termTarget = inspectionTarget;
  setState({ currentSession: name, currentMachine: machineUrl || "" });
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  recordRecent(state.currentMachine, name);
  wpMetrics.reset();
  restoreDraft();
  showView("terminal");
  revealWorkspaceTerminals();
  __wfTraceEvent(trace, "dom.view.created");
  void initTerminal(TERMINAL_PREFILL_MODE.FULL);
  renderSidebar();
}


// ── Project picker ──

const pickerLaunch = createPickerLaunchFlow({
  api,
  refreshMachineSessions: machine => { void refreshMachineSessions(machine, true); },
});

function isPickerView(view: string): boolean {
  return view === "projects" || view === "agent";
}

function selectedPickerProject() {
  return {
    machine: state.projectMachine,
    project: state.selectedProject,
    projectDir: state.selectedProjectDir,
    isNewProject: state.isNewProject,
    newProjectParent: state.newProjectParent,
  };
}

let projectNames: readonly string[] | null = null;
let keyboardMenuSelection: { readonly view: "projects" | "agent"; readonly index: number } | null = null;

function resetPickerKeyboardSelection(): void {
  document.querySelectorAll("#project-list .keyboard-selected, #agent-list .keyboard-selected")
    .forEach((card) => card.classList.remove("keyboard-selected"));
  keyboardMenuSelection = null;
}

function pickerMenuCards(view: "projects" | "agent"): HTMLElement[] {
  const listId = view === "projects" ? "project-list" : "agent-list";
  return Array.from(document.querySelectorAll<HTMLElement>(`#${listId} .card:not(:disabled)`));
}

function handlePickerKeyboardNavigation(event: KeyboardEvent): void {
  if (!isDesktop() || event.altKey || event.ctrlKey || event.metaKey) return;
  const view = state.currentView === "projects" || state.currentView === "agent"
    ? state.currentView
    : null;
  if (!view || (view === "projects" && projectPickerPanel !== "projects")) return;
  const cards = pickerMenuCards(view);
  const selectedIndex = keyboardMenuSelection?.view === view
    ? keyboardMenuSelection.index
    : null;
  if (event.key === "Enter") {
    if (selectedIndex === null) return;
    event.preventDefault();
    cards[selectedIndex]?.click();
    return;
  }
  const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : null;
  if (direction === null) return;
  event.preventDefault();
  const nextIndex = nextMenuSelection({ itemCount: cards.length, selectedIndex, direction });
  if (nextIndex === null) return;
  cards.forEach((card, index) => card.classList.toggle("keyboard-selected", index === nextIndex));
  keyboardMenuSelection = { view, index: nextIndex };
  cards[nextIndex]?.scrollIntoView({ block: "nearest" });
}

const PROJECT_RECENTS_STORAGE_KEY = "wolfpack-project-recents";
const MAX_VISIBLE_PROJECTS = 50;

function projectRecentStore(): Record<string, unknown> {
  const stored = loadStoredJson(PROJECT_RECENTS_STORAGE_KEY, {}) as unknown;
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? stored as Record<string, unknown>
    : {};
}

function loadProjectRecents(): readonly string[] {
  const stored = projectRecentStore();
  const recents = stored[state.projectMachine || "local"];
  return Array.isArray(recents) ? recents.filter((project): project is string => typeof project === "string") : [];
}

function recordProjectRecent(project: string): void {
  const stored = projectRecentStore();
  const machine = state.projectMachine || "local";
  const current = Array.isArray(stored[machine])
    ? (stored[machine] as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  stored[machine] = [project, ...current.filter((value) => value !== project)].slice(0, MAX_VISIBLE_PROJECTS);
  try { localStorage.setItem(PROJECT_RECENTS_STORAGE_KEY, JSON.stringify(stored)); }
  catch { /* recent ranking remains optional when storage is unavailable */ }
}

function renderProjectNames(projects: readonly string[]): void {
  resetPickerKeyboardSelection();
  const list = document.getElementById("project-list");
  if (!projects.length) {
    list.innerHTML = '<div class="empty">No matching projects</div>';
    return;
  }
  list.innerHTML = projects.map(name => fillTemplate("picker-card", {
    action: "select-project", key: "project", name, label: `Open project ${name}`, dot: "brand", title: "project" })).join("");
}

function returnFromProjectPicker(): void {
  if (!isDesktop()) requestAnimationFrame(() => document.querySelector<HTMLElement>(`#session-list .machine-add-btn[data-machine="${CSS.escape(state.projectMachine)}"]`)?.focus({ preventScroll: true }));
  if (state.viewBeforePicker === "sessions") {
    backToSessions();
    return;
  }
  if (state.viewBeforePicker === "terminal") {
    if (isDesktop() && hasPreservedGrid() && returnToTerminalView()) return;
    if (state.termTarget && state.termTarget.session === state.currentSession && state.termTarget.machine === state.currentMachine) {
      returnToTerminalView();
      return;
    }
    if (state.currentSession) {
      void openSession(state.currentSession, state.currentMachine || undefined);
      return;
    }
  }
  showView(state.viewBeforePicker || "sessions");
}

async function showProjectPicker(machineUrl?: string): Promise<void> {
  const machine = machineUrl || "";
  state.projectMachine = machine;
  // A new picker replaces rather than nests the previous machine's form,
  // including when that form was suspended behind Settings.
  if (state.currentView === "settings" && isPickerView(state.viewBeforeSettings)) {
    setState({ viewBeforeSettings: state.viewBeforePicker });
  }
  if (!isPickerView(state.currentView)) setState({ viewBeforePicker: state.currentView });
  showView("projects");
  resetPickerKeyboardSelection();
  const projectNameInput = document.getElementById("new-project-name") as HTMLInputElement;
  const directoryInput = document.getElementById("directory-browser-path") as HTMLInputElement;
  const createProjectInput = document.getElementById("new-project-create-name") as HTMLInputElement;
  state.selectedProjectDir = "";
  state.newProjectParent = "";
  projectNameInput.value = "";
  directoryInput.value = "";
  createProjectInput.value = "";
  showProjectPickerPanel("projects");
  updateProjectMachineLabels();
  projectNameInput.focus({ preventScroll: true });
  const list = document.getElementById("project-list");
  projectNames = null;
  list.innerHTML = '<div class="empty">Loading...</div>';

  await pickerLaunch.loadProjects(machine, {
    loaded: projects => {
      projectNames = projects;
      if (!projectNames.length) {
        list.innerHTML = '<div class="empty">No projects in ~/Dev</div>';
        return;
      }
      renderProjectNames(rankProjectNames(projectNames, "", loadProjectRecents(), MAX_VISIBLE_PROJECTS));
    },
    failed: () => { list.innerHTML = '<div class="empty">Failed to load projects</div>'; },
  });
}

type ProjectPickerPanel = "projects" | "directory" | "create";
type DirectoryBrowserPurpose = "open" | "create-parent";

let projectPickerPanel: ProjectPickerPanel = "projects";
let directoryBrowserPurpose: DirectoryBrowserPurpose = "open";
let directoryBrowserSelection: DirectoryBrowseResponse | null = null;
let directoryBrowserFocusReturn: HTMLElement | null = null;

function projectMachineName(): string {
  if (!state.projectMachine) return state.selfName || "this machine";
  return getWorkspaceMachines().find(machine => machine.url === state.projectMachine)?.name || "remote machine";
}

function updateProjectMachineLabels(): void {
  const machineName = projectMachineName();
  document.querySelectorAll<HTMLElement>(".project-machine-name")
    .forEach(element => { element.textContent = machineName; });
  document.getElementById("open-folder-action")
    ?.setAttribute("aria-label", `Open folder on ${machineName}`);
  document.getElementById("create-project-action")
    ?.setAttribute("aria-label", `Create project on ${machineName}`);
  const pathMachine = document.getElementById("directory-browser-path-machine");
  if (pathMachine) pathMachine.textContent = machineName;
  const directoryTitle = document.getElementById("directory-browser-title");
  if (directoryTitle) {
    directoryTitle.textContent = directoryBrowserPurpose === "open"
      ? `Choose folder on ${machineName}`
      : `Choose a parent folder on ${machineName}`;
  }
  const createTitle = document.getElementById("create-project-title");
  if (createTitle) createTitle.textContent = `Create project on ${machineName}`;
}

function showProjectPickerPanel(panel: ProjectPickerPanel, focusTarget?: HTMLElement | null): void {
  projectPickerPanel = panel;
  const panels: Readonly<Record<ProjectPickerPanel, HTMLElement>> = {
    projects: document.getElementById("project-picker-main") as HTMLElement,
    directory: document.getElementById("directory-browser-panel") as HTMLElement,
    create: document.getElementById("create-project-panel") as HTMLElement,
  };
  for (const [name, element] of Object.entries(panels)) {
    const visible = name === panel;
    element.hidden = !visible;
    element.toggleAttribute("inert", !visible);
  }
  updateProjectMachineLabels();
  syncProjectPickerMobileHeader();
  focusTarget?.focus({ preventScroll: true });
}

function syncProjectPickerMobileHeader(): void {
  if (isDesktop() || state.currentView !== "projects") return;
  const back = document.getElementById("back-btn");
  const title = document.getElementById("header-title");
  back.style.display = "block";
  if (projectPickerPanel === "projects") {
    back.textContent = "← Back";
    back.onclick = () => { returnFromProjectPicker(); };
    title.style.display = "";
    title.textContent = "select project";
    return;
  }
  back.textContent = "← Projects";
  title.style.display = "none";
  back.onclick = projectPickerPanel === "directory"
    ? () => { returnFromDirectoryBrowser(); }
    : () => { showProjectPickerPanel("projects", document.getElementById("create-project-action")); };
}

function showCreateProjectPanel(focusTarget?: HTMLElement | null): void {
  const parent = document.getElementById("directory-create-parent");
  if (parent) parent.textContent = state.newProjectParent || "Configured project directory";
  updateCreateProjectPreview();
  showProjectPickerPanel("create", focusTarget);
}

function updateCreateProjectPreview(): void {
  const name = (document.getElementById("new-project-create-name") as HTMLInputElement).value.trim();
  const preview = document.getElementById("directory-create-preview");
  if (!preview) return;
  preview.textContent = name
    ? `Wolfpack will create “${name}” in the selected parent folder.`
    : "";
}

function isDirectoryBrowseEntry(value: unknown): value is DirectoryBrowseEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.name === "string" && typeof entry.path === "string";
}

function isDirectoryBrowseResponse(value: unknown): value is DirectoryBrowseResponse {
  if (!value || typeof value !== "object") return false;
  const response = value as Record<string, unknown>;
  return typeof response.current === "string"
    && (response.parent === null || typeof response.parent === "string")
    && (response.breadcrumbs === undefined
      || (Array.isArray(response.breadcrumbs) && response.breadcrumbs.every(isDirectoryBrowseEntry)))
    && Array.isArray(response.directories)
    && response.directories.every(isDirectoryBrowseEntry);
}

function directoryBrowseBreadcrumbs(selection: DirectoryBrowseResponse): readonly DirectoryBrowseEntry[] {
  return selection.breadcrumbs ?? [{ name: selection.current, path: selection.current }];
}

function currentDirectoryName(selection: DirectoryBrowseResponse): string {
  return directoryBrowseBreadcrumbs(selection).at(-1)?.name || selection.current;
}

function setDirectoryBrowserSelection(selection: DirectoryBrowseResponse | null): void {
  directoryBrowserSelection = selection;
  const current = document.getElementById("directory-browser-current");
  const breadcrumbs = document.getElementById("directory-browser-breadcrumbs");
  const list = document.getElementById("directory-browser-list");
  const select = document.getElementById("directory-browser-select") as HTMLButtonElement;
  const selectionLabel = document.getElementById("directory-browser-selection-label");
  const pathInput = document.getElementById("directory-browser-path") as HTMLInputElement;
  current.textContent = selection?.current ?? "";
  breadcrumbs.replaceChildren();
  list.replaceChildren();
  select.disabled = !selection;
  selectionLabel.textContent = selection?.current ?? "";
  if (!selection) return;

  pathInput.value = selection.current;
  const directoryName = currentDirectoryName(selection);
  select.textContent = directoryBrowserPurpose === "open" ? `Open “${directoryName}”` : "Use this folder";
  select.setAttribute(
    "aria-label",
    directoryBrowserPurpose === "open"
      ? `Open ${directoryName} folder`
      : `Use ${directoryName} as parent`,
  );

  for (const breadcrumb of directoryBrowseBreadcrumbs(selection)) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = breadcrumb.name;
    button.disabled = breadcrumb.path === selection.current;
    if (button.disabled) button.setAttribute("aria-current", "location");
    button.addEventListener("click", (event) => {
      void loadDirectoryBrowser(breadcrumb.path, event.detail === 0);
    });
    breadcrumbs.append(button);
  }

  if (!selection.directories.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No child folders";
    list.append(empty);
    return;
  }
  for (const directory of selection.directories) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "directory-browser-entry";
    button.setAttribute("aria-label", `Open ${directory.name}`);
    const icon = document.createElement("span");
    icon.className = "directory-browser-entry-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "▸";
    const name = document.createElement("span");
    name.textContent = directory.name;
    button.append(icon, name);
    button.addEventListener("click", (event) => {
      void loadDirectoryBrowser(directory.path, event.detail === 0);
    });
    list.append(button);
  }
}

function directoryBrowseErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("data" in error)) return undefined;
  const data = error.data;
  if (!data || typeof data !== "object" || !("code" in data)) return undefined;
  return typeof data.code === "string" ? data.code : undefined;
}

function directoryBrowseErrorMessage(error: unknown): string {
  const machineName = projectMachineName();
  if (isRequestTimeout(error)) {
    return `The folder request timed out on ${machineName}. Wolfpack may be waiting for macOS folder authorization on that machine. Approve or deny the host prompt, or choose another folder.`;
  }
  if (directoryBrowseErrorCode(error) !== "permission_denied") return errorMessage(error);
  return `Wolfpack can't read this folder on ${machineName}. Grant the Wolfpack server access on that machine or choose another folder.`;
}

async function loadDirectoryBrowser(path?: string, preserveKeyboardFocus = false): Promise<void> {
  const previousSelection = directoryBrowserSelection;
  const list = document.getElementById("directory-browser-list");
  const error = document.getElementById("directory-browser-error");
  const select = document.getElementById("directory-browser-select") as HTMLButtonElement;
  error.textContent = "";
  select.disabled = true;
  list.textContent = "Loading folders…";
  list.setAttribute("aria-busy", "true");
  if (preserveKeyboardFocus) list.focus({ preventScroll: true });
  await pickerLaunch.loadDirectory(state.projectMachine, path, {
    loaded: response => {
      if (!isDirectoryBrowseResponse(response)) throw new Error("invalid directory response");
      setDirectoryBrowserSelection(response);
      if (preserveKeyboardFocus) {
        document.getElementById("directory-browser-current")?.focus({ preventScroll: true });
      }
    },
    failed: loadError => {
      setDirectoryBrowserSelection(previousSelection);
      error.textContent = directoryBrowseErrorMessage(loadError);
      if (preserveKeyboardFocus) error.focus({ preventScroll: true });
    },
    settled: () => { list.removeAttribute("aria-busy"); },
  });
}

function openDirectoryBrowser(trigger: HTMLElement, purpose: DirectoryBrowserPurpose): void {
  directoryBrowserPurpose = purpose;
  directoryBrowserFocusReturn = trigger;
  setDirectoryBrowserSelection(null);
  document.getElementById("directory-browser-error").textContent = "";
  showProjectPickerPanel("directory");
  const startPath = purpose === "create-parent" && state.newProjectParent
    ? state.newProjectParent
    : undefined;
  void loadDirectoryBrowser(startPath);
}

function returnFromDirectoryBrowser(): void {
  pickerLaunch.invalidateDirectory();
  const focusReturn = directoryBrowserFocusReturn;
  directoryBrowserFocusReturn = null;
  if (directoryBrowserPurpose === "create-parent") {
    showCreateProjectPanel(focusReturn);
    return;
  }
  showProjectPickerPanel("projects", focusReturn);
}

function selectBrowsedDirectory(): void {
  if (!directoryBrowserSelection) return;
  if (directoryBrowserPurpose === "create-parent") {
    state.selectedProjectDir = "";
    state.newProjectParent = directoryBrowserSelection.current;
    state.isNewProject = false;
    directoryBrowserFocusReturn = null;
    showCreateProjectPanel(document.getElementById("new-project-create-name"));
    return;
  }
  state.selectedProject = directoryBrowserSelection.current;
  state.selectedProjectDir = directoryBrowserSelection.current;
  state.newProjectParent = "";
  state.isNewProject = false;
  directoryBrowserFocusReturn = null;
  void showAgentPicker();
}

function showTerminalLoading(label: string): void {
  clearPreservedGrid();
  showView("terminal");
  revealWorkspaceTerminals();
  const dtc = document.getElementById("desktop-terminal-container");
  dtc.style.display = "block";
  dtc.innerHTML = '<span class="loading-text">Starting session in ' + esc(label) + '\u2026</span>';
}

function selectProject(project: string): void {
  recordProjectRecent(project);
  state.selectedProject = project;
  state.selectedProjectDir = "";
  state.newProjectParent = "";
  state.isNewProject = false;
  showAgentPicker();
}

function selectNewProject(): void {
  const input = document.getElementById("new-project-create-name") as HTMLInputElement;
  const name = input.value.trim();
  if (!name) return;
  recordProjectRecent(name);
  state.selectedProject = name;
  state.selectedProjectDir = "";
  state.isNewProject = true;
  showAgentPicker();
}

const autonomousInput = document.getElementById("session-autonomous") as HTMLInputElement;
let pickerHasAutonomyDefault = false;
function updateAutonomousCommands() {
  resetPickerKeyboardSelection();
  document.querySelectorAll<HTMLButtonElement>("#agent-list button").forEach(button => {
    button.disabled = autonomousInput.checked && !supportsAutonomy(button.dataset.command);
  });
}
autonomousInput.addEventListener("change", updateAutonomousCommands);

// Sent by copy-card.ts when the owner comes back from the isolated copies page.
document.addEventListener("restore-picker", (event: Event) => {
  const { detail } = event as CustomEvent;
  void showProjectPicker(detail.projectMachine);
  Object.assign(state, detail);
  void showAgentPicker();
});

async function showAgentPicker(): Promise<void> {
  showView("agent");
  resetPickerKeyboardSelection();
  const autonomousOption = document.getElementById("autonomous-option");
  autonomousInput.checked = false;
  autonomousOption.hidden = true;
  const el = document.getElementById("agent-list");
  // For copy-card.ts, a script of its own.
  Object.assign(el.dataset, selectedPickerProject());
  el.innerHTML = '<div class="empty">Loading...</div>';
  const nameInput = document.getElementById("session-name-input") as HTMLInputElement;
  const nameError = document.getElementById("session-name-error");
  const createError = document.getElementById("agent-create-error");
  nameInput.value = "";
  createError.textContent = "";
  createError.classList.remove("visible");
  nameInput.classList.remove("invalid");
  nameError.classList.remove("visible");
  await pickerLaunch.loadAgents(selectedPickerProject(), {
    loaded: ({ suggestedName, cmds, defaultCmd, autonomousDefault }) => {
      if (!nameInput.value.trim()) nameInput.value = suggestedName;
      autonomousOption.hidden = !cmds.some(supportsAutonomy);
      pickerHasAutonomyDefault = typeof autonomousDefault === "boolean";
      autonomousInput.checked = !autonomousOption.hidden && autonomousDefault === true;
      el.innerHTML = cmds.map(name => fillTemplate("picker-card", { action: "create-agent-session", key: "command", name, label: `Start ${name}`,
        ...name === defaultCmd ? { dot: "brand", title: "default" } : { dot: "green", title: "agent" } })).join("");
      updateAutonomousCommands();
    },
    failed: error => { el.innerHTML = `<div class="empty">${esc(errorMessage(error))}</div>`; },
  });
}

// Session name input validation
(function() {
  const input = document.getElementById("session-name-input") as HTMLInputElement;
  const error = document.getElementById("session-name-error");
  input.addEventListener("input", () => {
    const val = input.value.trim();
    if (val && !/^[a-zA-Z0-9_-]+$/.test(val)) {
      input.classList.add("invalid");
      error.textContent = "letters, numbers, hyphens, underscores only";
      error.classList.add("visible");
    } else {
      input.classList.remove("invalid");
      error.classList.remove("visible");
    }
  });
})();

// ── Agents settings panel ──
//
// Renders the editable agents list on the Settings page. Distinct from
// `showAgentPicker` (which renders the read-only picker shown when creating
// a session). This is where the user toggles enabled/disabled, adds new
// commands, and removes them. All ops hit /api/settings on the local
// machine — agent settings are per-machine, not synced across peers.
let latestSettingsResponse: SettingsResponse | null = null;
let providerReadinessCache: ProviderReadiness[] = [];
let taskWorkerExtensionPolicySettingsBusy = false;
let taskWorkerExtensionPolicySettingsAvailable = false;
let confirmedTaskWorkerExtensionPolicy: TaskWorkerExtensionPolicy = "inherit";

function isTaskWorkerExtensionPolicy(value: unknown): value is TaskWorkerExtensionPolicy {
  return value === "inherit" || value === "isolated";
}

function taskWorkerExtensionPolicyControls(): {
  readonly policy: HTMLSelectElement | null;
  readonly status: HTMLElement | null;
} {
  return {
    policy: document.getElementById("task-worker-extension-policy") as HTMLSelectElement | null,
    status: document.getElementById("task-worker-extension-policy-status"),
  };
}

function renderTaskWorkerExtensionPolicySettings(
  policy: TaskWorkerExtensionPolicy,
  status: string,
  state: "pending" | "error" | "success" | "idle",
): void {
  const controls = taskWorkerExtensionPolicyControls();
  if (controls.policy) {
    controls.policy.value = policy;
    controls.policy.disabled = taskWorkerExtensionPolicySettingsBusy || !taskWorkerExtensionPolicySettingsAvailable;
  }
  if (controls.status) {
    controls.status.textContent = status;
    controls.status.dataset.state = state;
  }
}

async function loadTaskWorkerExtensionPolicySettings(): Promise<void> {
  if (taskWorkerExtensionPolicySettingsBusy) return;
  taskWorkerExtensionPolicySettingsBusy = true;
  taskWorkerExtensionPolicySettingsAvailable = false;
  renderTaskWorkerExtensionPolicySettings(confirmedTaskWorkerExtensionPolicy, "Loading host-wide task-worker extension discovery…", "pending");
  try {
    const response = await api<TaskWorkerExtensionPolicySettingsResponse>("/task-worker-settings");
    if (!isTaskWorkerExtensionPolicy(response.extensionPolicy)) throw new Error("invalid task-worker settings response");
    confirmedTaskWorkerExtensionPolicy = response.extensionPolicy;
    taskWorkerExtensionPolicySettingsAvailable = true;
    renderTaskWorkerExtensionPolicySettings(confirmedTaskWorkerExtensionPolicy, "Applies to new task workers only.", "idle");
  } catch {
    renderTaskWorkerExtensionPolicySettings(confirmedTaskWorkerExtensionPolicy, "Could not load host-wide task-worker extension discovery.", "error");
  } finally {
    taskWorkerExtensionPolicySettingsBusy = false;
    const controls = taskWorkerExtensionPolicyControls();
    if (controls.policy) controls.policy.disabled = !taskWorkerExtensionPolicySettingsAvailable;
  }
}

async function saveTaskWorkerExtensionPolicySettings(): Promise<void> {
  if (taskWorkerExtensionPolicySettingsBusy || !taskWorkerExtensionPolicySettingsAvailable) return;
  const policy = taskWorkerExtensionPolicyControls().policy?.value;
  if (!isTaskWorkerExtensionPolicy(policy)) return;
  const confirmedBeforeSave = confirmedTaskWorkerExtensionPolicy;
  let renderedPolicy = policy;
  let message = "Saving host-wide task-worker extension discovery…";
  let state: "pending" | "error" | "success" = "pending";
  taskWorkerExtensionPolicySettingsBusy = true;
  renderTaskWorkerExtensionPolicySettings(renderedPolicy, message, state);
  try {
    const response = await api<TaskWorkerExtensionPolicySettingsResponse>("/task-worker-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extensionPolicy: policy }),
    });
    if (!isTaskWorkerExtensionPolicy(response.extensionPolicy)) throw new Error("invalid task-worker settings response");
    confirmedTaskWorkerExtensionPolicy = response.extensionPolicy;
    renderedPolicy = confirmedTaskWorkerExtensionPolicy;
    message = "Host-wide task-worker extension discovery saved.";
    state = "success";
  } catch {
    renderedPolicy = confirmedBeforeSave;
    message = "Could not save host-wide task-worker extension discovery.";
    state = "error";
  } finally {
    taskWorkerExtensionPolicySettingsBusy = false;
    renderTaskWorkerExtensionPolicySettings(renderedPolicy, message, state);
  }
}

const autonomyDefault = document.getElementById("autonomous-default") as HTMLInputElement;
const autonomyStatus = document.getElementById("autonomous-default-status");
let autonomyRevision = 0;
let savingAutonomy = false;
autonomyDefault.addEventListener("change", async () => {
  const enabled = autonomyDefault.checked;
  savingAutonomy = autonomyDefault.disabled = true;
  autonomyRevision++;
  autonomyStatus.textContent = "Saving…";
  try {
    const saved = await updateAgentSettings({ autonomousDefault: enabled });
    if (saved.settings?.autonomousDefault !== enabled) throw new Error("Unconfirmed autonomy setting");
    autonomyStatus.textContent = "Saved for new sessions.";
  } catch {
    autonomyDefault.checked = !enabled;
    autonomyStatus.textContent = "Could not save autonomous follow-through.";
  } finally {
    savingAutonomy = autonomyDefault.disabled = false;
  }
});

async function loadAgentsSettings(): Promise<void> {
  const list = document.getElementById("agents-list");
  if (!list) return;
  list.innerHTML = '<div class="empty">Loading...</div>';
  latestSettingsResponse = null;
  providerReadinessCache = [];
  void loadProviderReadiness();
  try {
    const revision = ++autonomyRevision;
    const loadingDefault = !savingAutonomy;
    if (loadingDefault) autonomyDefault.disabled = true;
    const data = await api<SettingsResponse>("/settings");
    if (loadingDefault && revision === autonomyRevision) {
      const enabled = data.settings?.autonomousDefault;
      autonomyDefault.checked = enabled === true;
      autonomyDefault.disabled = typeof enabled !== "boolean";
      autonomyStatus.textContent = autonomyDefault.disabled ? "Unavailable on this server." : "";
    }
    applySettingsResponse(data);
  } catch (e) {
    list.innerHTML = `<div class="empty">Failed to load: ${esc(errorMessage(e))}</div>`;
  }
}

async function loadProviderReadiness(): Promise<void> {
  const list = document.getElementById("provider-readiness-list");
  if (!list) return;
  list.innerHTML = '<div class="empty">Checking providers...</div>';
  try {
    const data = await api<ProviderReadinessResponse>("/providers");
    providerReadinessCache = data.providers || [];
    renderProviderReadiness(providerReadinessCache, latestSettingsResponse);
  } catch (e) {
    list.innerHTML = `<div class="empty">Provider check failed: ${esc(errorMessage(e))}</div>`;
  }
}

function applySettingsResponse(data: SettingsResponse): void {
  latestSettingsResponse = data;
  renderAgentsList(data);
  if (providerReadinessCache.length > 0) {
    renderProviderReadiness(providerReadinessCache, data);
  }
}

function renderAgentsList(data: SettingsResponse): void {
  const list = document.getElementById("agents-list");
  if (!list) return;
  const cmds = data.settings?.cmds || [];
  const defaultCmd = data.effective?.agentCmd;
  if (cmds.length === 0) {
    list.innerHTML = '<div class="empty">No agents — add one below.</div>';
    return;
  }
  list.innerHTML = cmds.map(c => {
    const isDefault = c.cmd === defaultCmd && c.enabled;
    return fillTemplate("agent-row", { command: c.cmd, row: c.enabled ? "" : " disabled", state: c.enabled ? "checked" : "data-off", label: isDefault ? "default" : "" });
  }).join("");
}

function renderProviderReadiness(
  providers: readonly ProviderReadiness[],
  settings: SettingsResponse | null,
): void {
  const list = document.getElementById("provider-readiness-list");
  if (!list) return;
  const configured = new Set((settings?.settings?.cmds || []).map((entry) => entry.cmd));
  const shellAdded = configured.has(AGENT_KIND.SHELL.id);
  const add = (command: string, name: string, added: boolean) =>
    ({ command, name, action: added ? `${name} added` : `Add ${name}`, state: added ? "disabled" : "data-ready", label: added ? "added" : "+ add" });
  list.innerHTML = fillTemplate("provider-shell", add(AGENT_KIND.SHELL.id, "Shell", shellAdded)) + providers.map(provider => {
    const { id, displayName: name } = provider;
    if (provider.status === "missing") return fillTemplate("provider-missing", { id, name, install: provider.installGuidance });
    return fillTemplate("provider-installed", { id, ...add(provider.command, name, configured.has(provider.command)),
      version: provider.version || "version unavailable", path: provider.executablePath, login: provider.loginCommand });
  }).join("");
}

async function updateAgentSettings(body: Record<string, unknown>): Promise<SettingsResponse> {
  return api<SettingsResponse>("/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function toggleAgentEnabled(cmd, enabled) {
  try {
    applySettingsResponse(await updateAgentSettings({ setCmdEnabled: { cmd, enabled } }));
  } catch (e) {
    showAgentAddError("Failed to toggle: " + errorMessage(e));
    loadAgentsSettings();  // refetch to undo optimistic checkbox flip
  }
}

async function removeAgent(cmd) {
  try {
    applySettingsResponse(await updateAgentSettings({ removeCmd: cmd }));
  } catch (e) {
    showAgentAddError("Failed to remove: " + errorMessage(e));
  }
}

async function addDetectedProvider(command: string): Promise<void> {
  showAgentAddError("");
  try {
    applySettingsResponse(await updateAgentSettings({ addCmd: command }));
  } catch (e) {
    showAgentAddError("Could not add provider: " + errorMessage(e));
  }
}

async function addAgent() {
  const input = document.getElementById("agent-add-input") as HTMLInputElement;
  const cmd = (input.value || "").trim();
  if (!cmd) return;
  showAgentAddError("");
  try {
    applySettingsResponse(await updateAgentSettings({ addCmd: cmd }));
    input.value = "";
  } catch (e) {
    // Server returns 400 for invalid characters; surface inline rather than alert.
    showAgentAddError("Could not add: " + errorMessage(e));
  }
}

function showAgentAddError(msg: string): void {
  const el = document.getElementById("agent-add-error");
  if (el) el.textContent = msg;
}

// Wire up provider and custom-command actions when the settings page mounts.
(function bindAgentSettings() {
  const btn = document.getElementById("agent-add-btn");
  const input = document.getElementById("agent-add-input");
  const providers = document.getElementById("provider-readiness-list");
  const refresh = document.getElementById("provider-refresh-btn");
  const taskWorkerExtensionPolicy = document.getElementById("task-worker-extension-policy");
  if (btn) btn.addEventListener("click", () => addAgent());
  if (input) input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addAgent(); }
  });
  if (providers) providers.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const addButton = target.closest<HTMLButtonElement>("[data-provider-command]");
    const command = addButton?.dataset.providerCommand;
    if (command && !addButton.disabled) void addDetectedProvider(command);
  });
  if (refresh) refresh.addEventListener("click", () => { void loadProviderReadiness(); });
  if (taskWorkerExtensionPolicy) taskWorkerExtensionPolicy.addEventListener("change", () => void saveTaskWorkerExtensionPolicySettings());
})();

async function createSessionWithAgent(cmd: string) {
  if (autonomousInput.checked && !supportsAutonomy(cmd)) return;
  // Pin an explicit off even if the host default changes before Start. Older hosts only accept opt-in.
  const autonomous = autonomousInput.checked || (pickerHasAutonomyDefault && supportsAutonomy(cmd) ? false : undefined);
  const nameInput = document.getElementById("session-name-input") as HTMLInputElement;
  const sessionName = (nameInput.value || "").trim();
  if (sessionName && !/^[a-zA-Z0-9_-]+$/.test(sessionName)) return;
  const selection = selectedPickerProject();
  const { machine, project } = selection;
  const createError = document.getElementById("agent-create-error");
  createError.textContent = "";
  createError.classList.remove("visible");
  await pickerLaunch.createSession({ ...selection, autonomous }, cmd, sessionName, {
    created: (session, sessionId) => {
      showTerminalLoading(sessionName || project);
      setState({ currentSession: session, currentMachine: machine });
      // Refresh session list in background so it doesn't block terminal init
      loadSessions(true).then(() => { loadSessionSwitcher(); renderSidebar(); });
      if (isGridActive()) {
        // Grid is active — add new session to grid instead of single-terminal
        addToGrid(session, machine, sessionId);
      } else {
        destroyTerminal();
        initTerminal(undefined, sessionId ? { session, machine, sessionId } : null);
      }
    },
    failed: error => {
      createError.textContent = "Failed to create session: " + errorMessage(error);
      createError.classList.add("visible");
      nameInput.focus({ preventScroll: true });
    },
  });
}

// ── Desktop Terminal (ghostty-web + /ws/pty binary WS) ──

function connectDesktopWs() {
  if (!state.terminalController) return;
  state.terminalController.connect();
}

// ── Single-terminal pool ──
// Recently used single-view terminals stay mounted and subscribed so
// switching back is show/hide (no attach, prefill or hydration). The visible
// entry's element occupies #desktop-terminal-container; parked elements are
// detached from the document. Parked entries keep acking output: the server
// closes a viewer that stops acking ("slow viewer") once its window and
// pending buffer fill, which would turn a busy hidden session into a
// disconnect. They do not reconnect while parked (no geometry while
// detached); showing one reconnects it if its socket closed.

type TerminalTakeControlState = { displaced: boolean; autoTakeControl: boolean };

interface SingleTerminalEntry {
  readonly key: TerminalPoolKey;
  readonly sessionId?: string;
  readonly element: HTMLElement;
  readonly slowLoad: TerminalSlowLoadIndicator;
  readonly liveGate: TerminalLiveGate;
  controller: PtyTerminalController | null;
  // Take-control state per entry — mirrors grid's gs._displaced / gs._autoTakeControl.
  tcState: TerminalTakeControlState;
  loadState: TerminalLoadVisualState;
}

const SINGLE_TERMINAL_SHELL_ID = "desktop-terminal-container";
const singleTerminalShell = createTerminalShellSlot(document, SINGLE_TERMINAL_SHELL_ID);

// Keep the button outside Ghostty's editable input and key/paste handlers.
document.getElementById("terminal-latest").addEventListener("click", () => {
  const controller = state.terminalController;
  controller?.scrollToBottom();
  if (isDesktop()) controller?.focus();
});

function singleTerminalPoolCapacity(): number {
  return resolveTerminalPoolDebugSize({
    debugEnabled: wfTraceEnabled,
    storage: safeLocalStorage(),
    defaultSize: isDesktop() ? TERMINAL_POOL_SIZE : MOBILE_TERMINAL_POOL_SIZE,
  });
}

// A parked viewer holds its session against every other device; bound that
// to recent, active use (see PARKED_TERMINAL_TTL_MS).
const parkedTerminalExpiry = createParkedTerminalExpiry<SingleTerminalEntry>({
  ttlMs: () => resolveParkedTerminalDebugTtlMs({
    debugEnabled: wfTraceEnabled,
    storage: safeLocalStorage(),
    defaultTtlMs: PARKED_TERMINAL_TTL_MS,
  }),
  hiddenEvictMs: HIDDEN_PARKED_EVICT_MS,
  evictParked: (entry) => {
    if (!isVisibleSingleTerminal(entry)) singleTerminalPool.evictEntry(entry);
  },
  evictAllParked: () => evictParkedSingleTerminals(),
});

const singleTerminalPool = createTerminalPool<SingleTerminalEntry>({
  capacity: singleTerminalPoolCapacity,
  attach: (entry) => {
    parkedTerminalExpiry.shown(entry);
    singleTerminalShell.show(entry.element);
    entry.controller?.resumeLayout();
  },
  detach: (entry) => {
    entry.controller?.suspendLayout();
    singleTerminalShell.park(entry.element);
    parkedTerminalExpiry.parked(entry);
  },
  // A visible entry's element stays in place; destroyTerminal resets it.
  dispose: (entry) => {
    parkedTerminalExpiry.disposed(entry);
    entry.controller?.dispose();
  },
});

function singleTerminalKey(session: string, machine: string): TerminalPoolKey {
  return { session, machine: machine || "" };
}

function isVisibleSingleTerminal(entry: SingleTerminalEntry): boolean {
  return singleTerminalPool.isVisible(entry);
}

function visibleTakeControlState(): TerminalTakeControlState {
  return singleTerminalPool.visible?.tcState ?? { displaced: false, autoTakeControl: false };
}

function setVisibleTakeControlState(next: TerminalTakeControlState): void {
  const entry = singleTerminalPool.visible;
  if (entry) entry.tcState = next;
}

function setSingleTerminalLoadState(entry: SingleTerminalEntry, loadState: TerminalLoadVisualState): void {
  entry.loadState = loadState;
  setTerminalLoadVisualState(entry.element, loadState);
}

/** Evict a parked entry after its terminal outcome; deferred so the socket
 * callback that reported it is not disposed underneath itself. */
function handleParkedTerminalEvent(entry: SingleTerminalEntry, event: ParkedTerminalEvent): void {
  if (!shouldEvictParkedTerminal(event)) return;
  queueMicrotask(() => {
    if (!isVisibleSingleTerminal(entry)) singleTerminalPool.evictEntry(entry);
  });
}

/** Grid cells and delegation views attach their own viewers; a parked viewer
 * of the same session would be displaced, and the WASM memory adds up. */
function evictParkedSingleTerminals(): void {
  singleTerminalPool.evictHidden();
}

function evictParkedSingleTerminal(session: string, machine: string): void {
  const entry = singleTerminalPool.get(singleTerminalKey(session, machine));
  if (entry && !isVisibleSingleTerminal(entry)) singleTerminalPool.evictEntry(entry);
}

let _desktopTakeControlTimer: number | null = null;

function clearDesktopTakeControlTimer(): void {
  if (_desktopTakeControlTimer === null) return;
  clearTimeout(_desktopTakeControlTimer);
  _desktopTakeControlTimer = null;
}

function startDesktopTakeControlFallback(): void {
  clearDesktopTakeControlTimer();
  _desktopTakeControlTimer = scheduleTakeControlFallback({
    getTransport: () => state.terminalController,
    isPending: () => !!document.getElementById("desktop-conflict-overlay"),
    prepareRetry: () => {
      _desktopTakeControlTimer = null;
      setVisibleTakeControlState(prepareAutoTakeControl(visibleTakeControlState()));
    },
  });
}

function showDesktopConflictOverlay(inspectionTarget: SessionInspectorTarget | null): void {
  const container = document.getElementById("desktop-terminal-container");
  if (!container) return;
  revealTerminalConflict(container, state.terminalController?.hydration);
  removeDesktopConflictOverlay();
  const overlay = createConflictOverlay("Session active on another device", "Take Control", () => {
    if (!state.terminalController) return;
    var clickAction = handleTakeControlClick(state.terminalController.isConnected);
    if (clickAction === "send-take-control") {
      state.terminalController.sendTakeControl();
      startDesktopTakeControlFallback();
    } else {
      setVisibleTakeControlState(prepareAutoTakeControl(visibleTakeControlState()));
      state.terminalController.reconnect({ takeControl: true });
    }
    // Don't remove overlay here — wait for control_granted to confirm
  }, inspectionTarget ? {
    label: `Inspect ${inspectionTarget.session}`,
    onClick: (event) => {
      const invoker = event.currentTarget;
      if (!(invoker instanceof HTMLElement)) return;
      inspectSession(
        inspectionTarget.session,
        inspectionTarget.sessionId,
        inspectionTarget.machine,
        invoker,
      );
    },
  } : undefined);
  overlay.id = "desktop-conflict-overlay";
  container.appendChild(overlay);
}

function removeDesktopConflictOverlay() {
  clearDesktopTakeControlTimer();
  const el = document.getElementById("desktop-conflict-overlay");
  if (el) el.remove();
}

function setMobileKeyboardInset(insetPx: number): void {
  // Shrink the view rather than translating its canvas above the clipped
  // workspace. This also keeps the first row and accessory in the viewport.
  const view = document.getElementById("terminal-view");
  if (view) view.style.bottom = insetPx > 0 ? `${insetPx}px` : "";
}

function terminalMayTakeFocus(container: HTMLElement): boolean {
  const active = document.activeElement;
  return active === document.body || active === container || container.contains(active);
}

type TerminalSlowLoadIndicator = ReturnType<typeof createTerminalSlowPathIndicator>;

interface TerminalControllerBootstrapOptions {
  readonly entry: SingleTerminalEntry;
  readonly inspectionTarget: SessionInspectorTarget | null;
  readonly isMobile: boolean;
  readonly prefillMode: TerminalPrefillMode;
}

function hideTerminalBootstrapChrome(): void {
  document.getElementById("terminal-view")?.classList.remove("terminal-swipe-peek");
  document.getElementById("kb-accessory").classList.remove("visible");
  state.kbAccessoryOpen = false;
  document.getElementById("input-bar").style.display = "none";
  document.getElementById("cmd-palette").classList.remove("visible");
  document.getElementById("msg-preview").style.display = "none";
}

function prepareTerminalBootstrapView(container: HTMLElement): TerminalSlowLoadIndicator {
  container.style.display = "block";
  container.innerHTML = "";
  container.classList.add("hydrating");
  container.classList.remove("hydrated");
  setTerminalLoadVisualState(container, "prefill-loading");
  const slowLoad = createTerminalSlowPathIndicator(container);
  slowLoad.start("waiting for terminal snapshot");
  hideTerminalBootstrapChrome();
  return slowLoad;
}

function handleTerminalOpened(entry: SingleTerminalEntry, wasReconnect: boolean): void {
  const visible = isVisibleSingleTerminal(entry);
  if (visible && wasReconnect) wpMetrics.reconnectCount++;
  // Successful WS open clears stale conflict overlay. If the server
  // sees a conflict, onViewerConflict fires after onOpen and re-shows it.
  entry.tcState = handleControlGranted(entry.tcState);
  if (visible) removeDesktopConflictOverlay();
  setSingleTerminalLoadState(entry, "prefill-loading");
  entry.slowLoad.start("waiting for terminal prefill");
  if (visible) setConnState("live");
}

function handleTerminalPtyReady(entry: SingleTerminalEntry): void {
  // Force a full canvas repaint after prefill completes. FitAddon.fit() and
  // Terminal.resize() both no-op when dimensions haven't changed, so sendFitResize
  // does nothing if the terminal is the same size as before the session switch.
  // renderer.render(forceAll=true) bypasses both guards and repaints every cell.
  entry.controller?.forceRepaint();
}

function handleTerminalOutput(): void {
  if (state.enterRetryTimer) {
    clearTimeout(state.enterRetryTimer);
    state.enterRetryTimer = null;
  }
  wpMetrics.wsMessagesReceived++;
}

function handleTerminalSubSessionOpened(parentSession: string, session: string): void {
  if (!isDesktop()) return;
  if (state.currentView !== "terminal") return;
  if (state.currentSession !== parentSession) return;
  if (state.gridSessions.length > 0) return;
  if (session === parentSession) return;
  addToGrid(session, state.currentMachine || "");
}

function handleTerminalViewerConflict(
  entry: SingleTerminalEntry,
  inspectionTarget: SessionInspectorTarget | null,
): void {
  if (!isVisibleSingleTerminal(entry)) {
    handleParkedTerminalEvent(entry, "viewer-conflict");
    return;
  }
  const result = handleViewerConflict(entry.tcState);
  entry.tcState = result.newState;
  entry.slowLoad.stop();
  setSingleTerminalLoadState(entry, entry.tcState.displaced ? "displaced" : "viewer-conflict");
  if (result.action === "auto-take-control") {
    entry.controller?.sendTakeControl();
  } else {
    showDesktopConflictOverlay(inspectionTarget);
  }
}

function handleTerminalControlGranted(entry: SingleTerminalEntry, isMobile: boolean): void {
  const visible = isVisibleSingleTerminal(entry);
  entry.tcState = handleControlGranted(entry.tcState);
  if (visible) removeDesktopConflictOverlay();
  setSingleTerminalLoadState(entry, "hydrating");
  entry.slowLoad.start("restoring terminal control");
  if (!visible) return;
  if (isMobile) setMobileGhosttyKeyboardOpen(state.kbAccessoryOpen);
  else if (terminalMayTakeFocus(entry.element)) entry.controller?.focus();
}

function handleTerminalDisconnected(
  entry: SingleTerminalEntry,
  inspectionTarget: SessionInspectorTarget | null,
  code: number,
  reason: string,
): void {
  const action = classifyDisconnect(code, reason || "");
  if (action === "session-ended" || action === "pty-exited") invalidateMachineSessions(entry.key.machine || "");
  if (!isVisibleSingleTerminal(entry)) {
    // Parked entries reconnect when shown, never in the background.
    handleParkedTerminalEvent(entry, action);
    return;
  }
  removeDesktopConflictOverlay();
  if (action === "displaced") {
    entry.tcState = handleDisplaced(entry.tcState);
    entry.slowLoad.stop();
    setSingleTerminalLoadState(entry, "displaced");
    showDesktopConflictOverlay(inspectionTarget);
    return;
  }
  if (action === "session-ended") {
    entry.slowLoad.stop();
    setSingleTerminalLoadState(entry, "failed");
    setConnState("session-ended");
    const statusEl = document.getElementById("conn-status");
    if (statusEl) statusEl.textContent = "session unavailable — use ← to go back";
    return;
  }
  if (action === "pty-exited") {
    entry.slowLoad.stop();
    setSingleTerminalLoadState(entry, "failed");
    setConnState("session-ended");
    return;
  }
  entry.controller?.scheduleReconnect();
}

function handleTerminalReconnecting(entry: SingleTerminalEntry): void {
  setSingleTerminalLoadState(entry, "reconnecting");
  entry.slowLoad.start("reconnecting terminal");
  if (isVisibleSingleTerminal(entry)) setConnState("reconnecting");
}

function handleTerminalReconnectStatus(entry: SingleTerminalEntry, status: ReconnectStatus): void {
  if (!isVisibleSingleTerminal(entry)) return;
  connStatusBanner.show(entry, status, terminalMachineLabel(entry.key.machine));
}

function handleTerminalReconnectExhausted(entry: SingleTerminalEntry): void {
  if (!isVisibleSingleTerminal(entry)) {
    handleParkedTerminalEvent(entry, "reconnect-exhausted");
    return;
  }
  entry.slowLoad.stop();
  setSingleTerminalLoadState(entry, "failed");
  setConnState("offline");
}

function handleTerminalRouteUnavailable(entry: SingleTerminalEntry): void {
  if (!isVisibleSingleTerminal(entry)) {
    handleParkedTerminalEvent(entry, "route-unavailable");
    return;
  }
  entry.slowLoad.stop();
  setSingleTerminalLoadState(entry, "failed");
  setConnState("machine-unavailable");
}

function handleTerminalHydrationStart(entry: SingleTerminalEntry): void {
  // A controller survives reconnects, but each hydration cycle needs its
  // own final live transition after the mobile post-mount gate is ready.
  entry.liveGate.onHydrationStart();
  setSingleTerminalLoadState(entry, "hydrating");
  entry.slowLoad.start("hydrating terminal");
}

function createTerminalBootstrapController(
  options: TerminalControllerBootstrapOptions,
): PtyTerminalController {
  const { entry, inspectionTarget, isMobile, prefillMode } = options;
  const { session, machine } = entry.key;
  const container = entry.element;
  let acknowledgementAttempted = false;
  return createPtyTerminalController({
    session,
    sessionId: entry.sessionId,
    machine,
    scrollback: DESKTOP_TERMINAL_SCROLLBACK,
    prefillMode,
    hydrationMinPendingMs: INITIAL_HYDRATION_MIN_PENDING_MS,
    hydrationSettleMs: INITIAL_HYDRATION_SETTLE_MS,
    hydrationSilenceMs: INITIAL_HYDRATION_SILENCE_MS,
    disableStdin: isMobile,
    getHydrationElement: () => container,
    shouldFocus: () => !isMobile && isVisibleSingleTerminal(entry) && terminalMayTakeFocus(container),
    shouldReconnect: () => isVisibleSingleTerminal(entry) && !!entry.controller?.term,
    onOpen: (wasReconnect) => {
      handleTerminalOpened(entry, wasReconnect);
      if (acknowledgementAttempted) return;
      acknowledgementAttempted = true;
      if (isVisibleSingleTerminal(entry) && state.termTarget?.sessionId) {
        void acknowledgeRuntimeState(state.termTarget.sessionId, machine);
      }
    },
    onPtyReady: () => handleTerminalPtyReady(entry),
    onScrollLockChange: locked => container.toggleAttribute("data-scrollback", locked),
    onOutput: () => { if (isVisibleSingleTerminal(entry)) handleTerminalOutput(); },
    onSubSessionOpened: (parentSession, childSession) => {
      if (isVisibleSingleTerminal(entry)) handleTerminalSubSessionOpened(parentSession, childSession);
    },
    onViewerConflict: () => handleTerminalViewerConflict(entry, inspectionTarget),
    onControlGranted: () => handleTerminalControlGranted(entry, isMobile),
    onDisconnected: (code, reason) => handleTerminalDisconnected(entry, inspectionTarget, code, reason),
    onReconnecting: () => handleTerminalReconnecting(entry),
    onReconnectStatus: (status) => handleTerminalReconnectStatus(entry, status),
    onReconnectExhausted: () => handleTerminalReconnectExhausted(entry),
    onRouteUnavailable: () => handleTerminalRouteUnavailable(entry),
    onHydrationStart: () => handleTerminalHydrationStart(entry),
    onHydrated: entry.liveGate.onHydrated,
  });
}

function showTerminalMountFailure(
  container: HTMLElement,
  slowLoad: TerminalSlowLoadIndicator,
): void {
  slowLoad.stop();
  setTerminalLoadVisualState(container, "failed");
  container.innerHTML = fillTemplate("terminal-unavailable", {});
}

function setupMobileTerminalInput(
  container: HTMLElement,
  controller: PtyTerminalController,
): void {
  if (!controller.term) return;
  // Ghostty owns input semantics; Wolfpack only gates whether its native
  // textarea is allowed to open the virtual keyboard.
  container.setAttribute("inputmode", "none");
  setMobileGhosttyKeyboardOpen(false);
  state._touchCleanup = setupTouchScrollHandler(
    container, controller.term,
    (data) => state.terminalController && state.terminalController.send(data),
    () => !!(state.terminalController && state.terminalController.isConnected),
    () => {
      setMobileGhosttyKeyboardOpen(false);
    },
  );
}

function setupMobileTerminalViewport(): void {
  if (!window.visualViewport) return;
  const vvHandler = (): void => {
    if (!window.visualViewport) return;
    const kbHeight = keyboardOcclusionHeight(window.innerHeight, {
      height: window.visualViewport.height,
      // Browsers always provide offsetTop; use zero for incomplete viewport
      // implementations so keyboard resize handling still fails safely.
      offsetTop: window.visualViewport.offsetTop ?? 0,
    });
    const kbOpen = kbHeight > 150;
    // Keep the view within the visual viewport; offsetTop is already
    // subtracted by keyboardOcclusionHeight. Normal layout drives terminal
    // geometry, without moving its first rendered row above the clip.
    setMobileKeyboardInset(kbOpen ? kbHeight : 0);
    // Viewport is authoritative for collapse only. Opening remains an
    // explicit keyboard-button action so layout changes cannot enable stdin.
    if (!kbOpen && state.kbAccessoryOpen) setMobileGhosttyKeyboardOpen(false);
  };
  window.visualViewport.addEventListener("resize", vvHandler);
  window.visualViewport.addEventListener("scroll", vvHandler);
  state.visualViewportHandler = vvHandler;
  // Fire once to catch keyboard already open from previous session
  vvHandler();
}

/** Pool hit: show the parked terminal as it was left — no attach, prefill or
 * hydration. Re-attaching its element fires the ResizeObserver; the existing
 * layout sync sends a resize only if the fitted geometry changed. */
function showPooledTerminal(key: TerminalPoolKey): boolean {
  const entry = showAfterReleasingStaleVisible(singleTerminalPool, key);
  const controller = entry?.controller;
  if (!entry || !controller) return false;
  const trace = __wfTraceGet(key.session, key.machine);
  __wfTraceEvent(trace, "pool.show", { connected: controller.isConnected });
  if (controller.isConnected && state.termTarget?.sessionId) void acknowledgeRuntimeState(state.termTarget.sessionId, key.machine);
  const container = entry.element;
  state.terminalController = controller;
  container.style.display = "block";
  // Restore the entry's own state over the switch-away loading style.
  const hydrating = !!controller.hydration?.pending;
  container.classList.toggle("hydrating", hydrating);
  container.classList.toggle("hydrated", !hydrating);
  // A sidebar transition's reveal clears `transitioning` from whichever
  // element is current, so one parked mid-transition keeps it.
  container.classList.toggle("transitioning", state.sidebarLayoutTransitioning);
  setTerminalLoadVisualState(container, entry.loadState);
  hideTerminalBootstrapChrome();
  setConnState(controller.isConnected ? "live" : "reconnecting");
  controller.forceRepaint();
  if (!controller.isConnected) controller.connect();
  if (!isDesktop()) {
    setupMobileTerminalInput(container, controller);
    setupMobileTerminalViewport();
  } else if (terminalMayTakeFocus(container)) {
    controller.focus();
  }
  requestAnimationFrame(() => __wfTraceEvent(trace, "pool.reveal"));
  return true;
}

async function initTerminal(
  prefillModeOverride?: TerminalPrefillMode,
  inspectionTargetOverride?: SessionInspectorTarget | null,
): Promise<void> {
  if (state.terminalController) return;
  if (inspectionTargetOverride !== undefined) state.termTarget = inspectionTargetOverride;
  const key = singleTerminalKey(state.currentSession, state.currentMachine);
  const pooled = singleTerminalPool.get(key);
  if (pooled && state.termTarget && pooled.sessionId !== state.termTarget.sessionId) singleTerminalPool.evictEntry(pooled);
  // Also releases a stale visible entry (grid paths clear
  // state.terminalController without the pool) before the hit lookup.
  if (showPooledTerminal(key)) return;
  const isMobile = !isDesktop();
  const container = document.getElementById(SINGLE_TERMINAL_SHELL_ID);
  const slowLoad = prepareTerminalBootstrapView(container);
  const terminalPrefillMode = prefillModeOverride ?? TERMINAL_PREFILL_MODE.FULL;
  const inspectionTarget = state.termTarget;

  const { entry } = singleTerminalPool.open(key, () => {
    const created: SingleTerminalEntry = {
      key,
      sessionId: inspectionTarget?.sessionId,
      element: container,
      slowLoad,
      liveGate: createTerminalLiveGate({
        waitForPostMount: isMobile,
        onLive: () => {
          slowLoad.stop();
          setSingleTerminalLoadState(created, "live");
          scheduleGhosttyPrewarm();
        },
      }),
      controller: null,
      tcState: { displaced: false, autoTakeControl: false },
      loadState: "prefill-loading",
    };
    created.controller = createTerminalBootstrapController({
      entry: created,
      inspectionTarget,
      isMobile,
      prefillMode: terminalPrefillMode,
    });
    return created;
  });
  const controller = entry.controller;
  state.terminalController = controller;

  try {
    await mountAndConnectTerminal(controller, container);
  } catch (error: unknown) {
    singleTerminalPool.evictEntry(entry);
    throw error;
  }
  if (state.terminalController !== controller) return; // disposed/replaced while mounting
  if (!controller.term) {
    singleTerminalPool.evictEntry(entry);
    showTerminalMountFailure(container, slowLoad);
    return;
  }

  if (isMobile) {
    setupMobileTerminalInput(container, state.terminalController);
    setupMobileTerminalViewport();
  }
  // Hydration can complete while mount awaits Ghostty. Do not expose a live
  // terminal on mobile until its post-mount handlers are ready.
  entry.liveGate.onPostMountReady();
}

function waitForAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitForTerminalSwitchPaint(): Promise<void> {
  if (!isDesktop()) return;
  // First rAF observes the queued loading styles; second resumes after that
  // frame had a paint opportunity, before teardown/mount blocks the main thread.
  await waitForAnimationFrame();
  await waitForAnimationFrame();
}

function hideTerminalCanvasForTeardown(): void {
  const container = document.getElementById("desktop-terminal-container");
  if (!container || container.style.display === "none") return;
  if (!container.classList.contains("hydrating")) container.classList.add("hydrating");
  container.classList.remove("hydrated");
  setTerminalLoadVisualState(container, "prefill-loading");
  void container.offsetHeight;
}

function canParkSingleTerminal(entry: SingleTerminalEntry): boolean {
  return canParkTerminal({
    hasTerminal: !!entry.controller?.term,
    displaced: entry.tcState.displaced,
    loadState: entry.loadState,
  });
}

function releaseVisibleSingleTerminal(park: boolean): void {
  const visible = singleTerminalPool.visible;
  if (visible && park && canParkSingleTerminal(visible)) singleTerminalPool.park();
  else if (visible) singleTerminalPool.evictEntry(visible);
  else if (state.terminalController) state.terminalController.dispose();
  state.terminalController = null;
}

function destroyTerminal(preserveTarget = false) {
  releaseSingleTerminalView(preserveTarget, false);
}

/** Session switch: keep the current terminal mounted in the pool when it is
 * healthy; otherwise tear it down exactly like destroyTerminal. */
function parkTerminalForSwitch(): void {
  releaseSingleTerminalView(false, true);
}

function releaseSingleTerminalView(preserveTarget: boolean, park: boolean): void {
  if (!preserveTarget) state.termTarget = null;
  hideTerminalCanvasForTeardown();
  if (state._touchCleanup) { state._touchCleanup(); state._touchCleanup = null; }
  if (!isDesktop()) setMobileGhosttyKeyboardOpen(false);
  releaseVisibleSingleTerminal(park);
  connStatusBanner.stop();
  // Clean up visualViewport handler
  if (state.visualViewportHandler && window.visualViewport) {
    window.visualViewport.removeEventListener("resize", state.visualViewportHandler);
    window.visualViewport.removeEventListener("scroll", state.visualViewportHandler);
    state.visualViewportHandler = null;
  }
  // Reset terminal positioning
  const termView = document.getElementById("terminal-view");
  if (termView) { termView.style.bottom = ""; termView.style.transform = ""; }
  setMobileKeyboardInset(0);
  if (state.kbResizeTimer) { clearTimeout(state.kbResizeTimer); state.kbResizeTimer = null; }
  // A parked element left the document; this resets the shell now in its place.
  const container = document.getElementById("desktop-terminal-container");
  container.removeAttribute("inputmode");
  container.style.display = "none";
  container.classList.remove("hydrating", "hydrated");
  container.innerHTML = "";
  document.getElementById("input-bar").style.display = "";
  renderCmdPalette();
}

// ── Terminal ──

// Cause + countdown for the visible terminal's reconnect; stops when it is released.
const connStatusBanner = createReconnectBanner<SingleTerminalEntry>({
  getElement: () => document.getElementById("conn-status"),
  isCurrentOwner: (entry) => isVisibleSingleTerminal(entry),
  createIcon: () => {
    const icon = document.createElement("img");
    icon.src = "/wolfpack-icon.svg";
    icon.className = "conn-icon";
    return icon;
  },
  createCountdown: () => document.createElement("span"),
});

function setConnState(connState: string): void {
  const statusEl = document.getElementById("conn-status");
  if (!statusEl) return;
  statusEl.dataset.connState = connState;
  if (connState !== "reconnecting") connStatusBanner.stop();
  const active = !!state.terminalController?.term;
  if (state.currentView !== "terminal" || !active || connState === "live") {
    statusEl.style.display = "none";
    statusEl.style.background = "#cc3333";
    return;
  }
  if (connState === "reconnecting") {
    statusEl.style.display = "block";
    statusEl.style.background = "#8a5a00";
    // Keep a live cause label (the socket refreshes it per attempt); else generic.
    if (!statusEl.dataset.reconnectLead) statusEl.innerHTML = '<img src="/wolfpack-icon.svg" class="conn-icon">reconnecting\u2026';
    return;
  }
  if (connState === "offline") {
    statusEl.style.display = "block";
    statusEl.style.background = "#cc3333";
    statusEl.innerHTML = fillTemplate("connection-lost", {});
    const retryBtn = document.getElementById("conn-retry-btn");
    if (retryBtn) retryBtn.onclick = retryConnection;
    return;
  }
  if (connState === "machine-unavailable") {
    statusEl.style.display = "block";
    statusEl.style.background = "#cc3333";
    statusEl.textContent = "machine unavailable — refresh Tailnet discovery before reconnecting";
    return;
  }
  statusEl.style.display = "block";
  statusEl.style.background = "#cc3333";
  statusEl.textContent = "session ended \u2014 use \u2190 to go back";
}



function retryConnection() {
  if (!state.terminalController?.term) return;
  setConnState("reconnecting");
  connectDesktopWs();
}

function sendMsg() {
  const input = document.getElementById("msg-input") as HTMLTextAreaElement;
  const text = input.value.trim();
  if (!text || !state.currentSession) return;
  const saved = input.value;
  input.value = "";
  clearDraft();
  autoResizeInput();
  document.getElementById("msg-preview").style.display = "none";

  // Flash send button
  const btn = document.getElementById("send-btn");
  btn.classList.remove("send-flash");
  void btn.offsetWidth; // force reflow
  btn.classList.add("send-flash");

  wpMetrics.sendCount++;
  const attempt = sendMessageDraftAttempt(saved, wireText =>
    _sendTerminalInput(_textEncoder.encode(wireText))
  );
  if (attempt.sent) {
    // No Enter-retry timer here. The previous 800ms retry submitted a
    // duplicate Enter on any command that took >800ms to produce output
    // (slow grep, network request, interactive prompt waiting for input),
    // potentially triggering an unintended second command or corrupting
    // TUI confirm prompts. The send-success branch trusts
    // _sendTerminalInput's return: if the WS layer reports success, the
    // bytes are queued; broker drops surface as reconnects, not silent
    // input loss. enterRetryTimer is still cleared on output dispatch in
    // case any older path schedules one.
  } else {
    wpMetrics.sendFailCount++;
    input.value = attempt.savedDraft;
    saveDraft();
    autoResizeInput();
    updatePreview();
  }
}

function updatePreview() {
  const input = document.getElementById("msg-input") as HTMLTextAreaElement;
  const preview = document.getElementById("msg-preview");
  if (input.scrollWidth > input.clientWidth) {
    preview.textContent = input.value;
    preview.style.display = "block";
  } else {
    preview.style.display = "none";
  }
}

function sendTerminalText(text: string): void {
  if (!state.currentSession) return;
  wpMetrics.sendCount++;
  if (_sendTerminalInput(_textEncoder.encode(text))) return;
  wpMetrics.sendFailCount++;
}

function sendKey(key: string): void {
  const esc = KEY_TO_ESCAPE[key];
  if (!esc) return;
  sendTerminalText(esc);
}

function sendAccessoryKey(key: string): void {
  if (key === "Enter") {
    sendTerminalText("\n");
    return;
  }
  sendKey(key);
}

const stoppingSessions = new Set<string>();
function stoppingSessionKey(machine: string, sessionId: string): string { return `${machine}|${sessionId}`; }
function reconcileStoppingSessions(machine: string, sessions): void {
  const live = new Set(sessions.map(session => stoppingSessionKey(machine, sessionIdentityId(session))));
  for (const key of stoppingSessions) if (key.startsWith(`${machine}|`) && !live.has(key)) stoppingSessions.delete(key);
}
function sessionChooserUi(session, machine: string) {
  const ui = sessionRuntimeUi(session);
  return stoppingSessions.has(stoppingSessionKey(machine, sessionIdentityId(session)))
    ? { ...ui, dot: "gray", label: "Stopping…", title: "Stop requested; waiting for authoritative exit", badge: "stopping" }
    : ui;
}

async function killSession(name, e, machineUrl) {
  e.stopPropagation();
  const machine = machineUrl || "";
  const selected = state.lastSessionGroups.find(group => group.machine.url === machine)?.sessions.find(session => session.name === name);
  const pinnedId = selected ? sessionIdentityId(selected) : null;
  const delegationReturnTarget = name === state.focusedDelegationSession && state.activeDelegationRoot
    ? { session: state.activeDelegationRoot, machine: state.delegationMachine || "" }
    : null;
  const session = state.lastSessionGroups.find(group => (group.machine.url || "") === (machineUrl || ""))?.sessions.find(session => session.name === name);
  const action = session && sessionTier(session) === "fail" ? "Close" : "Stop";
  const confirmed = await showAppDialog({
    title: `${action} session`,
    message: `${action} session "${name}"?`,
    confirmLabel: `${action} session`,
    destructive: true,
  });
  if (!confirmed) return;
  let result: CascadeReport & { readonly sessionId?: string };
  try {
    result = await api("/kill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: pinnedId || name }),
    }, machine);
    const stoppedId = pinnedId || result.sessionId;
    if (stoppedId) {
      if (stoppingSessions.size >= 256) stoppingSessions.delete(stoppingSessions.values().next().value);
      stoppingSessions.add(stoppingSessionKey(machine, stoppedId));
      publishSessionProjection();
    }
  } catch (e) {
    await showAppDialog({
      title: `Could not ${action.toLowerCase()} session`,
      message: errorMessage(e),
      confirmLabel: "Close",
      cancelLabel: null,
    });
    return;
  }
  const warning = cleanupWarning(result);
  if (warning) {
    void showAppDialog({
      title: "Child cleanup warning",
      message: warning,
      confirmLabel: "Close",
      cancelLabel: null,
    }).catch(error => console.warn("[sessions]", warning, error));
  }
  evictParkedSingleTerminal(name, machineUrl || "");
  const gridIndex = isGridActive()
    ? state.gridSessions.findIndex(session => session.session === name && (session.machine || "") === (machineUrl || ""))
    : -1;
  if (gridIndex !== -1) removeFromGrid(gridIndex);
  if (delegationReturnTarget) {
    destroyTerminal();
    teardownDelegationWorkspace();
    setState({ currentSession: null, currentMachine: "" });
    await loadSessions(true);
    await openSession(delegationReturnTarget.session, delegationReturnTarget.machine || undefined);
    return;
  }
  const wasCurrentSession = name === state.currentSession && (machineUrl || "") === state.currentMachine;
  if (wasCurrentSession && state.currentView === "terminal") {
    destroyTerminal();
    setState({ currentSession: null, currentMachine: "" });
    showView("sessions");
  }
  void loadSessions(true);
}

// ── Session drawer ──

function renderDrawerList() {
  const groups = state.lastSessionGroups;
  const list = document.getElementById("drawer-list");

  // Unavailable summaries cannot establish authoritative session disappearance
  // or prune a machine's manual UUID order while waiting for recovery.
  const all = machineGroupsInPresentationOrder(groups).filter(group => group.online);
  let html = all.map(group => `<section><h2 class="drawer-machine-name">${esc(group.machine.name)}</h2>${sessionLabelGroupsHtml(group.sessions, sessionOrderRows(group.sessions, group.machine.url || ""), group.machine.url || "", "drawer")}</section>`).join("");
  html += groups.filter(group => !group.online && !group.pending).map(group => `<div class="machine-group offline" data-machine="${escAttr(group.machine.url)}"><div class="group-status" role="status">${esc(group.machine.name)}: ${esc(machineFailureLabel(group.failure || "unknown"))}. ${esc(machineHealthDetail(group))}</div>${machineRetryButtonHtml(group)}</div>`).join("");
  if (all.every(group => !group.sessions.length) && groups.every(group => group.online)) {
    html += `<div class="sidebar-empty">No active sessions</div>`;
  }

  const restoreOrganizationFocus = list.contains(document.activeElement) ? captureSessionActionFocus(document.activeElement) : undefined;
  const focused = list.contains(document.activeElement) && document.activeElement instanceof HTMLElement
    ? Object.entries(document.activeElement.dataset) : null;
  const chipLabel = document.getElementById("chip-label");
  if (chipLabel) {
    const target = state.termTarget;
    const current = target && groups.find(group => (group.machine.url || "") === target.machine)
      ?.sessions.find(session => sessionIdentityId(session) === target.sessionId);
    chipLabel.textContent = (state.currentSession || "") + (current?.identity?.restricted ? " · Restricted" : "");
  }
  if (list.innerHTML === html) return;
  list.innerHTML = html;
  if (restoreOrganizationFocus) restoreOrganizationFocus();
  else if (focused) {
    const target = [...list.querySelectorAll<HTMLElement>("button")].find(item =>
      focused.length > 0 && focused.every(([key, value]) => item.dataset[key] === value));
    (target || list.querySelector<HTMLElement>("button"))?.focus({ preventScroll: true });
  }
  list.querySelectorAll(".drawer-item").forEach(el => {
    const item = el as HTMLElement;
    item.onclick = () => {
      switchSession(item.dataset.val); closeDrawer();
    };
  });
}

function drawerItemHtml(row: DelegationSessionRow<DelegationSessionLike>, machineUrl: string) {
  const session = row.session;
  const val = machineUrl ? machineUrl + "|" + session.name : session.name;
  const isCurrent = session.name === state.currentSession && machineUrl === state.currentMachine;
  const hierarchyClass = row.role === "child"
    ? " drawer-child-item"
    : row.role === "orphan"
      ? " drawer-orphan-item"
      : row.childSummary ? " drawer-parent-item" : "";
  return `<div class="drawer-item-row" role="listitem">
    <button type="button" class="drawer-item${hierarchyClass}${isCurrent ? " current" : ""}" data-val="${escAttr(val)}"${isCurrent ? ' aria-current="page"' : ""}>
      <span class="dot ${isCurrent ? "active" : "inactive"}" title="${isCurrent ? "current session" : "other session"}"></span>
      ${harnessIconHtml(session.identity?.agentKind)}${restrictedLabel(session)}<span class="drawer-item-name">${esc(session.name)}${stoppingSessions.has(stoppingSessionKey(machineUrl, sessionIdentityId(session))) ? " · Stopping…" : ""}</span>
    </button>
    ${sidebarDelegationToggleHtml(row)}
    ${organizationHtml(session, machineUrl)}
  </div>`;
}

function loadSessionSwitcher() {
  renderDrawerList();
}

var lastToggleT = 0;
function toggleDrawer() {
  if (isDesktop()) return; // sidebar handles session switching on desktop
  var now = Date.now();
  if (now - lastToggleT < 300) return;
  lastToggleT = now;
  if (state.drawerOpen) closeDrawer();
  else openDrawer();
}

function openDrawer() {
  if (isDesktop()) return; // sidebar handles session switching on desktop
  if (state.drawerOpen) return;
  state.drawerOpen = true;
  renderDrawerList();
  syncSessionRefreshTimer(true);
  const drawer = document.getElementById("session-drawer");
  const backdrop = document.getElementById("drawer-backdrop");
  const chip = document.getElementById("session-chip");
  // remove transition for instant position, then add for animation
  drawer.classList.remove("animating");
  drawer.removeAttribute("inert");
  drawer.setAttribute("aria-hidden", "false");
  drawer.style.transform = "translate3d(0, -100%, 0)";
  backdrop.classList.add("visible");
  backdrop.style.opacity = "0";
  drawer.offsetHeight; // force reflow
  drawer.classList.add("animating");
  drawer.classList.add("open");
  drawer.style.transform = "";
  backdrop.style.transition = "opacity 0.25s ease";
  backdrop.style.opacity = "1";
  chip.classList.add("open");
  chip.setAttribute("aria-expanded", "true");
  requestAnimationFrame(() => drawer.querySelector<HTMLElement>("button")?.focus({ preventScroll: true }));
  haptic(5);
}

function closeDrawer(instant?: boolean): void {
  if (!state.drawerOpen) return;
  state.drawerOpen = false;
  syncSessionRefreshTimer();
  const drawer = document.getElementById("session-drawer");
  const backdrop = document.getElementById("drawer-backdrop");
  const chip = document.getElementById("session-chip");
  chip.classList.remove("open");
  chip.setAttribute("aria-expanded", "false");
  drawer.setAttribute("aria-hidden", "true");
  drawer.setAttribute("inert", "");
  const cleanup = () => {
    backdrop.classList.remove("visible");
    backdrop.style.opacity = "";
    backdrop.style.transition = "";
    drawer.style.transform = "";
    drawer.classList.remove("animating");
  };
  if (instant) {
    drawer.classList.remove("open");
    cleanup();
    return;
  }
  drawer.classList.add("animating");
  drawer.classList.remove("open");
  drawer.style.transform = "translate3d(0, -100%, 0)";
  backdrop.style.transition = "opacity 0.25s ease";
  backdrop.style.opacity = "0";
  drawer.addEventListener("transitionend", cleanup, { once: true });
  setTimeout(cleanup, 300);
}

// Drag gesture for drawer — header (open) + drawer itself (close)
(function initDrawerDrag() {
  const hdr = document.querySelector("header");
  const drawer = document.getElementById("session-drawer");
  const backdrop = document.getElementById("drawer-backdrop");
  const TAP_SLOP_PX = 15;
  let startY = 0, startX = 0, startTime = 0, dragging = false, maxDrag = 0;
  let touchTarget = null;

  function onStart(e) {
    if (state.currentView !== "terminal") return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    startTime = Date.now();
    dragging = false;
    touchTarget = e.target;
    maxDrag = Math.min(drawer.scrollHeight, window.innerHeight * 0.5);
  }

  function onMove(e) {
    if (state.currentView !== "terminal") return;
    const dy = e.touches[0].clientY - startY;
    // opening: drag down when closed (header only)
    if (!state.drawerOpen && dy > TAP_SLOP_PX) {
      if (!dragging) {
        dragging = true;
        drawer.classList.remove("animating", "open");
        drawer.style.pointerEvents = "none";
        backdrop.classList.add("visible");
      }
      const progress = Math.min(dy / maxDrag, 1);
      drawer.style.transform = `translate3d(0, ${-100 + progress * 100}%, 0)`;
      backdrop.style.opacity = String(progress);
      backdrop.style.transition = "none";
    }
    // closing: drag up when open (header or drawer)
    if (state.drawerOpen && dy < -TAP_SLOP_PX) {
      if (!dragging) {
        dragging = true;
        drawer.classList.remove("animating");
      }
      const progress = Math.min(Math.abs(dy) / maxDrag, 1);
      drawer.style.transform = `translate3d(0, ${-progress * 100}%, 0)`;
      backdrop.style.opacity = String(1 - progress);
      backdrop.style.transition = "none";
    }
  }

  function onEnd(e) {
    if (!dragging) {
      // Tap detection: if touch was short + small movement, fire tap on chip/drawer items
      const dt = Date.now() - startTime;
      const ex = e.changedTouches[0].clientX, ey = e.changedTouches[0].clientY;
      const dist = Math.abs(ex - startX) + Math.abs(ey - startY);
      if (dt < 300 && dist <= TAP_SLOP_PX && touchTarget) {
        const disclosure = touchTarget.closest("button.delegation-sidebar-toggle");
        if (disclosure && drawer.contains(disclosure)) {
          e.preventDefault();
          disclosure.click();
          return;
        }
        const chip = document.getElementById("session-chip");
        if (chip && chip.contains(touchTarget)) { toggleDrawer(); return; }
        const item = touchTarget.closest(".drawer-item");
        if (item && state.drawerOpen) { item.click(); return; }
      }
      return;
    }
    dragging = false;
    const dy = e.changedTouches[0].clientY - startY;
    const elapsed = Date.now() - startTime;
    const velocity = Math.abs(dy) / Math.max(elapsed, 1) * 1000;
    const threshold = maxDrag * 0.25;

    if (!state.drawerOpen) {
      // was dragging to open
      if (dy > threshold || (velocity > 300 && dy > 10)) {
        const baseDur = 0.22;
        const speedFactor = Math.min(velocity / 1500, 1);
        const dur = Math.max(0.1, baseDur * (1 - speedFactor * 0.6));
        drawer.style.transition = `transform ${dur.toFixed(2)}s cubic-bezier(0.2, 0.9, 0.3, 1)`;
        drawer.style.transform = "translate3d(0, 0, 0)";
        backdrop.style.transition = `opacity ${dur.toFixed(2)}s ease`;
        backdrop.style.opacity = "1";
        state.drawerOpen = true;
        document.getElementById("session-chip").classList.add("open");
        haptic(5);
        drawer.addEventListener("transitionend", () => {
          drawer.style.transition = "";
          drawer.style.pointerEvents = "";
          drawer.classList.add("open");
        }, { once: true });
      } else {
        drawer.style.transition = "transform 0.2s cubic-bezier(0.2, 0.9, 0.3, 1)";
        drawer.style.transform = "translate3d(0, -100%, 0)";
        backdrop.style.transition = "opacity 0.2s ease";
        backdrop.style.opacity = "0";
        drawer.addEventListener("transitionend", () => {
          drawer.style.transition = ""; drawer.style.transform = ""; drawer.style.pointerEvents = "";
          backdrop.classList.remove("visible"); backdrop.style.opacity = ""; backdrop.style.transition = "";
        }, { once: true });
      }
    } else {
      // was dragging to close
      if (Math.abs(dy) > threshold || (velocity > 300 && dy < -10)) {
        closeDrawer();
      } else {
        drawer.style.transition = "transform 0.2s cubic-bezier(0.2, 0.9, 0.3, 1)";
        drawer.style.transform = "translate3d(0, 0, 0)";
        backdrop.style.transition = "opacity 0.2s ease";
        backdrop.style.opacity = "1";
        drawer.addEventListener("transitionend", () => {
          drawer.style.transition = ""; drawer.classList.add("open");
        }, { once: true });
      }
    }
  }

  // Header: drag down to open, drag up to close
  hdr.addEventListener("touchstart", onStart, { passive: true });
  hdr.addEventListener("touchmove", onMove, { passive: true });
  hdr.addEventListener("touchend", onEnd, { passive: true });
  // Drawer: drag up to close
  drawer.addEventListener("touchstart", onStart, { passive: true });
  drawer.addEventListener("touchmove", onMove, { passive: true });
  drawer.addEventListener("touchend", onEnd, { passive: false });
})();

async function switchSession(val) {
  let name, machineUrl;
  // Values with | are remote: "url|sessionName"
  const pipeIdx = val.indexOf("|");
  if (pipeIdx !== -1) {
    machineUrl = val.substring(0, pipeIdx);
    name = val.substring(pipeIdx + 1);
  } else {
    machineUrl = "";
    name = val;
  }
  if (machineUrl && !resolveReadyMachineOrigin(machineUrl)) {
    singleTerminalPool.evictMachine(machineUrl);
    await showMachineUnavailable();
    return;
  }
  if (name === state.currentSession && machineUrl === state.currentMachine) {
    // The mounted controller owns its exact target through reconnect/conflict.
    if (state.terminalController) {
      if (!state.terminalController.isConnected) connectDesktopWs();
    } else if (state.currentView === "terminal") {
      const currentTarget = state.termTarget;
      state.termTarget = currentTarget?.session === name && currentTarget.machine === machineUrl
        ? currentTarget
        : pinnedSessionInspectionTarget(name, machineUrl);
      document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
      void initTerminal();
    }
    return;
  }
  const inspectionTarget = pinnedSessionInspectionTarget(name, machineUrl);
  // A pooled target is shown in this task: nothing is torn down or mounted,
  // so there is no blocking work to paint a loading frame ahead of.
  if (isGridActive() || !singleTerminalPool.has(singleTerminalKey(name, machineUrl))) {
    hideTerminalCanvasForTeardown();
    await waitForTerminalSwitchPaint();
  }
  closeDrawer(true);
  // Exit grid mode if active
  if (isGridActive()) exitGridMode();
  // Park (or tear down) the current terminal before showing the selected session.
  parkTerminalForSwitch();
  state.termTarget = inspectionTarget;
  setState({ currentSession: name, currentMachine: machineUrl });
  document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  recordRecent(machineUrl, name);
  restoreDraft();
  loadSessionSwitcher();
  // Update machine label in header (showView sets it, but drawer bypasses showView)
  const hml = document.getElementById("header-machine-label");
  if (getWorkspaceMachines().length > 0) {
    const mName = machineUrl
      ? (getWorkspaceMachines().find(m => m.url === machineUrl)?.name || "remote")
      : (state.selfName || "local");
    hml.textContent = mName;
    hml.style.display = "block";
  }
  void initTerminal(TERMINAL_PREFILL_MODE.FULL);
  renderSidebar();
}


// ── Quiet-alert haptics ──
// The server owns episode eligibility. The browser only deduplicates fresh,
// verified event facts; its first observation is a baseline, never playback.

const QUIET_ALERT_HAPTIC_MAX_AGE_MS = 15_000;
const MAX_QUIET_ALERT_HAPTIC_SESSIONS = 256;
// `undefined` records a currently observed session before it has any eligible
// event. That session baseline is distinct from a historical event baseline:
// the first event after normal activity must haptic, while an event first seen
// on session discovery must not replay.
const seenQuietAlertEpisodes = new Map<string, string | undefined>();

function checkStateTransitions(groups) {
  if (!wpSettings.notifications) return;
  const activeKeys = new Set<string>();
  const now = Date.now();
  for (const group of groups) {
    if (!group.online) continue;
    const machineIdentity = group.machine.url || "";
    if (machineIdentity && !resolveReadyMachineOrigin(machineIdentity)) continue;
    for (const session of group.sessions) {
      const sessionId = sessionIdentityId(session);
      if (!sessionId) continue;
      const key = `${machineIdentity}|${sessionId}`;
      activeKeys.add(key);
      const alert = session.quietAlert;
      if (
        !isQuietAlertFact(alert)
        || alert.sessionId !== sessionId
        || alert.observedAtMs > now
        || now - alert.observedAtMs > QUIET_ALERT_HAPTIC_MAX_AGE_MS
      ) {
        if (!seenQuietAlertEpisodes.has(key) && seenQuietAlertEpisodes.size < MAX_QUIET_ALERT_HAPTIC_SESSIONS) {
          seenQuietAlertEpisodes.set(key, undefined);
        }
        continue;
      }
      if (!seenQuietAlertEpisodes.has(key)) {
        if (seenQuietAlertEpisodes.size < MAX_QUIET_ALERT_HAPTIC_SESSIONS) {
          seenQuietAlertEpisodes.set(key, alert.episodeId);
        }
        continue;
      }
      const previousEpisodeId = seenQuietAlertEpisodes.get(key);
      if (previousEpisodeId === alert.episodeId) continue;
      seenQuietAlertEpisodes.set(key, alert.episodeId);
      haptic([200, 100, 200]);
    }
  }
  for (const key of seenQuietAlertEpisodes.keys()) {
    if (!activeKeys.has(key)) seenQuietAlertEpisodes.delete(key);
  }
}

// Recover terminal stream on foreground; manage session refresh
var _hiddenAt = 0;
const DESKTOP_STALE_THRESHOLD_MS = 60_000;

function activeGridTerminalSessions(): typeof state.gridSessions | null {
  if (state.activeDelegationRoot && !state.focusedDelegationSession) return state.delegationGridSessions;
  return isGridActive() ? state.gridSessions : null;
}

let terminalVisibilityEpoch = 0;
const mobileForegroundEnvironment = {
  isVisible: () => document.visibilityState === "visible",
  visibilityEpoch: () => terminalVisibilityEpoch,
};

document.addEventListener("visibilitychange", () => {
  terminalVisibilityEpoch++;
  if (document.visibilityState === "visible") parkedTerminalExpiry.pageVisible();
  else parkedTerminalExpiry.pageHidden();
  if (document.visibilityState === "visible") {
    const hiddenDuration = _hiddenAt ? Date.now() - _hiddenAt : 0;
    _hiddenAt = 0;
    // Resume shared cadences and refresh immediately after foregrounding.
    syncSessionRefreshTimer(true);
    tailnetDiscoveryAutoRefresh.sync(true);
    if (state.currentSession && state.currentView === "terminal") {
      if (!isDesktop()) {
        // Short mobile suspensions probe TCP before paying for rehydration.
        const gridSessions = activeGridTerminalSessions();
        if (gridSessions) {
          for (const gs of gridSessions) {
            if (!gs.controller || gs._displaced) continue;
            void resumeMobileTerminal(gs.controller, hiddenDuration, mobileForegroundEnvironment);
          }
        } else if (state.terminalController?.term) {
          void resumeMobileTerminal(state.terminalController, hiddenDuration, mobileForegroundEnvironment);
        }
      } else if (hiddenDuration > DESKTOP_STALE_THRESHOLD_MS) {
        // Desktop: force-reconnect if tab was backgrounded >60s.
        // Browser throttling / App Nap can silently kill TCP while
        // readyState still reports OPEN (zombie socket). Force-close
        // and reconnect to get fresh data, matching mobile behavior.
        // Force-reconnect unconditionally — zombie sockets report readyState=OPEN
        // so isConnected would be true even though the socket is dead.
        const gridSessions = activeGridTerminalSessions();
        if (gridSessions) {
          for (const gs of gridSessions) {
            if (!gs.controller || gs._displaced) continue;
            gs.controller.resetRetry();
            gs.controller.reconnect();
          }
        } else if (state.terminalController?.term) {
          state.terminalController.resetRetry();
          state.terminalController.reconnect();
        }
        // Parked sockets may be zombies too; a later switch is a plain miss.
        evictParkedSingleTerminals();
      } else {
        // Short background (<60s): no reconnect needed, but canvas backing store
        // may have been invalidated by browser compositor (App Nap, power saving).
        // A forced repaint recovers without re-streaming any data.
        const gridSessions = activeGridTerminalSessions();
        if (gridSessions) {
          for (const gs of gridSessions) {
            if (gs.controller) gs.controller.forceRepaint?.();
          }
        } else if (state.terminalController?.term) {
          state.terminalController.forceRepaint();
        }
      }
    }
  } else {
    _hiddenAt = Date.now();
    discoveryAbort?.abort();
    syncLifecycleStreams();
    for (const slot of machineSessionRefreshes.values()) { slot.dirty = false; slot.controller?.abort(); }
    for (const owner of interactiveMachineAuth.values()) owner.abort();
    interactiveMachineAuth.clear();
    for (const timer of machineInvalidations.values()) clearTimeout(timer);
    machineInvalidations.clear();
    // Stop browser-side polling when backgrounded.
    if (state.sessionRefreshTimer) {
      clearInterval(state.sessionRefreshTimer);
      state.sessionRefreshTimer = null;
    }
    tailnetDiscoveryAutoRefresh.stop();
  }
});

window.addEventListener("online", () => {
  tailnetDiscoveryAutoRefresh.sync(true);
});

// ── Canvas backing-store recovery ──
//
// macOS App Nap and Chrome's tab-freeze can reclaim the 2D canvas backing
// store while the tab is technically "visible" (window unfocused, switched
// to another app). visibilitychange does NOT fire for these cases. Ghostty's
// render loop only repaints dirty rows, so cells written before the freeze
// stay invisible after resume — user sees stale/black backgrounds where
// SGR-styled cells used to be.
//
// Fix: trigger forceRepaint on additional events that catch the resume
// without requiring a full reconnect.
//   - window focus: user alt-tabs back to the browser window
//   - pageshow with persisted=true: bfcache restore (e.g. iOS swipe-back)
//   - periodic heartbeat (30s): catches App Nap that doesn't fire any event
function _wfRepaintAllTerminals() {
  if (state.currentView !== "terminal") return;
  const gridSessions = activeGridTerminalSessions();
  if (gridSessions) {
    for (const gs of gridSessions) {
      if (gs.controller && !gs._displaced) gs.controller.forceRepaint?.();
    }
  } else if (state.terminalController?.term) {
    state.terminalController.forceRepaint();
  }
}

let lastForegroundReconciliation = 0;
function reconcileForeground(): void {
  _wfRepaintAllTerminals();
  if (document.visibilityState !== "visible" || Date.now() - lastForegroundReconciliation < 1_000) return;
  lastForegroundReconciliation = Date.now();
  void loadSessions(true);
  void tailnetDiscoveryAutoRefresh.requestRefresh().catch(() => undefined);
}
window.addEventListener("focus", reconcileForeground);
window.addEventListener("pageshow", (e: PageTransitionEvent) => {
  if (e.persisted) reconcileForeground();
});
// 30s heartbeat: cheap (one canvas draw call) and only runs while visible.
// Cleared/recreated by the visibilitychange handler isn't necessary because
// background tabs throttle setInterval anyway — no wasted work.
setInterval(() => {
  if (document.visibilityState === "visible") _wfRepaintAllTerminals();
}, 30_000);

// Dismiss preview when tapping terminal area
// Delegated: pooled terminals swap their own element into the shell slot.
document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element) || !event.target.closest("#desktop-terminal-container")) return;
  document.getElementById("msg-preview").style.display = "none";
});

// Auto-resize textarea as content grows
function autoResizeInput() {
  const ta = document.getElementById("msg-input") as HTMLTextAreaElement;
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
}

const msgInput = document.getElementById("msg-input") as HTMLTextAreaElement;
msgInput.addEventListener("input", () => {
  autoResizeInput();
  updatePreview();
  saveDraft();
});
// Textarea Enter behavior follows enterSends; the mobile accessory row handles
// focused-textarea Enter separately so it can insert a newline.

msgInput.addEventListener("keydown", (e) => {
  if (state.currentView !== "terminal") return;
  const empty = !msgInput.value.trim();
  if (e.key === "Enter") {
    if (shouldSubmitMessageInputOnEnter({
      key: e.key,
      shiftKey: e.shiftKey,
      enterSends: wpSettings.enterSends,
      isDesktop: isDesktop(),
    })) {
      e.preventDefault();
      if (empty) sendKey("Enter"); else sendMsg();
    }
  } else if (e.key === "ArrowUp" && empty) {
    e.preventDefault();
    sendKey("Up");
  } else if (e.key === "ArrowDown" && empty) {
    e.preventDefault();
    sendKey("Down");
  }
});

// ── Hold-to-send on send button (UX-07) ──
// When holdToSend enabled and message is large (>50 chars), require 400ms hold.
// Short messages or holdToSend disabled → instant send on tap.
(function setupSendButton() {
  const btn = document.getElementById("send-btn");
  const HOLD_MS = 400;
  const LARGE_THRESHOLD = 50;
  let holdTimer = null;

  function needsHold() {
    if (!wpSettings.holdToSend) return false;
    const text = (document.getElementById("msg-input") as HTMLTextAreaElement).value.trim();
    return text.length > LARGE_THRESHOLD;
  }

  function startHold(e) {
    if (!needsHold()) { sendMsg(); return; }
    e.preventDefault();
    btn.classList.add("holding");
    btn.style.setProperty("--hold-duration", HOLD_MS + "ms");
    holdTimer = setTimeout(() => {
      btn.classList.remove("holding");
      btn.classList.add("hold-complete");
      haptic([10, 30, 10]);
      sendMsg();
      setTimeout(() => btn.classList.remove("hold-complete"), 300);
    }, HOLD_MS);
  }

  function cancelHold() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    btn.classList.remove("holding", "hold-complete");
  }

  // Touch events for mobile
  btn.addEventListener("touchstart", (e) => { startHold(e); }, {passive: false});
  btn.addEventListener("touchend", cancelHold);
  btn.addEventListener("touchcancel", cancelHold);

  // Mouse events for desktop
  btn.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    startHold(e);
  });
  btn.addEventListener("mouseup", cancelHold);
  btn.addEventListener("mouseleave", cancelHold);
})();

// ── Keyboard accessory row (UX-15) ──
function insertMessageInputNewline(): void {
  const input = document.getElementById("msg-input") as HTMLTextAreaElement;
  const start = input.selectionStart;
  const end = input.selectionEnd;
  input.value = input.value.slice(0, start) + "\n" + input.value.slice(end);
  input.selectionStart = start + 1;
  input.selectionEnd = start + 1;
  autoResizeInput();
  updatePreview();
  saveDraft();
}

function dashboardOwnsSessionKeys(): boolean {
  // An unpinned sidebar can leave the dashboard visible without its expanded toolbar.
  return !isDesktop() || state.sessionsExpanded || (state.currentView === "sessions" && !sidebarOwnsSessionChooser());
}

function sessionSearchActive(): boolean {
  const input = document.getElementById(dashboardOwnsSessionKeys() ? "dashboard-search" : "sidebar-search") as HTMLInputElement | null;
  return !!input?.value.trim();
}

function sessionQuery(surface: SessionSurface): string {
  return (document.getElementById(`${surface}-search`) as HTMLInputElement | null)?.value.trim().toLocaleLowerCase() || "";
}

function filterSessionSurface(surface: SessionSurface): void {
  const root = document.getElementById(surface === "dashboard" ? "session-list" : "sidebar-session-list");
  const query = sessionQuery(surface);
  if (!root) return;
  const cards = renderedCards[surface];
  let matched = false;
  let visibleMatch = false;
  for (const { card } of cards) {
    const hidden = !!query && !card.textContent?.toLocaleLowerCase().includes(query);
    if (query && !hidden) {
      matched = true;
      visibleMatch ||= !card.closest(".machine-group-body[hidden]");
    }
    if (card.hidden !== hidden) card.hidden = hidden;
  }
  const status = document.getElementById(`${surface}-search-status`);
  const message = !query || !cards.length || visibleMatch ? ""
    : matched ? "Expand a machine to see matching sessions" : "No matching sessions";
  if (status && status.textContent !== message) status.textContent = message;
  root.querySelectorAll<HTMLElement>(".session-label-group").forEach(group => {
    group.hidden = !!query && !group.querySelector(".card:not([hidden])");
  });
  for (const section of root.querySelectorAll<HTMLElement>(".attention")) {
    section.hidden = !section.querySelector(".card:not([hidden])");
  }
  if (surface === "dashboard") inbox?.update();
}
document.getElementById("expanded-notifications")?.addEventListener("click", () => void showSettings().then(() => revealSettingsSection("settings-effects")));
for (const surface of ["dashboard", "sidebar"] as const) {
  const inputs = surface === "dashboard" ? ["dashboard-search", "mobile-search"] : ["sidebar-search"];
  let searching = false;
  for (const id of inputs) {
    document.getElementById(id)?.addEventListener("input", event => {
      const { value } = event.target as HTMLInputElement;
      for (const other of inputs) {
        if (other !== id) (document.getElementById(other) as HTMLInputElement).value = value;
      }
      // Only entering or leaving search changes group expansion and delegated rows.
      if (searching === !!value.trim()) return filterSessionSurface(surface);
      searching = !!value.trim();
      if (surface === "dashboard") renderSessionListFromState();
      else renderSidebar();
    });
  }
}
document.getElementById("mobile-sessions")?.addEventListener("click", backToSessions);
document.getElementById("mobile-settings")?.addEventListener("click", event => {
  event.preventDefault();
  void showSettings();
});

(function setupKbAccessory() {
  const acc = document.getElementById("kb-accessory");
  if (!acc) return;

  // Wire up all keys — prevent blur with mousedown/touchstart preventDefault
  acc.querySelectorAll(".kb-key").forEach((btn) => {
    const key = (btn as HTMLElement).dataset.key;
    // Skip buttons with their own onclick (e.g. git button)
    if (!key) return;
    let touchFired = false;

    function fire() {
      haptic([15]);
      const messageInput = document.getElementById("msg-input") as HTMLTextAreaElement;
      if (shouldInsertMessageNewlineFromAccessoryKey({
        key,
        isMessageInputActive: document.activeElement === messageInput,
        hasMessageInputDraft: messageInput.value.length > 0,
      })) {
        insertMessageInputNewline();
        return;
      }
      sendAccessoryKey(key);
    }

    // Prevent focus steal (keeps keyboard open)
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("touchstart", (e) => {
      e.preventDefault();
      touchFired = true;
      fire();
    }, { passive: false });

    // Click handler for non-touch devices only
    btn.addEventListener("click", () => {
      if (touchFired) { touchFired = false; return; }
      fire();
    });
  });
})();

(function setupMobileGhosttyKeyboard() {
  const kbOpenBtn = document.getElementById("kb-open-btn");
  if (!kbOpenBtn) return;
  kbOpenBtn.addEventListener("mousedown", (event) => event.preventDefault());
  kbOpenBtn.addEventListener("touchstart", () => {
    haptic([15]);
  }, { passive: true });
  kbOpenBtn.addEventListener("click", () => {
    setMobileGhosttyKeyboardOpen(!state.kbAccessoryOpen);
  });
})();


// Navigate back to fully expanded sessions view (desktop: expand mode, mobile: just sessions)
function backToSessions() {
  if (isDesktop()) expandSessionDashboard();
  else if (state.currentView === "terminal") setState({ currentSession: null, currentMachine: "" });
  showView("sessions");
  loadSessions();
}

// Escape to back out of project/agent picker views
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (state.currentView === "projects" && projectPickerPanel === "directory") {
    e.preventDefault();
    returnFromDirectoryBrowser();
    return;
  }
  if (state.currentView === "projects" && projectPickerPanel === "create") {
    e.preventDefault();
    showProjectPickerPanel("projects", document.getElementById("create-project-action"));
    return;
  }
  if (state.currentView === "terminal" && state.focusedDelegationSession) {
    e.preventDefault();
    e.stopPropagation();
    returnToDelegationGrid();
  }
  if (state.currentView === "agent") { e.preventDefault(); showView("projects"); }
  else if (state.currentView === "projects") { e.preventDefault(); returnFromProjectPicker(); }
  else if (state.currentView === "settings") { e.preventDefault(); returnFromSettingsWithFocus(); }
});

// ── Desktop keyboard shortcuts (capture phase, before terminal) ──
interface SessionNavigationTarget {
  readonly name: string;
  readonly machineUrl: string;
}

function renderedSessionNavigationTargets(): SessionNavigationTarget[] {
  const root = document.querySelector(dashboardOwnsSessionKeys() ? "#session-list" : "#sidebar-session-list");
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>('[data-action="open-session"]')).flatMap((control) => {
    const name = control.dataset.session;
    return name && !control.closest("[hidden]") ? [{ name, machineUrl: control.dataset.machine ?? "" }] : [];
  });
}

document.addEventListener("keydown", (e) => {
  if (e.composedPath().some((node) => node instanceof HTMLDialogElement && node.open)) return;
  const mod = e.metaKey || e.ctrlKey;

  // Sessions owns this shortcut before the desktop terminal clear handler.
  if (mod && e.key.toLowerCase() === "k" && state.currentView === "sessions") {
    e.preventDefault();
    e.stopPropagation();
    if (!isDesktop()) {
      document.querySelector<HTMLDetailsElement>(".mobile-session-search")!.open = true;
      document.getElementById("mobile-search")?.focus();
    } else if (dashboardOwnsSessionKeys()) {
      if (!state.sessionsExpanded) expandSessionDashboard();
      document.getElementById("dashboard-search")?.focus();
    } else {
      document.getElementById("sidebar-search")?.focus();
    }
    return;
  }
  if (!isDesktop()) return;

  // Cmd+B — toggle the persistent desktop sidebar without covering the terminal.
  if (mod && e.key.toLowerCase() === "b" && !state.sessionsExpanded) {
    e.preventDefault();
    e.stopPropagation();
    document.getElementById("sidebar-collapse-btn")?.click();
    return;
  }

  const arrowDirection = e.key === "ArrowLeft" ? "left"
    : e.key === "ArrowRight" ? "right"
      : e.key === "ArrowUp" ? "up"
        : e.key === "ArrowDown" ? "down"
          : null;
  const paneNavigationShortcut = e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey;
  const cardNavigationShortcut = e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey;
  if (arrowDirection && paneNavigationShortcut && moveGridFocusByArrow(arrowDirection)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  // Cmd+ArrowUp / Cmd+ArrowDown — previous/next rendered session card.
  if (cardNavigationShortcut && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    e.preventDefault();
    e.stopPropagation();
    const renderedTargets = renderedSessionNavigationTargets();
    const targets = renderedTargets.length > 0
      ? renderedTargets
      : state.sessionCardView !== SESSION_CARD_VIEW.ALL || sessionSearchActive()
        ? []
        : state.allSessions.map(session => ({ name: session.name, machineUrl: session.machineUrl || "" }));
    if (targets.length === 0) return;
    let currentIndex = targets.findIndex(target =>
      target.name === state.currentSession && target.machineUrl === state.currentMachine);
    if (currentIndex === -1) currentIndex = e.key === "ArrowDown" ? -1 : targets.length;
    const nextIndex = e.key === "ArrowDown"
      ? (currentIndex + 1) % targets.length
      : (currentIndex - 1 + targets.length) % targets.length;
    const target = targets[nextIndex];
    if (target) void openSession(target.name, target.machineUrl || undefined);
    return;
  }

  // Cmd+T — new session (project picker)
  if (mod && e.key === "t") {
    e.preventDefault();
    e.stopPropagation();
    showProjectPicker();
    return;
  }

  // Cmd+K — clear terminal (focused grid cell or single terminal)
  if (mod && e.key === "k") {
    e.preventDefault();
    e.stopPropagation();
    if (isGridActive()) {
      const gs = state.gridSessions[state.gridFocusIndex];
      if (gs && gs.controller && gs.controller.term) gs.controller.term.clear();
    } else if (state.terminalController?.term) {
      state.terminalController.term.clear();
    }
    return;
  }

}, true);

const newProjectNameInput = document.getElementById("new-project-name") as HTMLInputElement;
newProjectNameInput.addEventListener("input", () => {
  if (projectNames === null) return;
  renderProjectNames(rankProjectNames(
    projectNames,
    newProjectNameInput.value,
    loadProjectRecents(),
    MAX_VISIBLE_PROJECTS,
  ));
});
newProjectNameInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  if (state.currentView !== "projects") return;
  if (keyboardMenuSelection?.view === "projects") return;
  event.preventDefault();
  if (projectNames === null) return;
  const match = rankProjectNames(projectNames, newProjectNameInput.value, loadProjectRecents(), MAX_VISIBLE_PROJECTS)[0];
  if (match) selectProject(match);
});

document.getElementById("new-project-create-name")?.addEventListener("input", () => {
  updateCreateProjectPreview();
});

document.getElementById("new-project-create-name")?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || state.currentView !== "projects") return;
  event.preventDefault();
  selectNewProject();
});

// ── Settings ──

const SETTINGS_SECTION_IDS = new Set([
  "settings-chatgpt",
  "settings-copies",
  "settings-effects",
  "settings-terminal",
  "settings-extensions",
  "settings-input",
  "settings-machines",
  "settings-agents",
]);

function settingsSectionFromHash(): string | null {
  const sectionId = location.hash.slice(1);
  return SETTINGS_SECTION_IDS.has(sectionId) ? sectionId : null;
}

function revealSettingsSection(sectionId: string, updateLocation = true): void {
  if (!SETTINGS_SECTION_IDS.has(sectionId)) return;
  const section = document.getElementById(sectionId);
  if (!section) return;
  const disclosure = section.closest<HTMLDetailsElement>("details");
  if (disclosure) disclosure.open = true;
  if (updateLocation) history.replaceState(history.state, "", `#${sectionId}`);
  document.querySelectorAll<HTMLAnchorElement>("#settings-section-nav a").forEach((link) => {
    if (link.hash === `#${sectionId}`) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  });
  requestAnimationFrame(() => {
    // Scroll only the Settings list, never the horizontally translated view stack.
    const list = section.closest<HTMLElement>("#settings-view > .list");
    if (list) list.scrollTo({ top: list.scrollTop + section.getBoundingClientRect().top - list.getBoundingClientRect().top, behavior: "smooth" });
  });
}

let settingsFocusReturn: HTMLElement | null = null;
let quietAlertSettingsBusy = false;

function quietAlertControls(): {
  readonly mode: HTMLSelectElement | null;
  readonly duration: HTMLInputElement | null;
  readonly status: HTMLElement | null;
} {
  return {
    mode: document.getElementById("setting-quiet-alert-mode") as HTMLSelectElement | null,
    duration: document.getElementById("setting-quiet-alert-duration") as HTMLInputElement | null,
    status: document.getElementById("quiet-alert-setting-status"),
  };
}

function renderQuietAlertSettings(policy: QuietAlertPolicy, status: string, state: "idle" | "error" | "success"): void {
  const controls = quietAlertControls();
  if (controls.mode) {
    controls.mode.value = policy.mode;
    controls.mode.disabled = quietAlertSettingsBusy;
  }
  if (controls.duration) {
    controls.duration.value = String(policy.quietAfterSeconds);
    controls.duration.disabled = quietAlertSettingsBusy || policy.mode === QUIET_ALERT_MODE.DISABLED;
  }
  if (controls.status) {
    controls.status.textContent = status;
    controls.status.dataset.state = state;
  }
}

function quietAlertPolicyFromControls(): QuietAlertPolicy | null {
  const { mode, duration } = quietAlertControls();
  const quietAfterSeconds = Number(duration?.value);
  const policy = { mode: mode?.value, quietAfterSeconds };
  return isQuietAlertPolicy(policy) ? policy : null;
}

async function loadQuietAlertSettings(): Promise<void> {
  try {
    const response = await api<SettingsResponse>("/settings");
    const policy = response.settings?.quietAlerts;
    if (!isQuietAlertPolicy(policy)) throw new Error("invalid quiet alert settings response");
    renderQuietAlertSettings(policy, "Host-wide automatic idle alerts.", "idle");
  } catch {
    renderQuietAlertSettings(DEFAULT_QUIET_ALERT_POLICY, "Could not load host-wide idle alert settings.", "error");
  }
}

async function saveQuietAlertSettings(): Promise<void> {
  if (quietAlertSettingsBusy) return;
  const policy = quietAlertPolicyFromControls();
  if (!policy) {
    renderQuietAlertSettings(DEFAULT_QUIET_ALERT_POLICY, `Duration must be a whole number from ${QUIET_ALERT_MIN_SECONDS} to ${QUIET_ALERT_MAX_SECONDS} seconds.`, "error");
    return;
  }
  let renderedPolicy = policy;
  let message = "Saving host-wide idle alert settings…";
  let status: "idle" | "error" | "success" = "idle";
  quietAlertSettingsBusy = true;
  renderQuietAlertSettings(renderedPolicy, message, status);
  try {
    const response = await api<SettingsResponse>("/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quietAlerts: policy }),
    });
    const saved = response.settings?.quietAlerts;
    if (!isQuietAlertPolicy(saved)) throw new Error("invalid quiet alert settings response");
    renderedPolicy = saved;
    message = "Host-wide idle alert settings saved.";
    status = "success";
  } catch {
    message = "Could not save host-wide idle alert settings.";
    status = "error";
  } finally {
    quietAlertSettingsBusy = false;
    renderQuietAlertSettings(renderedPolicy, message, status);
  }
}

function returnFromSettingsWithFocus(): void {
  const focusReturn = settingsFocusReturn;
  settingsFocusReturn = null;
  backFromSettings();
  requestAnimationFrame(() => {
    if (focusReturn?.isConnected && !focusReturn.closest("[inert]")) {
      focusReturn.focus({ preventScroll: true });
    }
  });
}

async function showSettings() {
  const activeElement = document.activeElement;
  settingsFocusReturn = activeElement instanceof HTMLElement && activeElement !== document.body
    ? activeElement
    : null;
  setState({ viewBeforeSettings: state.currentView });
  showView("settings");
  const focusTarget = isDesktop()
    ? document.getElementById("settings-back-btn")
    : document.getElementById("back-btn");
  requestAnimationFrame(() => focusTarget?.focus({ preventScroll: true }));
  renderMachinesList();
  void loadQuietAlertSettings();
  void widgetManager.refresh();
  toggleDebugPanel();
}

function machineHealthDetail(group): string {
  const last = group.lastSuccessAt ? new Date(group.lastSuccessAt).toLocaleString() : "not yet";
  return `Last success: ${last}${group.staleSince ? `; stale since ${new Date(group.staleSince).toLocaleString()}` : ""}`;
}

function discoveryResultText(): string {
  const ready = getMachines().filter(machine => machine.ready).length;
  return ready ? `Found ${ready} ready Tailnet machine${ready === 1 ? "" : "s"}` : "No ready Wolfpack machines found on Tailnet";
}

function discoveryHealthText(): string {
  return [discoveryHealth.inProgress ? "Scanning tailnet..." : "",
    discoveryHealth.lastSuccess ? discoveryResultText() : "",
    discoveryHealth.lastSuccess ? `Last successful discovery: ${new Date(discoveryHealth.lastSuccess).toLocaleString()}` : "No successful discovery yet",
    discoveryHealth.lastError ? `Last error: ${discoveryHealth.lastError}` : ""].filter(Boolean).join(" · ");
}
// Next to the session lists, healthy discovery shows nothing; the line appears
// only while discovery is unproven or failing. Settings keeps the full detail.
function discoveryListHealthText(): string {
  return discoveryHealth.lastSuccess && !discoveryHealth.lastError ? "" : discoveryHealthText();
}
function renderDiscoveryHealth(): void {
  renderMachinesList();
  const text = discoveryListHealthText();
  // Diagnostics are siblings, never part of the chooser's authoritative DOM
  // projection: a timestamp/progress update must not retire focus or a drag.
  for (const id of ["session-list", "sidebar-session-list", "drawer-list"]) {
    const list = document.getElementById(id);
    if (!list) continue;
    let status = document.getElementById(`${id}-discovery-health`);
    if (!status) {
      status = document.createElement("div");
      status.id = `${id}-discovery-health`;
      status.className = "group-status";
      status.dataset.discoveryHealth = "";
      status.setAttribute("role", "status");
      // Readable on navigation without announcing every scheduled scan.
      status.setAttribute("aria-live", "off");
      list.before(status);
    }
    if (status.textContent !== text) status.textContent = text;
    status.hidden = list.hidden || list.childElementCount === 0 || !text;
  }
}

function renderMachinesList(): void {
  const statusEl = document.getElementById("discover-status");
  if (statusEl) {
    statusEl.textContent = discoveryHealthText();
    statusEl.setAttribute("role", "status");
    statusEl.style.color = discoveryHealth.lastError ? "#cc3333" : "";
  }
  const machines = getMachines();
  const el = document.getElementById("machines-list");
  if (!machines.length) {
    el.innerHTML = '<div class="no-machines">No Tailnet candidates found</div>';
    return;
  }
  el.innerHTML = machines.map((machine) => {
    const dot = machine.ready ? "green" : "red";
    const group = state.lastSessionGroups.find(candidate => candidate.machine.url === machine.url);
    const service = group?.pending ? "connecting" : group?.online ? "available" : group ? machineFailureLabel(group.failure || "unknown") : "not checked";
    const status = machine.ready ? `Handshake verified; sessions: ${service}` : machine.diagnostic || "offline";
    return fillTemplate("machine-item", { dot, status, name: machine.name, url: machine.url, health: group ? ` · ${machineHealthDetail(group)}` : "" });
  }).join("");
}

async function discoverMachines(statusEl = document.getElementById("discover-status")): Promise<void> {
  const button = document.getElementById("mobile-discover") as HTMLButtonElement;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  statusEl.hidden = false;
  const settings = statusEl.id === "discover-status";
  statusEl.textContent = "Scanning tailnet...";
  if (settings) statusEl.style.color = "#555";
  try {
    await tailnetDiscoveryAutoRefresh.requestRefresh();
    statusEl.textContent = settings ? discoveryHealthText() : discoveryResultText();
    if (settings) statusEl.style.color = getMachines().some(machine => machine.ready) ? "#00ff41" : "#555";
  } catch (error) {
    statusEl.textContent = settings ? discoveryHealthText() : errorMessage(error);
    if (settings) statusEl.style.color = "#cc3333";
  } finally {
    button.disabled = false;
    button.setAttribute("aria-busy", "false");
  }
}



// ── Swipe Gesture Engine (mobile only) ──
if (!isDesktop()) {
  const vc = document.getElementById("view-container");
  let sx = 0, sy = 0, st = 0, dx = 0;
  let locked = false, scrolling = false, rafId = 0;
  let isBack = false;
  let fgEl = null, bgEl = null;
  let swipeCard = null;
  let forwardTargetView: string | null = null;
  const W = () => window.innerWidth;

  const BACK_TARGET = {
    terminal: "sessions",
    projects: "sessions", agent: "projects", settings: "sessions",
  };

  function applySwipe() {
    if (!fgEl) return;
    const progress = Math.min(Math.abs(dx) / W(), 1);
    if (isBack) {
      fgEl.style.transform = `translate3d(${Math.max(0, dx)}px, 0, 0)`;
      bgEl.style.transform = `translate3d(${-30 + progress * 30}%, 0, 0)`;
    } else {
      // card follows finger, terminal peeks in from right
      if (swipeCard) swipeCard.style.transform = `translate3d(${Math.min(0, dx)}px, 0, 0)`;
      bgEl.style.transform = `translate3d(${100 - progress * 100}%, 0, 0)`;
    }
  }

  vc.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    st = Date.now(); dx = 0;
    locked = false; scrolling = false;
    fgEl = null; bgEl = null; swipeCard = null; forwardTargetView = null;
  }, { passive: true });

  vc.addEventListener("touchmove", (e) => {
    if (e.touches.length !== 1 || scrolling) return;
    const cx = e.touches[0].clientX, cy = e.touches[0].clientY;
    dx = cx - sx;
    const dy = cy - sy;

    if (!locked) {
      if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
      if (Math.abs(dy) > Math.abs(dx) * 0.7) { scrolling = true; return; }
      locked = true;

      const backTarget = BACK_TARGET[state.currentView];
      // terminal view: only allow back swipe from left edge (40px) to avoid stealing terminal interaction
      const edgeOnly = state.currentView === "terminal";
      if (dx > 0 && backTarget && (!edgeOnly || sx < 40)) {
        isBack = true;
        fgEl = document.getElementById(state.currentView + "-view");
        bgEl = document.getElementById(backTarget + "-view");
      } else if (dx < 0) {
        const card = (e.target as Element | null)?.closest(".card") ?? null;
        if (!card) { scrolling = true; return; }
        swipeCard = card;
        isBack = false;
        fgEl = document.getElementById(state.currentView + "-view");
        forwardTargetView = state.currentView === "sessions" ? "terminal" : null;
        if (!forwardTargetView) { scrolling = true; return; }
        bgEl = document.getElementById(forwardTargetView + "-view");
      } else { scrolling = true; return; }

      vc.classList.add("swipe-active");

      if (isBack) {
        fgEl.style.zIndex = "2";
        fgEl.classList.add("swiping");
        bgEl.style.transform = "translate3d(-30%, 0, 0)";
        bgEl.classList.add("visible");
        bgEl.style.zIndex = "0";
      } else {
        // forward: card drags independently, terminal peeks behind
        bgEl.style.transform = "translate3d(100%, 0, 0)";
        bgEl.classList.add("visible");
        if (forwardTargetView === "terminal") bgEl.classList.add("terminal-swipe-peek");
        bgEl.style.zIndex = "2";
        fgEl.style.zIndex = "1";
      }
    }

    if (locked) e.preventDefault();

    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(applySwipe);
  }, { passive: false });

  vc.addEventListener("touchend", () => {
    cancelAnimationFrame(rafId);
    if (!fgEl || !locked) {
      vc.classList.remove("swipe-active");
      return;
    }

    const elapsed = Date.now() - st;
    const velocity = Math.abs(dx) / Math.max(elapsed, 1) * 1000;
    const committed = Math.abs(dx) > 60 || (velocity > 250 && Math.abs(dx) > 15);
    const shouldComplete = isBack ? (committed && dx > 0) : (committed && dx < 0);

    const fg = fgEl, bg = bgEl, card = swipeCard, back = isBack;

    // snap — no transition animation
    if (card) { card.style.transform = ""; }

    if (!shouldComplete) {
      bg.classList.remove("visible", "terminal-swipe-peek");
      [fg, bg].forEach(el => {
        el.style.zIndex = ""; el.style.transform = ""; el.classList.remove("swiping");
      });
    } else {
      fg.classList.remove("visible");
      [fg, bg].forEach(el => {
        el.style.zIndex = ""; el.style.transform = ""; el.classList.remove("swiping");
      });

      haptic(10);
      state.swipeNavigated = true;

      if (back) {
        const backView = BACK_TARGET[state.currentView];
        if (backView === "sessions") {
          const backBtn = document.getElementById("back-btn");
          if (backBtn && backBtn.onclick) backBtn.onclick(new PointerEvent("click"));
        } else {
          showView(backView, true);
        }
      } else if (card) {
        (card.querySelector(".card-open") as HTMLElement | null)?.click();
      }
    }

    vc.classList.remove("swipe-active");
    fgEl = null; bgEl = null; swipeCard = null; forwardTargetView = null;
  }, { passive: true });
}

// ── Desktop Sidebar ──

let sidebarAutoCollapseTimer = null;
let sidebarSessionOrderDragActive = false;
let sidebarMachineGroupDragActive = false;
let sidebarLayoutTransitionFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let sidebarLayoutTransitionId = 0;
let sidebarLayoutSettlementTransitionId: number | null = null;
// Mirrors #desktop-sidebar's 200ms margin-left transition when transitionend is unavailable.
const SIDEBAR_LAYOUT_TRANSITION_FALLBACK_MS = 200;

let sidebarInitialRender = false;
let _sidebarRafId = null;
let _lastSidebarHtml = "";

function sidebarOwnsSessionChooser(): boolean {
  const sidebarIsChooserSurface = state.sidebarPinned
    || (state.sidebarAutoExpanded && state.currentView !== "sessions");
  return isDesktop()
    && sidebarIsChooserSurface
    && !state.sessionsExpanded
    && state.lastSessionGroups.some(group => group.sessions.length > 0);
}

function syncSessionChooserOwnership(): boolean {
  const sidebarOwns = sidebarOwnsSessionChooser();
  const sessionDashboardControls = document.getElementById("session-dashboard-controls");
  const sessionList = document.getElementById("session-list");
  if (sessionDashboardControls) sessionDashboardControls.hidden = sidebarOwns;
  const sidebarControls = document.getElementById("sidebar-session-controls");
  if (sidebarControls) sidebarControls.hidden = !sidebarOwns;
  if (sessionList) sessionList.hidden = sidebarOwns;
  const mainHealth = document.getElementById("session-list-discovery-health");
  const sidebarHealth = document.getElementById("sidebar-session-list-discovery-health");
  if (mainHealth) mainHealth.hidden = sidebarOwns || !mainHealth.textContent;
  if (sidebarHealth) sidebarHealth.hidden = !sidebarOwns || !sidebarHealth.textContent;
  return sidebarOwns;
}

function renderSidebar() {
  if (!isDesktop()) return;
  syncSessionChooserOwnership();
  // Coalesce multiple calls per frame
  if (_sidebarRafId) return;
  _sidebarRafId = requestAnimationFrame(() => {
    _sidebarRafId = null;
    _renderSidebarNow();
  });
}

function _renderSidebarNow() {
  // A reviewed prompt is no longer unread, but the grid still needs its live status.
  for (const cell of state.gridSessions) {
    const badge = cell._cellElement?.querySelector(".triage-badge");
    if (!badge) continue;
    const session = cell.sessionId && onlineSession(cell.machine || "", cell.sessionId);
    badge.hidden = !session || sessionRuntimeState(session) !== AGENT_STATUS_STATE.NEEDS_INPUT;
  }
  const el = document.getElementById("sidebar-session-list");
  if (!el) return;
  if (!syncSessionChooserOwnership()) {
    if (_lastSidebarHtml) {
      machineGroupEventController?.cancelForRender();
      _lastSidebarHtml = "";
      renderedCards.sidebar = [];
      el.replaceChildren();
    }
    return;
  }
  const groups = machineGroupsInPresentationOrder(state.lastSessionGroups);
  // Don't wipe sidebar with empty content if sessions haven't loaded yet
  if (!groups.length && sidebarInitialRender) return;
  if (groups.length) sidebarInitialRender = true;
  renderSessionSurface("sidebar", el, sessionChooserHtml("sidebar", groups));
}

function sidebarCardHtml(row: DelegationSessionRow<DelegationSessionLike>, machineUrl: string) {
  const s = row.session;
  const machineUrlAttr = escAttr(machineUrl);
  const tier = sessionTier(s);
  const ui = sessionChooserUi(s, machineUrl);
  const isActive = s.name === state.currentSession && machineUrl === state.currentMachine;
  const inGrid = isSessionInGrid(s.name, machineUrl);
  const activeClass = isActive ? " sidebar-active" : (inGrid ? " sidebar-grid" : "");
  const gridAction = inGrid ? "Remove from grid" : "Add to grid";
  const gridIcon = inGrid ? "⊠" : GRID_ICON;
  const gridBtn = `<button type="button" class="grid-btn${inGrid ? ' in-grid' : ''}" data-action="toggle-grid" data-session="${escAttr(s.name)}" data-machine="${machineUrlAttr}" title="${gridAction}" aria-label="${gridAction}: ${escAttr(s.name)}" aria-pressed="${inGrid ? "true" : "false"}">${gridIcon}</button>`;
  const grouping = delegationCardAttributes(row);
  const ordering = sessionOrderCardHtml(row, machineUrl);
  return `<div class="card src tier-${tier} ${ui.card}${activeClass}${grouping.className}"${grouping.dataAttribute}${ordering.attributes}>
    <button type="button" class="card-open" data-action="open-session" data-session="${escAttr(s.name)}" data-machine="${machineUrlAttr}" aria-label="Open ${escAttr(s.name)}"${isActive ? ' aria-current="page"' : ''}${ordering.openAttributes}></button>
    <div class="dot ${ui.dot}" title="${ui.title}"></div>
    <div class="card-info">
      <div class="card-name"><span class="card-name-text">${esc(s.name)}</span>${restrictedLabel(s)}${harnessIconHtml(s.identity?.agentKind)}${sidebarDelegationToggleHtml(row)}</div>
      <div class="card-status"><span class="triage-badge ${ui.badge}">${ui.label}</span>${continuationBadgeHtml(s.continuation, machineUrl, sessionIdentityId(s) ?? s.name)}</div>
      ${delegationParentMissingHtml(row)}
      <div class="card-preview"></div>
      ${sessionActivityHtml(s)}
    </div>
    <div class="session-card-actions">${organizationHtml(s, machineUrl)}${gridBtn}${sessionKillButtonHtml(s.name, machineUrl, tier)}</div>
  </div>`;
}

interface SessionOrderContext {
  readonly rows: DelegationSessionRow<DelegationSessionLike>[];
  readonly order: SessionOrderIdentity[];
}

function sessionOrderContext(machineUrl: string): SessionOrderContext | null {
  const group = state.lastSessionGroups.find(candidate => (candidate.machine.url || "") === machineUrl);
  if (!group) return null;
  const rows = sessionOrderRows(group.sessions, machineUrl);
  const order = rows.flatMap(row => {
    const identity = sessionOrderIdentity(row.session, machineUrl);
    return identity ? [identity] : [];
  });
  return { rows, order };
}

function sessionOrderSiblingScope(
  context: SessionOrderContext,
  moving: SessionOrderCardReference,
): SessionOrderIdentity[] {
  const movingRow = context.rows.find(row => sessionIdentityId(row.session) === moving.sessionId);
  if (!movingRow) return [];
  const priorities = sessionTriagePriorities(context.rows);
  const movingTier = sessionTier(priorities.get(movingRow)!);
  const inventory = state.lastSessionGroups.find(group => (group.machine.url || "") === moving.machineUrl)?.sessions ?? [];
  const groupRows = projectSessionGroups(inventory, context.rows).find(group => group.rows.includes(movingRow))?.rows ?? [];
  return groupRows.flatMap(row => {
    const identity = sessionOrderIdentity(row.session, moving.machineUrl);
    if (!identity) return [];
    const parentId = row.role === "child" ? row.parent?.wolfpackSessionId ?? "" : "";
    return parentId === moving.parentId && sessionTier(priorities.get(row)!) === movingTier ? [identity] : [];
  });
}

function renderedSessionOrderSiblingScope(moving: SessionOrderCardReference): SessionOrderIdentity[] {
  const list = document.getElementById(moving.listId);
  if (!list) return [];
  return Array.from(list.querySelectorAll<HTMLElement>(".card[data-session-order-id]")).flatMap((card) => {
    const sessionId = card.dataset.sessionOrderId;
    const machineUrl = card.dataset.sessionOrderMachine;
    const parentId = card.dataset.sessionOrderParent ?? "";
    return !card.hidden && sessionId && machineUrl === moving.machineUrl && parentId === moving.parentId
      ? [{ machineUrl, sessionId }]
      : [];
  });
}

function announceSessionOrder(message: string): void {
  const status = document.getElementById("session-order-status");
  if (status) status.textContent = message;
}

function renderSessionOrderViews(): void {
  renderSessionListFromState();
  renderSidebar();
}

function machinePreferenceIdentity(machine: string): string {
  return machine || LOCAL_MACHINE_IDENTITY;
}

function focusMachineGroupControl(machine: string, surface: MachineGroupSurface, control: string): void {
  requestAnimationFrame(() => {
    const list = document.getElementById(surface === "main" ? "session-list" : "sidebar-session-list");
    const group = Array.from(list?.querySelectorAll<HTMLElement>(".machine-group[data-machine-surface]") ?? [])
      .find(candidate => (candidate.dataset.machine ?? "") === machine);
    group?.querySelector<HTMLElement>(`[data-machine-control="${control}"]`)?.focus();
  });
}

function renderMachineGroupViews(
  focus: { readonly machine: string; readonly surface: MachineGroupSurface; readonly control: string } | null = null,
): void {
  machineGroupEventController?.cancelForRender();
  state.lastSessionsHtml = "";
  _lastSidebarHtml = "";
  renderSessionListFromState();
  renderSidebar();
  if (focus) focusMachineGroupControl(focus.machine, focus.surface, focus.control);
}

function updateMachineGroupCollapse(machine: string, surface: MachineGroupSurface): void {
  const identity = machinePreferenceIdentity(machine);
  const collapsed = machineGroupPreferences.collapsed[surface].includes(identity);
  machineGroupPreferences = setMachineGroupCollapsed(machineGroupPreferences, surface, identity, !collapsed);
  const persisted = saveMachineGroupPreferences(safeLocalStorage(), machineGroupPreferences);
  renderMachineGroupViews({ machine, surface, control: "collapse" });
  announceSessionOrder(`${collapsed ? "Machine expanded" : "Machine collapsed"}${persisted ? "" : "; preference could not be saved"}`);
}

function moveMachineGroupRelative(
  moving: MachineGroupReference,
  target: MachineGroupReference,
  placement: "before" | "after",
): boolean {
  const groups = machineGroupsInPresentationOrder(state.lastSessionGroups);
  const movingIdentity = machinePreferenceIdentity(moving.machine);
  const targetIdentity = machinePreferenceIdentity(target.machine);
  if (!groups.some(group => machineGroupIdentity(group) === movingIdentity)
    || !groups.some(group => machineGroupIdentity(group) === targetIdentity)) return false;
  const nextOrder = moveMachineRelative(machineGroupPreferences.order, movingIdentity, targetIdentity, placement);
  if (nextOrder.every((identity, index) => identity === machineGroupPreferences.order[index])) return false;
  machineGroupPreferences = { ...machineGroupPreferences, order: nextOrder };
  const persisted = saveMachineGroupPreferences(safeLocalStorage(), machineGroupPreferences);
  renderMachineGroupViews();
  announceSessionOrder(`${moving.name} moved${persisted ? "" : "; order could not be saved"}`);
  return true;
}

function moveSessionCard(
  moving: SessionOrderCardReference,
  target: SessionOrderCardReference,
  placement: "before" | "after",
  announcedPosition?: number,
): boolean {
  const context = sessionOrderContext(moving.machineUrl);
  if (!context) return false;
  const siblingScope = sessionOrderSiblingScope(context, moving);
  const nextMachineOrder = moveSessionRelative(context.order, siblingScope, moving, target, placement);
  if (nextMachineOrder.every((identity, index) => {
    const previous = context.order[index];
    return previous?.machineUrl === identity.machineUrl && previous.sessionId === identity.sessionId;
  })) return false;
  const movingRow = context.rows.find(row => sessionIdentityId(row.session) === moving.sessionId);
  if (!movingRow) return false;
  const tier = sessionTier(sessionTriagePriorities(context.rows).get(movingRow)!);
  sessionOrder = recordManualSessionMove(sessionOrder, nextMachineOrder, siblingScope, moving, tier);
  manuallyOrderedMachines.add(moving.machineUrl);
  const persisted = saveManualSessionOrder();
  renderSessionOrderViews();
  const updatedContext = sessionOrderContext(moving.machineUrl);
  const siblingPosition = announcedPosition ?? (updatedContext
    ? sessionOrderSiblingScope(updatedContext, moving).findIndex(identity => identity.sessionId === moving.sessionId) + 1
    : 0);
  announceSessionOrder(`${moving.name} moved to position ${siblingPosition}${persisted ? "" : "; order could not be saved"}`);
  return true;
}

function moveSessionCardByOffset(moving: SessionOrderCardReference, offset: -1 | 1): boolean {
  const context = sessionOrderContext(moving.machineUrl);
  if (!context) return false;
  const scope = sessionOrderSiblingScope(context, moving);
  const siblings = moving.listId === "session-list" || state.sessionCardView !== SESSION_CARD_VIEW.ALL || sessionSearchActive()
    ? renderedSessionOrderSiblingScope(moving).filter(identity => scope.some(candidate => candidate.sessionId === identity.sessionId))
    : scope;
  const index = siblings.findIndex(identity => identity.sessionId === moving.sessionId);
  const targetIdentity = siblings[index + offset];
  if (!targetIdentity) return false;
  const targetRow = context.rows.find(row => sessionIdentityId(row.session) === targetIdentity.sessionId);
  if (!targetRow) return false;
  return moveSessionCard(moving, {
    ...targetIdentity,
    parentId: moving.parentId,
    listId: moving.listId,
    name: targetRow.session.name,
  }, offset < 0 ? "before" : "after", index + offset + 1);
}

function resetSessionCardOrder(machineUrl: string): void {
  sessionOrder = resetMachineSessionOrder(sessionOrder, machineUrl);
  manuallyOrderedMachines.delete(machineUrl);
  const persisted = saveManualSessionOrder();
  renderSessionOrderViews();
  announceSessionOrder(`Session order reset${persisted ? "" : "; reset could not be saved"}`);
}

function updatePinButton(): void {
  const button = document.getElementById("sidebar-collapse-btn");
  if (!button) return;
  const label = state.sidebarPinned ? "Unpin sidebar" : "Pin sidebar";
  button.classList.toggle("pinned", state.sidebarPinned);
  button.title = label;
  button.setAttribute("aria-label", label);
}

let sidebarInitialized = false;
function initSidebar() {
  if (sidebarInitialized || !isDesktop()) return;
  sidebarInitialized = true;
  const sidebar = document.getElementById("desktop-sidebar");
  const hoverEdge = document.getElementById("sidebar-hover-edge");

  // Restore state
  sidebar.classList.toggle("collapsed", !state.sidebarPinned);
  state.sidebarCollapsed = !state.sidebarPinned;
  const syncSidebarInteractivity = (): void => {
    const collapsed = sidebar.classList.contains("collapsed");
    sidebar.toggleAttribute("inert", collapsed);
    sidebar.setAttribute("aria-hidden", String(collapsed));
  };
  new MutationObserver(syncSidebarInteractivity).observe(sidebar, {
    attributes: true,
    attributeFilter: ["class"],
  });
  syncSidebarInteractivity();
  // Body class drives layout: pinned → in flex flow (pushes main); unpinned →
  // overlay (doesn't affect terminal width).
  document.body.classList.toggle("sidebar-pinned", state.sidebarPinned);
  updatePinButton();

  function finishSidebarLayoutTransition(): void {
    if (!state.sidebarLayoutTransitioning) return;
    if (sidebarLayoutTransitionFallbackTimer) {
      clearTimeout(sidebarLayoutTransitionFallbackTimer);
      sidebarLayoutTransitionFallbackTimer = null;
    }
    const transitionId = sidebarLayoutTransitionId;
    if (sidebarLayoutSettlementTransitionId === transitionId) return;
    sidebarLayoutSettlementTransitionId = transitionId;
    const complete = (acknowledged = true) => {
      if (transitionId !== sidebarLayoutTransitionId) return;
      sidebarLayoutSettlementTransitionId = null;
      state.sidebarLayoutTransitioning = false;
      if (acknowledged) revealGridCellsWithoutResize();
    };
    if (activeGridTerminalSessions() !== null) {
      scheduleGridStabilizedFit(complete);
      return;
    }
    const controller = state.terminalController;
    if (!controller) {
      complete();
      return;
    }
    const supportsOrderedResize = controller.supportsOrderedResize;
    let settlement: void | Promise<OrderedResizeSettlement>;
    try {
      settlement = controller.resize();
    } catch (error: unknown) {
      console.warn("[sidebar] terminal resize failed:", error);
      complete(false);
      return;
    }
    if (!supportsOrderedResize) {
      complete();
      return;
    }
    void Promise.resolve(settlement).then((outcome) => {
      complete(outcome === "acknowledged");
    }, (error) => {
      console.warn("[sidebar] terminal resize settlement failed:", error);
      complete(false);
    });
  }

  function beginSidebarLayoutTransition(): void {
    if (sidebarLayoutTransitionFallbackTimer) clearTimeout(sidebarLayoutTransitionFallbackTimer);
    sidebarLayoutTransitionId += 1;
    state.sidebarTransitionIsHover = false;
    state.sidebarLayoutTransitioning = true;
    hideGridCellsForTransition();
    sidebarLayoutTransitionFallbackTimer = setTimeout(
      finishSidebarLayoutTransition,
      SIDEBAR_LAYOUT_TRANSITION_FALLBACK_MS,
    );
  }

  // Pin/unpin button
  document.getElementById("sidebar-collapse-btn").onclick = () => {
    state.sidebarPinned = !state.sidebarPinned;
    localStorage.setItem("wolfpack-sidebar-pinned", state.sidebarPinned ? "1" : "0");
    beginSidebarLayoutTransition();
    document.body.classList.toggle("sidebar-pinned", state.sidebarPinned);
    if (state.sidebarPinned) {
      // Pin: ensure visible
      sidebar.classList.remove("collapsed");
      state.sidebarCollapsed = false;
      state.sidebarAutoExpanded = false;
    } else {
      // Unpin: collapse immediately
      sidebar.classList.add("collapsed");
      state.sidebarCollapsed = true;
    }
    updatePinButton();
    renderSidebar();
  };

  // Expand button — toggle full-page sessions view
  document.getElementById("sidebar-expand-btn").onclick = () => {
    state.sessionsExpanded = !state.sessionsExpanded;
    beginSidebarLayoutTransition();
    document.body.classList.toggle("sessions-expanded", state.sessionsExpanded);
    document.getElementById("sidebar-expand-btn").classList.toggle("active", state.sessionsExpanded);
    if (state.sessionsExpanded) {
      // Collapse sidebar when expanded — main area has all sessions
      sidebar.classList.add("collapsed");
      state.sidebarCollapsed = true;
      state.sidebarAutoExpanded = false;
      showView("sessions");
      loadSessions();
    } else {
      // Restore sidebar based on pin state
      if (state.sidebarPinned) {
        sidebar.classList.remove("collapsed");
        state.sidebarCollapsed = false;
      }
      // Return to terminal if we have a session, else just stay
      if (state.currentSession || hasPreservedGrid()) returnToTerminalView();
    }
    renderSidebar();
  };

  // Entering the narrow invisible edge temporarily opens an unpinned sidebar.
  const openAutoSidebar = (): void => {
    if (state.sidebarCollapsed && !state.sidebarPinned && !state.sessionsExpanded) {
      state.sidebarTransitionIsHover = true;
      sidebar.classList.remove("collapsed");
      state.sidebarAutoExpanded = true;
      renderSidebar();
    }
  };
  hoverEdge.addEventListener("mouseenter", openAutoSidebar);

  // Auto-collapse when mouse leaves sidebar (only if auto-expanded, not pinned)
  sidebar.addEventListener("mouseleave", () => {
    if (state.sidebarAutoExpanded && !state.sidebarPinned) {
      sidebarAutoCollapseTimer = setTimeout(() => {
        if (state.sidebarAutoExpanded && !sidebarSessionOrderDragActive && !sidebarMachineGroupDragActive && !sidebar.matches(":focus-within") && !document.querySelector("dialog[open]")) {
          state.sidebarTransitionIsHover = true;
          sidebar.classList.add("collapsed");
          state.sidebarCollapsed = true;
          state.sidebarAutoExpanded = false;
          renderSidebar();
        }
      }, 300);
    }
  });
  sidebar.addEventListener("mouseenter", () => {
    if (sidebarAutoCollapseTimer) {
      clearTimeout(sidebarAutoCollapseTimer);
      sidebarAutoCollapseTimer = null;
    }
  });

  // Hover is overlay-only. Layout transitions stay hidden and suppress PTY
  // resize until their final width is authoritative.
  sidebar.addEventListener("transitionend", (event) => {
    if (event.propertyName !== "margin-left") return;
    if (state.sidebarTransitionIsHover) {
      state.sidebarTransitionIsHover = false;
      return;
    }
    finishSidebarLayoutTransition();
  });

  // Nav buttons
  document.getElementById("sidebar-settings-btn").onclick = () => showSettings();

  // Start the shared session refresh cadence used by all session surfaces.
  syncSessionRefreshTimer();

  // Initial render
  renderSidebar();
}

// ── Bind all HTML event listeners (replaces inline onclick/onchange/etc) ──

function bindHtmlEventListeners(): void {
  const $ = (id: string) => document.getElementById(id);
  const phonePwaNotificationsGuideLink = $(
    "phone-pwa-notifications-guide-link",
  ) as HTMLAnchorElement | null;
  if (phonePwaNotificationsGuideLink) {
    phonePwaNotificationsGuideLink.href = PHONE_PWA_NOTIFICATIONS_GUIDE_URL;
  }
  const on = (id: string, event: string, fn: EventListener) => {
    const el = $(id);
    if (el) el.addEventListener(event, fn);
  };

  bindDelegatedAppActions(document, {
    organizeSession,
    quickSend: sendQuickCmd,
    quickMove: moveQuickCmd,
    quickEdit: index => { void editQuickCmd(index); },
    quickDelete: deleteQuickCmd,
    newSession: machine => { void showProjectPicker(machine); },
    openSession: (session, machine) => { void openSession(session, machine); },
    killSession: (session, event, machine) => { void killSession(session, event, machine); },
    retryMachine,
    selectProject,
    agentRemove: command => { void removeAgent(command); },
    createAgentSession: createSessionWithAgent,
    agentToggle: (command, enabled) => { void toggleAgentEnabled(command, enabled); },
    toggleGrid: (session, machine, event) => {
      const adding = !isSessionInGrid(session, machine);
      toggleGrid(session, machine, event);
      if (adding && isSessionInGrid(session, machine)) revealWorkspaceTerminals();
    },
    setSessionCardView,
    machineGroupCollapse: updateMachineGroupCollapse,
  });

  // Header
  on("session-chip", "click", () => toggleDrawer());
  on("gear-btn", "click", () => showSettings());
  bindSessionOrderEvents({
    move: moveSessionCard,
    beginGroupMove: (moving, card) => {
      const invoker = card.querySelector<HTMLElement>(".organize-btn");
      const options = invoker && organizationMoveOptions(moving.sessionId, moving.machineUrl, invoker);
      if (!options) return null;
      return target => {
        const destination = target.dataset.group || null;
        const inventory = state.lastSessionGroups.find(group => (group.machine.url || "") === moving.machineUrl)?.sessions ?? [];
        if (!options.isCurrent() || !target.isConnected || target.dataset.machine !== moving.machineUrl || target.dataset.groupKind !== "group"
          || options.initial.group === destination || !projectSessionGroups(inventory, projectDelegationSessions(inventory)).some(group => group.kind === "group" && group.label === destination)) return;
        showOrganizationEditor({ ...options, destination });
      };
    },
    moveByOffset: moveSessionCardByOffset,
    reset: resetSessionCardOrder,
    setDragActive: active => { sidebarSessionOrderDragActive = active; },
  });
  machineGroupEventController = bindMachineGroupEvents({
    move: moveMachineGroupRelative,
    setDragActive: active => { sidebarMachineGroupDragActive = active; },
  });

  // Delegation workspace
  on("delegation-focus-back", "click", () => returnToDelegationGrid());
  const layoutPicker = $("workspace-terminal-layout") as HTMLSelectElement | null;
  layoutPicker?.addEventListener("change", () => {
    selectWorkspaceTerminalLayout(layoutPicker.value);
  });

  // Drawer / overlays
  on("drawer-backdrop", "click", () => closeDrawer());

  // Expanded toolbar
  on("expanded-settings-btn", "click", () => showSettings());
  on("expanded-collapse-btn", "click", () => $("sidebar-expand-btn")?.click());

  // Project picker
  document.addEventListener("keydown", handlePickerKeyboardNavigation);
  const pickerCancel = document.querySelector("#projects-view .picker-cancel-btn");
  if (pickerCancel) pickerCancel.addEventListener("click", () => { returnFromProjectPicker(); });
  on("new-project-create", "click", () => selectNewProject());
  const openFolderAction = document.getElementById("open-folder-action");
  openFolderAction?.addEventListener("click", () => openDirectoryBrowser(openFolderAction, "open"));
  const createProjectAction = document.getElementById("create-project-action");
  createProjectAction?.addEventListener("click", () => {
    showCreateProjectPanel(document.getElementById("new-project-create-name"));
  });
  on("directory-browser-back", "click", () => returnFromDirectoryBrowser());
  on("create-project-back", "click", () => {
    showProjectPickerPanel("projects", createProjectAction);
  });
  const changeParent = document.getElementById("directory-create-change-parent");
  changeParent?.addEventListener("click", () => openDirectoryBrowser(changeParent, "create-parent"));
  on("directory-browser-select", "click", () => selectBrowsedDirectory());
  document.getElementById("directory-browser-path-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = document.getElementById("directory-browser-path") as HTMLInputElement;
    const path = input.value;
    if (!path.trim()) {
      input.focus({ preventScroll: true });
      return;
    }
    void loadDirectoryBrowser(path, document.activeElement === input);
  });

  // Agent picker (read-only — add/remove/toggle moved to Settings)
  const agentBackBtn = document.querySelector("#agent-view .picker-cancel-btn");
  if (agentBackBtn) agentBackBtn.addEventListener("click", () => showView("projects"));

  // Settings
  on("settings-back-btn", "click", () => returnFromSettingsWithFocus());
  const discoverBtn = document.querySelector(".discover-btn");
  if (discoverBtn) discoverBtn.addEventListener("click", () => discoverMachines());
  on("mobile-discover", "click", () => discoverMachines(document.getElementById("mobile-discover-status")));

  // Settings toggles
  on("setting-animations", "change", function(this: HTMLInputElement) { toggleSetting("animations", this.checked); });
  on("setting-haptics", "change", function(this: HTMLInputElement) { toggleSetting("haptics", this.checked); });
  on("setting-notifications", "change", function(this: HTMLInputElement) { toggleSetting("notifications", this.checked); });
  on("setting-quiet-alert-mode", "change", saveQuietAlertSettings);
  on("setting-quiet-alert-duration", "change", saveQuietAlertSettings);
  on("setting-enterSends", "change", function(this: HTMLInputElement) { toggleSetting("enterSends", this.checked); });
  on("setting-holdToSend", "change", function(this: HTMLInputElement) { toggleSetting("holdToSend", this.checked); });
  on("setting-debugPanel", "change", function(this: HTMLInputElement) { toggleSetting("debugPanel", this.checked); toggleDebugPanel(); });
  on("setting-extensionSafeMode", "change", function(this: HTMLInputElement) {
    toggleSetting("extensionSafeMode", this.checked);
    widgetManager.render();
    document.dispatchEvent(new Event("wolfpack-extension-scope-change"));
  });

  // Term font size buttons
  document.querySelectorAll(".term-size-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const size = (btn as HTMLElement).dataset.size;
      if (size) toggleSetting("termFontSize", size);
    });
  });

  // Term font family buttons
  document.querySelectorAll(".term-font-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const font = (btn as HTMLElement).dataset.font;
      if (font) toggleSetting("termFont", font);
    });
  });
  // Quick commands
  on("add-quick-cmd-btn", "click", () => addQuickCmd());

  document.getElementById("settings-section-nav")?.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const link = target.closest<HTMLAnchorElement>("a[href^='#settings-']");
    if (!link) return;
    event.preventDefault();
    revealSettingsSection(link.hash.slice(1));
  });

  // Debug reset
  const debugResetBtn = document.querySelector(".debug-reset-btn");
  if (debugResetBtn) debugResetBtn.addEventListener("click", () => { wpMetrics.reset(); renderDebugPanel(); });

}

bindHtmlEventListeners();

initGridDeps({
  showView, openSession, initTerminal,
  // Entering grid mode: cells attach their own viewers.
  destroyTerminal: () => {
    destroyTerminal();
    evictParkedSingleTerminals();
  },
  backToSessions, renderSidebar,
  createPtyTerminalController, createConflictOverlay,
  sessionIdFor: (session, machine) => pinnedSessionInspectionTarget(session, machine)?.sessionId ?? null,
  termTarget: () => state.termTarget,
  acknowledge: acknowledgeRuntimeState,
  inspectSession,
  showNotice: (title, message) => { void showAppDialog({ title, message, confirmLabel: "Close", cancelLabel: null }); },
  canUseWasmTerminal,
  isGhosttyRendererReady: () => ghosttyRendererReady,
  ensureGridIsolation,
  focusDelegationSession,
  leaveDelegationWorkspace: leaveDelegationWorkspaceForManualGrid,
  terminalMachineLabel,
  invalidateMachineSessions,
});

const workspaceTerminalLayouts = new TerminalLayoutRegistry();
initWorkspaceTerminalLayouts(workspaceTerminalLayouts);
const workspaceLayoutPicker = document.getElementById("workspace-terminal-layout") as HTMLSelectElement | null;
if (workspaceLayoutPicker) workspaceLayoutPicker.value = workspaceTerminalLayouts.selectedId;
const widgetVisibility = new WidgetVisibility(localStorage);
const widgetLayout = new WidgetLayout(localStorage, loadWorkspaceShellPreferences(localStorage).panelPlacement);
let extensionHost: ExtensionHost | null = null;
const workspaceShell = createWorkspaceShell({
  onTerminalGeometryChange: () => scheduleGridStabilizedFit(),
  onWidgetPresentationChange: presentation => { if (extensionHost?.setPresentation(presentation)) extensionHost.select(); },
  onReset: () => extensionHost?.resetWorkspaceLayout(),
});
let desktopChooser = isDesktop();
window.addEventListener("resize", () => {
  scheduleGridStabilizedFit();
  if (desktopChooser !== isDesktop()) {
    desktopChooser = isDesktop();
    if (desktopChooser) {
      initSidebar(); // A page first opened on mobile has no sidebar handlers yet.
      renderSidebar();
    } else {
      syncSessionChooserOwnership();
    }
  }
  renderSessionListFromState(); // Refresh viewport-specific headers and attention chrome.
});

document.getElementById("inbox-home")?.addEventListener("click", backToSessions);
importBundle<typeof import("./inbox")>("inbox").then(module => {
  inbox = module.createInbox({
    badge: continuationBadgeHtml,
    api, compareSessionAttention, fetchApi, importBundle, killSession, refreshMachineSessions,
    sessionAttention, sessionRequest, sessionRuntimeState, sessionRuntimeUi, showAppDialog,
    groups: () => state.lastSessionGroups,
    current: () => {
      if (state.currentView !== "terminal") return null;
      const panes = activeGridTerminalSessions();
      const target = panes ? panes[panes === state.gridSessions ? state.gridFocusIndex : state.delegationGridFocusIndex] : state.termTarget;
      return target?.sessionId ? { machine: target.machine || "", sessionId: target.sessionId } : null;
    },
    // Previews update in the background. Only explicit inspection may prompt for credentials.
    snapshot: (id, machine, signal) => requestSnapshot(id, machine, signal, false),
    inspect: (target, invoker) => sessionInspector.open(target, invoker),
    open: openSession,
    acknowledge: acknowledgeRuntimeState,
    refresh: loadSessions,
  });
}).catch(error => {
  console.error("Could not load the Inbox", error);
  inbox = null; // Ordinary terminal actions remain available if the enhancement failed.
}).finally(renderSessionListFromState);

/** Explicit terminal navigation must also select its dock tab; geometry alone cannot reveal it. */
function revealWorkspaceTerminals(): void {
  if (!isDesktop() || state.currentView !== "terminal") return;
  if (workspaceShell?.preferences.fullView === "context") workspaceShell.focusPanel(null);
  // A saved widget tab can arrive after the native panel, when its catalog finishes loading.
  const saved = widgetLayout.preferences.selected[widgetLayout.area(TERMINALS_PANEL)];
  if (document.getElementById("workspace-terminal-region")?.hidden || (saved && saved !== TERMINALS_PANEL)) extensionHost?.select(TERMINALS_PANEL);
}

function selectedExtensionScope(): { readonly sessionId: string | null; readonly unavailable?: string } | null {
  const delegationGrid = state.activeDelegationRoot && !state.focusedDelegationSession;
  const manualGrid = !delegationGrid && isGridActive();
  const grid = delegationGrid
    ? state.delegationGridSessions[state.delegationGridFocusIndex]
    : manualGrid ? state.gridSessions[state.gridFocusIndex] : undefined;
  return resolveWorkspaceExtensionScope({
    workspaceActive: state.currentView === "terminal",
    activeSurface: delegationGrid ? "delegation-grid" : manualGrid ? "manual-grid" : "single",
    selectedGridPane: grid ? { sessionId: grid.sessionId, machine: grid.machine || "" } : undefined,
    singleTerminal: state.termTarget,
  }, LOCAL_MACHINE_IDENTITY);
}

const extensionHostContainer = document.getElementById("workspace-context-container");
extensionHost = extensionHostContainer ? new ExtensionHost({
  container: extensionHostContainer,
  scope: selectedExtensionScope,
  accessPrompt: createExtensionAccessPrompt(document.getElementById("workspace-extension-access"), scheduleGridStabilizedFit),
  resolvePeer: machine => {
    const peer = tailnetPeers.entries().find(entry => entry.identity === machine);
    return peer?.status === "ready" && peer.origin
      ? { identity: machine, status: "ready", origin: peer.origin, displayName: peer.displayName }
      : undefined;
  },
  safeMode: () => wpSettings.extensionSafeMode,
  widgetVisible: item => widgetVisibility.isVisible(item),
  widgetLayout,
  nativePanels: [
    { id: TERMINALS_PANEL, title: "Terminal grid", element: document.getElementById("workspace-terminal-region")! },
    { id: SESSIONS_PANEL, title: "Sessions", element: document.getElementById("desktop-sidebar")! },
  ],
  onPanelGeometryChange: () => scheduleGridStabilizedFit(),
  onWidgetAreasChange: (areas, collapsed) => workspaceShell?.setPanelAreas(areas, collapsed),
  onWidgetFocus: area => workspaceShell?.focusPanel(area),
  composeTerminalInput: (sessionId, text) => {
    if (state.currentView !== "terminal" || isGridActive() || (state.activeDelegationRoot && !state.focusedDelegationSession) || selectedExtensionScope()?.sessionId !== sessionId) return false;
    msgInput.value = text;
    msgInput.dispatchEvent(new Event("input", { bubbles: true }));
    msgInput.focus();
    return true;
  },
  registerLayout: contribution => {
    const unregister = workspaceTerminalLayouts.register(contribution);
    const option = document.createElement("option");
    option.value = contribution.id;
    option.textContent = contribution.title;
    workspaceLayoutPicker?.append(option);
    if (workspaceTerminalLayouts.selectedId === contribution.id) {
      if (workspaceLayoutPicker) workspaceLayoutPicker.value = contribution.id;
      selectWorkspaceTerminalLayout(contribution.id);
    }
    return options => {
      option.remove();
      unregister(options);
      if (workspaceLayoutPicker) workspaceLayoutPicker.value = workspaceTerminalLayouts.selectedId;
      // Page teardown preserves the saved qualified preference for the next
      // verified catalog load; no dying-page geometry update may overwrite it.
      if (!options?.preservePreference) selectWorkspaceTerminalLayout(workspaceTerminalLayouts.selectedId);
    };
  },
  onCatalogReady: () => {
    extensionHost?.select();
    if (!workspaceTerminalLayouts.finalizeRestoration()) return;
    if (workspaceLayoutPicker) workspaceLayoutPicker.value = workspaceTerminalLayouts.selectedId;
    selectWorkspaceTerminalLayout(workspaceTerminalLayouts.selectedId);
  },
}) : null;
if (workspaceShell) extensionHost?.setPresentation(workspaceShell.widgetPresentation);
const workspaceDocking = createWorkspaceDocking({
  layout: widgetLayout,
  active: () => state.currentView === "terminal",
  sessionsPinned: () => state.sidebarPinned && !state.sessionsExpanded,
  panels: () => extensionHost?.availablePanels ?? [],
  setNativePanels: ids => extensionHost?.setNativePanels(ids),
  move: (id, area) => extensionHost?.moveWidget(id, area),
});
const widgetManager = createWidgetManager({ root: document.getElementById("settings-extensions")!, visibility: widgetVisibility, safeMode: () => wpSettings.extensionSafeMode });
document.getElementById("workspace-reopen-widgets")?.addEventListener("click", () => {
  if (isDesktop()) workspaceShell?.setPreferences({ contextCollapsed: false, fullView: "none" });
  extensionHost?.reopenWidgets();
});
const unsubscribeWidgetVisibility = widgetVisibility.subscribe(() => extensionHost?.syncWidgetVisibility());
const onWidgetStorage = (event: StorageEvent) => {
  if (event.storageArea === localStorage && (event.key === null || event.key.startsWith(WIDGET_VISIBILITY_PREFIX))) widgetVisibility.changed();
};
window.addEventListener("storage", onWidgetStorage);
document.addEventListener("wolfpack-extension-scope-change", () => {
  workspaceDocking.sync();
  if (state.currentView !== "terminal") workspaceShell?.closeMobileView();
  void extensionHost?.refresh();
});
window.addEventListener("pagehide", event => {
  if (!(event as PageTransitionEvent).persisted) {
    widgetManager.dispose();
    workspaceDocking.dispose();
    unsubscribeWidgetVisibility();
    window.removeEventListener("storage", onWidgetStorage);
    extensionHost?.dispose();
  }
});
void extensionHost?.refresh();

initSettings();
// Keep both filter bars mounted so changes in the queue never replace a focused button.
document.getElementById("sidebar-session-filter")!.append(document.querySelector(".session-card-view-filter")!.cloneNode(true));
syncSessionCardViewControls();
purgeLegacyTerminalRecoverySnapshots();
renderCmdPalette();
initSidebar(); // Init sidebar early so pin/expand/hover handlers are ready
const initialSettingsSection = settingsSectionFromHash();
if (initialSettingsSection) {
  void showSettings().then(() => revealSettingsSection(initialSettingsSection, false));
} else {
  showView("sessions", true, false);
}
void loadSessions();
tailnetDiscoveryAutoRefresh.sync(true);
scheduleGhosttyPrewarm();

// Unregister stale service workers but keep our push SW
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.getRegistrations().then(regs => {
    regs.forEach(r => {
      if (r.active?.scriptURL === `${location.origin}/sw.js`) return;
      r.unregister();
    });
  });
}

function serializeTerminalTailForTest(container: HTMLElement, maxLines: number): string {
  const controller = container.id === "desktop-terminal-container"
    ? state.terminalController
    : [...state.gridSessions, ...state.delegationGridSessions]
      .find((session) => session._cellElement === container)?.controller;
  return controller?.term ? serializeXtermTail(controller.term, maxLines) : "";
}

Object.defineProperty(window, "__wolfpackTest", {
  value: Object.freeze({ serializeTerminalTail: serializeTerminalTailForTest }),
  writable: false,
  configurable: false,
});
