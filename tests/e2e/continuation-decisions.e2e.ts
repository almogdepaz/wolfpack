import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { startTestServer, type TestServer } from "./helpers";
let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

test("open decisions count once per session and include an otherwise idle session in Needs you", async ({ page }) => {
  const continuation = { state: "needs_decision", active: 1, paused: 0, openDecisions: 2, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 2 }] };
  const runtimeState = { state: "needs-input", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false };
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [
    { name: "decision-only", continuation }, { name: "both", runtimeState, continuation }, { name: "quiet" },
  ] } }));
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-summary strong")).toHaveText("2 need you");
  const filter = page.locator('#dashboard-session-filter [data-session-card-view="need"]');
  await expect(filter.locator(".n")).toHaveAttribute("data-count", "2");
  await filter.click();
  for (const group of [".needs-you", ".machine-group:not(.needs-you)"]) {
    const cards = page.locator(`#session-list ${group} .card-name-text:visible`);
    await expect(cards).toHaveCount(2);
    expect((await cards.allTextContents()).sort()).toEqual(["both", "decision-only"]);
  }
});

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
  await expect(dialog.getByRole("heading", { name: "Agent asks for a decision" })).toHaveCount(4);
  const section = (scope: string) => dialog.getByRole("article").filter({ has: page.getByText(`${scope} · owner_request`, { exact: true }) });
  for (const scope of ["step: safe", "item: result"]) {
    await expect.soft(section(scope).getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect.soft(section(scope).getByText(/--action approve/)).toHaveCount(0);
    await expect(section(scope).getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  }
  await expect(section("step: gated").getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(section("record").getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await expect(section("record").getByText(/--decision record-request --action approve --step <id>/)).toBeVisible();
});

test("session badge supports keyboard decisions, confirmation, human identity and visible errors", async ({ page, context, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 375, height: 844 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.baseUrl });
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "continuation-owner", triage: "idle", lastLine: "ready", identity: { wolfpackSessionId: "owner" }, continuation: { state: "needs_decision", active: 1, paused: 0, openDecisions: 3, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 3 }] } }] } }));
  let resolved = false;
  await page.route("**/api/continuations/v1/get?id=record", route => route.fulfill({ json: { record: { id: "record", revision: 3, goal: "Release update", steps: [
    { id: "build", title: "Build update", status: "succeeded" },
    { id: "publish", title: "Publish release", gate: "human", status: "pending" },
    { id: "review", title: "Review changes", gate: "approved", status: "pending" },
  ], decisions: resolved ? [] : [
    { id: "gate", reason: "human_gate", scope: { kind: "step", id: "publish" } },
    { id: "slow", reason: "no_progress_after_wake", scope: { kind: "step", id: "review" } },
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
  if (isMobile) {
    await badge.scrollIntoViewIfNeeded();
    expect(await badge.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return [-21.5, 21.5].every(dy => document.elementFromPoint(x + width / 2, y + height / 2 + dy) === el);
    })).toBe(true);
  }
  await badge.focus(); await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Continuation decisions", exact: true });
  await expect(dialog.getByRole("heading", { name: "Approval needed" })).toBeVisible();
  const steps = dialog.getByRole("list", { name: "Step progress" });
  await expect(dialog.getByText("1 of 3 steps done")).toBeVisible();
  await expect(steps.getByRole("listitem").filter({ hasText: "Publish release" })).toContainText("Needs decision");
  const gate = dialog.getByRole("article").filter({ has: page.getByRole("heading", { name: "Approval needed" }) });
  await expect(gate.getByText("Publish release")).toBeVisible();
  await expect(gate.getByText("step: publish · human_gate")).toBeVisible();
  const wake = dialog.getByRole("article").filter({ has: page.getByRole("heading", { name: "Agent did not respond after wake" }) });
  await expect(wake.getByRole("button", { name: "Wake again" })).toBeVisible();
  await expect(wake.getByRole("button", { name: "Skip step" })).toBeHidden();
  await wake.getByText("More", { exact: true }).click();
  await expect(wake.getByRole("button", { name: "Skip step" })).toBeVisible();
  const command = dialog.getByText(/env -u WOLFPACK_SESSION_ID.*--new-owner/);
  await expect(command).toBeVisible();
  await dialog.getByRole("button", { name: "Copy replace owner command" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await command.textContent());
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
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
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(badge).toBeFocused();
});
