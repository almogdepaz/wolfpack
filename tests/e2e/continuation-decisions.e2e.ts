import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { startTestServer, type TestServer } from "./helpers";
let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

test("owner-request approval availability follows the scoped step gate and record input requirement", async ({ page }) => {
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", triage: "idle", identity: { wolfpackSessionId: "owner" }, continuation: { state: "needs_decision", active: 1, paused: 0, openDecisions: 4, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 4 }] } }] } }));
  await page.route("**/api/continuations/v1/get?id=record", route => route.fulfill({ json: { record: { id: "record", revision: 3,
    steps: [{ id: "safe", title: "Safe step", gate: "approved" }, { id: "gated", title: "Human step", gate: "human" }],
    decisions: [
      { id: "safe-request", reason: "owner_request", scope: { kind: "step", id: "safe" } },
      { id: "human-request", reason: "owner_request", scope: { kind: "step", id: "gated" } },
      { id: "item-request", reason: "owner_request", scope: { kind: "item", id: "result" } },
      { id: "record-request", reason: "owner_request", scope: { kind: "record" } },
    ],
  } } }));
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.getByRole("dialog", { name: "Continuation decisions", exact: true });
  await expect(dialog.locator("section")).toHaveCount(4);
  const section = (scope: string) => dialog.locator("section").filter({ has: page.getByRole("heading", { name: scope, exact: true }) });
  for (const scope of ["owner_request — step: safe — Safe step", "owner_request — item: result"]) {
    await expect.soft(section(scope).getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect.soft(section(scope).getByText(/--action approve/)).toHaveCount(0);
    await expect(section(scope).getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  }
  await expect(section("owner_request — step: gated — Human step").getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(section("owner_request — record").getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await expect(section("owner_request — record").getByText(/--decision record-request --action approve --step <id>/)).toBeVisible();
});

test("session badge supports keyboard decisions, confirmation, human identity and visible errors", async ({ page }) => {
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "continuation-owner", triage: "idle", lastLine: "ready", identity: { wolfpackSessionId: "owner" }, continuation: { state: "needs_decision", active: 1, paused: 0, openDecisions: 2, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 2 }] } }] } }));
  let resolved = false;
  await page.route("**/api/continuations/v1/get?id=record", route => route.fulfill({ json: { record: { id: "record", revision: 3, steps: [{ id: "publish", title: "Publish release", gate: "human" }], decisions: resolved ? [] : [
    { id: "gate", reason: "human_gate", scope: { kind: "step", id: "publish" } },
    { id: "owner", reason: "owner_gone", scope: { kind: "record" } },
  ] } } }));
  const requests: Record<string, unknown>[] = [];
  await page.route("**/api/continuations/v1/decide", route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) return route.fulfill({ status: 409, json: { error: { message: "stale decision: reload required" } } });
    resolved = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(server.baseUrl);
  const badge = page.locator('#session-list .continuation-badge').first();
  await expect(badge).toHaveRole("button");
  await badge.focus(); await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Continuation decisions", exact: true });
  await expect(dialog.getByText("human_gate — step: publish — Publish release")).toBeVisible();
  await expect(dialog.getByText(/env -u WOLFPACK_SESSION_ID.*--new-owner/)).toBeVisible();
  const axe = await new AxeBuilder({ page }).exclude("canvas").analyze();
  expect(axe.violations.filter(v => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(requests).toHaveLength(0);
  await dialog.getByRole("button", { name: "Reject", exact: true }).click();
  await page.getByRole("dialog", { name: "Reject decision?" }).getByRole("button", { name: "Reject", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("stale decision: reload required");
  expect(requests[0]).toMatchObject({ id: "record", decisionId: "gate", action: "reject", expectRevision: 3 });
  expect(requests[0]).not.toHaveProperty("callerSession");
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("dialog", { name: "Approve decision?" }).getByRole("button", { name: "Approve", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
});
