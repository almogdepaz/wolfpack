/** Scoped identifiers take precedence over caller input, including item scopes. */
export function continuationApprovalTarget<T extends { id: string; gate: "human" | "approved" }>(
  steps: readonly T[], scope: { id?: string }, suppliedStepId?: unknown,
): { kind: "requires_step" } | { kind: "unavailable" } | { kind: "ready"; step: T } {
  const targetId = scope.id ?? suppliedStepId;
  if (targetId === undefined) return { kind: "requires_step" };
  const step = steps.find(candidate => candidate.id === targetId);
  return step?.gate === "human" ? { kind: "ready", step } : { kind: "unavailable" };
}

/** Shared human-decision limits. Keep the browser contract free of server imports. */
export const MAX_GATE_LIMIT = 10;
export const MAX_RECOVERIES = 3;

export const DECISION_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  human_gate: ["approve", "reject"], ambiguous_side_effect: ["mark_succeeded", "mark_failed", "retry"],
  conflicting_outcome: ["accept", "clear"], no_progress_after_wake: ["retry_wake", "pause", "abandon", "retry", "skip"],
  wake_undelivered: ["retry_wake", "pause"], owner_gone: ["replace_owner", "abandon"],
  owner_request: ["resume", "approve", "abandon"],
  gate_reassessment: ["extend", "redirect", "accept_limitation", "stop"],
};
