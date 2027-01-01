import { sessionRuntimeState, sessionTier, type SessionTier } from "../src/agent-runtime-ui";
import { AGENT_STATUS_FRESHNESS, AGENT_STATUS_STATE } from "../src/agent-status-contract";
import type { SessionOrganizationProjection } from "../src/session-organization-contract";
import { sessionIdentityId, sessionParentReference, sessionReviewed } from "./session-reference";

export { sessionIdentityId, sessionParentReference, sessionReviewed };

export interface DelegationParentReference {
  readonly wolfpackSessionId: string;
  readonly wolfpackSessionName: string;
}

export interface DelegationSessionIdentity {
  readonly wolfpackSessionId?: string;
  readonly wolfpackSessionName?: string;
  readonly agentKind?: string;
  readonly projectPath?: string;
  readonly createdAt?: string;
  readonly parentSession?: unknown;
}

export interface DelegationRuntimeState {
  readonly state?: string;
  readonly authority?: string;
  readonly freshness?: string;
  readonly source?: string;
  readonly stale?: boolean;
  readonly unseen?: boolean;
  /** Reported by the program itself. Absent for screen-derived states. */
  readonly inputKind?: string;
  readonly message?: string;
  readonly laterSequence?: number;
  readonly transitionSequence?: number;
  readonly acknowledgedSequence?: number;
}

export interface DelegationActivityObservation {
  readonly display?: unknown;
  readonly freshness?: unknown;
  readonly lastRenderedActivityAt?: unknown;
  readonly quietSince?: unknown;
}

export interface DelegationQuietAlert {
  readonly kind?: unknown;
  readonly sessionId?: unknown;
  readonly episodeId?: unknown;
  readonly eligibleAtMs?: unknown;
  readonly observedAtMs?: unknown;
}

export interface DelegationSessionLike {
  readonly name: string;
  readonly continuation?: import("../src/continuation-projection").ContinuationOwnerSummary;
  readonly organization?: SessionOrganizationProjection;
  readonly lastLine?: string;
  readonly identity?: DelegationSessionIdentity;
  readonly runtimeState?: DelegationRuntimeState;
  readonly activity?: DelegationActivityObservation;
  readonly quietAlert?: DelegationQuietAlert;
  readonly triage?: string;
}

export type DelegationDescendantStatus = SessionTier | "unavailable";

export interface DelegationChildSummary {
  /** Direct children only, matching the expand/collapse control's existing count. */
  readonly total: number;
  /** Current known status of all descendants, excluding the parent itself. */
  readonly status: DelegationDescendantStatus;
  /** Every descendant once, as words: "1 needs you · 2 working". */
  readonly text: string;
}

export type DelegationRowRole = "root" | "child" | "orphan";

export interface DelegationSessionRow<TSession extends DelegationSessionLike> {
  readonly session: TSession;
  readonly role: DelegationRowRole;
  readonly parent: DelegationParentReference | null;
  readonly childSummary: DelegationChildSummary | null;
}

function childSort<TSession extends DelegationSessionLike>(a: TSession, b: TSession): number {
  return String(a.name).localeCompare(String(b.name));
}

/** Only an explicit human decision or fresh input request belongs in the Inbox.
 * Completion, failure and lack of progress are status, not requests. */
export function sessionAttention(session: DelegationSessionLike, includeViewed = false): "need" | null {
  if ((session.continuation?.openDecisions ?? 0) > 0) return "need";
  if (!includeViewed && sessionReviewed(session)) return null;
  return sessionRuntimeState(session) === AGENT_STATUS_STATE.NEEDS_INPUT ? "need" : null;
}

/** Most urgent first. Unseen by the reader and not yet answered are different facts. */
const DESCENDANT_LABELS = ["needs you", "still waiting", "failed", "working", "done", "idle", "unavailable"] as const;
function descendantLabel(session: DelegationSessionLike): typeof DESCENDANT_LABELS[number] {
  const state = sessionRuntimeState(session);
  const tier = sessionTier(session);
  if (sessionAttention(session)) return "needs you";
  if (tier === "need") return "still waiting";
  if (tier === "fail") return "failed";
  if (tier === "work") return "working";
  if (state === AGENT_STATUS_STATE.DONE) return "done";
  // A report that is no longer fresh says nothing about now.
  const { stale, freshness = AGENT_STATUS_FRESHNESS.FRESH } = session.runtimeState ?? {};
  return stale || freshness !== AGENT_STATUS_FRESHNESS.FRESH || state === AGENT_STATUS_STATE.UNKNOWN ? "unavailable" : "idle";
}

const DESCENDANT_STATUS_PRIORITY: Record<DelegationDescendantStatus, number> = {
  idle: 0, unavailable: 1, work: 2, need: 3, fail: 4,
};

