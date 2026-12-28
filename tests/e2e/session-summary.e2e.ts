import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { test } from "./all-sessions";
import { startTestServer, type TestServer } from "./helpers.ts";

let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

async function sessionsFixture(page: Page, sessionCount = 2, machineCount = 1, peerSessions: readonly { name: string }[] = []) {
  const peerOrigin = "https://summary-peer.example.ts.net";
  await page.route("**/api/tailnet/v1/candidates", route => route.fulfill({ json: { candidates: machineCount === 2 ? [{
    hostname: "summary-peer.example.ts.net", tailnetNodeId: "summary-peer", origin: peerOrigin, online: true,
  }] : [] } }));
  await page.route(`${peerOrigin}/api/machine`, route => route.fulfill({
    headers: { "Access-Control-Allow-Origin": "*" },
    json: {
      protocol: { name: "wolfpack-machine", major: 1, minor: 0 },
      machine: { tailnetNodeId: "summary-peer", installationId: "2af8af29-c4fe-44f9-8a99-2a0e35952d74", displayName: "Summary peer", origin: peerOrigin },
      wolfpack: { version: "test" }, capabilities: ["sessions", "terminal-websocket", "push-subscription"],
    },
  }));
  await page.route(`${peerOrigin}/api/info`, route => route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" } }));
  await page.route("**/api/sessions", route => route.fulfill({
    status: machineCount === 0 ? 503 : 200,
    headers: { "Access-Control-Allow-Origin": "*" },
    json: { sessions: route.request().url().startsWith(peerOrigin) ? peerSessions : Array.from({ length: sessionCount }, (_, index) => ({
      name: index === 0 ? "test-project" : "another-project",
      identity: { wolfpackSessionId: `summary-${index}` },
      runtimeState: { state: index === 0 ? "needs-input" : "working", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false },
    })) },
  }));
}

test("Needs you includes an open continuation decision on a peer machine", async ({ page }) => {
  const peer = { name: "remote-owner", continuation: { state: "needs_decision", active: 1, paused: 0,
    openDecisions: 1, unavailable: false, records: [{ id: "review", summary: "needs_decision", openDecisions: 1 }] } };
  await sessionsFixture(page, 1, 2, [peer]);
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-summary")).toHaveText("2 sessions across 2 machines · 2 need you");
  const filter = page.locator('#dashboard-session-filter [data-session-card-view="need"]');
  await expect(filter.locator(".n")).toHaveAttribute("data-count", "2");
  await filter.click();
  const peerCard = page.locator("#session-list .needs-you .card").filter({ hasText: "remote-owner" });
  await expect(peerCard.locator(".machine-chip")).toHaveText("Summary peer");
  await expect(peerCard.getByRole("button", { name: "View plan: 1 decision" })).toBeVisible();
  await expect(page.locator("#session-list .card")).toHaveCount(2);
});

for (const [sessions, machines, expected] of [
  [0, 0, "0 sessions across 0 machines · 0 need you"],
  [0, 1, "0 sessions across 1 machine · 0 need you"],
  [1, 1, "1 session across 1 machine · 1 need you"],
  [2, 1, "2 sessions across 1 machine · 1 need you"],
  [1, 2, "1 session across 2 machines · 1 need you"],
  [2, 2, "2 sessions across 2 machines · 1 need you"],
] as const) {
  test(`summary independently pluralizes ${sessions} sessions and ${machines} machines`, async ({ page }) => {
    await sessionsFixture(page, sessions, machines);
    await page.goto(server.baseUrl);
    const summary = page.locator("#session-summary");
    await expect(summary).toHaveText(expected);
    await expect(summary.locator("strong")).toHaveCount(1);
    await expect(summary.locator("strong")).toHaveText(`${sessions && machines ? 1 : 0} need you`);
    await expect(summary.locator("strong")).toHaveCSS("color", "rgb(246, 195, 92)");
    await expect(summary.locator("strong")).toHaveCSS("font-weight", "500");
  });
}

for (const width of [320, 390]) for (const sessionCount of [0, 2]) {
  test(`mobile heading reclaims space and summary/search stay aligned at ${width} with ${sessionCount} sessions`, async ({ page }, info) => {
    test.skip(info.project.name !== "iphone-14");
    await page.setViewportSize({ width, height: 844 });
    await sessionsFixture(page, sessionCount);
    await page.goto(server.baseUrl);
    await expect(page.locator("#session-summary")).toHaveText(`${sessionCount} sessions across 1 machine · ${sessionCount ? 1 : 0} need you`);
    await expect(page.locator("#session-list .card")).toHaveCount(sessionCount);
    const heading = page.locator(".session-heading h1");
    await expect(heading).toHaveText("Inbox");
    // Role queries exclude display:none: the clipped heading must remain in AX.
    await expect.soft(page.getByRole("heading", { name: "Inbox", exact: true, level: 1 })).toHaveCount(1);
    const headingTree = await page.locator(".session-heading").ariaSnapshot();
    expect.soft(headingTree).toContain('heading "Inbox" [level=1]');
    await info.attach("heading-accessibility-tree", { body: headingTree, contentType: "text/plain" });
    await expect.soft(heading).toHaveCSS("position", "absolute");
    await expect.soft(heading).toHaveCSS("clip", "rect(0px, 0px, 0px, 0px)");
    await expect.soft(page.locator("#session-summary")).toHaveCSS("margin-top", "0px");
    const geometry = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().toJSON();
      const suffix = document.querySelector("#session-summary strong")!;
      return { heading: rect(".session-heading h1"), group: rect(".session-heading"), summary: rect("#session-summary"), suffix: [...suffix.getClientRects()].map(rect => rect.toJSON()), search: rect(".mobile-session-search summary"), controls: rect("#session-dashboard-controls"), filter: rect("#dashboard-session-filter"), scrollWidth: document.documentElement.scrollWidth };
    });
    // A 1px clipped absolute box contributes zero effective layout height.
    expect.soft(geometry.heading.height).toBe(1);
    expect.soft(geometry.heading.width).toBe(1);
    expect.soft(geometry.suffix).toHaveLength(1); // The full strong suffix is one unbroken unit.
    for (const rect of geometry.suffix) {
      expect.soft(rect.x).toBeGreaterThanOrEqual(geometry.summary.x);
      expect.soft(rect.right).toBeLessThanOrEqual(geometry.summary.right);
    }
    expect.soft(geometry.group.height).toBe(geometry.summary.height);
    expect.soft(geometry.summary.y).toBe(geometry.group.y);
    expect.soft(Math.abs(geometry.summary.y + geometry.summary.height / 2 - geometry.search.y - geometry.search.height / 2)).toBeLessThanOrEqual(1);
    expect(geometry.summary.right).toBeLessThanOrEqual(geometry.search.x);
    expect(geometry.search.right).toBeLessThanOrEqual(width - 16);
    expect(Math.min(geometry.summary.y, geometry.search.y) - geometry.controls.y).toBe(4);
    expect(geometry.controls.height).toBe(Math.max(geometry.summary.height, geometry.search.height) + 16 + geometry.filter.height + 4 + 12);
    expect(geometry.filter.y - Math.max(geometry.summary.bottom, geometry.search.bottom)).toBe(16);
    expect(geometry.scrollWidth).toBe(width);
    await info.attach("dashboard-geometry", { body: JSON.stringify(geometry), contentType: "application/json" });
    await page.screenshot({ path: info.outputPath(`dashboard-${width}.png`) });

    const toggle = page.locator(".mobile-session-search summary");
    await toggle.tap();
    const search = page.locator("#mobile-search");
    await expect(search).toBeVisible();
    const box = (await search.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    if (sessionCount === 0) {
      await search.fill("missing");
      await expect(page.locator("#session-list .card:visible")).toHaveCount(0);
      await expect(page.locator("#session-summary strong")).toHaveText("0 need you");
      await toggle.tap();
      const need = page.locator('#dashboard-session-filter [data-session-card-view="need"]');
      await need.tap();
      await expect(need).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#session-list .card:visible")).toHaveCount(0);
      await expect(page.locator("#session-list .idle-session-empty")).toContainText("awaiting input or a decision on a plan");
      return;
    }
    await search.fill("another");
    const cards = page.locator("#session-list .card:visible");
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText("another-project");
    await expect(page.locator("#session-summary")).toHaveText("2 sessions across 1 machine · 1 need you");
    await toggle.tap(); // Close the existing search popover before using the filters underneath.
    await expect(search).toBeHidden();
    const need = page.locator('#dashboard-session-filter [data-session-card-view="need"]');
    await need.tap();
    await expect(need).toHaveAttribute("aria-pressed", "true");
    await expect(cards).toHaveCount(0);
    await need.tap();
    await expect(cards).toHaveCount(1);
    await toggle.tap();
    await search.fill("");
    await expect(cards).toHaveCount(2);
    await toggle.tap();
    await expect(search).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}

test("desktop retains its visible semantic Inbox heading and summary spacing", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  await sessionsFixture(page);
  await page.goto(server.baseUrl);
  const heading = page.getByRole("heading", { name: "Inbox", exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toHaveCSS("font-size", "28px");
  await expect(heading).toHaveCSS("position", "static");
  await expect(heading).toHaveCSS("clip", "auto");
  await expect(heading).toHaveCSS("white-space", "normal");
  await expect(page.locator("#session-summary")).toHaveCSS("margin-top", "5px");
  await expect(page.locator("#session-summary")).toHaveText("2 sessions across 1 machine · 1 need you");
  expect((await heading.boundingBox())!.height).toBeGreaterThan(0);
  await page.screenshot({ path: info.outputPath("dashboard-desktop.png") });
});

test("dashboard receives the generated source-bound app, Inbox and stylesheets", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop");
  const files = ["app.bundle.js", "inbox.bundle.js", "styles.css", "inbox.css"];
  const responses = files.map(file => page.waitForResponse(response => new URL(response.url()).pathname === `/${file}`));
  await page.goto(server.baseUrl);
  const bindings = [];
  for (const response of await Promise.all(responses)) {
    const file = new URL(response.url()).pathname.slice(1);
    const bytes = await response.body();
    const source = readFileSync(`public/${file}`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(bytes.equals(source)).toBe(true);
    expect(new URL(response.url()).searchParams.get("v")).toBe(sha256.slice(0, 16));
    bindings.push({ file, url: response.url(), bytes: bytes.length, sha256 });
  }
  await info.attach("served-asset-bindings", { body: JSON.stringify(bindings), contentType: "application/json" });
});
