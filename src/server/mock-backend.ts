/**
 * MockBackend — SessionBackend implementation for integration tests.
 *
 * Provides a fully controllable backend that can be injected via
 * createServerContext({ backend }). No real broker daemon needed.
 */
import type {
  SessionAttachLease,
  SessionBackend,
  PtyBackendMethods,
  SessionPromptBackendMethods,
  SessionLifecycleEvent,
  SessionLaunchOptions,
  SessionListFact,
  SessionPrefillOptions,
} from "./backend.js";
import { DuplicateSessionError } from "./backend.js";
import { SESSION_KILL_DISPOSITION, type SessionKillDisposition } from "./backend-contract.js";
import { SESSION_PROMPT_OUTCOME } from "../session-prompt-contract.js";
import { SESSION_SEND_DELIVERY, SESSION_SEND_OUTCOME } from "../session-send-contract.js";
import type {
  SessionSendObservationOptions,
  SessionSendObservationResult,
} from "../session-send-contract.js";
import type {
  SessionPromptWaitOptions,
  SessionPromptWaitResult,
} from "../session-prompt-contract.js";
import { stripAnsi } from "./strip-ansi.js";
import { trimRenderedPrefill } from "../broker/snapshot-render.js";
import { inferAgentKind } from "./session-identity.js";
import { CUSTOM_AGENT_KIND } from "../agent-kind.js";
import type { TaskWorkerLaunch } from "./task-worker-readiness.js";
import type {
  ParentSessionIdentity,
  PublicSessionIdentity,
} from "./session-identity.js";
import type { SessionInspectionResult } from "../session-status-contract.js";
import type { ProgramStatusRecord } from "../program-status-contract.js";
import { resolveSessionSelector } from "./session-selector.js";

export interface MockBackendOptions {
  sessions?: string[];
  capturePane?: (session: string) => Promise<string>;
  /** Hook called inside createSession before adding to set — use to simulate TOCTOU races. */
  onBeforeCreate?: (name: string) => void;
}

export class MockBackend implements SessionBackend, PtyBackendMethods, SessionPromptBackendMethods {
  private _sessions: Set<string>;
  private _outputSequences: Map<string, string>;
  private readonly _programStatus = new Map<string, ProgramStatusRecord>();
  private _capturePane: (session: string) => Promise<string>;
  private _onBeforeCreate: ((name: string) => void) | null;
  private readonly _parentSessions = new Map<string, ParentSessionIdentity>();
  private readonly _createdIdentities = new Map<string, PublicSessionIdentity>();
  /** Per-session alive override — when set, isSessionAlive() returns this
   *  instead of `_sessions.has(name)`. Used by tests to simulate a session
   *  that's listed (so WS upgrade passes) but whose backing process has
   *  already died (so attachStreamingBackend returns 4001). */
  private _aliveOverride = new Map<string, boolean>();

  /** Last arguments passed to createSession (name, cwd, cmd). */
  lastCreateArgs: {
    name: string;
    cwd: string;
    cmd: string | undefined;
    agentKind?: string;
    restricted?: true;
    chatgptApproval?: string;
    parentSession?: ParentSessionIdentity;
    model?: string;
    initialPrompt?: string;
    autonomous?: true;
    taskWorker?: TaskWorkerLaunch;
  } | null = null;
  /** Last arguments passed to resize (name, cols, rows). */
  lastResizeArgs: { name: string; cols: number; rows: number } | null = null;
  /** Last arguments passed to send (name, text, noEnter). */
  lastSendArgs: { name: string; text: string; noEnter: boolean | undefined } | null = null;
  /** Last arguments passed to sendAndObserveSubmission. */
  lastSendObservationArgs: { sessionId: string; options: SessionSendObservationOptions } | null = null;
  /** Result sendAndObserveSubmission reports for a live session; null reports `unverified`. */
  sendObservation: SessionSendObservationResult | null = null;
  /** Runs after the write, while sendAndObserveSubmission still observes. */
  duringSendObservation: (() => void | Promise<void>) | null = null;
  private readonly _outputSubscribers = new Map<string, Set<(data: Uint8Array) => void>>();
  private readonly _outputHistory = new Map<string, Array<{ seq: bigint; data: Uint8Array }>>();
  private _nextOutputSeq = 1n;
  private _onAfterPrefill: ((name: string, seq: bigint) => void) | null = null;

  constructor(opts: MockBackendOptions = {}) {
    this._sessions = new Set(opts.sessions ?? []);
    this._outputSequences = new Map([...this._sessions].map(name => [name, "0"]));
    this._capturePane = opts.capturePane ?? (async () => "");
    this._onBeforeCreate = opts.onBeforeCreate ?? null;
  }

