/**
 * Server-internal signal: the broker reported that a session's OSC 7501
 * program status records changed. The broker backend raises it; the session
 * observer listens and refreshes runtime state early instead of waiting for
 * its poll. A separate module keeps the backend from importing the observer
 * (which already imports the backend).
 */
import type { ProgramStatusRecord } from "../program-status-contract.js";
import type { SessionListFact } from "./backend-contract.js";

type ProgramStatusChangedListener = (brokerSessionId: string, root: ProgramStatusRecord | undefined, source: object | undefined, mark: number) => void;
type SessionTableListener = (facts: readonly SessionListFact[], readMark: number, source: object) => void;
const listeners = new Set<ProgramStatusChangedListener>();
const tableListeners = new Set<SessionTableListener>();
let factMark = 0;
/** Shared ordering for table reads, status events and newly committed references. */
export function nextSessionFactMark(): number { return ++factMark; }

export function notifyProgramStatusChanged(brokerSessionId: string, root?: ProgramStatusRecord, source?: object): void {
  const mark = nextSessionFactMark();
  for (const listener of listeners) listener(brokerSessionId, root, source, mark);
}
export function notifySessionTable(facts: readonly SessionListFact[], readMark: number, source: object): void {
  for (const listener of tableListeners) listener(facts, readMark, source);
}
export function onSessionTable(listener: SessionTableListener): () => void {
  tableListeners.add(listener);
  return () => { tableListeners.delete(listener); };
}
/** Request-triggered only: one seed read on create or owner replacement. */
export interface ContinuationSessionSeed {
  sessionId: string; name: string; projectPath: string; alive: boolean; restricted?: true; programStatus?: ProgramStatusRecord;
}

/** Returns an unsubscribe function. */
export function onProgramStatusChanged(listener: ProgramStatusChangedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
