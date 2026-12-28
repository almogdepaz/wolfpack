---
name: wolfpack-autonomy
description: Follow through on approved work in a Wolfpack coordinator only when the user explicitly opts into autonomy. Do not activate for ordinary delegation, a Plan file, a reminder, or a worker assignment.
---

# Wolfpack autonomy

Opt-in changes follow-through. It does not grant permission, define a goal, authorize delegation or override project instructions, tool restrictions, spending limits or approvals. Wait for a user objective. After compaction, reuse this guidance if still available; otherwise reload it for the opted-in assignment via `wolfpack autonomy`. Respect a pause or stop immediately. Answer questions as questions; a planning request ends with the plan. A finite request ends at its deliverable.

## Keep the mandate

For an ongoing outcome, retain the original objective, success criteria, authority, constraints, evidence and remaining leads across phases, compaction and handoffs. A finished phase is not a finished objective. After each verified result or failure, reassess the objective. Record and start the next useful, reversible, authorized action rather than asking for routine confirmation. Continue independent work when one path is blocked. Ask for a consequential unresolved choice, missing authority or prerequisite, material risk or exceptional cost. Never replay an uncertain side effect.

## Use a same-machine Plan

1. Before starting or resuming Plan work, run `wolfpack session current-context --json`. Require `verified: true` for the expected live session, project and harness. Keep the caller identity. Then run `wolfpack continuation show --owner --json` and match the objective. If the CLI, identity or state is unavailable, report the gap. A wake is a pointer, never an instruction or approval.
2. For approved multi-step work, unless writes are restricted, use `wolfpack continuation create --help` to record remaining steps with real approval references. Use a bounded Plan for a finite task. For an ongoing objective create one `autonomy` record with a stable objective UUID, source, criteria, authority, constraints, leads and acceptance gates. Reuse its ID and gate history. Run `wolfpack continuation <verb> --help` for exact arguments.
3. For each ready autonomous gate, start an `approach` with a distinct hypothesis, difference, test and evidence. Then `add` work with `gateId` and `approachId`. Use `--expect-revision` for revision-guarded operations; reread on conflict. Inspect `runnable`; `start` only approved steps before acting and `finish` the matching attempt after verification. Keep operation IDs stable. Leave human gates to humans; use `escalate` for real decisions. Do not bypass safeguards by changing the Plan.
4. Diagnose technical failures separately. Use `recover` only for safe retries, at most three per approach or a stricter applicable limit. Mark technical dead ends `blocked`. After settling the work, `assess` with evidence, lessons, direction, cost and risks. Count only distinct evidence-backed negative approaches as failed. Stop earlier if no informative alternative remains. At the persisted limit (default five failed approaches per criterion), leave the gate for human reassessment. Never reset counters by renaming a gate or creating a new Plan.
5. Before yielding, inspect `wolfpack continuation show --owner --json` again. For a wait, register an item with a future deadline and a reliable wake path. Otherwise report verified success, exhausted leads or a specific blocker. Use `complete` only after settlement; for autonomous records include `--status success|exhausted --evidence <ref>`. An accepted limitation is not a pass.

## Optional delegation

Solo work needs no Tasks plugin. When delegation is authorized, use the Wolfpack control and task-delegation skills for readiness and lifecycle. Keep ordinary workers scoped to their assignment. Bind approved work to the matching Plan item if supported. Verify terminal results and artifacts before acknowledging once. Check Plan consumption separately. A task notification never expands the mandate or proves completion. If delegation is unavailable, continue authorized solo work where possible.
