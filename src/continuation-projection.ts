/** Read-only session decoration; never a task outcome or authorization source. */
export interface ContinuationOwnerSummary {
  state: "none" | "active" | "paused" | "needs_decision" | "unavailable";
  /** Goal of the first record needing a decision, otherwise active before paused. */
  headline?: string;
  records: { id: string; summary: string; openDecisions: number }[];
  active: number;
  paused: number;
  openDecisions: number;
  unavailable: boolean;
}
