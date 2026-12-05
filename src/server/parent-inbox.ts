import { randomUUID } from "node:crypto";
import type { ChildEventPayload } from "../child-event-contract.ts";

/** Volatile notifications pinned to a parent's stable session incarnation. */
export interface ParentNotification {
  readonly seq: number;
  readonly at: string;
  readonly message: string;
  /** Informational only: the sender name is not authenticated. */
  readonly from?: string;
  /** Present when the server derived this entry from a child (`wolfpack.child_event/v1`). */
  readonly childEvent?: ChildEventPayload;
}

/**
 * Inboxes are memory-only, so their sequences restart with the process. This id
 * names the process that assigned them; a cursor from another boot is stale.
 */
export const PARENT_INBOX_BOOT_ID = randomUUID();

const MAX_PARENT_NOTIFICATIONS = 100;
interface ParentInbox {
  nextSeq: number;
  notifications: ParentNotification[];
  /**
   * Sequences of retained child events that the parent itself already received
   * (`agent wait`). Push delivery must not repeat them. A subset of the
   * retained sequences, so it shares the inbox bound.
   */
  consumedSeqs: Set<number>;
}

const inboxes = new Map<string, ParentInbox>();

/**
 * Append one entry. `describeChildEvent` builds the structured child event from
 * the sequence and timestamp this append assigns, so both name the same entry.
 */
export function appendParentNotification(
  parentSessionId: string,
  notification: Pick<ParentNotification, "message" | "from">,
  describeChildEvent?: (seq: number, at: string) => ChildEventPayload,
): Pick<ParentNotification, "seq" | "at" | "childEvent"> {
  let inbox = inboxes.get(parentSessionId);
  if (!inbox) {
    inbox = { nextSeq: 1, notifications: [], consumedSeqs: new Set() };
    inboxes.set(parentSessionId, inbox);
  }
  const seq = inbox.nextSeq++;
  const at = new Date().toISOString();
  const childEvent = describeChildEvent?.(seq, at);
  const entry: ParentNotification = { ...notification, seq, at, ...(childEvent && { childEvent }) };
  inbox.notifications.push(entry);
  if (inbox.notifications.length > MAX_PARENT_NOTIFICATIONS) {
    const evicted = inbox.notifications.shift();
    if (evicted) inbox.consumedSeqs.delete(evicted.seq);
  }
  return { seq, at, ...(childEvent && { childEvent }) };
}

export function listParentNotifications(parentSessionId: string, sinceSeq = 0): ParentNotification[] {
  return (inboxes.get(parentSessionId)?.notifications ?? [])
    .filter(entry => entry.seq > sinceSeq)
    .map(entry => ({ ...entry }));
}

/**
 * The parent itself received these child events (the `agent wait` reply), so a
 * typed note must not deliver them again. Only retained events of this boot
 * and this parent are recorded. Other inbox readers (`session inbox` of any
 * session) do not consume: they need not be the parent.
 */
export function markChildEventsConsumed(parentSessionId: string, events: readonly ChildEventPayload[]): void {
  const inbox = inboxes.get(parentSessionId);
  if (!inbox) return;
  const retained = new Set(inbox.notifications.map(entry => entry.seq));
  for (const event of events) {
    if (event.bootId === PARENT_INBOX_BOOT_ID && event.parentSessionId === parentSessionId && retained.has(event.seq)) {
      inbox.consumedSeqs.add(event.seq);
    }
  }
}

/** True when the parent already received this child event. Unknown or evicted events count as not received. */
export function isChildEventConsumed(event: ChildEventPayload): boolean {
  return event.bootId === PARENT_INBOX_BOOT_ID && (inboxes.get(event.parentSessionId)?.consumedSeqs.has(event.seq) ?? false);
}

export function clearParentInbox(parentSessionId: string): void {
  inboxes.delete(parentSessionId);
}

/** Only a successful authoritative table can establish absent/dead owners. */
export function reconcileParentInboxes(liveSessionIds: ReadonlySet<string>): void {
  for (const id of inboxes.keys()) {
    if (!liveSessionIds.has(id)) clearParentInbox(id);
  }
}
