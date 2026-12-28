import { sessionRuntimeState, sessionTier, type SessionRuntimeUiInput, type SessionTier } from "../src/agent-runtime-ui";
import { AGENT_STATUS_STATE } from "../src/agent-status-contract";
import { sessionAttention, sessionIdentityId, sessionReviewed, type DelegationSessionLike, type DelegationSessionRow } from "./delegation-sessions";
import { orderDelegationSessionRowsByRank, type SessionOrderIdentity } from "./session-order";

interface TriageSession extends SessionRuntimeUiInput {
  readonly runtimeState?: SessionRuntimeUiInput["runtimeState"] & { readonly changedAt?: unknown };
  readonly activity?: { readonly lastRenderedActivityAt?: unknown };
}

const TIER_PRIORITY = { need: 0, fail: 1, work: 2, idle: 3 } as const;

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Unknown ages follow known ages, then retain the manual/server tie order. */
export function compareSessionTriage(left: TriageSession, right: TriageSession): number {
  const tier = sessionTier(left);
  const priority = TIER_PRIORITY[tier] - TIER_PRIORITY[sessionTier(right)];
  if (priority || tier === "fail") return priority;
  const leftAt = timestamp(tier === "need" ? left.runtimeState?.changedAt : left.activity?.lastRenderedActivityAt);
  const rightAt = timestamp(tier === "need" ? right.runtimeState?.changedAt : right.activity?.lastRenderedActivityAt);
  if (leftAt === null) return rightAt === null ? 0 : 1;
  if (rightAt === null) return -1;
  return tier === "need" ? leftAt - rightAt : rightAt - leftAt;
}

export { sessionAttention };

export type InboxSection = "need" | "seen" | "later";
/** Where a session waits for a person. A decision or a new request always outranks a saved or seen one. */
export function sessionSection(session: DelegationSessionLike): InboxSection | null {
  if (sessionAttention(session)) return "need";
  if (!sessionReviewed(session)) return null;
  if (session.runtimeState?.laterSequence === session.runtimeState?.transitionSequence) return "later";
  return sessionRuntimeState(session) === AGENT_STATUS_STATE.NEEDS_INPUT ? "seen" : null;
}

export interface SessionRequest {
  readonly label: string;
  /** Exactly what the Plan or the program asked, or "" when neither said. Never screen text. */
  readonly text: string;
}
const REQUEST_LABELS: Readonly<Record<string, string>> = {
  human_gate: "Approval", owner_request: "Question", permission: "Permission", question: "Question", auth: "Sign-in",
};
export function sessionRequest(session: DelegationSessionLike): SessionRequest | null {
  const { continuation: plan, runtimeState: runtime } = session;
  const decision = (plan?.openDecisions ?? 0) > 0;
  if (!decision && sessionRuntimeState(session) !== AGENT_STATUS_STATE.NEEDS_INPUT) return null;
  const text = decision ? plan!.request?.text ?? plan!.headline : runtime?.message;
  return {
    label: REQUEST_LABELS[(decision ? plan!.request?.reason : runtime?.inputKind) ?? ""] ?? (decision ? "Plan decision" : "Needs input"),
    text: typeof text === "string" ? text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim() : "",
  };
}

/** Decisions first, then input requests in triage order. */
export function compareSessionAttention(left: DelegationSessionLike, right: DelegationSessionLike): number {
  const undecided = (session: DelegationSessionLike): number => (session.continuation?.openDecisions ?? 0) > 0 ? 0 : 1;
  return undecided(left) - undecided(right) || compareSessionTriage(left, right);
}

/** A subtree follows its most urgent member, including that member's age/recency. */
export function sessionTriagePriorities<T extends DelegationSessionLike>(
  rows: readonly DelegationSessionRow<T>[],
): ReadonlyMap<DelegationSessionRow<T>, TriageSession> {
  const priorities = new Map<DelegationSessionRow<T>, TriageSession>(rows.map(row => [row, row.session]));
  const byId = new Map<string, DelegationSessionRow<T>>();
  for (const row of rows) {
    const id = sessionIdentityId(row.session);
    if (id) byId.set(id, row);
  }
  for (const row of rows) {
    const visited = new Set<DelegationSessionRow<T>>([row]);
    let ancestor = row.role === "child" ? byId.get(row.parent?.wolfpackSessionId ?? "") : undefined;
    while (ancestor && !visited.has(ancestor)) {
      visited.add(ancestor);
      if (compareSessionTriage(row.session, priorities.get(ancestor)!) < 0) priorities.set(ancestor, row.session);
      ancestor = ancestor.role === "child" ? byId.get(ancestor.parent?.wolfpackSessionId ?? "") : undefined;
    }
  }
  return priorities;
}

