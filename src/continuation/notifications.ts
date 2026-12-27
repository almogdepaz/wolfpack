import { reminderKind } from "../continuation-actions";
import type { Continuation, Decision } from "./domain";
import type { ContinuationStore } from "./store";
import type { createPushService } from "../server/push";
import { buildSessionNotificationUrl } from "../session-notification-route";
import { LOCAL_MACHINE_IDENTITY } from "../tailnet-peer-registry";
import { createLogger, errMsg } from "../log";

export type ContinuationPush = Pick<ReturnType<typeof createPushService>, "sendPush" | "getSubscriptionCount">;
const RETRY_DELAYS = [60_000, 600_000, 3_600_000] as const;
const MAX_ATTEMPTS = 1 + RETRY_DELAYS.length;
const log = createLogger("continuation");
function dueAt(decision: Decision): number {
  return decision.notify.attempts > 0 && decision.notify.lastAt
    ? Date.parse(decision.notify.lastAt) + (RETRY_DELAYS[decision.notify.attempts - 1] ?? 0) : 0;
}
function isTerminal(record: Continuation): boolean {
  return record.state === "complete" || record.state === "abandoned";
}
export function nextNotificationAt(record: Continuation): number | undefined {
  if (isTerminal(record)) return undefined;
  const at = Math.min(...record.decisions.filter(d => !d.resolution && !d.acknowledgedAt && d.notify.state === "pending").map(dueAt));
  return Number.isFinite(at) ? at : undefined;
}
/** Provider calls never hold a record lock. A crash after acceptance may duplicate. */
export async function notifyDecisions(store: ContinuationStore, id: string, push: ContinuationPush, now: () => number, sessionName?: string): Promise<Continuation> {
  const initial = await store.get(id);
  for (const decision of initial.decisions) {
    const record = await store.get(id);
    if (isTerminal(record)) return record;
    const current = record.decisions.find(d => d.id === decision.id);
    if (!current || current.resolution || current.acknowledgedAt || current.notify.state !== "pending" || dueAt(current) > now()) continue;
    let state: Decision["notify"]["state"], attempted = false;
    if (current.notify.attempts >= MAX_ATTEMPTS) state = "failed";
    else if (push.getSubscriptionCount() === 0) state = "no_endpoints";
    else {
      attempted = true;
      let sent = 0;
      try {
        const kind = reminderKind(record, current);
        const body = kind === "blocked" ? "Plan blocked. Review the failed work." : kind === "stalled" ? "Agent stalled. No progress after reminders."
          : `Continuation needs a decision: ${current.question ?? current.reason}`;
        sent = (await push.sendPush({ title: "Wolfpack", body,
          tag: `wolfpack-continuation-${id}-${current.id}`,
          url: buildSessionNotificationUrl({ sessionId: record.owner.sessionId, sessionName: sessionName ?? record.owner.sessionId, machineIdentity: LOCAL_MACHINE_IDENTITY }),
        }, { retry: false })).sent;
      } catch (error) { log.warn("continuation push failed", { id, decisionId: current.id, error: errMsg(error) }); }
      state = sent > 0 ? "sent" : current.notify.attempts + 1 >= MAX_ATTEMPTS ? "failed" : "pending";
    }
    await store.transact(id, latest => {
      const target = latest.decisions.find(d => d.id === current.id);
      if ((latest.autonomy && isTerminal(latest)) || !target || target.notify.state !== "pending") return;
      target.notify.state = state;
      if (attempted) { target.notify.attempts++; target.notify.lastAt = new Date(now()).toISOString(); }
    });
  }
  return store.get(id);
}
