import type { Continuation, Decision } from "./continuation/domain.js";

/** A wake records delivery, not whether the owner answered a question. */
export function reminderKind(record: Pick<Continuation, "steps" | "items">, decision: Decision): "blocked" | "stalled" | undefined {
  if (decision.reason !== "no_progress_after_wake") return undefined;
  const { kind, id } = decision.scope;
  if ((kind === "step" && record.steps.some(s => s.id === id && s.status === "failed"))
    || (kind === "item" && record.items.some(i => i.id === id && i.consumed?.status === "failed"))) return "blocked";
  return "stalled";
}

/** Clearing a failed safe step's blocker in a bounded Plan permits another attempt. */
export function wakeWouldRetry(record: Continuation, decision: Decision): boolean {
  return !record.autonomy && decision.reason === "no_progress_after_wake" && decision.scope.kind === "step"
    && record.steps.some(s => s.id === decision.scope.id && s.status === "failed" && s.rerun === "safe");
}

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
  conflicting_outcome: ["accept", "clear"], no_progress_after_wake: ["acknowledge", "abandon", "pause", "retry_wake", "retry", "skip"],
  wake_undelivered: ["retry_wake", "pause"], owner_gone: ["replace_owner", "abandon"],
  owner_request: ["resume", "approve", "abandon"],
  gate_reassessment: ["extend", "redirect", "accept_limitation", "stop"],
};
/** Offered choices replace the generic replies: none of those would answer the question. */
export function decisionActions({ reason, choices }: { reason: string; choices?: unknown }): readonly string[] {
  return choices ? ["answer", "abandon"] : DECISION_ACTIONS[reason] ?? [];
}
