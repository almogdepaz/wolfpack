import type { sessionRuntimeState } from "../src/agent-runtime-ui";
import type { AGENT_STATUS_FRESHNESS } from "../src/agent-status-contract";
import type { DelegationSessionLike } from "./delegation-sessions";
import { sessionIdentityId } from "./session-reference";
import type { compareSessionAttention, sessionAttention } from "./session-triage";

const FRESH: typeof AGENT_STATUS_FRESHNESS.FRESH = "fresh";

export type InboxSession = DelegationSessionLike & {
  readonly runtimeState?: DelegationSessionLike["runtimeState"] & { readonly changedAt?: unknown };
};

export interface InboxGroup {
  /** An empty URL is this machine. */
  readonly machine: { readonly url?: string; readonly name: string };
  readonly sessions: readonly InboxSession[];
  readonly online: boolean;
  readonly pending?: boolean;
  readonly failure?: string;
}

/** Names are reusable; only the machine and session UUID identify a target. */
export interface InboxTarget {
  readonly machine: string;
  readonly sessionId: string;
}

type RequestKind = "decision" | "input";
export type AttentionKind = RequestKind | "blocked" | "stalled" | "failure";

export interface AttentionItem extends InboxTarget {
  readonly kind: RequestKind;
  readonly session: InboxSession;
  readonly machineName: string;
}

export type ResolvedTarget =
  | { readonly status: "live"; readonly session: InboxSession; readonly group: InboxGroup }
  | { readonly status: "gone" | "offline"; readonly session?: undefined; readonly group?: InboxGroup };

const machineUrl = (group: InboxGroup): string => group.machine.url || "";

export function sameTarget(left: InboxTarget | null | undefined, right: InboxTarget | null | undefined): boolean {
  return !!left && !!right && left.machine === right.machine && left.sessionId === right.sessionId;
}

/** Offline and gone are different facts: an offline machine says nothing about its sessions. */
export function resolveTarget(groups: readonly InboxGroup[], target: InboxTarget): ResolvedTarget {
  const group = groups.find(candidate => machineUrl(candidate) === target.machine);
  if (!group?.online) return { status: "offline", group };
  const session = group.sessions.find(candidate => sessionIdentityId(candidate) === target.sessionId);
  return session ? { status: "live", session, group } : { status: "gone", group };
}

/** The app already bundles the one status classification and order. The lazy Inbox borrows them. */
export interface InboxClassification {
  readonly compareSessionAttention: typeof compareSessionAttention;
  readonly sessionAttention: typeof sessionAttention;
  readonly sessionRuntimeState: typeof sessionRuntimeState;
}

export function createInboxModel({ compareSessionAttention, sessionAttention, sessionRuntimeState }: InboxClassification) {
  function attentionKind(session: InboxSession): RequestKind | null;
  function attentionKind(session: InboxSession, includeViewed: true): AttentionKind | null;
  function attentionKind(session: InboxSession, includeViewed = false): AttentionKind | null {
    if (sessionAttention(session, includeViewed)) return (session.continuation?.openDecisions ?? 0) > 0 ? "decision" : "input";
    // Keep diagnostic labels in a manually opened brief without creating a request.
    if (!includeViewed) return null;
    const state = session.continuation?.state;
    if (state === "blocked" || state === "stalled") return state;
    return sessionRuntimeState(session) === "failed" ? "failure" : null;
  }

  /** Sessions without a UUID cannot be targeted safely, so they are never offered here. */
  function attentionItems(groups: readonly InboxGroup[]): AttentionItem[] {
    return groups.filter(group => group.online).flatMap(group => group.sessions.flatMap(session => {
      const kind = attentionKind(session);
      const sessionId = sessionIdentityId(session);
      return kind && sessionId ? [{ kind, session, sessionId, machine: machineUrl(group), machineName: group.machine.name }] : [];
    })).sort((left, right) => compareSessionAttention(left.session, right.session));
  }

  return { attentionKind, attentionItems };
}

/** A new request on a session that was already visited is a new stop. */
function requestStamp(item: AttentionItem): string {
  const plan = item.session.continuation;
  return JSON.stringify([item.machine, item.sessionId, item.kind, item.session.runtimeState?.transitionSequence,
    plan?.openDecisions, plan?.records?.map(record => record.id)]);
}

export interface NextRequest {
  /** The next stop after `from`, without moving. */
  peek(items: readonly AttentionItem[], from: InboxTarget | null): AttentionItem | null;
  /** Record an explicit visit. Visiting a stop again starts a new round. */
  visit(items: readonly AttentionItem[], item: AttentionItem): void;
  /** Record that the user is already looking at this request. */
  seen(item: AttentionItem, items: readonly AttentionItem[]): void;
}

export function createNextRequest(): NextRequest {
  const visited = new Set<string>();
  function seen(item: AttentionItem, items: readonly AttentionItem[]): void {
    // Terminal refreshes can observe many transitions without another Next click.
    const live = new Set(items.map(requestStamp));
    for (const stamp of visited) if (!live.has(stamp)) visited.delete(stamp);
    visited.add(requestStamp(item));
  }
  return {
    peek(items, from) {
      const others = items.filter(item => !sameTarget(item, from));
      return others.find(item => !visited.has(requestStamp(item))) ?? others[0] ?? null;
    },
    visit(items, item) {
      if (visited.has(requestStamp(item))) visited.clear();
      seen(item, items);
    },
    seen,
  };
}

export interface ObservedChange extends InboxTarget {
  readonly session: InboxSession;
  readonly machineName: string;
  /** Time of the current status, when the server still reports that status as fresh. */
  readonly status: number | null;
  readonly output: number | null;
  /** Peers do not report output times, which differs from having seen no output. */
  readonly outputAvailable: boolean;
  readonly latest: number | null;
}

function timestamp(value: unknown): number | null {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

const CLOCK_SKEW_MS = 60_000;

export function ageText(time: number): string {
  const elapsed = Date.now() - time;
  // Machine clocks can differ. Do not turn a future time into an age.
  if (elapsed < -CLOCK_SKEW_MS) return `at ${new Date(time).toLocaleString()}`;
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  return minutes < 1_440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1_440)}d ago`;
}

export function hasFreshStatus(session: InboxSession): boolean {
  return session.runtimeState?.freshness === FRESH && session.runtimeState.stale === false;
}

export function statusTime(session: InboxSession): number | null {
  return hasFreshStatus(session) ? timestamp(session.runtimeState?.changedAt) : null;
}

/** One entry per live session. The server keeps no event history, so none is implied. */
export function observedChanges(groups: readonly InboxGroup[]): ObservedChange[] {
  return groups.filter(group => group.online).flatMap(group => group.sessions.flatMap(session => {
    const sessionId = sessionIdentityId(session);
    if (!sessionId) return [];
    const machine = machineUrl(group);
    const status = statusTime(session);
    const output = timestamp(session.activity?.lastRenderedActivityAt);
    const latest = status === null ? output : output === null ? status : Math.max(status, output);
    return [{ session, sessionId, machine, machineName: group.machine.name, status, output, outputAvailable: !machine, latest }];
  })).sort((left, right) => (right.latest ?? -Infinity) - (left.latest ?? -Infinity) || 0);
}
