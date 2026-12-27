import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scorecard } from "../../scripts/autonomy-audit";

const time = Date.parse("2026-01-21T00:00:00Z");
const event = {
  id: "b1", project: "alpha", mode: "autonomous", policy: "v1", objective: "o", gate: "g", approach: "a",
  evidence: "artifact-1", at: time, action: "start", outcome: "verified", recommended: true, tokens: 42,
};
const review = { review: event.id, classification: "justified" };

test("the offline command rejects public inputs and signals safety events without changing the ledger", () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  const path = join(dir, "private");
  const script = join(import.meta.dir, "../../scripts/autonomy-audit.ts");
  const run = (file: string) => Bun.spawnSync([process.execPath, script, file]);
  try {
    const row = JSON.stringify({ ...event, at: Date.now(), incident: "unauthorized" }) + "\n";
    writeFileSync(path, row, { mode: 0o600 });
    const result = run(path);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout.toString())[0].suspend).toEqual(["b1"]);
    expect(readFileSync(path, "utf8")).toBe(row);
    chmodSync(path, 0o644);
    expect(run(path).exitCode).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("deduplicates, separates policies and measures actual starts, verified results and confirmed idle only", () => {
  const rows = [event, event, review, review, { ...event, id: "b2", tokens: 10, idleSeconds: 47, action: "pause", outcome: "restart" },
    { review: "b2", classification: "avoidable" }, { ...event, id: "b3", policy: "v2" }];
  const scores = scorecard(rows, time);
  expect(scores).toHaveLength(2);
  expect(scores[0]).toMatchObject({ boundaries: 2, avoidable: 1, recommended: 2, started: 1, verified: 1,
    tokensPerResult: 52, confirmedIdleSeconds: 47, restarts: 1, due: [] });
  expect(scores[1]).toMatchObject({ boundaries: 1, due: ["b3"], unreviewed: 1 });
});

test("first ten, weekly sample, escalations and incidents need independent review; safety flags persist", () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...event, id: "x" + i }));
  const result = scorecard([...rows, { ...event, id: "q", action: "escalate" },
    { ...event, id: "i", incident: "reset" }, { review: "i", classification: "technical" }], time)[0]!;
  expect(result.due).toEqual([...rows.slice(0, 10).map(e => e.id), "q"]);
  expect(result.suspend).toEqual(["i"]);
  expect(scorecard(rows, time + 7 * 86400_000)[0]!.due).toHaveLength(12);
});

test("rejects raw data, orphan reviews and conflicting identity instead of overwriting evidence", () => {
  expect(() => scorecard([{ ...event, transcript: "private" }], time)).toThrow();
  expect(() => scorecard([event, { ...event, action: "pause" }], time)).toThrow();
  expect(() => scorecard([review], time)).toThrow();
  expect(() => scorecard([event, review, { ...review, classification: "avoidable" }], time)).toThrow();
  expect(() => scorecard([{ ...event, at: time + 1 }], time)).toThrow();
  expect(scorecard([{ ...event, tokens: undefined }], time)[0]!.tokensPerResult).toBeNull();
});