/** Tier stays automatic; explicit slots are reserved while other siblings follow recency. */
export function orderTriageSessionRows<T extends DelegationSessionLike>(
  rows: readonly DelegationSessionRow<T>[],
  manualOrder: readonly SessionOrderIdentity[],
  machineUrl: string,
): DelegationSessionRow<T>[] {
  const priorities = sessionTriagePriorities(rows);
  const automatic = [...rows].sort((left, right) => compareSessionTriage(priorities.get(left)!, priorities.get(right)!));
  const siblings = new Map<string, Map<SessionTier, DelegationSessionRow<T>[]>>();
  for (const row of automatic) {
    const parentId = row.role === "child" ? row.parent?.wolfpackSessionId ?? "" : "";
    const tiers = siblings.get(parentId) ?? new Map<SessionTier, DelegationSessionRow<T>[]>();
    const tier = sessionTier(priorities.get(row)!);
    const group = tiers.get(tier) ?? [];
    group.push(row);
    tiers.set(tier, group);
    siblings.set(parentId, tiers);
  }
  const triageOrder: DelegationSessionRow<T>[] = [];
  for (const tiers of siblings.values()) for (const [tier, group] of tiers.entries()) {
    const byId = new Map(group.map(row => [sessionIdentityId(row.session), row]));
    const manual = manualOrder.filter(identity => identity.machineUrl === machineUrl
      && byId.has(identity.sessionId) && (identity.tier === undefined || identity.tier === tier));
    const slots: Array<DelegationSessionRow<T> | undefined> = Array.from({ length: group.length });
    for (const [legacyRank, identity] of manual.entries()) {
      const desired = Math.min(identity.position ?? legacyRank, slots.length - 1);
      let slot = slots.findIndex((row, index) => row === undefined && index >= desired);
      if (slot < 0) slot = slots.findIndex(row => row === undefined);
      slots[slot] = byId.get(identity.sessionId)!;
    }
    const positioned = new Set(manual.map(identity => byId.get(identity.sessionId)!));
    const unpositioned = group.filter(row => !positioned.has(row));
    let next = 0;
    triageOrder.push(...slots.map(row => row ?? unpositioned[next++]!));
  }
  return orderDelegationSessionRowsByRank(automatic, new Map(triageOrder.map((row, index) => [row, index])));
}

/** Each promoted session takes its subtree into the Inbox; the topmost one leads. A cycle claims nothing. */
export function attentionFamilyRoots<T extends DelegationSessionLike>(
  rows: readonly DelegationSessionRow<T>[],
  section: (session: T) => unknown,
): Map<DelegationSessionRow<T>, DelegationSessionRow<T>> {
  const byId = new Map(rows.flatMap(row => {
    const id = sessionIdentityId(row.session);
    return id ? [[id, row] as const] : [];
  }));
  const parent = (row: DelegationSessionRow<T>) => row.role === "child" ? byId.get(row.parent?.wolfpackSessionId ?? "") : undefined;
  const roots = new Map<DelegationSessionRow<T>, DelegationSessionRow<T>>();
  for (const row of rows) {
    const own = section(row.session) ? row : undefined;
    const visited = new Set([row]);
    let root = own;
    let ancestor = parent(row);
    for (; ancestor && !visited.has(ancestor); ancestor = parent(ancestor)) {
      visited.add(ancestor);
      if (section(ancestor.session)) root = ancestor;
    }
    if (ancestor) root = own;
    if (root) roots.set(row, root);
  }
  return roots;
}

/** Each session appears in one section. A need takes its quiet descendants along. Seen and Later hold
 * only the reviewed session itself, so a folded section never hides working children. */
export function inboxSectionRoots<T extends DelegationSessionLike>(
  rows: readonly DelegationSessionRow<T>[],
  section: (session: T) => InboxSection | null,
): Map<DelegationSessionRow<T>, { readonly root: DelegationSessionRow<T>; readonly section: InboxSection }> {
  const own = new Map(rows.map(row => [row, section(row.session)]));
  const roots = attentionFamilyRoots(rows.filter(row => (own.get(row) ?? "need") === "need"), session => section(session));
  const claims = new Map<DelegationSessionRow<T>, { readonly root: DelegationSessionRow<T>; readonly section: InboxSection }>();
  for (const [row, name] of own) {
    const root = roots.get(row);
    if (root) claims.set(row, { root, section: "need" });
    else if (name && name !== "need") claims.set(row, { root: row, section: name });
  }
  return claims;
}
