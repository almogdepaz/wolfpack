import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createLogger, errMsg } from "../log.js";
import { readValidatedJsonFile, writePrivateJsonFile } from "../persistence.js";
import { disableRepositories, RestrictedPiError, type ProjectBaseline } from "./restricted-pi.js";

const log = createLogger("server");
const IDENTITY = /^\d{1,20}:\d{1,20}$/;
/** Pause between checks of one project; a slow scan waits longer, so it uses at most ~5% of one core. */
const CHECK_INTERVAL_MS = 5_000;
const CHECK_COST_FACTOR = 20;
/** After the session, a project that cannot be fully checked is retried less and less often. */
const MAX_RETRY_MS = 5 * 60_000;
/** Without a live session, this many clean checks in a row finish a project: a dying sandbox may still write. */
const FINAL_CLEAN_CHECKS = 2;
/** Paths kept for the closing notice; `total` has the true count. */
const MAX_SAVED_PATHS = 100;
/**
 * A create request whose reply was lost can still start a session later. Until this long after an
 * unconfirmed launch, a missing session proves nothing. The broker answers creates within 10 s.
 */
const UNCONFIRMED_MS = 60_000;
const NO_BROKER = "Restricted Pi: the broker did not say whether this project already has a session. Try again.";
const IN_USE = "This project already has a restricted session. Stop it before starting another.";
const STILL_CHECKING = "Restricted Pi: the previous session's files in this project are still being checked for Git repositories. Try again shortly; if this repeats, see the server log.";

interface GuardedProject extends ProjectBaseline { readonly projectDir: string; readonly disabled: readonly string[]; readonly total: number;
  /** Set until the broker confirms the launch: when a still missing session means it never started. */
  readonly unconfirmedUntil?: number }

/** `disabled`: renamed HEAD files. `finished`: no more checks, so restoring is safe. `incomplete`: needs the owner. */
export interface RestrictedGitNotice {
  readonly kind: "disabled" | "finished" | "incomplete";
  readonly projectDir: string;
  readonly heads: readonly string[];
  readonly total: number;
}
type Admit = (baseline: ProjectBaseline) => Promise<void>;

function isGuardedProject(value: unknown): value is GuardedProject {
  if (!value || typeof value !== "object") return false;
  const { projectDir, root, repositories, disabled, total, unconfirmedUntil } = value as Record<string, unknown>;
  return typeof projectDir === "string" && isAbsolute(projectDir) && typeof root === "string" && IDENTITY.test(root)
    && Array.isArray(repositories) && repositories.every(id => typeof id === "string" && IDENTITY.test(id))
    && Array.isArray(disabled) && disabled.every(path => typeof path === "string")
    && (unconfirmedUntil === undefined || Number.isSafeInteger(unconfirmedUntil))
    && Number.isSafeInteger(total) && (total as number) >= disabled.length;
}

/** One project's checks run one at a time; projects never wait for each other. */
interface ProjectState { queue: Promise<unknown>; launching: boolean; clean: number; incomplete: number; timer?: ReturnType<typeof setTimeout> }

/**
 * Git runs commands named in a repository's config, even for `git status`. A restricted session can write
 * anywhere in its project, so it can create a repository there under any name. This guard disables every
 * repository that did not exist at launch by renaming its HEAD, which Git needs to recognize it. The
 * metadata of those that did exist is read-only in the sandbox; their identities, and the project's own,
 * are saved before the session starts, so a restarted server keeps the same baseline and never touches
 * another folder that later takes the project's path. The project's root .git is masked and never touched.
 */
export class RestrictedGitGuard {
  private readonly projects = new Map<string, ProjectState>();
  private stopped = false;

  constructor(private readonly options: {
    directory: string;
    /** Projects with a live restricted session; undefined when the broker cannot say. */
    live: () => Promise<ReadonlySet<string> | undefined>;
    notify: (notice: RestrictedGitNotice) => void;
  }) {}

  /**
   * Starts a session: `start` must admit the launch scan's baseline before the sandbox runs Pi. Only one
   * session per project: a baseline taken while another one can write would trust what that one created.
   * When `start` fails with an error that `neverRan` recognizes, the project is released at once.
   */
  async launch<T>(projectDir: string, start: (admit: Admit) => Promise<T>, neverRan: (error: unknown) => boolean = () => false): Promise<T> {
    const state = this.state(projectDir);
    if (state.launching) throw new RestrictedPiError(IN_USE);
    state.launching = true;
    try {
      await this.release(projectDir);
      let admitted = false;
      try {
        const result = await start(({ root, repositories }) => this.exclusive(state, async () => {
          mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
          this.write({ projectDir, root, repositories, disabled: [], total: 0, unconfirmedUntil: Date.now() + UNCONFIRMED_MS });
          state.clean = state.incomplete = 0;
          admitted = true;
        }));
        // No check runs while launching, so nothing else changes this record.
        const record = admitted ? this.read(projectDir) : undefined;
        if (record) this.write({ ...record, unconfirmedUntil: undefined });
        return result;
      } catch (error) {
        if (admitted && neverRan(error)) this.forget(projectDir);
        throw error;
      }
    } finally {
      state.launching = false;
      this.resume();
    }
  }

  /** Before a launch: no live session, and the previous one's final checks are complete. */
  private async release(projectDir: string): Promise<void> {
    const live = await this.options.live().catch(() => undefined);
    if (!live) throw new RestrictedPiError(NO_BROKER);
    if (live.has(projectDir)) throw new RestrictedPiError(IN_USE);
    for (let i = 0; i <= FINAL_CLEAN_CHECKS && this.guarded(projectDir); i++) await this.checkProject(projectDir, true);
    if (this.guarded(projectDir)) throw new RestrictedPiError(STILL_CHECKING);
  }