  /** Override the session list at runtime (useful for per-test setup). */
  setSessions(sessions: string[]): void {
    this._sessions = new Set(sessions);
    this._outputSequences = new Map(sessions.map(name => [name, "0"]));
    for (const name of this._parentSessions.keys()) {
      if (!this._sessions.has(name)) this._parentSessions.delete(name);
    }
    for (const name of this._createdIdentities.keys()) {
      if (!this._sessions.has(name)) this._createdIdentities.delete(name);
    }
  }

  /** Override capturePane at runtime. */
  setCapturePane(fn: (session: string) => Promise<string>): void {
    this._capturePane = fn;
  }

  setOutputSequence(name: string, outputSequence: string | undefined): void {
    if (outputSequence === undefined) this._outputSequences.delete(name);
    else this._outputSequences.set(name, outputSequence);
  }

  setProgramStatus(name: string, record: ProgramStatusRecord | undefined): void {
    if (record === undefined) this._programStatus.delete(name);
    else this._programStatus.set(name, record);
  }

  setOnAfterPrefill(fn: ((name: string, seq: bigint) => void) | null): void {
    this._onAfterPrefill = fn;
  }

  async list(): Promise<string[]> {
    return Array.from(this._sessions);
  }

  async listSessionFacts(): Promise<SessionListFact[]> {
    const names = await this.list();
    const identities = await this.listIdentities();
    return names.map((name) => ({
      name,
      alive: this.isSessionAlive(name),
      ...(this._outputSequences.get(name) !== undefined && {
        outputSequence: this._outputSequences.get(name),
      }),
      ...(identities[name] && { identity: identities[name] }),
      ...(this._programStatus.has(name) && { programStatus: this._programStatus.get(name) }),
    }));
  }

  async listIdentities(): Promise<Record<string, PublicSessionIdentity>> {
    const now = new Date(0).toISOString();
    const out: Record<string, PublicSessionIdentity> = {};
    for (const name of this._sessions) {
      const created = this._createdIdentities.get(name);
      out[name] = created ?? {
        wolfpackSessionId: `mock:${name}`,
        wolfpackSessionName: name,
        projectPath: "",
        agentKind: CUSTOM_AGENT_KIND,
        createdAt: now,
        updatedAt: now,
        ...(this._parentSessions.get(name) && { parentSession: this._parentSessions.get(name) }),
      };
    }
    return out;
  }

  async inspectSession(selector: string, options?: { exactId: true }): Promise<SessionInspectionResult> {
    const identities = await this.listIdentities();
    const activeNames = [...this._sessions];
    // An exact lookup only admits the named row when its ID actually matches.
    const resolved = resolveSessionSelector(selector, options?.exactId
      ? activeNames.filter(name => identities[name]?.wolfpackSessionId === selector)
      : activeNames, identities);
    if (!resolved.ok) return resolved;
    return {
      ok: true,
      session: resolved.name,
      sessionId: resolved.identity.wolfpackSessionId,
      projectPath: resolved.identity.projectPath,
      harness: resolved.identity.agentKind,
      ...(resolved.identity.restricted && { restricted: resolved.identity.restricted }),
      alive: this.isSessionAlive(resolved.name),
      ...(resolved.identity.parentSession && {
        parentSession: {
          session: resolved.identity.parentSession.wolfpackSessionName,
          sessionId: resolved.identity.parentSession.wolfpackSessionId,
        },
      }),
    };
  }

  /** Set hook called inside createSession before adding to set. */
  setOnBeforeCreate(fn: ((name: string) => void) | null): void {
    this._onBeforeCreate = fn;
  }

  async createSession(
    name: string,
    cwd: string,
    cmd: string | undefined,
    _loadSettings: () => { agentCmd: string },
    options?: SessionLaunchOptions,
  ): Promise<PublicSessionIdentity> {
    this.lastCreateArgs = {
      name,
      cwd,
      cmd,
      agentKind: options?.agentKind ?? inferAgentKind(cmd),
      parentSession: options?.parentSession,
      ...(options?.restricted && { restricted: options.restricted }),
      ...(options?.chatgptApproval && { chatgptApproval: options.chatgptApproval }),
      ...(options?.model !== undefined && { model: options.model }),
      initialPrompt: options?.initialPrompt,
      ...(options?.autonomous && { autonomous: true }),
      ...(options?.taskWorker !== undefined && { taskWorker: options.taskWorker }),
    };
    if (this._onBeforeCreate) this._onBeforeCreate(name);
    if (this._sessions.has(name)) {
      throw new DuplicateSessionError(name);
    }
    this._sessions.add(name);
    this._outputSequences.set(name, "0");
    if (options?.parentSession) this._parentSessions.set(name, options.parentSession);
    const now = new Date(0).toISOString();
    const identity: PublicSessionIdentity = {
      wolfpackSessionId: `mock:${name}`,
      wolfpackSessionName: name,
      projectPath: cwd,
      agentKind: options?.agentKind ?? inferAgentKind(cmd),
      createdAt: now,
      updatedAt: now,
      ...(options?.restricted && { restricted: options.restricted }),
      ...(options?.parentSession && { parentSession: options.parentSession }),
    };
    this._createdIdentities.set(name, identity);
    return identity;
  }

