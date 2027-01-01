import { reminderKind } from "../continuation-actions.js";
import { continuationSummary, type Continuation } from "./domain.js";
import type { ContinuationOwnerSummary, PlanActivity } from "../continuation-projection.js";

const line = (value: string): string => value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();

/** Active failures outrank results. Never carry report paths, evidence or closed decisions into session lists. */
function latestActivity(records: readonly Continuation[]): PlanActivity | undefined {
  let latest: PlanActivity | undefined;
  let failure: PlanActivity | undefined;
  function note(kind: PlanActivity["kind"], text: string, at: string) {
    const entry = { kind, text: line(text) || "Plan", at };
    if (kind === "failed") {
      if (!failure || Date.parse(at) > Date.parse(failure.at)) failure = entry;
    } else if (!latest || Date.parse(at) > Date.parse(latest.at)) latest = entry;
  }
  for (const record of records) {
    if (record.state === "abandoned") continue;
    if (record.state === "complete") {
      if (record.terminalAt) note(record.autonomy?.conclusion?.status === "exhausted" ? "exhausted" : "complete", record.goal, record.terminalAt);
      continue;
    }
    for (const step of record.steps) {
      if (step.status === "failed" && step.outcome) note("failed", step.title + " · " + record.goal, step.outcome.at);
    }
    for (const item of record.items) {
      if (!item.outcome) continue;
      const text = item.id + " · " + record.goal;
      if (item.outcome.status === "completed") note(item.consumed ? "assignment" : "result", text, item.outcome.at);
      else if (!item.consumed) note("failed", text, item.outcome.at);
    }
  }
  return failure ?? latest;
}

export function projectContinuationOwner(records: readonly Continuation[], owner: string, unavailable: boolean): ContinuationOwnerSummary {
  const history = records.filter(r => r.owner.sessionId === owner);
  const owned = history.filter(r => r.state === "active" || r.state === "paused");
  const active = owned.filter(r => r.state === "active").length;
  const paused = owned.length - active;
  const summaries = owned.map(r => ({
    id: r.id, summary: continuationSummary(r),
    openDecisions: r.decisions.filter(d => !d.resolution && !reminderKind(r, d)).length,
  }));
  const openDecisions = summaries.reduce((count, r) => count + r.openDecisions, 0);
  const reminders = owned.flatMap(record => record.decisions.flatMap(d => {
    const kind = !d.resolution && !d.acknowledgedAt && reminderKind(record, d);
    return kind ? [{ record, kind, at: d.openedAt }] : [];
  }));
  const reminder = reminders.find(r => r.kind === "blocked") ?? reminders[0];
  const activity = reminder ? { kind: reminder.kind, text: line(reminder.record.goal) || "Plan", at: reminder.at } : latestActivity(history);
  const lead = owned.find((_, i) => summaries[i]?.openDecisions) ?? reminder?.record ?? owned.find(r => r.state === "active") ?? owned[0];
  const headline = lead && line(lead.goal);
  const decision = openDecisions ? lead?.decisions.find(d => !d.resolution && !reminderKind(lead, d)) : undefined;
  const step = decision?.scope.kind === "step" ? lead?.steps.find(s => s.id === decision.scope.id) : undefined;
  const text = line(decision?.question ?? step?.title ?? lead?.goal ?? "");
  const state = openDecisions ? "needs_decision" : reminder?.kind ?? (unavailable ? "unavailable" : active ? "active" : paused ? "paused" : "none");
  return { records: summaries, ...(activity && { activity }), ...(headline && { headline }), ...(decision && text && { request: { decisionId: decision.id, reason: decision.reason, text, openedAt: decision.openedAt } }), state, active, paused, openDecisions, unavailable };
}
