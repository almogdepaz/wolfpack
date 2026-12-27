/** Read-only session decoration; never a task outcome or authorization source. */
export interface ContinuationOwnerSummary {
  state: "none" | "active" | "paused" | "stalled" | "blocked" | "needs_decision" | "unavailable";
  /** Goal of the first record needing a decision, then an unseen reminder, otherwise active before paused. */
  headline?: string;
  records: { id: string; summary: string; openDecisions: number }[];
  active: number;
  paused: number;
  openDecisions: number;
  unavailable: boolean;
}