  async killSession(name: string): Promise<void> {
    this._sessions.delete(name);
    this._createdIdentities.delete(name);
    this._outputSequences.delete(name);
    this._parentSessions.delete(name);
  }

  async killSessionById(sessionId: string): Promise<SessionKillDisposition> {
    const name = [...this._sessions].find((candidate) => `mock:${candidate}` === sessionId);
    if (name === undefined) return SESSION_KILL_DISPOSITION.ALREADY_GONE;
    await this.killSession(name);
    return SESSION_KILL_DISPOSITION.KILLED;
  }

  async hasSession(name: string): Promise<boolean> {
    return this._sessions.has(name);
  }

  async capturePane(name: string): Promise<string> {
    if (!this._sessions.has(name)) return "";
    return stripAnsi(await this._capturePane(name));
  }

  async captureSessionSnapshotById(sessionId: string): Promise<{
    readonly session: string;
    readonly sessionId: string;
    readonly text: string;
    readonly capturedAtMs: number;
    readonly cols: number;
    readonly rows: number;
  }> {
    const identities = await this.listIdentities();
    const identity = Object.values(identities).find((candidate) => candidate.wolfpackSessionId === sessionId);
    if (!identity || !this._sessions.has(identity.wolfpackSessionName)) {
      throw new Error("unknown session");
    }
    return {
      session: identity.wolfpackSessionName,
      sessionId,
      text: await this.capturePane(identity.wolfpackSessionName),
      capturedAtMs: Date.now(),
      cols: 80,
      rows: 24,
    };
  }

  async resize(name: string, cols: number, rows: number): Promise<void> {
    this.lastResizeArgs = { name, cols, rows };
  }

  async send(name: string, text: string, noEnter?: boolean): Promise<void> {
    this.lastSendArgs = { name, text, noEnter };
  }

  async sendAndObserveSubmission(
    sessionId: string,
    options: SessionSendObservationOptions,
  ): Promise<SessionSendObservationResult> {
    this.lastSendObservationArgs = { sessionId, options };
    const identity = Object.values(await this.listIdentities()).find(
      candidate => candidate.wolfpackSessionId === sessionId,
    );
    if (!identity || !this._sessions.has(identity.wolfpackSessionName)) {
      return {
        delivery: SESSION_SEND_DELIVERY.NOT_DELIVERED,
        outcome: SESSION_SEND_OUTCOME.NOT_DELIVERED,
        reason: SESSION_PROMPT_OUTCOME.TARGET_UNAVAILABLE,
        observedMs: 0,
      };
    }
    if (options.writeGuard && !await options.writeGuard(this._programStatus.get(identity.wolfpackSessionName))) {
      return {
        delivery: SESSION_SEND_DELIVERY.NOT_DELIVERED,
        outcome: SESSION_SEND_OUTCOME.NOT_DELIVERED,
        reason: SESSION_PROMPT_OUTCOME.TARGET_UNAVAILABLE,
        observedMs: 0,
        writeRefused: true,
      };
    }
    await this.send(identity.wolfpackSessionName, options.text, options.noEnter);
    if (!options.noEnter) options.onSubmitWritten?.();
    await this.duringSendObservation?.();
    return this.sendObservation ?? {
      delivery: SESSION_SEND_DELIVERY.UNVERIFIED,
      outcome: SESSION_SEND_OUTCOME.UNVERIFIED,
      observedMs: 0,
    };
  }

