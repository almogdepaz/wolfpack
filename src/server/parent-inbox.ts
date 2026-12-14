import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CHILD_EVENT_PAYLOAD_KIND, CHILD_EVENTS, type ChildEventPayload } from "../child-event-contract.ts";
import { createLogger } from "../log.ts";
import { relayOpenFailure } from "../task-relay/owner-failure.ts";
import { JOURNAL_MAX_ROWS, JOURNAL_MAX_VALUE_BYTES, RelayRecoveryJournal, type RecoveryRow } from "../task-relay/recovery-journal.ts";

/** Notifications pinned to a parent's stable session incarnation. */
export interface ParentNotification {
  readonly seq: number;
  readonly at: string;
  readonly message: string;
  /** Informational only: the sender name is not authenticated. */
  readonly from?: string;
  /** Present when the server derived this entry from a child (`wolfpack.child_event/v1`). */
  readonly childEvent?: ChildEventPayload;
}

const MAX_PARENT_NOTIFICATIONS = 100;
const log = createLogger("server");
interface Mailbox {
  notifications: ParentNotification[];
  consumedSeqs: number[];
}

export class ParentInboxError extends Error {
  constructor(readonly code: string, cause?: unknown) {
    super(code, { cause });
    this.name = "ParentInboxError";
  }
}

// The newest entry is also the high-water mark. Consumption never deletes an
// entry, and eviction only removes a prefix. Only parent death removes the row.
function validate(parent: string, box: Mailbox, storeId: string): void {
  assert(Array.isArray(box.notifications));
  assert(box.notifications.length > 0 && box.notifications.length <= MAX_PARENT_NOTIFICATIONS);
  assert(Array.isArray(box.consumedSeqs));
  assert(box.consumedSeqs.length <= box.notifications.length);
  const retained = new Set<number>();
  let previous: number | undefined;
  for (const entry of box.notifications) {
    assert(Number.isSafeInteger(entry.seq) && entry.seq > 0);
    if (previous !== undefined) assert.equal(entry.seq, previous + 1);
    previous = entry.seq;
    assert(typeof entry.message === "string" && typeof entry.at === "string");
    assert(entry.from === undefined || typeof entry.from === "string");
    const event = entry.childEvent;
    if (event === undefined) continue;
    assert.equal(event.parentSessionId, parent);
    assert.equal(event.bootId, storeId);
    assert.equal(event.seq, entry.seq);
    assert.equal(event.observedAt, entry.at);
    assert.equal(event.kind, CHILD_EVENT_PAYLOAD_KIND);
    assert(CHILD_EVENTS.includes(event.event));
    assert.equal(event.eventId, `${event.childSessionId}:${storeId}:${entry.seq}`);
    retained.add(entry.seq);
  }
  for (const seq of box.consumedSeqs) assert(retained.delete(seq));
}

/** One server context owns one inbox. No result escapes before its synchronous
 * commit. On any storage failure fence this instance, never serve the RAM copy. */
export class ParentInbox {
  readonly #boxes = new Map<string, Mailbox>();
  readonly #rows = new Map<string, RecoveryRow>();
  #id: string = randomUUID();
  #journal?: RelayRecoveryJournal;
  #failure?: ParentInboxError;
  #opened = false;
  #valueBytes = 0;

