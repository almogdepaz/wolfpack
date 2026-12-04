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

test("a late multi-record reload cannot publish partial or superseded decisions", async ({ page }) => {
  const ids = ["a", "b"];
  const continuation = { state: "needs_decision", openDecisions: 2, records: ids.map(id => ({ id })) };
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", continuation }] } }));
  const writes = new Map(ids.map(id => [id, Promise.withResolvers<void>()]));
  const resolved = new Set<string>();
  await page.route("**/api/continuations/v1/decide", async route => {
    const { id } = route.request().postDataJSON();
    await writes.get(id)!.promise;
    resolved.add(id);
    await route.fulfill({ json: { ok: true } });
  });
  const slowRead = Promise.withResolvers<void>();
  const startedSlowRead = Promise.withResolvers<void>();
  await page.route("**/api/continuations/v1/get?*", async route => {
    const id = new URL(route.request().url()).searchParams.get("id")!;
    const decisions = resolved.has(id) ? [] : [{ id, reason: "human_gate", scope: { kind: "step", id: "gate" } }];
    if (id === "b" && resolved.size === 1) { startedSlowRead.resolve(); await slowRead.promise; }
    await route.fulfill({ json: { record: { id, revision: 1, goal: id, steps: [{ id: "gate", title: "Gate", gate: "human", status: "pending" }], decisions } } });
  });
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.locator(".continuation-dialog");
  for (const id of ids) {
    const record = dialog.locator("section").filter({ has: page.getByRole("heading", { name: id, exact: true }) });
    await record.getByRole("button", { name: "Approve", exact: true }).click();
    const sent = page.waitForRequest(request => request.url().endsWith("/decide"));
    await page.locator("#app-dialog-confirm").click();
    await sent;
  }
  writes.get("a")!.resolve();
  await startedSlowRead.promise;
  expect.soft(await dialog.locator("section").count()).toBe(0); // no actionable partial snapshot
  writes.get("b")!.resolve();
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
  const late = page.waitForResponse(response => response.url().endsWith("get?id=b"));
  slowRead.resolve();
  await (await late).finished();
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(dialog.locator("section h3")).toHaveText(ids);
  await expect(dialog.getByRole("article")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
});

test("destructive confirmation names the affected branch or whole continuation", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 844 });
  const goal = "x".repeat(190);
  const steps = [
    { id: "build", title: "Build", gate: "human", after: [] },
    { id: "stage", title: "Stage artifact", after: ["build"] },
    { id: "publish", title: "Publish", after: ["stage"] },
    ...Array.from({ length: 30 }, (_, i) => ({ id: `dep-${i}`, title: `Later step ${i}`, after: ["build"] })),
    { id: "independent", title: "Keep running", after: [] },
  ];
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", continuation: { state: "needs_decision", openDecisions: 2, records: [{ id: "r" }] } }] } }));
  await page.route("**/api/continuations/v1/get?id=r", route => route.fulfill({ json: { record: {
    id: "r", goal, revision: 2, steps: steps.map(step => ({ ...step, status: "pending" })), decisions: ["human_gate", "no_progress_after_wake"].map(reason => ({ id: reason, reason, scope: { kind: "step", id: "build" } })),
  } } }));
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.locator(".continuation-dialog");
  const list = dialog.getByRole("list", { name: "Step progress" });
  await expect(list).toHaveAttribute("tabindex", "0");
  await dialog.getByRole("button", { name: "Close continuation decisions" }).focus();
  await page.keyboard.press("Tab");
  await expect(list).toBeFocused();
  await page.keyboard.press("End");
  await expect.poll(() => list.evaluate(el => el.scrollTop + el.clientHeight >= el.scrollHeight - 1)).toBe(true);
  await dialog.getByText("More", { exact: true }).click();
  for (const action of ["Reject", "Skip step", "Abandon"]) {
    await dialog.getByRole("button", { name: action, exact: true }).click();
    const confirmation = page.locator("#app-dialog");
    if (action === "Abandon") {
      expect.soft(await confirmation.innerText()).toContain("ends the whole continuation");
      expect.soft(await confirmation.innerText()).toContain(goal);
    } else {
      const message = await confirmation.innerText();
      expect.soft(message).toContain("Stage artifact");
      expect.soft(message).toContain("Publish");
      expect.soft(message).not.toContain("Keep running");
      expect.soft(message).toContain("28 more");
      expect.soft(message).not.toContain("Later step 29");
    }
    expect.soft(await confirmation.evaluate(el => {
      const heading = el.querySelector("h2")!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && el.scrollLeft === 0 && heading.left >= box.left && heading.right <= box.right;
    })).toBe(true);
    await confirmation.getByRole("button", { name: "Cancel" }).click();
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
  let preview = "ready";
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.baseUrl });
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "continuation-owner", triage: "idle", lastLine: preview, identity: { wolfpackSessionId: "owner" }, continuation: { state: "needs_decision", active: 1, paused: 0, openDecisions: 3, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 3 }] } }] } }));
  let resolved = false;
  await page.route("**/api/continuations/v1/get?id=record", route => route.fulfill({ json: { record: { id: "record", revision: 3, goal: "Release update", steps: [
    { id: "build", title: "Build update", status: "succeeded" },
    { id: "optional", title: "Optional check", status: "skipped" },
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
  await expect.soft(dialog.locator(".continuation-count")).toHaveText("2 of 4 finished · 1 skipped");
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
  const copy = dialog.getByRole("button", { name: "Copy replace owner command" });
  expect(await copy.evaluate(el => {
    const label = document.createRange();
    label.selectNodeContents(el);
    return label.getClientRects().length;
  })).toBe(1);
  await copy.click();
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
  preview = "owner refreshed";
  await expect(page.locator("#session-list .needs-you .card-preview")).toHaveText(preview, { timeout: 12_000 });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(badge).toBeFocused();
});