  /** Checks every guarded project once. */
  async check(): Promise<void> {
    await Promise.all(this.records().map(({ projectDir }) => this.checkProject(projectDir)));
  }

  /** Checks in the background while any project is guarded, including those left by an earlier server. */
  resume(): void {
    for (const { projectDir } of this.records()) this.schedule(projectDir, 0);
  }

  stop(): void {
    this.stopped = true;
    for (const { timer } of this.projects.values()) clearTimeout(timer);
  }

  private schedule(projectDir: string, delay: number): void {
    const state = this.state(projectDir);
    if (this.stopped || state.timer) return;
    state.timer = setTimeout(async () => {
      const started = performance.now();
      await this.checkProject(projectDir);
      state.timer = undefined;
      if (!this.guarded(projectDir)) return;
      const pause = Math.max(CHECK_INTERVAL_MS, CHECK_COST_FACTOR * (performance.now() - started));
      this.schedule(projectDir, state.incomplete ? Math.min(MAX_RETRY_MS, pause * 2 ** Math.min(state.incomplete, 10)) : pause);
    }, delay);
    state.timer.unref?.();
  }

  /** `releasing`: called by the launch itself, which has not admitted anything yet. */
  private checkProject(projectDir: string, releasing = false): Promise<void> {
    const state = this.state(projectDir);
    return this.exclusive(state, async () => {
      // Read before scanning: a session that ends during the scan still gets its final checks.
      const live = await this.options.live().catch(() => undefined);
      const record = this.read(projectDir);
      if (!record || (state.launching && !releasing)) return;
      const ended = live !== undefined && !live.has(projectDir) && Date.now() >= (record.unconfirmedUntil ?? 0);
      let result: Awaited<ReturnType<typeof this.disable>>;
      try {
        result = await this.disable(record);
      } catch (error) {
        log.warn("restricted project repository check failed; will retry", { projectDir, error: errMsg(error) });
        result = "incomplete";
      }
      state.clean = ended && result === "clean" ? state.clean + 1 : 0;
      if (result === "replaced" && ended) this.abandon(projectDir);
      else if (result === "incomplete" && ended) {
        // Never counted as clean. Tell the owner once and keep trying.
        if (++state.incomplete === FINAL_CLEAN_CHECKS) this.notify({ kind: "incomplete", projectDir, heads: [], total: 0 });
      } else state.incomplete = 0;
      if (state.clean < FINAL_CLEAN_CHECKS) return;
      this.forget(projectDir);
      if (record.total) this.notify({ kind: "finished", projectDir, heads: record.disabled, total: record.total });
    }).catch(error => log.warn("restricted project record failed", { projectDir, error: errMsg(error) }));
  }

  /** The admitted folder is gone from its path. Never act on what is there now; tell the owner. */
  private abandon(projectDir: string): void {
    log.warn("restricted project was moved or replaced before its final repository check", { projectDir });
    this.notify({ kind: "incomplete", projectDir, heads: [], total: 0 });
    this.forget(projectDir);
  }

  private async disable(record: GuardedProject): Promise<"clean" | "disabled" | "incomplete" | "replaced"> {
    const { projectDir } = record;
    const { replaced, disabled, total, unchecked } = await disableRepositories(projectDir, record);
    if (replaced) return "replaced";
    if (total) {
      log.warn("disabled Git repositories created during a restricted session", { projectDir, heads: disabled, total });
      this.write({ ...record, disabled: [...record.disabled, ...disabled].slice(0, MAX_SAVED_PATHS), total: record.total + total });
      this.notify({ kind: "disabled", projectDir, heads: disabled, total });
    }
    if (unchecked) log.warn("restricted project has folders that could not be checked for repositories", { projectDir, unchecked });
    return unchecked ? "incomplete" : total ? "disabled" : "clean";
  }

  private notify(notice: RestrictedGitNotice): void {
    try { this.options.notify(notice); }
    catch (error) { log.warn("restricted repository notice failed", { error: errMsg(error) }); }
  }

  private state(projectDir: string): ProjectState {
    let state = this.projects.get(projectDir);
    if (!state) this.projects.set(projectDir, state = { queue: Promise.resolve(), launching: false, clean: 0, incomplete: 0 });
    return state;
  }

  private exclusive<T>(state: ProjectState, run: () => Promise<T>): Promise<T> {
    const result = state.queue.then(run);
    state.queue = result.catch(() => undefined);
    return result;
  }

  private file(projectDir: string): string {
    return join(this.options.directory, `${createHash("sha256").update(projectDir).digest("hex").slice(0, 32)}.json`);
  }

  private read(projectDir: string): GuardedProject | undefined {
    return readValidatedJsonFile(this.file(projectDir), "restricted project", isGuardedProject) ?? undefined;
  }

  private write(record: GuardedProject): void {
    writePrivateJsonFile(this.file(record.projectDir), record);
  }

  private forget(projectDir: string): void {
    rmSync(this.file(projectDir), { force: true });
  }

  private guarded(projectDir: string): boolean {
    return this.records().some(record => record.projectDir === projectDir);
  }

  private records(): GuardedProject[] {
    let names: string[];
    try { names = readdirSync(this.options.directory); } catch { return []; }
    return names.filter(name => /^[0-9a-f]{32}\.json$/.test(name)).flatMap(name => {
      try {
        return readValidatedJsonFile(join(this.options.directory, name), "restricted project", isGuardedProject) ?? [];
      } catch (error) {
        log.warn("unreadable restricted project record", { name, error: errMsg(error) });
        return [];
      }
    });
  }
}