  open(options: { readonly root: string; readonly storage: "memory" | "sqlite" }): void {
    assert(!this.#opened && !this.#failure && this.#boxes.size === 0);
    this.#opened = true;
    if (options.storage === "memory") return;
    try {
      const journal = this.#journal = new RelayRecoveryJournal(options.root, "parent-inbox/v1", "parent-inbox-v1.sqlite");
      const rows = journal.load();
      this.#valueBytes = rows.length ? rows.reduce((total, row) => total + Buffer.byteLength(row.value), 0) : Buffer.byteLength(this.#id);
      if (rows.length === 0) {
        journal.commit([{ bucket: "store", key: "id", value: this.#id }]);
        return;
      }
      const meta = rows.find(row => row.bucket === "store" && row.key === "id");
      assert(meta && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(meta.value));
      this.#id = meta.value;
      for (const row of rows) {
        if (row === meta) continue;
        assert(row.bucket === "parent" && row.key.length > 0);
        const box = JSON.parse(row.value) as Mailbox;
        validate(row.key, box, this.#id);
        this.#boxes.set(row.key, box);
        this.#rows.set(row.key, row);
      }
    } catch (error) {
      this.#journal?.close();
      this.#fail(error);
    }
  }

  #fail(error: unknown): never {
    const failure = relayOpenFailure(error);
    this.#failure = new ParentInboxError(failure.code.replace("RELAY_", "PARENT_INBOX_"), error);
    log.error("parent inbox unavailable", { code: this.#failure.code });
    throw this.#failure;
  }

  get storeId(): string {
    if (this.#failure) throw this.#failure;
    return this.#id;
  }

  #commit(): void {
    if (!this.#journal) return;
    try {
      this.#journal.commit([{ bucket: "store", key: "id", value: this.#id }, ...this.#rows.values()]);
    } catch (error) { this.#fail(error); }
  }

  #save(parent: string, box: Mailbox): void {
    validate(parent, box, this.storeId);
    this.#boxes.set(parent, box);
    if (!this.#journal) return;
    // Do not commit a store larger than the shared journal can reopen.
    const value = JSON.stringify(box);
    this.#valueBytes += Buffer.byteLength(value) - Buffer.byteLength(this.#rows.get(parent)?.value ?? "");
    this.#rows.set(parent, { bucket: "parent", key: parent, value });
    if (this.#rows.size + 1 > JOURNAL_MAX_ROWS || this.#valueBytes > JOURNAL_MAX_VALUE_BYTES) {
      this.#fail(new Error("inbox journal capacity exceeded"));
    }
    this.#commit();
  }

  append(parent: string, notification: Pick<ParentNotification, "message" | "from">,
    describeChildEvent?: (seq: number, at: string, storeId: string) => ChildEventPayload): ParentNotification {
    const id = this.storeId;
    const box = this.#boxes.get(parent);
    const last = box?.notifications.at(-1)?.seq ?? 0;
    const seq = last + 1;
    assert(Number.isSafeInteger(seq) && seq > last);
    const at = new Date().toISOString();
    const childEvent = describeChildEvent?.(seq, at, id);
    const entry = Object.freeze({ ...notification, seq, at, ...(childEvent && { childEvent }) });
    const notifications = [...(box?.notifications ?? []), entry].slice(-MAX_PARENT_NOTIFICATIONS);
    const consumedSeqs = box?.consumedSeqs.filter(n => n >= notifications[0]!.seq) ?? [];
    this.#save(parent, { notifications, consumedSeqs });
    return entry;
  }

  list(parent: string, since = 0): ParentNotification[] {
    if (this.#failure) throw this.#failure;
    return structuredClone(this.#boxes.get(parent)?.notifications.filter(entry => entry.seq > since) ?? []);
  }

  /** Only agent wait consumes. A plain inbox reader need not be the parent. */
  consume(parent: string, events: readonly ChildEventPayload[]): void {
    if (this.#failure) throw this.#failure;
    const box = this.#boxes.get(parent);
    if (!box || !events.length) return;
    const retained = new Set(box.notifications.filter(entry => entry.childEvent).map(entry => entry.seq));
    const consumed = new Set(box.consumedSeqs);
    for (const event of events) {
      if (event.bootId === this.#id && event.parentSessionId === parent && retained.has(event.seq)) consumed.add(event.seq);
    }
    if (consumed.size !== box.consumedSeqs.length) this.#save(parent, { ...box, consumedSeqs: [...consumed] });
  }

  isConsumed(event: ChildEventPayload): boolean {
    return this.storeId === event.bootId && !!this.#boxes.get(event.parentSessionId)?.consumedSeqs.includes(event.seq);
  }

  #remove(parent: string): boolean {
    if (!this.#boxes.delete(parent)) return false;
    this.#valueBytes -= Buffer.byteLength(this.#rows.get(parent)?.value ?? "");
    this.#rows.delete(parent);
    return true;
  }

  clear(parent: string): void {
    if (this.#failure) throw this.#failure;
    if (this.#remove(parent)) this.#commit();
  }

  /** Never infer death from a failed listing, or remove a parent first seen during the read. */
  parents(): string[] { return [...this.#boxes.keys()]; }

  reconcile(live: ReadonlySet<string>, candidates = this.parents()): void {
    if (this.#failure) throw this.#failure;
    let changed = false;
    for (const id of candidates) {
      if (!live.has(id) && this.#remove(id)) changed = true;
    }
    if (changed) this.#commit();
  }

  close(): void {
    this.#failure ??= new ParentInboxError("PARENT_INBOX_CLOSED");
    this.#journal?.close();
  }
}
