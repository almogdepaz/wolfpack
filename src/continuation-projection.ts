/** Read-only session decoration; never a task outcome or authorization source. */
export interface ContinuationOwnerSummary {
  state: "none" | "active" | "paused" | "needs_decision" | "unavailable";
  records: { id: string; summary: string; openDecisions: number }[];
  active: number;
  paused: number;
  openDecisions: number;
  unavailable: boolean;
}
