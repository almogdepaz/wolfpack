import type { ContinuationOwnerSummary } from "../src/continuation-projection";
import { escAttr } from "../src/html-escape";

export function continuationBadgeHtml(summary?: ContinuationOwnerSummary, machine = "", owner = "", name = ""): string {
  if (!summary || summary.state === "none") return "";
  const label = summary.state === "needs_decision" ? `${summary.openDecisions} decision${summary.openDecisions === 1 ? "" : "s"}`
    : summary.state === "blocked" ? "Plan blocked" : summary.state === "stalled" ? "Agent stalled"
    : summary.state === "unavailable" ? "Plan unavailable"
    : summary.state === "paused" ? "Plan paused" : "View plan";
  // Keep the visible label in the accessible name and disclose partial results.
  const action = summary.state === "needs_decision" ? `View plan: ${label}`
    : summary.state === "active" ? label : `${label}. View details`;
  const opens = (name && name + ". ") + (summary.unavailable && summary.state !== "unavailable" ? `${action}. Some plans could not be read.` : action);
  return `<button type="button" class="continuation-badge" data-state="${escAttr(summary.state)}" aria-label="${escAttr(opens)}" aria-haspopup="dialog" data-continuation-records="${escAttr(summary.records.map(r => r.id).join(","))}" data-session-id="${escAttr(owner)}" data-machine="${escAttr(machine)}" title="${escAttr(opens)}">${escAttr(name || label)}</button>`;
}
