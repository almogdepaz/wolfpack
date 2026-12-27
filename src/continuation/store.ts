import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_FILE_EXACT_TEMP_SUFFIX_PATTERN, writePrivateFile } from "../persistence.js";
import { ContinuationError, fitResolvedHistory, validateContinuation, type Continuation } from "./domain.js";

function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

interface StoreOptions { write?: (path: string, bytes: string) => void; now?: () => number }

/** One server-owned private ledger per continuation; uncertainty fences every result. */
export class ContinuationStore {
  private readonly records = new Map<string, Continuation>();
  // Expired objectives leave the active/list working set. Keep their immutable
  // file and identity for exact inspection and to reject successor refills.
  private readonly archived = new Set<string>();
  private readonly uncertain = new Set<string>();
  private readonly uncertainListeners = new Set<(id: string, error: unknown) => void>();
  onUncertain(listener: (id: string, error: unknown) => void): () => void {
    this.uncertainListeners.add(listener);
    return () => { this.uncertainListeners.delete(listener); };
  }
  private readonly tails = new Map<string, Promise<void>>();
  private readonly write: (path: string, bytes: string) => void;
  private readonly quarantined: string[] = [];
  private readonly now: () => number;

  constructor(private readonly directory: string, options: StoreOptions = {}) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(join(directory, "quarantine"), { recursive: true, mode: 0o700 });
    this.now = options.now ?? Date.now;
    this.write = options.write ?? ((path, bytes) => writePrivateFile(path, bytes, true));
    const temporary = new RegExp(`\\.json${PRIVATE_FILE_EXACT_TEMP_SUFFIX_PATTERN}$`);
    for (const file of readdirSync(directory)) {
      if (temporary.test(file)) { rmSync(join(directory, file)); continue; }
      if (!file.endsWith(".json")) continue;
      try {
        const record = this.read(join(directory, file));
        if (file !== `${record.id}.json`) throw new Error("filename does not match record identity");
        this.records.set(record.id, record);
      } catch {
        const destination = `${file.slice(0, -5)}-${Date.now()}.json`;
        renameSync(join(directory, file), join(directory, "quarantine", destination));
      }
    }
    this.quarantined = readdirSync(join(directory, "quarantine"));
    this.prune();
  }

  private prune(): void {
    for (const [id, record] of this.records) {
      if (this.uncertain.has(id) || this.tails.has(id) || !record.terminalAt || !["complete", "abandoned"].includes(record.state)) continue;
      if (this.now() - Date.parse(record.terminalAt) <= 7 * 86400_000) continue;
      if (record.autonomy) this.archived.add(id);
      else rmSync(this.path(id));
      this.records.delete(id);
    }
  }

  private path(id: string): string {
    if (!/^[a-z0-9-]{1,36}$/.test(id)) throw new ContinuationError(400, "CONTINUATION_INVALID", "invalid record identifier");
    return join(this.directory, `${id}.json`);
  }

  private read(path: string): Continuation {
    const bytes = readFileSync(path);
    if (bytes.byteLength > 64 * 1024) throw new Error("record exceeds 64 KiB");
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!validateContinuation(value)) throw new Error("invalid continuation record");
    return value;
  }

  private async locked<T>(id: string, operation: () => T | Promise<T>): Promise<T> {
    const previous = this.tails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.tails.set(id, tail);
    await previous;
    try { return await operation(); }
    finally { release(); if (this.tails.get(id) === tail) this.tails.delete(id); }
  }

  private recover(id: string): void {
    if (!this.uncertain.has(id)) return;
    try {
      try { syncPath(this.path(id)); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT" && !this.records.has(id)) {
          // An uncertain first create may have failed before its rename. Make
          // the absence durable before allowing another write to this identity.
          syncPath(this.directory); this.uncertain.delete(id); return;
        }
        throw error;
      }
      syncPath(this.directory);
      this.records.set(id, this.read(this.path(id)));
      this.uncertain.delete(id);
    } catch (cause) {
      throw new ContinuationError(503, "CONTINUATION_UNCERTAIN", `continuation is uncertain: ${String(cause)}`);
    }
  }

  private persist(record: Continuation): void {
    if (record.autonomy) fitResolvedHistory(record);
    if (!validateContinuation(record)) throw new ContinuationError(400, "CONTINUATION_INVALID", "invalid continuation record");
    const bytes = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(bytes) > 64 * 1024) throw new ContinuationError(409, "CONTINUATION_LIMIT", "record exceeds 64 KiB");
    try { this.write(this.path(record.id), bytes); }
    catch (error) {
      this.uncertain.add(record.id);
      for (const listener of this.uncertainListeners) listener(record.id, error);
      throw new ContinuationError(503, "CONTINUATION_UNCERTAIN", "continuation write is uncertain");
    }
    this.records.set(record.id, structuredClone(record));
  }

  async create(record: Continuation): Promise<void> {
    return this.locked("creation", () => {
      this.recover(record.id);
      if (this.records.has(record.id) || this.archived.has(record.id) || this.quarantined.some(file => file.startsWith(`${record.id}-`))) throw new ContinuationError(409, "CONTINUATION_EXISTS", "continuation already exists");
      const count = [...this.records.values()].filter(r => r.owner.sessionId === record.owner.sessionId && !["complete", "abandoned"].includes(r.state)).length;
      if (count >= 8) throw new ContinuationError(409, "CONTINUATION_LIMIT", "owner continuation limit reached");
      this.persist(record);
    });
  }

  private lookup(id: string): Continuation {
    if (this.archived.has(id)) return this.read(this.path(id));
    const record = this.records.get(id);
    if (!record) throw new ContinuationError(404, "CONTINUATION_NOT_FOUND", "continuation not found");
    return record;
  }

  /** A terminal submission has no Plan ID. Pin the only possible record at
   * input time and recheck under its lock; runtime indexes can lag a commit. */
  viewerResumeTarget(owner: string): Pick<Continuation, "id" | "revision"> | undefined {
    if (this.uncertain.size) return;
    let match: Continuation | undefined;
    let paused = false;
    for (const record of this.records.values()) {
      if (record.owner.sessionId !== owner || record.terminalAt) continue;
      if (record.state === "paused") { paused = true; continue; }
      if (match || record.state !== "active") return;
      match = record;
    }
    if (!match?.decisions.some(d => !d.resolution && d.reason === "no_progress_after_wake")) return;
    // With a paused sibling we can only silence a failed-step alert, never
    // release work. All other submissions still require one unfinished Plan.
    if (paused && !match.decisions.some(d => !d.resolution && d.scope.kind === "step"
      && match.steps.some(s => s.id === d.scope.id && s.status === "failed"))) return;
    return { id: match.id, revision: match.revision };
  }

  async get(id: string): Promise<Continuation> {
    this.prune();
    return this.snapshot(id);
  }

  private snapshot(id: string): Promise<Continuation> {
    return this.locked(id, () => {
      this.path(id); this.recover(id);
      return structuredClone(this.lookup(id));
    });
  }

  async transact<T>(id: string, operation: (record: Continuation) => T | Promise<T>): Promise<T> {
    return this.locked(id, async () => {
      this.path(id); this.recover(id);
      const existing = this.lookup(id);
      const next = structuredClone(existing);
      let result: T;
      try { result = await operation(next); }
      catch (error) {
        // A conflicting report is an error response with a durable decision.
        if (error instanceof ContinuationError && error.code === "CONTINUATION_CONFLICTING_OUTCOME"
          && JSON.stringify(next) !== JSON.stringify(existing)) this.persist(next);
        throw error;
      }
      if (JSON.stringify(next) !== JSON.stringify(existing)) this.persist(next);
      return result;
    });
  }

  async list(): Promise<{ records: Continuation[]; uncertain: string[]; quarantined: string[] }> {
    this.prune();
    const records: Continuation[] = [];
    for (const id of this.records.keys()) {
      try { records.push(await this.snapshot(id)); }
      catch (error) { if (!(error instanceof ContinuationError) || error.code !== "CONTINUATION_UNCERTAIN") throw error; }
    }
    return { records, uncertain: [...this.uncertain], quarantined: [...this.quarantined] };
  }
}
