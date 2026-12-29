import { sameTarget } from "./inbox-model";
import type { InboxSession, InboxTarget } from "./inbox-model";
import type { SessionSnapshot } from "./session-inspector";

export type SnapshotReader = (sessionId: string, machine: string, signal: AbortSignal) => Promise<SessionSnapshot>;

export interface ScreenPreview {
  readonly target: InboxTarget;
  stamp: string;
  requestedAt: number;
  text: string | null;
  note: string;
}

export interface PreviewSlot {
  preview: ScreenPreview | null;
  request: AbortController | null;
}

const MIN_INTERVAL_MS = 5_000;

/** One bounded read per change. A snapshot neither attaches nor acknowledges. */
export function loadPreview(
  slot: PreviewSlot, target: InboxTarget, session: InboxSession, snapshot: SnapshotReader, lines: number, changed: () => void,
): void {
  const stamp = JSON.stringify([session.lastLine, session.runtimeState?.transitionSequence]);
  let preview = slot.preview;
  if (!preview || !sameTarget(preview.target, target)) {
    slot.request?.abort();
    slot.request = null;
    preview = slot.preview = { target, stamp: "", requestedAt: 0, text: null, note: "Loading screen preview…" };
  }
  if (slot.request || preview.stamp === stamp || Date.now() - preview.requestedAt < MIN_INTERVAL_MS) return;
  const current = preview;
  const request = slot.request = new AbortController();
  current.requestedAt = Date.now();
  void snapshot(target.sessionId, target.machine, request.signal).then(result => {
    if (result.sessionId !== target.sessionId) throw new Error("snapshot identity mismatch");
    current.stamp = stamp;
    current.text = result.text.trimEnd().split("\n").slice(-lines).join("\n");
    const captured = Date.parse(result.capturedAt);
    current.note = Number.isFinite(captured) ? `Snapshot at ${new Date(captured).toLocaleTimeString()}, not live` : "Screen preview, not live";
  }).catch(() => {
    current.text = null;
    current.note = "Screen preview unavailable. Last known line:";
  }).finally(() => {
    if (slot.request !== request) return;
    slot.request = null;
    if (slot.preview === current) changed();
  });
}
