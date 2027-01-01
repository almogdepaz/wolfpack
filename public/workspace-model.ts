import { sessionRuntimeState, sessionRuntimeUi, sessionTier } from "../src/agent-runtime-ui";
import { delegationRootSession, projectDelegationSessions, sessionAttention, sessionIdentityId, sessionParentReference, summarizeDelegationChildren } from "./delegation-sessions";
import type { DelegationSessionRow } from "./delegation-sessions";
import { hasFreshStatus, statusTime } from "./inbox-model";
import type { InboxGroup, InboxSession, InboxTarget } from "./inbox-model";
import { compareSessionAttention, sessionRequest, sessionSection } from "./session-triage";

/** One exact folder on one machine. Wolfpack records no repository identity, so equal names are not joined. */
export interface Project {
  readonly key: string;
  readonly machine: string;
  readonly machineName: string;
  /** "" when its sessions recorded no folder. */
  readonly path: string;
  readonly name: string;
  /** Parent folder, only where the name repeats on this machine. */
  readonly hint: string;
  /** Folder name disambiguated within its machine. */
  readonly label: string;
  /** Parent-first, with whole families. */
  readonly rows: readonly DelegationSessionRow<InboxSession>[];
  /** Every session once, in the shared status words. */
  readonly summary: string;
  readonly working: boolean;
  readonly requests: number;
}

const folderName = (path: string): string => path.slice(path.lastIndexOf("/") + 1) || path;
const folderOf = (session: InboxSession): string => {
  const path = session.identity?.projectPath;
  return typeof path === "string" ? path.replace(/(?!^)\/+$/, "") : "";
};

/** A family stays with its top session, because its children often run in other worktrees. */
export function projects(groups: readonly InboxGroup[]): Project[] {
  return groups.filter(group => group.online).flatMap(group => {
    const machine = group.machine.url || "";
    const folders = new Map<string, DelegationSessionRow<InboxSession>[]>();
    for (const row of projectDelegationSessions(group.sessions)) {
      const path = folderOf(delegationRootSession(group.sessions, row.session, true) ?? row.session);
      const rows = folders.get(path);
      if (rows) rows.push(row); else folders.set(path, [row]);
    }
    const names = [...folders.keys()].map(folderName);
    return [...folders].map(([path, rows]): Project => {
      const folder = folderName(path), sessions = rows.map(row => row.session);
      const name = folder || "No project folder";
      const hint = names.filter(other => other === folder).length > 1 ? folderName(path.slice(0, path.lastIndexOf("/"))) : "";
      return {
        key: JSON.stringify([machine, path]), machine, machineName: group.machine.name, path, rows,
        name, hint, label: hint ? `${name} · ${hint}` : name,
        summary: summarizeDelegationChildren(sessions).text,
        working: sessions.some(session => sessionTier(session) === "work"),
        requests: sessions.filter(session => sessionAttention(session)).length,
      };
    });
  // Refreshes reorder machines, so the order must not depend on theirs. This machine comes first.
  }).sort((left, right) => Number(!left.path) - Number(!right.path) || left.name.localeCompare(right.name)
    || Number(!!left.machine) - Number(!!right.machine) || left.machineName.localeCompare(right.machineName) || left.key.localeCompare(right.key));
}

export function projectOf(all: readonly Project[], target: InboxTarget): Project | undefined {
  return all.find(project => project.machine === target.machine
    && project.rows.some(row => sessionIdentityId(row.session) === target.sessionId));
}

export type WorkSection = "need" | "held" | "work" | "fail" | "result" | "quiet";
export function workSection(session: InboxSession): WorkSection {
  const section = sessionSection(session);
  if (section) return section === "need" ? "need" : "held";
  const tier = sessionTier(session);
  if (tier !== "idle") return tier === "fail" ? "fail" : "work";
  return hasFreshStatus(session) && sessionRuntimeUi(session).label === "done" ? "result" : "quiet";
}

/** Requests are already in review order. The remembered project can be gone. */
export function landingProject(all: readonly Project[], requests: readonly InboxTarget[], remembered: string | null): Project | undefined {
  for (const request of requests) {
    const project = projectOf(all, request);
    if (project) return project;
  }
  return all.find(project => project.key === remembered)
    ?? all.find(project => project.rows.some(row => workSection(row.session) === "work")) ?? all[0];
}

const hasPlan = (session: InboxSession): boolean => !!session.continuation?.records.length;

