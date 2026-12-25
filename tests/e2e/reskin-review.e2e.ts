import { expect, test, type Page } from "@playwright/test";
import { startTestServer, type TestServer } from "./helpers";
let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(() => server?.close());

async function fixture(page: Page) {
  let changed = false;
  let requests = 0;
  await page.route("**/api/tailnet/v1/candidates", route => route.fulfill({ json: { candidates: [] } }));
  await page.route("**/api/sessions", route => {
    requests++;
    return route.fulfill({ json: { sessions: [
      { name: "test-project", lastLine: "Allow write?", identity: { wolfpackSessionId: "test-id", agentKind: "pi" }, runtimeState: { state: "needs-input", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false } },
      { name: "another-project", lastLine: changed ? "Updated preview" : "Working", identity: { wolfpackSessionId: "another-id" }, runtimeState: { state: changed ? "needs-input" : "working", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false } },
    ] } });
  });
  return { async refresh() {
    changed = true;
    const before = requests;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect.poll(() => requests).toBeGreaterThan(before);
    await expect(page.locator('#session-list .machine-group:not(.needs-you) .tier-need')).toHaveCount(2);
  } };
}

test("H1 counters and summary track initial load and refresh without filter interaction", async ({ page }) => {
  const data = await fixture(page);
  await page.goto(server.baseUrl);
  await expect(page.locator('#session-list .machine-group:not(.needs-you) .card')).toHaveCount(2);
  await expect(page.locator('#dashboard-session-filter [data-session-card-view="need"] .n')).toHaveAttribute("data-count", "1");
  await expect(page.locator('#session-summary')).toContainText("2 sessions across 1 machine · 1 need you");
  await expect(page.locator('#session-list [data-session-order-id="another-id"] .harness-icon')).toHaveAttribute('aria-label', 'Terminal');
  await expect(page.locator('#session-list [data-session-order-id="test-id"] .status')).toHaveAttribute('title', 'needs input');
  await expect(page.locator('#session-list [data-session-order-id="test-id"] .status')).toHaveText('Needs input');
  await expect(page.locator('#online-machine-count')).toContainText("1 machine online");
  await data.refresh();
  await expect(page.locator('#dashboard-session-filter [data-session-card-view="need"] .n')).toHaveAttribute("data-count", "2");
  await expect(page.locator('#session-summary')).toContainText("2 need you");
});

test("H2 dashboard query survives runtime refresh", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  const data = await fixture(page);
  await page.goto(server.baseUrl);
  await expect(page.locator('#session-list .machine-group:not(.needs-you) .card')).toHaveCount(2);
  await page.locator('#dashboard-search').fill("another");
  await expect(page.locator('#session-list .machine-group:not(.needs-you) .card:visible')).toHaveCount(1);
  await expect(page.locator('#session-list .needs-you')).toBeHidden();
  await data.refresh();
  await expect(page.locator('#dashboard-search')).toHaveValue("another");
  await expect(page.locator('#session-list .machine-group:not(.needs-you) .card:visible')).toHaveCount(1);
  await expect(page.locator('#session-list .needs-you .card:visible')).toHaveCount(1);
});

test("session search reports no matches and recovers without rewriting the summary", async ({ page, isMobile }) => {
  await fixture(page);
  await page.goto(server.baseUrl);
  const summary = page.locator("#session-summary strong");
  await expect(summary).toHaveText("1 need you");
  if (isMobile) await page.locator(".mobile-session-search summary").click();
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await search.fill("another");
  await expect(page.locator("#session-list .card:visible")).toHaveCount(1);
  const count = await summary.elementHandle();
  await search.fill("another-missing");
  const status = page.getByRole("status").filter({ hasText: "No matching sessions" });
  await expect(status).toBeVisible();
  await expect(page.locator("#session-list .card:visible")).toHaveCount(0);
  await search.fill("test-project");
  await expect(status).toHaveCount(0);
  await expect(page.locator("#session-list .needs-you .card:visible")).toHaveCount(1);
  expect(await count.evaluate(element => element.isConnected)).toBe(true);
});

