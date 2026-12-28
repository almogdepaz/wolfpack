/** `text` is the owner's question, or the gated step or goal that waits. */
export interface ContinuationRequestSummary { decisionId: string; reason: string; text: string; openedAt: string }
/** Read-only session decoration; never a task outcome or authorization source. */
export interface ContinuationOwnerSummary {
  state: "none" | "active" | "paused" | "stalled" | "blocked" | "needs_decision" | "unavailable";
  /** Goal of the first record needing a decision, then an unseen reminder, otherwise active before paused. */
  headline?: string;
  /** The first open human decision of that record, verbatim. Never a reminder. Older servers omit it. */
  request?: ContinuationRequestSummary;
  records: { id: string; summary: string; openDecisions: number }[];
  active: number;
  paused: number;
  openDecisions: number;
  unavailable: boolean;
}
