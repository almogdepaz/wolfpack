import { continuationSummary, type Continuation } from "./domain.js";
import type { ContinuationOwnerSummary } from "../continuation-projection.js";

export function projectContinuationOwner(records: readonly Continuation[], owner: string, unavailable: boolean): ContinuationOwnerSummary {
  const owned = records.filter(r => r.owner.sessionId === owner && (r.state === "active" || r.state === "paused"));
  const active = owned.filter(r => r.state === "active").length;
  const paused = owned.length - active;
  const openDecisions = owned.reduce((count, r) => count + r.decisions.filter(d => !d.resolution).length, 0);
  const summaries = owned.map(r => ({ id: r.id, summary: continuationSummary(r), openDecisions: r.decisions.filter(d => !d.resolution).length }));
  return { records: summaries, state: openDecisions ? "needs_decision" : unavailable ? "unavailable" : active ? "active" : paused ? "paused" : "none", active, paused, openDecisions, unavailable };
}
