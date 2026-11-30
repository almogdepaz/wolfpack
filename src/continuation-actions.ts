export const DECISION_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  human_gate: ["approve", "reject"], ambiguous_side_effect: ["mark_succeeded", "mark_failed", "retry"],
  conflicting_outcome: ["accept", "clear"], no_progress_after_wake: ["retry_wake", "pause", "abandon", "retry", "skip"],
  wake_undelivered: ["retry_wake", "pause"], owner_gone: ["replace_owner", "abandon"],
  owner_request: ["resume", "approve", "abandon"],
};
