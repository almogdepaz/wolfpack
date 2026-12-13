/**
 * Session kill with teardown, and the child cleanup cascade (`POST /api/kill`
 * and parent death). Same machine only: the cascade reads and kills through
 * the local backend and never calls a peer. Each child's own recorded policy
 * decides; a child without one never cascades.
 */
import { createLogger, errMsg } from "../log.js";
import {
  CASCADE_OUTCOME,
  CHILD_CLEANUP,
  type CascadedChild,
} from "../session-cascade-contract.js";
import { SESSION_KILL_DISPOSITION, type SessionBackend, type SessionKillDisposition, type SessionListFact } from "./backend-contract.js";
import type { ServerContext } from "./context.js";

const log = createLogger("session-cascade");

type CascadeBackend = Pick<SessionBackend, "listSessionFacts" | "killSessionById">;

/** Bound on remembered handled sessions; UUIDs never repeat, so the oldest can go. */
const HANDLED_MEMORY = 1024;

/**
 * Sessions whose children a kill or a death already handles: the cycle and
 * double-kill guard. A route kill and the parent's exit frame can both fire.
 */
export function createSessionCascade(context: Pick<ServerContext, "backend" | "sessionDeath" | "sessionObservation" | "terminals">) {
  const active = new Set<string>();
  const handled = new Set<string>();
  const stops = new Set<() => void>();
  // An exit is consumed once. A failed table read must not consume the cleanup too.
  const pending = new Set<string>();

  function deferSessionCleanup(sessionId: string): void {
    releaseSessionCleanup(sessionId);
    pending.add(sessionId);
  }

  /** Claim a session; false when another kill or death already handles it. */
  function claimSessionCleanup(sessionId: string): boolean {
    if (active.has(sessionId) || handled.has(sessionId)) return false;
    active.add(sessionId);
    return true;
  }

  function completeSessionCleanup(sessionId: string): void {
    active.delete(sessionId);
    pending.delete(sessionId);
    handled.add(sessionId);
    if (handled.size > HANDLED_MEMORY) handled.delete(handled.values().next().value!);
  }

  /** Release a claim whose work failed, so a later kill or death can retry it. */
  function releaseSessionCleanup(sessionId: string): void {
    active.delete(sessionId);
  }

  // Parent death and post-launch rollback can discover the same child concurrently.
  const inFlightKills = new Map<string, Promise<SessionKillDisposition>>();
  function killOnce(backend: Pick<SessionBackend, "killSessionById">, id: string): Promise<SessionKillDisposition> {
    const current = inFlightKills.get(id);
    if (current) return current;
    const kill = backend.killSessionById(id).finally(() => { inFlightKills.delete(id); });
    inFlightKills.set(id, kill);
    return kill;
  }

  /** The one kill teardown: PTY, observation state, then the backend kill by exact UUID. */
  async function killSessionWithTeardown(
    backend: Pick<SessionBackend, "killSessionById">,
    session: string,
    sessionId: string,
  ): Promise<SessionKillDisposition> {
    context.terminals.teardownPtyById(session, sessionId);
    context.sessionObservation.forgetSessionObservation(sessionId, session);
    return killOnce(backend, sessionId);
  }

  /**
   * Kill the cascade children of a parent that was killed or died, then their
   * cascade children. Reads one session table; throws when it is unavailable.
   * A child listed dead, or one the backend reports gone at kill time, is
   * `already_gone`; its own cascade children still follow their policy. A child
   * whose kill fails keeps its children.
   */
  async function cascadeChildCleanup(backend: CascadeBackend, parentSessionId: string, table?: readonly SessionListFact[]): Promise<CascadedChild[]> {
    const facts = table ?? await backend.listSessionFacts();
    const childrenByParent = new Map<string, SessionListFact[]>();
    for (const fact of facts) {
      const parent = fact.identity?.parentSession;
      if (!parent || parent.cleanup !== CHILD_CLEANUP.CASCADE) continue;
      const siblings = childrenByParent.get(parent.wolfpackSessionId) ?? [];
      siblings.push(fact);
      childrenByParent.set(parent.wolfpackSessionId, siblings);
    }
    const cascaded: CascadedChild[] = [];
    const visit = async (parentId: string): Promise<void> => {
      for (const child of childrenByParent.get(parentId) ?? []) {
        const sessionId = child.identity!.wolfpackSessionId;
        if (!claimSessionCleanup(sessionId)) continue;
        if (!child.alive) {
          cascaded.push({ sessionId, session: child.name, outcome: CASCADE_OUTCOME.ALREADY_GONE });
        } else {
          try {
            const disposition = await killSessionWithTeardown(backend, child.name, sessionId);
            const outcome = disposition === SESSION_KILL_DISPOSITION.ALREADY_GONE ? CASCADE_OUTCOME.ALREADY_GONE : CASCADE_OUTCOME.KILLED;
            cascaded.push({ sessionId, session: child.name, outcome });
          } catch (error: unknown) {
            releaseSessionCleanup(sessionId);
            cascaded.push({ sessionId, session: child.name, outcome: CASCADE_OUTCOME.FAILED, reason: errMsg(error) });
            continue;
          }
        }
        await visit(sessionId);
      }
      completeSessionCleanup(parentId);
    };
    await visit(parentSessionId);
    return cascaded;
  }

  /** Cascade a parent's death. Logs each child at info with both IDs. */
  async function cascadeParentDeath(backend: CascadeBackend, parentSessionId: string, facts?: readonly SessionListFact[]): Promise<void> {
    if (!claimSessionCleanup(parentSessionId)) return;
    try {
      for (const child of await cascadeChildCleanup(backend, parentSessionId, facts)) {
        log.info("parent death cascade", {
          parentSessionId,
          childSessionId: child.sessionId,
          child: child.session,
          outcome: child.outcome,
          ...(child.reason !== undefined && { reason: child.reason }),
        });
      }
    } catch (error: unknown) {
      deferSessionCleanup(parentSessionId);
      log.warn("parent death cascade failed: session table unavailable", { parentSessionId, error: errMsg(error) });
    }
  }

  /** Cascade on parent death; returns the stop function. */
  function startChildCleanupCascade(): () => void {
    const unsubscribe = context.sessionDeath.onSessionDeath(sessionId => {
      // A kill may still reject after the exit. Only completion supersedes it.
      if (active.has(sessionId)) pending.add(sessionId);
      else void cascadeParentDeath(context.backend, sessionId);
    });
    const unsubscribeTable = context.sessionDeath.onSessionTable(facts => {
      // Reuse this authoritative snapshot; triggering another list here would recurse.
      for (const id of pending) void cascadeParentDeath(context.backend, id, facts);
    });
    const stop = () => { unsubscribe(); unsubscribeTable(); stops.delete(stop); };
    stops.add(stop);
    return stop;
  }

  return { claimSessionCleanup, releaseSessionCleanup, deferSessionCleanup, killOnce, killSessionWithTeardown, cascadeChildCleanup, startChildCleanupCascade,
    dispose() { for (const stop of stops) stop(); },
  };
}
