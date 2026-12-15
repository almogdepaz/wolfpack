import { continuationSummary, type Continuation } from "./domain.js";
import type { ContinuationOwnerSummary } from "../continuation-projection.js";

export function projectContinuationOwner(records: readonly Continuation[], owner: string, unavailable: boolean): ContinuationOwnerSummary {
  const owned = records.filter(r => r.owner.sessionId === owner && (r.state === "active" || r.state === "paused"));
  const active = owned.filter(r => r.state === "active").length;
  const paused = owned.length - active;
  const summaries = owned.map(r => ({ id: r.id, summary: continuationSummary(r), openDecisions: r.decisions.filter(d => !d.resolution).length }));
  const openDecisions = summaries.reduce((count, r) => count + r.openDecisions, 0);
  const lead = owned.find((_, i) => summaries[i]?.openDecisions) ?? owned.find(r => r.state === "active") ?? owned[0];
  const headline = lead?.goal.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
  return { records: summaries, ...(headline && { headline }), state: openDecisions ? "needs_decision" : unavailable ? "unavailable" : active ? "active" : paused ? "paused" : "none", active, paused, openDecisions, unavailable };
}