/** The session whose Plan explains the selected one: itself, else its nearest ancestor. */
export function planOwner(project: Project, sessionId: string | null): InboxSession | undefined {
  const sessions = project.rows.map(row => row.session);
  if (sessionId === null) {
    const owners = sessions.filter(hasPlan);
    return owners.find(session => session.continuation!.openDecisions > 0)
      ?? owners.find(session => session.continuation!.state !== "paused") ?? owners[0];
  }
  const visited = new Set<string>();
  for (let id: string | undefined = sessionId; id && !visited.has(id);) {
    visited.add(id);
    const session = sessions.find(candidate => sessionIdentityId(candidate) === id);
    if (!session || hasPlan(session)) return session;
    id = sessionParentReference(session)?.wolfpackSessionId;
  }
  return undefined;
}

type InboxSection = "questions" | "problems" | "completed";
interface InboxEntry {
  project: Project;
  session: InboxSession;
  id: string;
  text: string;
  at: number | null;
}

const activityLabels = {
  complete: "Plan completed", exhausted: "Plan exhausted", result: "Result ready", assignment: "Assignment completed",
  failed: "Failed", blocked: "Plan blocked", stalled: "Plan stalled",
};

/** One current item per live session. A question wins over any result or problem. */
export function inboxFeed(all: readonly Project[]): Record<InboxSection, InboxEntry[]> {
  const sections: Record<InboxSection, InboxEntry[]> = { questions: [], problems: [], completed: [] };
  for (const project of all) for (const { session } of project.rows) {
    const id = sessionIdentityId(session);
    if (!id) continue;
    const plan = session.continuation;
    const request = sessionRequest(session);
    const at = statusTime(session);
    const add = (section: InboxSection, text: string, time: number | null) =>
      sections[section].push({ project, session, id, text, at: time });
    if (request) {
      const seen = sessionAttention(session) ? "" : "Seen, still waiting · ";
      add("questions", seen + request.label + (request.text && ": " + request.text),
        plan?.openDecisions ? Date.parse(plan.request?.openedAt ?? "") || null : at);
      continue;
    }
    const state = sessionRuntimeState(session);
    const activity = plan?.activity;
    const kind = plan?.state === "blocked" || plan?.state === "stalled" ? plan.state : activity?.kind;
    const recorded = Date.parse(activity?.at ?? "") || null;
    const result = kind === "complete" || kind === "result" || kind === "assignment";
    // Problems outrank results. Prefer the newer of two completions.
    const newerDone = state === "done" && (at ?? 0) > (recorded ?? 0);
    if (kind && (!result || (state !== "failed" && !newerDone))) {
      const text = activity?.text || plan?.headline;
      add(result ? "completed" : "problems", activityLabels[kind] + (text ? ": " + text : ""), recorded);
    } else if (state === "failed" || state === "done") {
      const message = session.runtimeState?.message;
      // Screen output can illustrate a reported state, never establish one.
      const detail = typeof message === "string" && message ? ": " + message.slice(0, 200)
        : typeof session.lastLine === "string" && session.lastLine ? " · Screen: " + session.lastLine.slice(0, 160) : "";
      add(state === "done" ? "completed" : "problems", (state === "done" ? "Session done" : "Session failed") + detail, at);
    }
  }
  const newest = (a: InboxEntry, b: InboxEntry) => (b.at ?? 0) - (a.at ?? 0);
  sections.questions.sort((a, b) => compareSessionAttention(a.session, b.session));
  sections.problems.sort(newest);
  sections.completed.sort(newest);
  return sections;
}

export interface ActivityEvent {
  readonly at: number;
  readonly text: string;
  readonly session: InboxSession;
}

/** Only times that Wolfpack recorded: the start, the current status and the open request of each live session. */
export function activityFeed(project: Project): ActivityEvent[] {
  return project.rows.flatMap(({ session }) => {
    const request = sessionRequest(session);
    const ask = request && request.label + (request.text && `: ${request.text}`);
    const decision = (session.continuation?.openDecisions ?? 0) > 0;
    const label = sessionRuntimeUi(session).label;
    const events: [number | null, string][] = [
      [Date.parse(session.identity?.createdAt ?? ""), "Started"],
      [decision ? Date.parse(session.continuation!.request?.openedAt ?? "") : null, ask || ""],
      [statusTime(session), !decision && ask || label.charAt(0).toUpperCase() + label.slice(1)],
    ];
    return events.flatMap(([at, text]) => at !== null && Number.isFinite(at) ? [{ at, text, session }] : []);
  }).sort((left, right) => right.at - left.at);
}
