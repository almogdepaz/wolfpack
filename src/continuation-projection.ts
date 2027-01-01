/** `text` is the owner's question, or the gated step or goal that waits. */
export interface ContinuationRequestSummary { decisionId: string; reason: string; text: string; openedAt: string }
export const PLAN_ACTIVITY_KINDS = ["complete", "exhausted", "assignment", "result", "failed", "blocked", "stalled"] as const;
export interface PlanActivity {
  kind: typeof PLAN_ACTIVITY_KINDS[number];
  text: string;
  at: string;
}
/** Read-only session decoration; never a task outcome or authorization source. */
export interface ContinuationOwnerSummary {
  state: "none" | "active" | "paused" | "stalled" | "blocked" | "needs_decision" | "unavailable";
  /** Goal of the first record needing a decision, then an unseen reminder, otherwise active before paused. */
  headline?: string;
  /** One recorded update for the Inbox, not a live Plan, request or review receipt. */
  activity?: PlanActivity;
  /** The first open human decision of that record, verbatim. Never a reminder. Older servers omit it. */
  request?: ContinuationRequestSummary;
  records: { id: string; summary: string; openDecisions: number }[];
  active: number;
  paused: number;
  openDecisions: number;
  unavailable: boolean;
}
