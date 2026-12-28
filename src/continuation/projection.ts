import { reminderKind } from "../continuation-actions.js";
import { continuationSummary, type Continuation } from "./domain.js";
import type { ContinuationOwnerSummary } from "../continuation-projection.js";

const line = (value: string): string => value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
export function projectContinuationOwner(records: readonly Continuation[], owner: string, unavailable: boolean): ContinuationOwnerSummary {
  const owned = records.filter(r => r.owner.sessionId === owner && (r.state === "active" || r.state === "paused"));
  const active = owned.filter(r => r.state === "active").length;
  const paused = owned.length - active;
  const summaries = owned.map(r => ({
    id: r.id, summary: continuationSummary(r),
    openDecisions: r.decisions.filter(d => !d.resolution && !reminderKind(r, d)).length,
  }));
  const openDecisions = summaries.reduce((count, r) => count + r.openDecisions, 0);
  const reminders = owned.flatMap(record => record.decisions.flatMap(d => {
    const kind = !d.resolution && !d.acknowledgedAt && reminderKind(record, d);
    return kind ? [{ record, kind }] : [];
  }));
  const reminder = reminders.find(r => r.kind === "blocked") ?? reminders[0];
  const lead = owned.find((_, i) => summaries[i]?.openDecisions) ?? reminder?.record ?? owned.find(r => r.state === "active") ?? owned[0];
  const headline = lead && line(lead.goal);
  const decision = openDecisions ? lead?.decisions.find(d => !d.resolution && !reminderKind(lead, d)) : undefined;
  const step = decision?.scope.kind === "step" ? lead?.steps.find(s => s.id === decision.scope.id) : undefined;
  const text = line(decision?.question ?? step?.title ?? lead?.goal ?? "");
  const state = openDecisions ? "needs_decision" : reminder?.kind ?? (unavailable ? "unavailable" : active ? "active" : paused ? "paused" : "none");
  return { records: summaries, ...(headline && { headline }), ...(decision && text && { request: { decisionId: decision.id, reason: decision.reason, text, openedAt: decision.openedAt } }), state, active, paused, openDecisions, unavailable };
}
