import type { ContinuationOwnerSummary } from "../src/continuation-projection";
import { escAttr } from "../src/html-escape";

export function continuationBadgeHtml(summary?: ContinuationOwnerSummary, machine = "", owner = ""): string {
  if (!summary || summary.state === "none") return "";
  const label = summary.state === "needs_decision" ? `${summary.openDecisions} decision${summary.openDecisions === 1 ? "" : "s"}`
    : summary.state === "unavailable" ? "continuation unavailable"
    : summary.state === "paused" ? "continuation paused" : "continuation";
  // The accessible name says what clicking opens and contains the visible label.
  const opens = `Open continuation details: ${label}${summary.unavailable && summary.state !== "unavailable" ? ". Some records could not be read." : ""}`;
  return `<button type="button" class="continuation-badge" data-state="${escAttr(summary.state)}" aria-label="${escAttr(opens)}" aria-haspopup="dialog" data-continuation-records="${escAttr(summary.records.map(r => r.id).join(","))}" data-session-id="${escAttr(owner)}" data-machine="${escAttr(machine)}" title="${escAttr(opens)}">${escAttr(label)}</button>`;
}
