import type { ContinuationOwnerSummary } from "../src/continuation-projection";
import { escAttr } from "../src/html-escape";

export function continuationBadgeHtml(summary?: ContinuationOwnerSummary, machine = ""): string {
  if (!summary || summary.state === "none") return "";
  const label = summary.state === "needs_decision" ? `needs decision (${summary.openDecisions})`
    : summary.state === "unavailable" ? "continuation unavailable"
    : summary.state === "paused" ? "continuation paused" : `continuation (${summary.active})`;
  const detail = `wolfpack continuation show --owner --json${summary.unavailable ? "; some continuation records are unavailable" : ""}`;
  return `<button type="button" class="continuation-badge" aria-haspopup="dialog" data-continuation-records="${escAttr(summary.records.map(r => r.id).join(","))}" data-machine="${escAttr(machine)}" title="${escAttr(detail)}">${escAttr(label)}</button>`;
}
