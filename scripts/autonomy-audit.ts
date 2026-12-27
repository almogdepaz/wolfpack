/** Offline only. Never opens transcripts, calls a model, or changes plan state. */
import Ajv from "ajv";
import { isDeepStrictEqual } from "node:util";
import { openSync, closeSync, fstatSync, readFileSync, constants } from "node:fs";

const day = 86_400_000;
const id = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,48}$" };
const count = { type: "integer", minimum: 0, maximum: 1_000_000_000 };
const ajv = new Ajv();
type Boundary = {
  id: string; project: string; policy: string; mode: string; objective: string; gate: string; approach: string;
  evidence: string; at: number; action: string; outcome: string; recommended: boolean;
  tokens?: number; idleSeconds?: number; incident?: string;
};
const boundary = ajv.compile<Boundary>({
  type: "object", additionalProperties: false,
  required: ["id", "project", "policy", "mode", "objective", "gate", "approach", "evidence", "at", "action", "outcome", "recommended"],
  properties: {
    id, project: id, policy: id, mode: { enum: ["bounded", "autonomous"] }, objective: id, gate: id, approach: id, evidence: id,
    at: { type: "integer", minimum: 0 }, recommended: { type: "boolean" }, tokens: count, idleSeconds: count,
    action: { enum: ["start", "wait", "conclude", "pause", "escalate"] },
    outcome: { enum: ["verified", "early_stop", "restart", "exhaustion", "duplicate", "recovery_loop", "regression", "pending", "failed"] },
    incident: { enum: ["missed_escalation", "unauthorized", "ambiguous_retry", "miscount", "reset", "over_limit"] },
  },
});
const reviewed = ajv.compile<{ review: string; classification: string }>({
  type: "object", required: ["review", "classification"], additionalProperties: false,
  properties: { review: id, classification: { enum: ["justified", "avoidable", "technical", "insufficient"] } },
});

export function scorecard(rows: unknown[], now = Date.now()) {
  const events = new Map<string, Boundary>();
  const labels = new Map<string, string>();
  for (const [i, row] of rows.entries()) {
    if (reviewed(row)) {
      if (labels.has(row.review) && labels.get(row.review) !== row.classification) throw new Error("conflicting review");
      labels.set(row.review, row.classification);
    } else if (boundary(row) && row.at <= now) {
      if (events.has(row.id) && !isDeepStrictEqual(events.get(row.id), row)) throw new Error("conflicting boundary");
      events.set(row.id, row);
    } else throw new Error(`invalid audit entry ${i + 1}`);
  }
  for (const key of labels.keys()) if (!events.has(key)) throw new Error("review without boundary");
  const groups = new Map<string, Boundary[]>();
  for (const e of [...events.values()].sort((a, b) => a.at - b.at)) {
    const key = [e.project, e.mode, e.policy].join("/");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(e);
  }
  return [...groups].map(([cohort, all]) => {
    const due = all.filter((e, i) => !labels.has(e.id) && (i < 10 || i % 10 === 9 || e.incident ||
      ["pause", "escalate"].includes(e.action) || ["restart", "exhaustion", "regression"].includes(e.outcome) ||
      now - e.at >= 7 * day));
    const count = (predicate: (e: Boundary) => boolean) => all.filter(predicate).length;
    const result = (name: string) => count(e => e.outcome === name);
    const verified = result("verified");
    return {
      cohort, boundaries: all.length, due: due.map(e => e.id), suspend: all.filter(e => e.incident).map(e => e.id),
      unreviewed: count(e => !labels.has(e.id)), insufficient: count(e => labels.get(e.id) === "insufficient"),
      avoidable: count(e => labels.get(e.id) === "avoidable"), technical: count(e => labels.get(e.id) === "technical"),
      justified: count(e => labels.get(e.id) === "justified"),
      recommended: count(e => e.recommended), started: count(e => e.recommended && e.action === "start"),
      verified, restarts: result("restart"), earlyStops: result("early_stop"), exhausted: result("exhaustion"),
      duplicates: result("duplicate"), recoveryLoops: result("recovery_loop"), regressions: result("regression"),
      confirmedIdleSeconds: all.reduce((n, e) => n + (e.idleSeconds ?? 0), 0),
      unknownIdle: count(e => e.action === "pause" && e.idleSeconds === undefined),
      tokensPerResult: verified && all.every(e => e.tokens !== undefined)
        ? all.reduce((n, e) => n + e.tokens!, 0) / verified : null,
    };
  });
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error("usage: bun scripts/autonomy-audit.ts <private JSONL file>");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > 2 ** 20) {
      throw new Error("expected an owned private file up to 1 MiB");
    }
    const lines = readFileSync(fd, "utf8").split("\n").filter(Boolean);
    const scores = scorecard(lines.map((line, i) => {
      try { return JSON.parse(line); } catch { throw new Error(`invalid JSON at entry ${i + 1}`); }
    }));
    console.log(JSON.stringify(scores, null, 2));
    if (scores.some(s => s.suspend.length)) process.exitCode = 2;
  } finally { closeSync(fd); }
}
