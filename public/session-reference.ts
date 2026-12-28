import type { DelegationParentReference, DelegationSessionLike } from "./delegation-sessions";

// Kept apart from the runtime status tables, so the lazy Inbox bundle does not carry a second copy of them.

export function sessionIdentityId(session: DelegationSessionLike): string | null {
  const id = session.identity?.wolfpackSessionId;
  return typeof id === "string" && id ? id : null;
}

export function sessionParentReference(session: DelegationSessionLike): DelegationParentReference | null {
  const parent = session.identity?.parentSession;
  if (!parent || typeof parent !== "object") return null;
  if (!("wolfpackSessionId" in parent) || !("wolfpackSessionName" in parent)) return null;
  const id = parent.wolfpackSessionId;
  const name = parent.wolfpackSessionName;
  if (typeof id !== "string" || !id) return null;
  if (typeof name !== "string" || !name) return null;
  return { wolfpackSessionId: id, wolfpackSessionName: name };
}

/** The current runtime transition was reviewed. Any new transition clears this. */
export function sessionReviewed({ runtimeState }: DelegationSessionLike): boolean {
  return !!runtimeState?.acknowledgedSequence && runtimeState.acknowledgedSequence === runtimeState.transitionSequence;
}