  async promptAndWaitForOutput(
    sessionId: string,
    options: SessionPromptWaitOptions,
  ): Promise<SessionPromptWaitResult> {
    const identities = await this.listIdentities();
    const identity = Object.values(identities).find(
      candidate => candidate.wolfpackSessionId === sessionId,
    );
    if (!identity || !this._sessions.has(identity.wolfpackSessionName)) {
      const replacement = options.sessionName !== undefined
        && identities[options.sessionName]?.wolfpackSessionId !== undefined
        && identities[options.sessionName]?.wolfpackSessionId !== sessionId;
      return {
        outcome: replacement
          ? SESSION_PROMPT_OUTCOME.TARGET_REPLACED
          : SESSION_PROMPT_OUTCOME.TARGET_UNAVAILABLE,
        outputBoundarySeq: null,
      };
    }

    const name = identity.wolfpackSessionName;
    const outputBoundarySeq = (this._nextOutputSeq - 1n).toString();
    const decoder = new TextDecoder();
    let buffer = "";
    return await new Promise((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;
      const finish = (outcome: SessionPromptWaitResult["outcome"]): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe?.();
        resolve({ outcome, outputBoundarySeq });
      };
      const timer = setTimeout(
        () => finish(SESSION_PROMPT_OUTCOME.TIMED_OUT),
        options.timeoutMs,
      );
      unsubscribe = this.onSessionData(name, (data) => {
        buffer += decoder.decode(data, { stream: true });
        if (buffer.includes(options.outputContains)) {
          finish(SESSION_PROMPT_OUTCOME.MATCHED);
        }
      }, { onSubscribeError: () => finish(SESSION_PROMPT_OUTCOME.BACKEND_UNAVAILABLE) });
      if (!unsubscribe) {
        finish(SESSION_PROMPT_OUTCOME.TARGET_UNAVAILABLE);
        return;
      }
      void this.send(name, options.prompt, options.noEnter);
    });
  }

  async sendKey(): Promise<void> {
    // no-op in mock
  }

  sessionDir(): string | undefined {
    return undefined;
  }

  async cleanupOrphans(): Promise<void> {
    // no-op in mock
  }

  // ── Streaming attach surface (PtyBackendMethods) ──
  // websocket.ts casts the streaming backend and calls these directly.
  // MockBackend provides no-op/stub versions so WS-attach tests don't crash.

  terminalSessionId(name: string): string | undefined {
    return this.isSessionAlive(name) ? `mock:${name}` : undefined;
  }

  isSessionAlive(name: string): boolean {
    const override = this._aliveOverride.get(name);
    if (override !== undefined) return override;
    return this._sessions.has(name);
  }

  /** Force isSessionAlive(name) to return `alive`. Pass `null` to clear. */
  setSessionAlive(name: string, alive: boolean | null): void {
    if (alive === null) this._aliveOverride.delete(name);
    else this._aliveOverride.set(name, alive);
  }

  onSessionData(
    name: string,
    cb: (data: Uint8Array) => void,
    opts: { sinceSeq?: bigint; onSubscribeError: (err: unknown) => void },
  ): (() => void) | null {
    if (!this._sessions.has(name)) return null;
    if (opts.sinceSeq !== undefined) {
      for (const event of this._outputHistory.get(name) ?? []) {
        if (event.seq > opts.sinceSeq) queueMicrotask(() => cb(event.data));
      }
    }
    let subscribers = this._outputSubscribers.get(name);
    if (!subscribers) {
      subscribers = new Set();
      this._outputSubscribers.set(name, subscribers);
    }
    subscribers.add(cb);
    return () => {
      const current = this._outputSubscribers.get(name);
      if (!current) return;
      current.delete(cb);
      if (current.size === 0) this._outputSubscribers.delete(name);
    };
  }

  emitSessionData(name: string, text: string): void {
    const data = new TextEncoder().encode(text);
    const seq = this._nextOutputSeq++;
    this._outputSequences.set(name, seq.toString());
    const history = this._outputHistory.get(name) ?? [];
    history.push({ seq, data });
    this._outputHistory.set(name, history);
    for (const cb of this._outputSubscribers.get(name) ?? []) cb(data);
  }

  writeToTerminal(_name: string, _data: Buffer | string): boolean {
    return true;
  }

  async getSessionPrefill(name: string, _cols?: number, options?: SessionPrefillOptions): Promise<{ data: Buffer; seq?: bigint }> {
    const seq = this._nextOutputSeq - 1n;
    const captured = Buffer.from(this._sessions.has(name) ? stripAnsi(await this._capturePane(name)) : "");
    const data = options?.maxBytes === undefined ? captured : trimRenderedPrefill(captured, options.maxBytes);
    this._onAfterPrefill?.(name, seq);
    return { data, seq };
  }

  async beginSessionAttach(
    name: string,
    cols?: number,
    options?: SessionPrefillOptions,
    onResolved?: (id: string) => void,
  ): Promise<SessionAttachLease> {
    if (onResolved) {
      const identity = (await this.listIdentities())[name];
      if (identity) onResolved(identity.wolfpackSessionId);
    }
    const prefill = await this.getSessionPrefill(name, cols, options);
    let pending = true;
    return {
      kind: "legacy",
      prefill,
      activate: (cb, opts) => {
        if (!pending) return null;
        pending = false;
        return this.onSessionData(name, cb, { sinceSeq: prefill.seq, ...opts });
      },
      cancel: async () => { pending = false; },
    };
  }

  onSessionLifecycleById(_id: string, _cb: (event: SessionLifecycleEvent) => void): () => void {
    return () => {};
  }

  onSessionLifecycle(_name: string, _cb: (event: SessionLifecycleEvent) => void): (() => void) | null {
    return () => {};
  }
}
