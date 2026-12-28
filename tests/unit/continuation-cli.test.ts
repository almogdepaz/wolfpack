import { expect, test } from "bun:test";
import { parseContinuationCommand } from "../../src/cli/continuation.js";
function continuationHelp(verb: string): string {
  const result = Bun.spawnSync([process.execPath, "-e", `import { continuationCommand } from './src/cli/continuation.ts'; await continuationCommand([${JSON.stringify(verb)}, '--help']);`]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}
import { CONTINUATION_NODE_INPUT_FIELDS } from "../../src/continuation/domain.js";
import { CONTINUATION_MUTATION_FIELDS } from "../../src/continuation/gateway.js";

test("per-verb help includes authority, examples and all validated node fields", () => {
  for (const verb of [...Object.keys(CONTINUATION_MUTATION_FIELDS), "show", "get", "list"]) {
    const help = continuationHelp(verb);
    expect(help).toContain(`wolfpack continuation ${verb}`);
    expect(help).toContain("Authority:");
    expect(help).toContain("Example:");
  }
  for (const verb of ["create", "add"]) {
    const help = continuationHelp(verb);
    for (const fields of Object.values(CONTINUATION_NODE_INPUT_FIELDS)) {
      for (const field of fields) expect(help).toContain(`"${field}"`);
    }
    const example = help.split("\n").find(line => line.startsWith("Example:"))!;
    expect(example).toContain('"deadline":');
    expect(example).toContain('"background":');
    expect(help).toContain("16 items");
    expect(help).toContain("32 steps");
    expect(help).toContain("16 open decisions");
    expect(help).toContain("32 resolved decisions");
  }
  expect(continuationHelp("decide")).toContain("env -u WOLFPACK_SESSION_ID");
  expect(continuationHelp("decide")).toContain("dashboard");
  const patch = '{"backgrounds":[{"stepId":"check","itemId":"ci"}]}';
  expect(continuationHelp("add")).toContain(patch);
  expect(parseContinuationCommand(["add", "record", "--data", patch], owner).body).toMatchObject(JSON.parse(patch));
  for (const verb of ["add", "start"]) {
    const help = continuationHelp(verb);
    expect(help).toMatch(/delegated items.*future deadline/i);
    expect(help).toContain('add <id> --data \'{"backgrounds":[{"stepId":"check","itemId":"ci"}]}\'');
  }
  for (const verb of ["withdraw", "complete", "set-state"]) expect(continuationHelp(verb)).toMatch(/obsolete.*withdraw.*complete/i);
  expect(continuationHelp("escalate")).toContain("only when a human must choose");
  expect(continuationHelp("set-state")).toContain("owner may only abandon");
  expect(continuationHelp("escalate")).toMatch(/--question "[^"]*resume[^"]*abandon[^"]*\?"/i);
});
const owner = Bun.randomUUIDv7(), opId = Bun.randomUUIDv7();
test("rejected fields name every input and explain accepted finish flags", () => {
  expect(() => parseContinuationCommand(["finish", "record", "--result-ref", "/artifact", "--data", '{"extra":true,"goal":"wrong"}'], owner))
    .toThrow(/--result-ref.*--data field extra.*--data field goal.*accepts:.*--ref.*steps take --ref; --result-ref belongs to report on items/);
});
test("show --owner uses session identity and requires it", () => {
  expect(parseContinuationCommand(["show", "--owner", "--json"], owner)).toMatchObject({ path: `/api/continuations/v1/list?owner=${owner}`, method: "GET", json: true });
  expect(() => parseContinuationCommand(["show", "--owner"], undefined)).toThrow();
});
test("report sends result path, identity and a reusable operation UUID", () => {
  const parsed = parseContinuationCommand(["report", "record", "--item", "review", "--status", "completed", "--result-ref", "/project/review.json", "--op-id", opId], owner);
  expect(parsed.body).toEqual({ id: "record", itemId: "review", status: "completed", resultRef: "/project/review.json", callerSession: owner, opId });
});
test("human creation and JSON add support the full declared graph without identity overrides", () => {
  const parsed = parseContinuationCommand(["create", "--owner-session", owner, "--goal", "goal", "--op-id", opId], undefined);
  expect(parsed.body).toMatchObject({ ownerSessionId: owner, goal: "goal", opId });
  expect(parsed.body).not.toHaveProperty("callerSession");
  expect(() => parseContinuationCommand(["add", "record", "--data", '{"callerSession":null}'], owner)).toThrow();
  expect(() => parseContinuationCommand(["report", "record", "--unknown", "value"], owner)).toThrow();
  expect(() => parseContinuationCommand(["show", "--machine", "peer"], owner)).toThrow();
});

test("answers and offered choices parse only where they belong", () => {
  const session = Bun.randomUUIDv7();
  expect(parseContinuationCommand(["decide", "record", "--decision", "d", "--action", "answer", "--choice", "beta", "--expect-revision", "7"], undefined).body)
    .toMatchObject({ id: "record", decisionId: "d", action: "answer", choiceId: "beta", expectRevision: 7 });
  const choices = [{ id: "internal", label: "Internal" }, { id: "beta", label: "Beta" }];
  expect(parseContinuationCommand(["escalate", "record", "--question", "Which?", "--reason", "owner_request", "--data", JSON.stringify({ scope: { kind: "record" }, choices })], session).body)
    .toMatchObject({ callerSession: session, choices });
  expect(() => parseContinuationCommand(["escalate", "record", "--choice", "beta"], session)).toThrow("--choice not valid");
  expect(continuationHelp("escalate")).toContain("choices");
  expect(continuationHelp("decide")).toContain("--choice");
});