test("search distinguishes matches inside a collapsed machine from no matches", async ({ page, isMobile }) => {
  await fixture(page);
  await page.goto(server.baseUrl);
  const collapse = page.locator("#session-list .machine-collapse-toggle");
  await collapse.click();
  if (isMobile) await page.locator(".mobile-session-search summary").click();
  await page.getByRole("searchbox", { name: "Search sessions" }).fill("another");
  await expect(collapse).toHaveAttribute("aria-expanded", "false");
  const status = page.locator("#dashboard-search-status");
  await expect(status).toHaveText("Expand a machine to see matching sessions");
  await collapse.click();
  await expect(status).toBeEmpty();
  await expect(page.locator("#session-list .card:visible")).toHaveCount(1);
});

test("sidebar refresh keeps the hidden dashboard current without rebuilding its cards", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop sidebar");
  let preview = "initial";
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "test-project", lastLine: preview }] } }));
  await page.goto(server.baseUrl);
  const dashboard = page.locator("#session-list .card-preview");
  await expect(dashboard).toHaveText(preview);
  await page.getByRole("button", { name: "Collapse sessions", exact: true }).click();
  const sidebar = page.locator("#sidebar-session-list .card-preview");
  await expect(sidebar).toBeVisible();
  const previous = await dashboard.elementHandle();
  preview = "new output";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(sidebar).toHaveText(preview);
  await expect(dashboard).toBeHidden();
  await expect(dashboard).toHaveText(preview);
  expect(await previous.evaluate(element => element.isConnected)).toBe(true);
  await page.locator("#sidebar-search").fill("missing");
  await expect(page.getByRole("status").filter({ hasText: "No matching sessions" })).toBeVisible();
  await page.getByRole("button", { name: "Expand sessions", exact: true }).click();
  await expect(dashboard).toBeVisible();
  await expect(dashboard).toHaveText(preview);
  await expect(page.getByText("No matching sessions")).toBeHidden();
});

test("resizing between a pinned sidebar and mobile keeps one usable session chooser", async ({ page, isMobile }) => {
  test.skip(isMobile, "cross the desktop breakpoint");
  await fixture(page);
  await page.goto(server.baseUrl);
  await page.getByRole("button", { name: "Collapse sessions", exact: true }).click();
  const sidebar = page.locator("#sidebar-session-list");
  const dashboard = page.locator("#session-list");
  await expect(sidebar.locator(".card").first()).toBeVisible();
  await page.setViewportSize({ width: 375, height: 720 });
  await expect(dashboard.locator(".card").first()).toBeVisible();
  await expect(sidebar).toBeHidden();
  await page.reload();
  await expect(dashboard.locator(".card").first()).toBeVisible();
  await page.setViewportSize({ width: 820, height: 720 });
  await expect(sidebar.locator(".card").first()).toBeVisible();
  await expect(dashboard).toBeHidden();
  await page.getByRole("button", { name: "Expand sessions", exact: true }).click();
  await expect(dashboard.locator(".card").first()).toBeVisible();
});

test("search shortcut targets the visible chooser and keeps its query across a breakpoint", async ({ page, isMobile }) => {
  test.skip(isMobile, "exercise a hardware keyboard across layouts");
  await fixture(page);
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-summary")).toContainText("2 sessions");
  await page.keyboard.press("Meta+k");
  await expect(page.locator("#dashboard-search")).toBeFocused();
  await page.keyboard.type("another");
  await page.setViewportSize({ width: 375, height: 720 });
  await page.keyboard.press("Control+k");
  const mobile = page.locator("#mobile-search");
  await expect(mobile).toBeFocused();
  await expect(mobile).toHaveValue("another");
  await mobile.fill("test-project");
  await page.setViewportSize({ width: 820, height: 720 });
  await expect(page.locator("#dashboard-search")).toHaveValue("test-project");
  await page.getByRole("button", { name: "Collapse sessions", exact: true }).click();
  await page.keyboard.press("Meta+k");
  await expect(page.locator("#sidebar-search")).toBeFocused();
});

