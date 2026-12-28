import { CONTINUATION_NODE_INPUT_FIELDS } from "../continuation/domain.js";
import { CONTINUATION_MUTATION_FIELDS } from "../continuation/gateway.js";
import { call } from "./api.js";
import { print, printError } from "../terminal-output.js";

export const CONTINUATION_USAGE = `Usage: wolfpack continuation show <id> [--json]
       wolfpack continuation show --owner [--json]
       wolfpack continuation list [--owner-session <uuid>] [--json]
       wolfpack continuation create --goal <goal> [--owner-session <uuid>] [--data <json>]
       wolfpack continuation <add|withdraw|bind|start|finish|report|consume|escalate|decide|set-state|approach|recover|assess|complete> <id> [--data <json>]

Mutation flags: --op-id <uuid> (reuse for retries), --expect-revision <n>, --json.
Node flags: --item <id>, --step <id>, --status <value>, --attempt <start-op-id>,
--result-ref <absolute-path>, --digest <sha256>, --task <uuid>, --ref <text>.
Decision flags: --question <text>, --decision <id>, --action <value>, --report-index <n>, --new-owner <uuid>, --choice <id>.
Autonomous: --gate <id>, --approach <id>, --evidence <ref>, --additional <n>.
Use --data for mandates, approach details, items, steps, dependency edges and escalation scope objects.
Same machine only. WOLFPACK_SESSION_ID identifies an agent, not a human.`;
const FLAGS: Readonly<Record<string, string>> = {
  "--owner-session": "ownerSessionId", "--goal": "goal", "--item": "itemId", "--step": "stepId", "--status": "status",
  "--attempt": "attemptId", "--result-ref": "resultRef", "--digest": "digest", "--task": "taskId", "--ref": "ref",
  "--decision": "decisionId", "--action": "action", "--report-index": "reportIndex", "--new-owner": "newSessionId",
  "--gate": "gateId", "--approach": "approachId", "--additional": "additional", "--evidence": "evidence",
  "--state": "state", "--reason": "reason", "--question": "question", "--choice": "choiceId", "--op-id": "opId", "--expect-revision": "expectRevision",
};
export function continuationHelp(verb?: string): string {
  const read = verb === "show" || verb === "get" || verb === "list";
  const fields = verb && CONTINUATION_MUTATION_FIELDS[verb];
  if (!verb || (!read && !fields)) return CONTINUATION_USAGE;
  const flags = read ? ["--owner", "--owner-session <uuid>", "--json"] : [
    ...Object.entries(FLAGS).filter(([, field]) => [...fields!, "opId", "expectRevision"].includes(field)).map(([flag]) => `${flag} <value>`), "--data <json>", "--json",
  ];
  const authority = read ? "any caller (read-only)" : verb === "set-state" ? "human; the owner may only abandon its own record" : verb === "decide" ? "human only" : ["create", "add", "withdraw"].includes(verb) ? "owner or human" : verb === "report" ? "owner or reporting child (own item only)" : "owner only";
  const longWork = `--data '{"items":[{"id":"ci","deadline":"<future ISO timestamp>"}],"steps":[{"id":"check","title":"wait for CI","background":"ci","gate":"approved","rerun":"safe","approvalRef":"user approved checks"}]}'`;
  const examples: Record<string, string> = {
    create: `--goal "run checks" ${longWork}`,
    approach: '<id> --gate quality --approach first --expect-revision 1 --data \'{"hypothesis":"cache","difference":"local","test":"benchmark","evidence":"profile"}\'',
    recover: '<id> --gate quality --approach first --expect-revision 2 --evidence trace --data \'{"diagnosis":"broken fixture"}\'',
    assess: '<id> --gate quality --approach first --expect-revision 3 --status failed --evidence report --data \'{"lessons":"slow","direction":"batch","cost":"1h","risks":"memory"}\'',
    add: `<id> ${longWork}`, bind: "<id> --item review --task <uuid>",
    withdraw: "<id> --step obsolete", start: "<id> --step check", finish: "<id> --step check --attempt <start-op-id> --status succeeded --ref /project/check.log",
    report: "<id> --item review --status completed --result-ref /project/review.json", consume: "<id> --item review --status completed",
    escalate: '<id> --reason owner_request --question "Resume with the approved staging target, or abandon this release?" --data \'{"scope":{"kind":"record"}}\'',
    decide: "<id> --decision <decision-id> --action approve", "set-state": "<id> --state abandoned", complete: "<id>",
    show: "<id> --json", get: "<id> --json", list: "--owner-session <uuid>",
  };
  const lines = [`Usage: wolfpack continuation ${verb}${verb === "create" ? "" : read ? " [id]" : " <id>"}`, `Flags: ${flags.join(", ")}`,
    `Authority: ${authority}. WOLFPACK_SESSION_ID identifies an agent, not a human.`,
    `Example: ${verb === "decide" ? "env -u WOLFPACK_SESSION_ID " : ""}wolfpack continuation ${verb} ${examples[verb]}`];
  if (verb === "create") lines.push('Use --goal for a short description of the intended outcome such as "Improve recall and accuracy". It appears in the continuation dialog. Put individual actions in steps.');
  if (verb === "create") lines.push(
    'Omit autonomy for bounded work. For a delegated ongoing outcome create once with --data \'{"autonomy":{"objectiveId":"<stable uuid>","criteria":"targets","authority":"local tests","source":"request","constraints":"no deploy","leads":"cache","gates":[{"id":"quality","criterion":"above baseline"}]}}\'.',
    "Keep followups on this same record. Only a human can set autonomy.defaultLimit and gates[].limit (1–10; default 5). requires lists earlier gate ids that must pass.");
  if (verb === "create" || verb === "add") {
    const shape = Object.fromEntries(Object.entries(CONTINUATION_NODE_INPUT_FIELDS).map(([kind, names]) => [kind, [Object.fromEntries(names.map(name => [name, name === "after" ? ["dependency-id"] : `<${name}>`]))]]));
    lines.push(`--data shape: ${JSON.stringify(shape)}`, "items require id; childSessionId, deadline and resultRef are optional. deadline: future, within 30 days; resultRef: absolute path. items do not have titles.",
      "steps require id, title, gate (approved|human), rerun (safe|never). approved requires approvalRef; after and background are optional. background names an item.",
      "owners must use a human gate for never-rerun steps; a human caller may pre-approve never-rerun steps with gate approved and approvalRef. human gates open only when dependencies are satisfied; owners cannot approve them.",
      "Limits: 16 items, 32 steps, 16 open decisions, 32 resolved decisions; 8 non-terminal records per owner; 64 KiB per record. Unknown item/step properties are rejected.");
    if (verb === "add") lines.push('Optional edges: {"edges":[{"stepId":"pending-step","after":["dependency-id"]}]}');
  }
  if (["create", "add", "approach", "recover", "assess", "complete"].includes(verb)) lines.push(
    "Autonomous only: approach first, then add gateId and approachId to each item and step. Use --expect-revision for approach, recover, assess and complete. Keep each approach field within 128 JSON bytes.",
    "Diagnose before recover (3 safe recoveries per approach). Assess passed, failed (evidenced disproof), or blocked (technical, no charge). Complete with --status success|exhausted --evidence <ref>.");
  if (verb === "decide") lines.push("Answer an owner question that lists choices: --action answer --choice <choice-id> --expect-revision N. The only other action is abandon. An answer approves and retries nothing.", "Gate reassessment: --expect-revision N --ref <reason> --action extend --additional N, or redirect, accept_limitation, stop without --additional.");
  if (verb === "start" || verb === "add") lines.push(
    "Started steps without a background wait for delegated items with a future deadline.",
    `To set the background later on a pending or started step: wolfpack continuation add <id> --data '{"backgrounds":[{"stepId":"check","itemId":"ci"}]}'`);
  if (verb === "escalate") lines.push("Escalate only when a human must choose. Put the choice in --question; do not escalate to block work or report a wait.",
    'For owner_request, offer 2 to 6 choices in --data: {"scope":{"kind":"record"},"choices":[{"id":"beta","label":"Beta","detail":"Invite the external testers"}, …]}. The human can send one from the dashboard.',
    "Read decisions[].resolution.choiceId for the answer. It answers this question only. It approves no step. A failed safe step that the question covered stays blocked until a human retries or skips it.");
  if (["withdraw", "complete", "set-state"].includes(verb)) lines.push("For obsolete pending branches, withdraw the step and its dependents. Then complete the record, or use set-state --state abandoned if a failed step prevents bounded completion. Autonomous owners must reassess instead.");
  if (verb === "decide") lines.push("Human approval: use env -u WOLFPACK_SESSION_ID as above, or the dashboard session row decision actions (Approve / Reject). No approval ahead of readiness.");
  return lines.join("\n");
}
export interface ParsedContinuationCommand { path: string; method: "GET" | "POST"; json: boolean; body?: Record<string, unknown> }
export function parseContinuationCommand(argv: readonly string[], callerSession: string | undefined): ParsedContinuationCommand {
  const verb = argv[0];
  if (!verb) throw new Error(CONTINUATION_USAGE);
  let id: string | undefined, owner = false, json = false;
  const fields: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) { if (id) throw new Error("only one continuation id is accepted"); id = arg; continue; }
    if (seen.has(arg)) throw new Error(`duplicate flag ${arg}`);
    seen.add(arg);
    if (arg === "--json") { json = true; continue; }
    if (arg === "--owner") { owner = true; continue; }
    if (arg !== "--data" && !FLAGS[arg]) throw new Error(`unknown continuation flag ${arg}`);
    const value = argv[++i]; if (value === undefined) throw new Error(`missing value for ${arg}`);
    if (arg === "--data") {
      const data: unknown = JSON.parse(value);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("--data must contain an object");
      if (Object.keys(data).some(key => ["callerSession", "opId", "id", "expectRevision"].includes(key))) throw new Error("identity and operation fields must not occur in --data");
      Object.assign(fields, data);
    } else {
      const key = FLAGS[arg]!;
      const numeric = key === "expectRevision" || key === "reportIndex" || key === "additional";
      if (numeric && !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`invalid number for ${arg}`);
      fields[key] = numeric ? Number(value) : value;
    }
  }
  if (["show", "get", "list"].includes(verb)) {
    if (Object.keys(fields).some(key => key !== "ownerSessionId")) throw new Error("mutation flag on a read command");
    if (owner && !callerSession) throw new Error("--owner requires WOLFPACK_SESSION_ID; humans can use --owner-session");
    const selectedOwner = owner ? callerSession : fields.ownerSessionId;
    if (id && selectedOwner) throw new Error("select a record or an owner, not both");
    if (id) return { path: `/api/continuations/v1/get?id=${encodeURIComponent(id)}`, method: "GET", json };
    if (verb !== "list" && !selectedOwner) throw new Error("show requires an id or --owner");
    return { path: `/api/continuations/v1/list${selectedOwner ? `?owner=${encodeURIComponent(String(selectedOwner))}` : ""}`, method: "GET", json };
  }
  const allowed = CONTINUATION_MUTATION_FIELDS[verb];
  if (!allowed || owner || (verb !== "create" && !id) || (verb === "create" && id)) throw new Error(CONTINUATION_USAGE);
  const rejected = Object.keys(fields).filter(key => ![...allowed, "opId", "expectRevision"].includes(key));
  if (rejected.length) {
    const names = rejected.map(key => Object.entries(FLAGS).find(([flag, field]) => field === key && seen.has(flag))?.[0] ?? `--data field ${key}`);
    const accepted = Object.entries(FLAGS).filter(([, field]) => [...allowed, "opId", "expectRevision"].includes(field)).map(([flag]) => flag);
    const hint = verb === "finish" && rejected.includes("resultRef") ? "; steps take --ref; --result-ref belongs to report on items" : "";
    throw new Error(`${names.join(", ")} not valid for ${verb}; accepts: ${[...accepted, "--data", "--json"].join(", ")}${hint}`);
  }
  return { path: `/api/continuations/v1/${verb}`, method: "POST", json,
    body: { ...(id && { id }), ...fields, ...(callerSession && { callerSession }), opId: fields.opId ?? Bun.randomUUIDv7() } };
}
export async function continuationCommand(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv[0] === "help") { print(continuationHelp(argv[0] === "help" ? argv[1] : argv[0])); return 0; }
  let parsed: ParsedContinuationCommand;
  try { parsed = parseContinuationCommand(argv, process.env.WOLFPACK_SESSION_ID); }
  catch (error) { printError(error instanceof Error ? error.message : String(error)); return 2; }
  try {
    const response = await call(parsed.path, { method: parsed.method, ...(parsed.body && { body: JSON.stringify(parsed.body) }) });
    const result: unknown = await response.json();
    print(JSON.stringify(result, null, parsed.json ? undefined : 2));
    return response.ok ? 0 : 1;
  } catch (error) { printError(`continuation request failed: ${String(error)}`); return 1; }
}
