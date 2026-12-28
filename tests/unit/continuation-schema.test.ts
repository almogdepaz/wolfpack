import { expect, test } from "bun:test";
import { buildControlApiSchema } from "../../src/control-api/schema.js";
import { CONTINUATION_MUTATION_FIELDS } from "../../src/continuation/gateway.js";
test("session schemas expose read-only continuation state", () => {
  const schema = buildControlApiSchema() as { $defs: Record<string, { properties: Record<string, unknown> }> };
  expect(schema.$defs.ContinuationOwnerSummary!.properties.headline).toMatchObject({ type: "string", maxLength: 200 });
  for (const name of ["SessionSummary", "SessionStatus"]) expect(schema.$defs[name]!.properties.continuation).toEqual({ $ref: "#/$defs/ContinuationOwnerSummary" });
});

test("schema publishes every continuation verb and digest authority", () => {
  const schema = buildControlApiSchema() as { http: Record<string, { route: string; request: { properties: Record<string, unknown>; required: string[] } }> };
  for (const verb of [...Object.keys(CONTINUATION_MUTATION_FIELDS), "get", "list"]) {
    expect(schema.http[`continuation_${verb}`]?.route).toBe(`${verb === "get" || verb === "list" ? "GET" : "POST"} /api/continuations/v1/${verb}`);
  }
  const artifact = schema.http.continuation_artifact!;
  expect(artifact.route).toBe("GET /api/continuations/v1/artifact");
  expect(artifact.request.required).toEqual(["id", "owner", "itemId", "revision", "digest", "status"]);
  expect(artifact.request.properties).not.toHaveProperty("resultRef");
  expect(schema.http.ackAgentRuntimeState!.request.properties.keep).toMatchObject({ type: "boolean" });
  expect(schema.http.continuation_escalate!.request.required).toContain("question");
  expect(schema.http.continuation_escalate!.request.properties.question).toMatchObject({ type: "string", maxLength: 280 });
  expect(schema.http.continuation_create!.request.properties).toHaveProperty("autonomy");
  for (const verb of ["approach", "assess", "recover"]) {
    const required = schema.http[`continuation_${verb}`]!.request.required;
    for (const field of ["gateId", "approachId", "expectRevision", "evidence"]) expect(required).toContain(field);
  }
  expect(schema.http.continuation_decide!.request.properties.additional).toMatchObject({ type: "integer", minimum: 1, maximum: 10 });
  expect(schema.http.continuation_report!.request.properties).not.toHaveProperty("digest");
  expect(schema.http.continuation_consume!.request.required).toContain("status");
});