test("unpinned Sessions reveals a usable search without changing the pin preference", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop sidebar");
  await fixture(page);
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-summary")).toContainText("2 sessions");
  await page.getByRole("button", { name: "Collapse sessions", exact: true }).click();
  await page.getByRole("button", { name: "Unpin sidebar", exact: true }).click();
  await page.mouse.move(600, 500);
  await expect(page.locator("#session-list .card").first()).toBeVisible();
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("another");
  const search = page.locator("#dashboard-search");
  await expect(search).toBeFocused();
  await expect(search).toBeInViewport();
  await expect(search).toHaveValue("another");
  await expect(page.locator("#session-list .card:visible .card-name-text")).toHaveText(["another-project"]);
  await page.keyboard.type("-missing");
  await expect(page.locator("#dashboard-search-status")).toHaveText("No matching sessions");
  await page.keyboard.press("Meta+ArrowDown");
  await expect(search).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem("wolfpack-sidebar-pinned"))).toBe("0");
});

test("mobile-first unpinned Sessions navigates the filtered dashboard before expanding", async ({ page, isMobile }) => {
  test.skip(isMobile, "cross the desktop breakpoint with a hardware keyboard");
  await fixture(page);
  await page.setViewportSize({ width: 375, height: 720 });
  await page.addInitScript(() => localStorage.setItem("wolfpack-sidebar-pinned", "0"));
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-summary")).toContainText("2 sessions");
  await page.keyboard.press("Control+k");
  await page.keyboard.type("another");
  await page.setViewportSize({ width: 820, height: 720 });
  await expect(page.locator("#session-list .card:visible .card-name-text")).toHaveText(["another-project"]);
  const connection = page.waitForEvent("websocket", socket => socket.url().includes("/ws/pty"));
  await page.keyboard.press("Meta+ArrowDown");
  expect(new URL((await connection).url()).searchParams.get("session")).toBe("another-project");
});

