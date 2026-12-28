const DRAFT_MAX_MS = 60_000;
/** Kitty keyboard reports for a released text key, such as ESC [ 97 ; 1 : 3 u. The press already arrived as text. */
const KEY_RELEASES = /\x1b\[\d+(?::\d*){0,2};\d+:3u/g;
type SubmissionListener = (sessionId: string, startedAt: number) => void;

/**
 * Only interactive terminal input records here; agent sends and server-typed
 * notes do not. Keep times, never terminal text. A restart forgets both.
 */
export function createViewerInput(now = Date.now) {
  const lastInput = new Map<string, number>();
  const drafts = new Map<string, { kind: "text" | "escape" | "paste"; at: number }>();
  const listeners = new Set<SubmissionListener>();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  function noteViewerInput(sessionId: string, at = now()): void {
    lastInput.set(sessionId, at);
  }

  function lastViewerInputAt(sessionId: string): number | undefined {
    return lastInput.get(sessionId);
  }

  function discardDraft(sessionId: string): void {
    drafts.delete(sessionId);
  }

  /** The composer sends text + CR together. Direct typing and the accessory
   * Enter (LF) can arrive in separate frames. Don't interpret control traffic,
   * editing, navigation, terminal replies or multiline pastes as prompts. */
  function noteViewerWrite(sessionId: string, data: Uint8Array): void {
    const at = now();
    noteViewerInput(sessionId, at);
    if (!listeners.size) return;
    let draft = drafts.get(sessionId);
    if (draft && (at < draft.at || at - draft.at > DRAFT_MAX_MS)) draft = undefined;
    discardDraft(sessionId);
    let frame: string;
    try { frame = decoder.decode(data); } catch { return; } // Binary mouse events need not be UTF-8.
    frame = frame.replace(KEY_RELEASES, "");
    if (!frame) {
      if (draft) drafts.set(sessionId, draft);
      return;
    }
    // A split escape can end in printable bytes. Ignore its line rather than
    // mistaking the suffix for text. A bracketed paste can span many lines.
    if (draft?.kind === "paste" || frame.includes("\x1b[200~")) {
      if (!frame.includes("\x1b[201~")) drafts.set(sessionId, { kind: "paste", at });
      return;
    }
    const line = frame.replace(/\r\n?$|\n$/, "");
    if (draft?.kind === "escape" || /\x1b(?:\[[0-?]*[ -/]*|O)?$/.test(frame)) {
      if (line === frame) drafts.set(sessionId, { kind: "escape", at });
      return;
    }
    if (/\p{Cc}/u.test(line)) return;
    if (!draft && /[^\s\p{Default_Ignorable_Code_Point}]/u.test(line)) draft = { kind: "text", at };
    if (!draft) return;
    if (line === frame) drafts.set(sessionId, draft);
    else for (const listener of listeners) listener(sessionId, draft.at);
  }

  function onViewerSubmission(listener: SubmissionListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) drafts.clear();
    };
  }

  return { noteViewerInput, lastViewerInputAt, noteViewerWrite, discardDraft, onViewerSubmission };
}