export function summarizeDelegationChildren(
  sessions: readonly DelegationSessionLike[],
  descendants: readonly DelegationSessionLike[] = sessions,
): DelegationChildSummary {
  let status: DelegationDescendantStatus = "idle";
  for (const descendant of descendants) {
    const candidate = sessionRuntimeState(descendant) === AGENT_STATUS_STATE.UNKNOWN
      ? "unavailable" : sessionTier(descendant);
    if (DESCENDANT_STATUS_PRIORITY[candidate] > DESCENDANT_STATUS_PRIORITY[status]) status = candidate;
  }
  const labels = descendants.map(descendantLabel);
  const text = DESCENDANT_LABELS.flatMap(label => {
    const count = labels.filter(candidate => candidate === label).length;
    return count ? [`${count} ${label === "needs you" && count > 1 ? "need you" : label}`] : [];
  }).join(" · ");
  return { total: sessions.length, status, text };
}

export function delegationChildSummaryText(summary: DelegationChildSummary): string {
  return `${summary.total} ${summary.total === 1 ? "child" : "children"}`;
}

export function delegationRootSession<TSession extends DelegationSessionLike>(
  sessions: readonly TSession[],
  target: TSession,
  allowOrphan = false,
): TSession | null {
  const targetId = sessionIdentityId(target);
  const sessionsById = new Map(
    sessions
      .map(session => [sessionIdentityId(session), session] as const)
      .filter((entry): entry is readonly [string, TSession] => entry[0] !== null),
  );
  let current = targetId ? sessionsById.get(targetId) : sessions.find(session => session === target);
  const visited = new Set<string>();

  while (current) {
    const currentId = sessionIdentityId(current);
    if (currentId) {
      if (visited.has(currentId)) return null;
      visited.add(currentId);
    }
    const parent = sessionParentReference(current);
    if (!parent) return current;
    const ancestor = sessionsById.get(parent.wolfpackSessionId);
    // Grouping uses the highest present ancestor; workspace ownership still rejects orphans.
    if (!ancestor && allowOrphan) return current;
    current = ancestor;
  }
  return null;
}

export function projectDelegationSessions<TSession extends DelegationSessionLike>(
  sessions: readonly TSession[],
): DelegationSessionRow<TSession>[] {
  const sessionIds = new Set(sessions.map(sessionIdentityId).filter((id): id is string => Boolean(id)));
  const children = new Map<string, TSession[]>();
  const topLevel: TSession[] = [];
  const orphaned: TSession[] = [];

  for (const session of sessions) {
    const parent = sessionParentReference(session);
    if (!parent) {
      topLevel.push(session);
      continue;
    }
    if (!sessionIds.has(parent.wolfpackSessionId)) {
      orphaned.push(session);
      continue;
    }
    const siblings = children.get(parent.wolfpackSessionId) || [];
    siblings.push(session);
    children.set(parent.wolfpackSessionId, siblings);
  }

  for (const siblings of children.values()) {
    siblings.sort(childSort);
  }

  // Traverse the full machine inventory, before any collapse, grouping or filtering.
  const descendantsOf = (session: TSession): TSession[] => {
    const descendants: TSession[] = [];
    const seen = new Set<string | TSession>([sessionIdentityId(session) || session]);
    const pending = [...(children.get(sessionIdentityId(session) || "") || [])];
    while (pending.length) {
      const child = pending.pop()!;
      const id = sessionIdentityId(child);
      const key = id || child;
      if (seen.has(key)) continue;
      seen.add(key);
      descendants.push(child);
      if (id) pending.push(...(children.get(id) || []));
    }
    return descendants;
  };

  const ordered: DelegationSessionRow<TSession>[] = [];
  const visited = new Set<string | TSession>();
  const appendTree = (session: TSession, roleOverride?: DelegationRowRole): void => {
    const id = sessionIdentityId(session);
    const visitKey = id || session;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);
    const parent = sessionParentReference(session);
    const childSessions = id ? children.get(id) || [] : [];
    ordered.push({
      session,
      role: roleOverride ?? (parent ? "child" : "root"),
      parent,
      childSummary: childSessions.length > 0 ? summarizeDelegationChildren(childSessions, descendantsOf(session)) : null,
    });
    for (const child of childSessions) appendTree(child);
  };

  for (const session of topLevel) appendTree(session);
  for (const session of orphaned) appendTree(session, "orphan");
  for (const session of sessions) appendTree(session);
  return ordered;
}

export function delegationGridMembers<TSession extends DelegationSessionLike>(
  sessions: readonly TSession[],
  root: TSession,
): DelegationSessionRow<TSession>[] {
  const rootId = sessionIdentityId(root);
  const rows = projectDelegationSessions(sessions);
  const rootRow = rows.find(row => row.session === root || (rootId !== null && sessionIdentityId(row.session) === rootId));
  if (!rootRow || rootRow.role !== "root") return [];

  const memberIds = new Set<string>();
  if (rootId) memberIds.add(rootId);
  return rows.filter(row => {
    if (row === rootRow) return true;
    if (!row.parent || !memberIds.has(row.parent.wolfpackSessionId)) return false;
    const id = sessionIdentityId(row.session);
    if (id) memberIds.add(id);
    return true;
  });
}
