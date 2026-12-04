import type { ContinuationOwnerSummary } from "../src/continuation-projection";
import { escAttr } from "../src/html-escape";

export function continuationBadgeHtml(summary?: ContinuationOwnerSummary, machine = "", owner = ""): string {
  if (!summary || summary.state === "none") return "";
  const label = summary.state === "needs_decision" ? `${summary.openDecisions} decision${summary.openDecisions === 1 ? "" : "s"}`
    : summary.state === "unavailable" ? "continuation unavailable"
    : summary.state === "paused" ? "continuation paused" : "continuation";
  const detail = `wolfpack continuation show --owner --json${summary.unavailable ? "; some continuation records are unavailable" : ""}`;
  return `<button type="button" class="continuation-badge" data-state="${escAttr(summary.state)}" aria-label="Open continuation details: ${escAttr(label)}" aria-haspopup="dialog" data-continuation-records="${escAttr(summary.records.map(r => r.id).join(","))}" data-session-id="${escAttr(owner)}" data-machine="${escAttr(machine)}" title="${escAttr(detail)}">${escAttr(label)}</button>`;
}