test("mobile search leaves the status filters operable", async ({ page, isMobile }) => {
  test.skip(!isMobile, "mobile search");
  await fixture(page);
  await page.goto(server.baseUrl);
  await page.locator(".mobile-session-search summary").tap();
  await page.locator("#mobile-search").fill("another");
  const filter = page.locator('#dashboard-session-filter [data-session-card-view="work"]');
  const box = (await page.locator(".mobile-session-search label").boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual((await filter.boundingBox())!.y);
  await filter.tap();
  await expect(filter).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#session-list .card:visible")).toHaveCount(1);
});

test("M1 Control C is hittable and preserves terminal focus", async ({ page }, info) => {
  test.skip(info.project.name === "desktop");
  const bytes: number[][] = [];
  await page.routeWebSocket(/\/ws\/pty/, socket => {
    socket.onMessage(message => {
      if (typeof message !== "string") { bytes.push(Array.from(Buffer.from(message))); return; }
      if (JSON.parse(message).type !== "attach") return;
      socket.send(JSON.stringify({ type: "attach_ack" }));
      socket.send(JSON.stringify({ type: "prefill_done" }));
      socket.send(JSON.stringify({ type: "pty_ready" }));
    });
  });
  await page.goto(server.baseUrl);
  await page.getByRole('button', { name: 'Open test-project', exact: true }).click();
  const input = page.locator('#desktop-terminal-container textarea');
  await page.locator('#kb-open-btn').click();
  await expect(input).toBeFocused();
  const key = page.getByRole('button', { name: 'Control C', exact: true });
  await expect(key).toBeVisible();
  expect(await key.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
  await key.tap();
  await expect.poll(() => bytes).toContainEqual([3]);
  await expect(input).toBeFocused();
});

test("sidebar add-to-grid actions reveal on hover and focus while grid members stay visible", async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop');
  await fixture(page);
  await page.goto(server.baseUrl);
  await page.locator('#session-list .needs-you').getByRole('button', { name: 'Open test-project', exact: true }).click();
  const row = page.locator('#sidebar-session-list [data-session-order-id="another-id"]');
  const grid = row.locator('[data-action="toggle-grid"]');
  await expect(grid).toHaveCount(1);
  await page.mouse.move(900, 800);
  await expect(grid).toHaveCSS('opacity', '0');
  await row.hover();
  await expect(grid).toHaveCSS('opacity', '1');
  await page.mouse.move(900, 800);
  await expect(grid).toHaveCSS('opacity', '0');
  await row.getByRole('button', { name: 'Open another-project', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(grid).toBeFocused();
  await expect(grid).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await expect(page.locator('#desktop-grid-container')).toBeVisible();
  await expect(grid).toHaveClass(/in-grid/);
  await page.locator('#sidebar-search').focus();
  await expect(grid).toHaveCSS('opacity', '1');
  await expect(grid).toHaveCSS('color', 'rgb(69, 237, 126)');
});

test("dashboard search retains a visible tint focus ring without an outline", async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop');
  await page.goto(server.baseUrl);
  const search = page.locator('#dashboard-search');
  await search.focus();
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS('outline-style', 'none');
  await expect(search).toHaveCSS('box-shadow', 'none');
  const field = page.locator('.session-search').filter({ has: search });
  await expect(field).toHaveCSS('border-radius', '9px');
  await expect(field).toHaveCSS('box-shadow', 'rgba(69, 237, 126, 0.7) 0px 0px 0px 3px');
  await page.emulateMedia({ forcedColors: 'active' });
  await expect(search).toHaveCSS('outline-style', 'solid');
  await expect(search).toHaveCSS('outline-width', '2px');
  await expect(field).toHaveCSS('box-shadow', 'none');
});

test("M2 single-terminal destructive chrome is absent in a manual grid", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  await page.goto(server.baseUrl);
  await page.getByRole('button', { name: 'Open test-project', exact: true }).click();
  await expect(page.locator('#terminal-chrome')).toHaveCount(0);
  await expect(page.locator('#terminal-footer')).toHaveCount(0);
  await expect(page.locator('#sidebar-session-list .sidebar-active .card-preview')).toHaveCSS('color', 'rgb(184, 198, 190)');
  await page.locator('#sidebar-session-list [data-action="toggle-grid"][data-session="another-project"]').click();
  await expect(page.locator('#desktop-grid-container')).toBeVisible();
  await expect(page.locator('#terminal-chrome')).toHaveCount(0);
});

test("H3 settings navigation link restores focus and uses a matching Back label", async ({ page }, info) => {
  test.skip(info.project.name === "desktop");
  await page.goto(server.baseUrl);
  const settings = page.getByRole('link', { name: 'Settings', exact: true });
  await settings.focus();
  await settings.press('Enter');
  await expect(page.locator('#settings-view')).toHaveClass(/visible/);
  const back = page.locator('#back-btn');
  await expect(back).toHaveAccessibleName(await back.innerText());
  await back.press('Enter');
  await expect(settings).toBeFocused();
});

test("failed rows expose Close without hover and retain confirmation", async ({ page }, info) => {
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "test-project", identity: { wolfpackSessionId: "failed-id", agentKind: "pi" }, runtimeState: { state: "failed", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false } }] } }));
  await page.goto(server.baseUrl);
  const close = page.locator('#session-list .tier-fail').getByRole('button', { name: 'Close test-project', exact: true });
  await page.mouse.move(0, 0);
  await expect(close).toHaveText('Close');
  await expect(close).toHaveCSS('opacity', '1');
  await close.click();
  const dialog = page.getByRole('dialog', { name: 'Close session', exact: true });
  await expect(dialog).toContainText('Close session "test-project"?');
  await expect(dialog.getByRole('button', { name: 'Close session', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(close).toBeFocused();
  if (info.project.name === 'desktop') {
    await page.getByRole('button', { name: 'Collapse sessions', exact: true }).click();
    await page.locator('#sidebar-session-list').getByRole('button', { name: 'Close test-project', exact: true }).click();
    await expect(dialog).toContainText('Close session "test-project"?');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
});

test("N2 sidebar parents and solo sessions have equal two-line rows", async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop');
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [
    { name: 'test-project', lastLine: 'Same preview', identity: { wolfpackSessionId: 'parent-id' }, triage: 'idle' },
    { name: 'child', identity: { wolfpackSessionId: 'child-id', parentSession: { wolfpackSessionId: 'parent-id', wolfpackSessionName: 'test-project' } }, triage: 'idle' },
    { name: 'another-project', lastLine: 'Same preview', identity: { wolfpackSessionId: 'solo-id' }, triage: 'idle' },
  ] } }));
  await page.goto(server.baseUrl);
  await page.getByRole('button', { name: 'Collapse sessions', exact: true }).click();
  const sidebar = page.locator('#sidebar-session-list');
  const parent = sidebar.locator('[data-session-order-id="parent-id"]');
  const solo = sidebar.locator('[data-session-order-id="solo-id"]');
  await expect(parent.locator('.card-status')).toBeHidden();
  await expect(solo.locator('.card-status')).toBeHidden();
  await expect(parent).toHaveCSS('height', await solo.evaluate(el => getComputedStyle(el).height));
  for (const card of [parent, solo]) {
    const name = await card.locator('.card-name').boundingBox();
    const preview = await card.locator('.card-preview').boundingBox();
    expect(preview!.y - (name!.y + name!.height)).toBeCloseTo(2, 2);
  }
  const toggle = parent.getByRole('button', { name: 'Expand 1 child agent; all descendants idle', exact: true });
  await toggle.click();
  await expect(sidebar.locator('[data-session-order-id="child-id"]')).toBeVisible();
  await parent.getByRole('button', { name: 'Collapse 1 child agent; all descendants idle', exact: true }).click();
  await expect(sidebar.locator('[data-session-order-id="child-id"]')).toHaveCount(0);
  await parent.getByRole('button', { name: 'Open test-project', exact: true }).click();
  await expect(page.locator('#delegation-grid-shell')).toBeVisible();
});

test("M2 single-terminal destructive chrome is absent in a delegation grid", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [
    { name: 'test-project', identity: { wolfpackSessionId: 'parent-id' }, triage: 'idle' },
    { name: 'another-project', identity: { wolfpackSessionId: 'child-id', parentSession: { wolfpackSessionId: 'parent-id', wolfpackSessionName: 'test-project' } }, triage: 'idle' },
  ] } }));
  await page.goto(server.baseUrl);
  await page.getByRole('button', { name: 'Open test-project', exact: true }).click();
  await expect(page.locator('#delegation-grid-shell')).toBeVisible();
  await expect(page.locator('#terminal-chrome')).toHaveCount(0);
});

test("M3 mobile Changes is reachable and opens existing context", async ({ page }, info) => {
  test.skip(info.project.name === "desktop");
  await page.goto(server.baseUrl);
  await expect(page.locator('#session-list .card').first()).toBeVisible();
  await page.getByRole('button', { name: 'Open test-project', exact: true }).click();
  const changes = page.getByRole('button', { name: 'Changes', exact: true }).filter({ visible: true });
  await expect(changes).toBeEnabled();
  await changes.tap();
  await expect(page.locator('#workspace-mobile-header')).toBeVisible();
});
