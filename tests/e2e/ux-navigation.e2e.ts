import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import { collapseInitialSessionMenu, gridSessionNames, openProjectPickerFromUi, openSessionFromUi, openSettingsFromUi, startTestServer, toggleSessionGridFromUi, type TestServer } from "./helpers.ts";

let srv: TestServer;

test.beforeAll(async () => {
  srv = await startTestServer();
});

test.afterAll(async () => {
  await srv?.close();
});

async function activeSessionName(page: Page): Promise<string> {
  const currentControl = page.locator('[data-action="open-session"][aria-current="page"]').filter({ visible: true }).first();
  if (await currentControl.count()) {
    return currentControl.evaluate((element) => (element as HTMLElement).dataset.session ?? "");
  }
  return (await page.locator("#chip-label").textContent().catch(() => ""))?.trim() ?? "";
}

async function expectActiveSession(page: Page, session: string): Promise<void> {
  await expect.poll(() => activeSessionName(page)).toBe(session);
}

async function routeHydratedPty(page: Page): Promise<Map<string, WebSocketRoute>> {
  const sockets = new Map<string, WebSocketRoute>();
  await page.routeWebSocket(/\/ws\/pty/, (ws) => {
    const session = new URL(ws.url()).searchParams.get("session") ?? "";
    sockets.set(session, ws);
    ws.onMessage((message) => {
      if (typeof message !== "string") return;
      const parsed = JSON.parse(message) as { readonly type?: string; readonly prefillMode?: string };
      if (parsed.type !== "attach") return;
      ws.send(JSON.stringify({ type: "attach_ack" }));
      ws.send(Buffer.from(`${session}-PREFILL\r\n`));
      if (parsed.prefillMode === "viewport") ws.send(JSON.stringify({ type: "prefill_viewport" }));
      ws.send(JSON.stringify({ type: "prefill_done" }));
      ws.send(JSON.stringify({ type: "pty_ready" }));
    });
  });
  return sockets;
}

function observedRuntimeState(active: boolean) {
  return {
    state: active ? "output" : "idle",
    authority: "fallback",
    freshness: "fresh",
    source: "screen-fallback",
    stale: false,
    unseen: false,
  };
}

function structuredRuntimeState(state: "working" | "needs-input", unseen = false) {
  return {
    state,
    authority: "manifest",
    freshness: "fresh",
    source: "local-manifest",
    stale: false,
    unseen,
  };
}

function identity(id: string, name: string, parent?: { readonly id: string; readonly name: string }): {
  readonly wolfpackSessionId: string;
  readonly wolfpackSessionName: string;
  readonly parentSession?: {
    readonly wolfpackSessionId: string;
    readonly wolfpackSessionName: string;
  };
} {
  return {
    wolfpackSessionId: id,
    wolfpackSessionName: name,
    ...(parent && {
      parentSession: {
        wolfpackSessionId: parent.id,
        wolfpackSessionName: parent.name,
      },
    }),
  };
}

test("desktop opening delegation grid from auto-expanded sidebar collapses unpinned sidebar", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation grid ux");
  await page.addInitScript(() => {
    localStorage.setItem("wolfpack-sidebar-pinned", "0");
  });

  const parent = { id: "parent-id", name: "parent" };
  const sockets = await routeHydratedPty(page);
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { name: "solo", lastLine: "solo", triage: "idle", runtimeState: { state: "idle", unseen: false }, identity: identity("solo-id", "solo") },
          { name: parent.name, lastLine: "coordinating", triage: "running", runtimeState: { state: "running", unseen: false }, identity: identity(parent.id, parent.name) },
          { name: "child", lastLine: "waiting", triage: "idle", runtimeState: { state: "needs-input", unseen: true }, identity: identity("child-id", "child", parent) },
        ],
      }),
    });
  });

  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "solo");
  await expect.poll(() => sockets.has("solo")).toBe(true);

  const sidebar = page.locator("#desktop-sidebar");
  await expect(sidebar).toHaveClass(/collapsed/);
  await page.locator("#sidebar-hover-edge").dispatchEvent("mouseenter");
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebar).not.toHaveClass(/collapsed/);

  const parentCardOpen = page.locator(
    `#sidebar-session-list .card[data-session-order-machine=""][data-session-order-id="${parent.id}"] .card-open`,
  );
  await parentCardOpen.evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator("#delegation-grid-shell")).toBeVisible();

  await expect(sidebar).toHaveClass(/collapsed/);
});

test("desktop groups structured sub-agents directly under their parent", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop parent-child session grouping");

  const identity = (id: string, name: string, parent?: { id: string; name: string }) => ({
    wolfpackSessionId: id,
    wolfpackSessionName: name,
    projectPath: "/repo/wolfpack",
    agentKind: "pi",
    createdAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:00.000Z",
    ...(parent && {
      parentSession: {
        wolfpackSessionId: parent.id,
        wolfpackSessionName: parent.name,
      },
    }),
  });
  const parent = { id: "broker-parent", name: "wolfpack" };
  const killRequests: unknown[] = [];
  await routeHydratedPty(page);
  await page.route("**/api/kill", async (route) => {
    killRequests.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { name: "wolfpack", lastLine: "parent", triage: "idle", runtimeState: observedRuntimeState(false), identity: identity(parent.id, parent.name) },
          { name: "unrelated", lastLine: "root", triage: "idle", runtimeState: observedRuntimeState(false), identity: identity("broker-root", "unrelated") },
          { name: "wolfpack-sub-agent-2", lastLine: "child two", triage: "idle", runtimeState: observedRuntimeState(false), identity: identity("broker-child-2", "wolfpack-sub-agent-2", parent) },
          { name: "wolfpack-sub-agent", lastLine: "child one", triage: "idle", runtimeState: structuredRuntimeState("needs-input", true), identity: identity("broker-child-1", "wolfpack-sub-agent", parent) },
          { name: "orphan-child", lastLine: "orphan", triage: "idle", runtimeState: structuredRuntimeState("working", true), identity: identity("broker-orphan", "orphan-child", { id: "missing-parent", name: "gone <parent> & \"quoted\"" }) },
        ],
      }),
    });
  });

  await page.goto(srv.baseUrl);

  const cards = page.locator("#session-list .machine-group:not(.needs-you) .card");
  await expect(cards.locator(".card-name-text")).toHaveText(["wolfpack", "orphan-child", "unrelated"]);
  await cards.getByRole("button", { name: "Expand 2 child agents; a descendant needs input", exact: true }).click();
  await expect(cards).toHaveCount(5);
  await expect(page.locator("#session-list .needs-you .card-name-text")).toHaveText(["wolfpack-sub-agent"]);
  await expect.poll(() => cards.locator(".card-name").evaluateAll((names) =>
    names.map((name) => name.querySelector(".card-name-text")?.textContent),
  )).toEqual([
    "wolfpack", // its waiting descendant pulls the whole tree above working roots
    "wolfpack-sub-agent",
    "wolfpack-sub-agent-2",
    "orphan-child",
    "unrelated",
  ]);
  await expect(cards.locator(".harness-icon[data-harness=\"pi\"][aria-label=\"pi\"]")).toHaveCount(5);
  await expect(cards.nth(0)).toContainText("2 agents");
  await expect(cards.nth(0)).toHaveClass(/delegation-parent-card/);
  await expect(cards.nth(1)).toHaveClass(/sub-session-card/);
  await expect(cards.nth(1)).toHaveAttribute("data-parent-session", "wolfpack");
  await expect(cards.nth(1)).not.toContainText("parent: wolfpack");
  await expect(cards.nth(1).locator(".delegation-parent-link")).toHaveCount(0);
  await expect(cards.nth(2)).toHaveClass(/sub-session-card/);
  await expect(cards.nth(2)).toHaveAttribute("data-parent-session", "wolfpack");
  await expect(cards.nth(3)).toHaveClass(/orphan-session-card/);
  await expect(cards.nth(3)).toContainText("missing parent: gone <parent> & \"quoted\"");
  await expect(cards.nth(3).locator("script")).toHaveCount(0);

  await collapseInitialSessionMenu(page);
  const parentSidebarCard = page.locator("#sidebar-session-list .delegation-parent-card").first();
  const childSidebarCards = page.locator("#sidebar-session-list .sub-session-card");
  await expect(parentSidebarCard.locator(".delegation-sidebar-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(childSidebarCards).toHaveCount(2);
  await page.locator("#sidebar-session-list").getByRole("button", {
    name: "Open wolfpack-sub-agent",
    exact: true,
  }).press("Enter");
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expectActiveSession(page, "wolfpack-sub-agent");
  await parentSidebarCard.locator(".delegation-sidebar-toggle").click();

  await expect(childSidebarCards).toHaveCount(0);
  await expect(parentSidebarCard.locator(".delegation-sidebar-toggle")).toHaveAccessibleName("Expand 2 child agents; a descendant needs input");
  await expect(parentSidebarCard.locator(".delegation-sidebar-toggle")).toHaveText(/2 agents$/);
  await parentSidebarCard.locator(".delegation-sidebar-toggle").click();
  await expect(childSidebarCards).toHaveCount(2);
  const childSidebarCard = childSidebarCards.first();
  await expect(childSidebarCard.locator(".delegation-parent-link")).toHaveCount(0);
  await parentSidebarCard.locator(".delegation-sidebar-toggle").click();
  await expect(childSidebarCards).toHaveCount(0);
  await parentSidebarCard.locator(".delegation-sidebar-toggle").click();
  await expect(childSidebarCards).toHaveCount(2);
  await parentSidebarCard.getByRole("button", { name: "Open wolfpack" }).focus();
  await page.keyboard.press("Enter");
  await expectActiveSession(page, "wolfpack");

  await expect(childSidebarCard.locator(".grid-btn")).toHaveClass(/in-grid/);
  await childSidebarCard.locator(".grid-btn").click();
  await expect(page.locator('#delegation-grid-container .grid-cell[data-session="wolfpack-sub-agent"]')).toHaveClass(/collapsed/);
  await expect(childSidebarCard.locator(".grid-btn")).not.toHaveClass(/in-grid/);
  await expectActiveSession(page, "wolfpack");

  await childSidebarCard.locator(".kill-btn").click();
  await page.getByRole("dialog", { name: "Stop session" }).getByRole("button", { name: "Stop session" }).click();
  await expect.poll(() => killRequests).toEqual([{ session: "wolfpack-sub-agent" }]);
  await expectActiveSession(page, "wolfpack");
});

test("desktop opens and refreshes an ephemeral delegation grid without changing the manual grid", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation grid ux");
  await page.setViewportSize({ width: 1500, height: 720 });
  await page.addInitScript(() => {
    localStorage.setItem("wolfpack-sidebar-pinned", "0");
  });

  const identity = (id: string, name: string, parent?: { id: string; name: string }) => ({
    wolfpackSessionId: id,
    wolfpackSessionName: name,
    ...(parent && {
      parentSession: {
        wolfpackSessionId: parent.id,
        wolfpackSessionName: parent.name,
      },
    }),
  });
  const parent = { id: "delegation-parent-id", name: "delegation-parent" };
  const sockets = await routeHydratedPty(page);
  let sessions = [
    { name: "manual-one", lastLine: "manual", triage: "idle", runtimeState: observedRuntimeState(false), identity: identity("manual-one-id", "manual-one") },
    { name: "manual-two", lastLine: "manual", triage: "idle", runtimeState: observedRuntimeState(false), identity: identity("manual-two-id", "manual-two") },
    { name: parent.name, lastLine: "coordinating", triage: "running", runtimeState: observedRuntimeState(true), identity: identity(parent.id, parent.name) },
    { name: "attention-child", lastLine: "waiting", triage: "idle", runtimeState: structuredRuntimeState("needs-input", true), identity: identity("attention-child-id", "attention-child", parent) },
    { name: "idle-child", lastLine: "resting", triage: "idle", runtimeState: observedRuntimeState(false), identity: identity("idle-child-id", "idle-child", parent) },
  ];
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ sessions }) });
  });
  await page.goto(srv.baseUrl);
  let delegationSnapshotRequests = 0;
  await page.route("**/api/session-control/snapshot?**", async (route) => {
    delegationSnapshotRequests++;
    const sessionId = new URL(route.request().url()).searchParams.get("sessionId");
    expect(sessionId).toBe("attention-child-id");
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        session: "attention-child",
        sessionId,
        text: "delegation conflict snapshot",
        capturedAt: new Date().toISOString(),
        cols: 80,
        rows: 24,
        truncated: false,
        freshness: "fresh",
      }),
    });
  });
  await openSessionFromUi(page, "manual-one");
  await expect.poll(() => sockets.has("manual-one")).toBe(true);
  await page.locator("#sidebar-hover-edge").dispatchEvent("mouseenter");
  await expect(page.locator("#desktop-sidebar")).not.toHaveClass(/collapsed/);
  await toggleSessionGridFromUi(page, "manual-two");
  await expect.poll(() => gridSessionNames(page)).toEqual(["manual-one", "manual-two"]);
  await page.mouse.move(1, 100);
  await expect(page.locator("#desktop-sidebar")).not.toHaveClass(/collapsed/);
  await page.locator("#sidebar-session-list").getByRole("button", { name: "Open delegation-parent", exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());

  await expect(page.locator("#delegation-grid-shell")).toBeVisible();
  await expect(page.locator(".delegation-grid-header, #delegation-grid-title, #delegation-grid-summary")).toHaveCount(0);
  const shellBox = (await page.locator("#delegation-grid-shell").boundingBox())!;
  const gridBox = (await page.locator("#delegation-grid-container").boundingBox())!;
  expect(gridBox.y).toBe(shellBox.y);
  await page.screenshot({ path: testInfo.outputPath("delegation-grid-without-banner.png") });
  await expect(page.locator("#delegation-collapse-idle, #delegation-expand-all, #delegation-focus-parent, #delegation-exit-grid")).toHaveCount(0);
  await expect(page.locator("#delegation-grid-container .grid-cell-label")).toHaveText([
    "delegation-parent",
    "attention-child",
    "idle-child",
  ]);
  const sidebarCard = (name: string) => page.locator("#sidebar-session-list .card", { has: page.locator(".card-name", { hasText: name }) }).first();
  const sidebar = page.locator("#desktop-sidebar");
  await page.mouse.move(1, 100);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await sidebar.hover({ position: { x: 100, y: 100 } });
  await expect(sidebarCard("delegation-parent").locator(".grid-btn")).toHaveClass(/in-grid/);
  await expect(sidebarCard("attention-child")).toHaveCount(0);
  await expect(sidebarCard("idle-child")).toHaveCount(0);
  await expect(sidebarCard("delegation-parent").locator(".delegation-sidebar-toggle")).toHaveAccessibleName("Expand 2 child agents; a descendant needs input");
  await sidebarCard("delegation-parent").locator(".delegation-sidebar-toggle").click();
  await expect(sidebarCard("attention-child").locator(".grid-btn")).toHaveClass(/in-grid/);
  await expect(sidebarCard("idle-child").locator(".grid-btn")).toHaveClass(/in-grid/);
  expect(await gridSessionNames(page)).toEqual([]);

  const gridColumnCountBeforeSidebarHover = await page.evaluate(() => {
    const columns = getComputedStyle(document.getElementById("delegation-grid-container")!).gridTemplateColumns;
    return columns.split(" ").filter(Boolean).length;
  });
  expect(gridColumnCountBeforeSidebarHover).toBeGreaterThanOrEqual(3);
  await page.mouse.move(600, 100);
  await expect(sidebar).toHaveClass(/collapsed/);
  await expect(sidebar).toHaveClass(/collapsed/);
  await page.mouse.move(1, 100);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect.poll(() => page.evaluate(() => {
    const columns = getComputedStyle(document.getElementById("delegation-grid-container")!).gridTemplateColumns;
    return columns.split(" ").filter(Boolean).length;
  })).toBe(gridColumnCountBeforeSidebarHover);

  await page.evaluate(() => {
    document.querySelector('#delegation-grid-container .grid-cell[data-session="attention-child"]')?.setAttribute("data-stability-marker", "same-cell");
  });
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator('#delegation-grid-container .grid-cell[data-stability-marker="same-cell"]')).toHaveCount(1);
  await expect(page.locator('#delegation-grid-container .grid-cell[data-session="attention-child"]')).not.toHaveClass(/transitioning/);

  const collapsedIdleCell = page.locator('#delegation-grid-container .grid-cell[data-session="idle-child"]');
  await expect(collapsedIdleCell.locator('canvas')).toBeVisible();
  await collapsedIdleCell.locator('canvas').evaluate(node => { (window as any).__collapsedIdleCanvas = node; });
  await collapsedIdleCell.locator('.delegation-cell-collapse').click();
  await expect(collapsedIdleCell).toHaveClass(/collapsed/);
  await expect(collapsedIdleCell).toBeHidden();
  const collapsedIdleTab = page.getByRole("button", { name: "Expand idle-child" });
  await expect(collapsedIdleTab).toBeVisible();
  await page.mouse.move(1, 100);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebarCard("idle-child").locator(".grid-btn")).not.toHaveClass(/in-grid/);
  await expect(sidebarCard("delegation-parent").locator(".grid-btn")).toHaveClass(/in-grid/);
  await expect(sidebarCard("attention-child").locator(".grid-btn")).toHaveClass(/in-grid/);
  await expect(page.locator('#delegation-grid-container .grid-cell[data-session="attention-child"]')).not.toHaveClass(/collapsed/);
  await expect(collapsedIdleCell.locator("canvas")).toHaveCount(1);
  await expect(collapsedIdleCell.locator("canvas")).toBeHidden();
  // Restored-session affordances use a defined edge, not a neon glow.
  await expect(collapsedIdleTab).toHaveCSS("border-top-style", "solid");
  await expect(collapsedIdleTab).toHaveCSS("border-top-width", "1px");
  await collapsedIdleTab.click();
  await expect(collapsedIdleCell).not.toHaveClass(/collapsed/);
  await expect(collapsedIdleCell).toBeVisible();
  expect(await collapsedIdleCell.locator('canvas').evaluate(node => node === (window as any).__collapsedIdleCanvas)).toBe(true);
  await page.mouse.move(1, 100);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebarCard("idle-child").locator(".grid-btn")).toHaveClass(/in-grid/);
  await expect(collapsedIdleTab).toHaveCount(0);
  await sidebarCard("attention-child").locator(".grid-btn").click();
  await expect(page.locator('#delegation-grid-container .grid-cell[data-session="attention-child"]')).toHaveClass(/collapsed/);
  await expect(page.getByRole("button", { name: "Expand attention-child" })).toBeVisible();
  await expect(sidebarCard("attention-child").locator(".grid-btn")).not.toHaveClass(/in-grid/);
  await page.getByRole("button", { name: "Expand attention-child" }).click();
  await page.mouse.move(1, 100);
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(sidebarCard("attention-child").locator(".grid-btn")).toHaveClass(/in-grid/);

  sessions = [
    ...sessions,
    { name: "new-child", lastLine: "working", triage: "running", runtimeState: structuredRuntimeState("working", true), identity: identity("new-child-id", "new-child", parent) },
  ];
  await expect(page.locator("#delegation-grid-container .grid-cell-label")).toHaveText([
    "delegation-parent",
    "attention-child",
    "idle-child",
    "new-child",
  ], { timeout: 7_000 });

  sessions = sessions.filter(session => session.name !== "new-child");
  await expect(page.locator("#delegation-grid-shell")).toBeVisible();
  await expect(page.locator("#delegation-grid-container .grid-cell-label")).toHaveText([
    "delegation-parent",
    "attention-child",
    "idle-child",
  ], { timeout: 7_000 });

  const attentionSocket = sockets.get("attention-child");
  if (!attentionSocket) throw new Error("missing delegation child socket");
  attentionSocket.send(JSON.stringify({ type: "viewer_conflict" }));
  const attentionCell = page.locator('#delegation-grid-container .grid-cell[data-session="attention-child"]');
  const conflict = attentionCell.locator(".viewer-conflict-overlay");
  await expect(conflict).toBeVisible();
  const inspect = conflict.getByRole("button", { name: "Inspect attention-child", exact: true });
  await inspect.click();
  const dialog = page.getByRole("dialog", { name: "Inspect attention-child", exact: true });
  await expect(dialog).toContainText("delegation conflict snapshot");
  expect(delegationSnapshotRequests).toBe(1);
  await dialog.getByRole("button", { name: "Close inspection", exact: true }).click();
  await expect(conflict).toBeVisible();
  await expect(inspect).toBeFocused();

});

test("desktop delegation focus makes suspended manual-grid sessions available to add", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation focus ux");

  const sockets = await routeHydratedPty(page);
  const parent = { wolfpackSessionId: "parent-id", wolfpackSessionName: "parent" };
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { name: "manual-one", triage: "idle", runtimeState: { state: "idle" }, identity: { wolfpackSessionId: "manual-one-id", wolfpackSessionName: "manual-one" } },
          { name: "manual-two", triage: "idle", runtimeState: { state: "idle" }, identity: { wolfpackSessionId: "manual-two-id", wolfpackSessionName: "manual-two" } },
          { name: "parent", triage: "idle", runtimeState: { state: "idle" }, identity: parent },
          { name: "child", triage: "running", runtimeState: { state: "working" }, identity: { wolfpackSessionId: "child-id", wolfpackSessionName: "child", parentSession: parent } },
        ],
      }),
    });
  });
  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "manual-one");
  await expect.poll(() => sockets.has("manual-one")).toBe(true);
  await toggleSessionGridFromUi(page, "manual-two");
  await expect.poll(() => gridSessionNames(page)).toEqual(["manual-one", "manual-two"]);
  const delegationSidebar = page.locator("#sidebar-session-list");
  await delegationSidebar.getByRole("button", { name: "Expand 1 child agent" }).click();
  await delegationSidebar.getByRole("button", { name: "Open child", exact: true }).click();

  await expect(page.locator("#delegation-focus-toolbar")).toBeVisible();
  await expect(page.locator("#delegation-focus-label")).toHaveText("child terminal");
  expect(await gridSessionNames(page)).toEqual([]);

  const manualOneCard = page.locator("#sidebar-session-list .card", {
    has: page.locator(".card-name", { hasText: "manual-one" }),
  }).first();
  const manualOneGridButton = manualOneCard.locator(".grid-btn");
  await expect(manualOneGridButton).not.toHaveClass(/in-grid/);
  await page.getByRole("button", { name: "Back to session grid" }).click();
  await expect(page.locator("#delegation-grid-shell")).toBeVisible();
  await expect(manualOneGridButton).not.toHaveClass(/in-grid/);

  await openSettingsFromUi(page);
  await page.locator("#settings-back-btn").click();
  await expect(page.locator("#desktop-grid-container")).toBeVisible();
  await expect.poll(() => gridSessionNames(page)).toEqual(["manual-one", "manual-two"]);
  await expect(page.locator("#desktop-grid-container .grid-cell.hydrated")).toHaveCount(2, { timeout: 5000 });
  await expect(manualOneGridButton).toHaveClass(/in-grid/);

  await openSessionFromUi(page, "child");
  await expect(page.locator("#delegation-focus-toolbar")).toBeVisible();
  await expect(manualOneGridButton).not.toHaveClass(/in-grid/);
  await manualOneGridButton.click();

  await expect.poll(() => gridSessionNames(page)).toEqual(["child", "manual-one"]);
  // Do not race keyboard activation against the new cells' initial autofocus.
  await expect(page.locator('#desktop-grid-container .grid-cell[data-terminal-load-state="live"]')).toHaveCount(2);
  await openSessionFromUi(page, "child");
  await expect(page.locator("#delegation-focus-toolbar")).toBeVisible();
  await openSessionFromUi(page, "manual-one");
  await expectActiveSession(page, "manual-one");
  await expect(page.locator("#delegation-grid-shell")).toBeHidden();
  await expect(manualOneGridButton).not.toHaveClass(/in-grid/);
});

test("desktop delegation grid focus suspends hidden grid terminals", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation grid ux");

  const parent = { wolfpackSessionId: "parent-id", wolfpackSessionName: "parent" };
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { name: "parent", triage: "idle", runtimeState: { state: "idle" }, identity: parent },
          { name: "child", triage: "running", runtimeState: { state: "working" }, identity: { wolfpackSessionId: "child-id", wolfpackSessionName: "child", parentSession: parent } },
        ],
      }),
    });
  });
  await page.goto(srv.baseUrl);

  await collapseInitialSessionMenu(page);
  await page.locator("#sidebar-session-list").getByRole("button", {
    name: "Open parent",
    exact: true,
  }).press("Enter");
  await page.getByRole("button", { name: "Focus child" }).click();

  await expect(page.locator("#delegation-focus-toolbar")).toBeVisible();
  await expect(page.locator("#delegation-focus-label")).toHaveText("child terminal");
  await expect(page.locator("#delegation-grid-container .grid-cell")).toHaveCount(0);
});

test("desktop delegation grid uses the same isolated terminal gate as manual grid", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation grid ux");

  const parent = { wolfpackSessionId: "parent-id", wolfpackSessionName: "parent" };
  const sockets = await routeHydratedPty(page);
  await page.route("**/ghostty-web.bundle.js*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    // Match the wrapper's definition regardless of its exact body/layout so
    // bundler changes cannot silently turn this into a false "shim missing".
    const patched = body.replace(
      /window\.createIsolatedGhostty = function\(\) \{[\s\S]*?\};/,
      "window.createIsolatedGhostty = undefined;",
    );
    if (patched === body) throw new Error("missing createIsolatedGhostty shim");
    await route.fulfill({ response, body: patched });
  });
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { name: "solo", triage: "idle", runtimeState: { state: "idle" }, identity: { wolfpackSessionId: "solo-id", wolfpackSessionName: "solo" } },
          { name: "parent", triage: "idle", runtimeState: { state: "idle" }, identity: parent },
          { name: "child", triage: "idle", runtimeState: { state: "idle" }, identity: { wolfpackSessionId: "child-id", wolfpackSessionName: "child", parentSession: parent } },
        ],
      }),
    });
  });
  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "solo", "");
  await expect.poll(() => sockets.has("solo")).toBe(true);
  await expect(page.locator("#desktop-terminal-container")).toHaveAttribute("data-terminal-load-state", "live");
  await page.locator("#sidebar-expand-btn").click();
  await expect(page.locator("#session-list")).toBeVisible();

  await page.locator("#session-list .delegation-parent-card").click();

  await expect(page.locator("#delegation-grid-shell")).not.toBeVisible();
  await expect(page.getByRole("dialog", { name: "Grid mode unavailable" })).toContainText("Grid mode is disabled");
});

test("delegation root selection replaces a suspended single inspection target", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation-grid Settings lifecycle");
  const root = { id: "root-id", name: "root" };
  let rootAttaches = 0;
  const snapshotSessionIds: string[] = [];
  await page.route("**/api/sessions", async (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ sessions: [
    { name: "solo", triage: "idle", runtimeState: { state: "idle" }, identity: identity("solo-id", "solo") },
    { name: root.name, triage: "working", runtimeState: { state: "working" }, identity: identity(root.id, root.name) },
    { name: "child", triage: "idle", runtimeState: { state: "idle" }, identity: identity("child-id", "child", root) },
  ] }) }));
  await page.route("**/api/session-control/snapshot?**", async (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get("sessionId") ?? "";
    snapshotSessionIds.push(sessionId);
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({
      session: sessionId === root.id ? root.name : "solo",
      sessionId,
      text: sessionId === root.id ? "root Settings snapshot" : "solo Settings snapshot",
      capturedAt: new Date().toISOString(),
      cols: 80,
      rows: 24,
      truncated: false,
      freshness: "fresh",
    }) });
  });
  await page.routeWebSocket(/\/ws\/pty/, (ws) => {
    const session = new URL(ws.url()).searchParams.get("session");
    ws.onMessage((message) => {
      if (typeof message !== "string" || JSON.parse(message).type !== "attach") return;
      if (session === root.name && ++rootAttaches > 1) return void ws.send(JSON.stringify({ type: "viewer_conflict" }));
      ws.send(JSON.stringify({ type: "attach_ack" }));
      ws.send(JSON.stringify({ type: "prefill_done" }));
      ws.send(JSON.stringify({ type: "pty_ready" }));
    });
  });
  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "solo");
  await expect(page.locator("#desktop-terminal-container")).toHaveAttribute("data-terminal-load-state", "live");
  await openSettingsFromUi(page);
  await expect(page.locator("#settings-view")).toHaveClass(/visible/);
  await page.locator("#sidebar-session-list").getByRole("button", { name: "Open root", exact: true }).press("Enter");
  await expect(page.locator("#delegation-grid-shell")).toBeVisible();
  await expect.poll(() => rootAttaches).toBe(1);
  await openSettingsFromUi(page);
  await page.locator("#settings-back-btn").click();
  const inspect = page.locator('#delegation-grid-container .grid-cell[data-session="root"]').getByRole("button", { name: "Inspect root", exact: true });
  await expect(inspect).toBeVisible();
  await inspect.click();
  await expect(page.getByRole("dialog", { name: "Inspect root", exact: true })).toContainText("root Settings snapshot");
  expect(snapshotSessionIds).toEqual([root.id]);
});

test("focused delegation Settings Back retains the child inspection target", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop focused-delegation Settings lifecycle");
  const parent = { wolfpackSessionId: "parent-id", wolfpackSessionName: "parent" };
  let childAttaches = 0;
  await page.route("**/api/sessions", async (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ sessions: [
    { name: "parent", triage: "idle", runtimeState: { state: "idle" }, identity: parent },
    { name: "child", triage: "working", runtimeState: { state: "working" }, identity: { wolfpackSessionId: "child-id", wolfpackSessionName: "child", parentSession: parent } },
  ] }) }));
  await page.route("**/api/session-control/snapshot?**", async (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get("sessionId");
    expect(sessionId).toBe("child-id");
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ session: "child", sessionId, text: "delegation Settings snapshot", capturedAt: new Date().toISOString(), cols: 80, rows: 24, truncated: false, freshness: "fresh" }) });
  });
  await page.routeWebSocket(/\/ws\/pty/, (ws) => {
    const session = new URL(ws.url()).searchParams.get("session");
    ws.onMessage((message) => {
      if (typeof message !== "string" || JSON.parse(message).type !== "attach") return;
      if (session === "child" && ++childAttaches > 1) return void ws.send(JSON.stringify({ type: "viewer_conflict" }));
      ws.send(JSON.stringify({ type: "attach_ack" })); ws.send(JSON.stringify({ type: "prefill_done" })); ws.send(JSON.stringify({ type: "pty_ready" }));
    });
  });
  await page.goto(srv.baseUrl);
  await collapseInitialSessionMenu(page);
  const sidebar = page.locator("#sidebar-session-list");
  await sidebar.getByRole("button", { name: "Expand 1 child agent" }).click();
  await sidebar.getByRole("button", { name: "Open child", exact: true }).press("Enter");
  await expect(page.locator("#desktop-terminal-container")).toHaveAttribute("data-terminal-load-state", "live");
  await openSettingsFromUi(page);
  await expect(page.locator("#settings-view")).toHaveClass(/visible/);
  expect(childAttaches).toBe(1);
  await page.locator("#settings-back-btn").click();
  const inspect = page.locator("#desktop-conflict-overlay").getByRole("button", { name: "Inspect child", exact: true });
  await expect(inspect).toBeVisible();
  await inspect.click();
  await expect(page.getByRole("dialog", { name: "Inspect child", exact: true })).toContainText("delegation Settings snapshot");
});

test("focused delegation terminal captures its child UUID for conflict inspection", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation focus inspection");
  const parent = { wolfpackSessionId: "parent-id", wolfpackSessionName: "parent" };
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ sessions: [
        { name: "parent", triage: "idle", runtimeState: { state: "idle" }, identity: parent },
        { name: "child", triage: "working", runtimeState: { state: "working" }, identity: { wolfpackSessionId: "child-id", wolfpackSessionName: "child", parentSession: parent } },
      ] }),
    });
  });
  await page.route("**/api/session-control/snapshot?**", async (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get("sessionId");
    expect(sessionId).toBe("child-id");
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({
      session: "child", sessionId, text: "delegation-pinned snapshot", capturedAt: new Date().toISOString(),
      cols: 80, rows: 24, truncated: false, freshness: "fresh",
    }) });
  });
  await page.routeWebSocket(/\/ws\/pty/, (ws) => {
    const session = new URL(ws.url()).searchParams.get("session");
    ws.onMessage((message) => {
      if (typeof message !== "string" || JSON.parse(message).type !== "attach") return;
      if (session === "child") ws.send(JSON.stringify({ type: "viewer_conflict" }));
      else {
        ws.send(JSON.stringify({ type: "attach_ack" }));
        ws.send(JSON.stringify({ type: "prefill_done" }));
        ws.send(JSON.stringify({ type: "pty_ready" }));
      }
    });
  });
  await page.goto(srv.baseUrl);
  await collapseInitialSessionMenu(page);
  const sidebar = page.locator("#sidebar-session-list");
  await sidebar.getByRole("button", { name: "Expand 1 child agent" }).click();
  await sidebar.getByRole("button", { name: "Open child", exact: true }).press("Enter");
  const inspect = page.locator("#desktop-conflict-overlay").getByRole("button", { name: "Inspect child", exact: true });
  await expect(inspect).toBeVisible();
  await inspect.click();
  await expect(page.getByRole("dialog", { name: "Inspect child", exact: true })).toContainText("delegation-pinned snapshot");
});

test("desktop opens a child terminal with a return to its parent delegation grid", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation focus ux");

  const parent = { wolfpackSessionId: "parent-id", wolfpackSessionName: "parent" };
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { name: "parent", triage: "idle", runtimeState: { state: "idle" }, identity: parent },
          {
            name: "child",
            triage: "running",
            runtimeState: { state: "working" },
            identity: {
              wolfpackSessionId: "child-id",
              wolfpackSessionName: "child",
              parentSession: parent,
            },
          },
        ],
      }),
    });
  });
  await page.goto(srv.baseUrl);

  await collapseInitialSessionMenu(page);
  const sidebar = page.locator("#sidebar-session-list");
  await sidebar.getByRole("button", { name: "Expand 1 child agent" }).click();
  await sidebar.getByRole("button", { name: "Open child", exact: true }).press("Enter");

  await expect(page.locator("#delegation-focus-toolbar")).toBeVisible();
  await expect(page.locator("#delegation-focus-label")).toHaveText("child terminal");
  await expect(page.locator("#delegation-grid-container .grid-cell")).toHaveCount(0);
  await page.getByRole("button", { name: "Back to session grid" }).click();
  await expect(page.locator("#delegation-grid-container .grid-cell-label")).toHaveText(["parent", "child"]);
});

test("desktop stopping a focused child returns to its parent instead of session cards", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop delegation focus ux");

  const parent = { id: "parent-id", name: "parent" };
  const parentSession = {
    name: parent.name,
    triage: "idle",
    runtimeState: { state: "idle" },
    identity: identity(parent.id, parent.name),
  };
  let sessions = [
    parentSession,
    {
      name: "child",
      triage: "running",
      runtimeState: { state: "working" },
      identity: identity("child-id", "child", parent),
    },
  ];
  const killRequests: unknown[] = [];
  const sockets = await routeHydratedPty(page);
  await page.route("**/api/sessions", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ sessions }) });
  });
  await page.route("**/api/kill", async (route) => {
    killRequests.push(route.request().postDataJSON());
    sessions = [parentSession];
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await page.goto(srv.baseUrl);

  await collapseInitialSessionMenu(page);
  const sidebar = page.locator("#sidebar-session-list");
  await sidebar.getByRole("button", { name: "Expand 1 child agent" }).click();
  await sidebar.getByRole("button", { name: "Open child", exact: true }).press("Enter");
  await expect(page.locator("#delegation-focus-label")).toHaveText("child terminal");
  const childSidebarCard = page.locator('#sidebar-session-list .sub-session-card[data-session-order-machine=""]');
  await expect(childSidebarCard).toBeVisible();
  await childSidebarCard.locator(".kill-btn").click();
  await page.getByRole("dialog", { name: "Stop session" }).getByRole("button", { name: "Stop session" }).click();

  await expect.poll(() => killRequests).toEqual([{ session: "child" }]);
  await expectActiveSession(page, "parent");
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expect(page.locator("#sessions-view")).not.toHaveClass(/visible/);
  await expect.poll(() => sockets.has("parent")).toBe(true);
});

test("project picker filters fetched projects by typed prefix without refetching", async ({ page }) => {
  let projectRequests = 0;
  await page.route("**/api/projects", async (route) => {
    projectRequests++;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ projects: ["loom", "LoopTools", "catalog", "LOOKOUT"] }),
    });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  const projectNameInput = page.locator("#new-project-name");
  await expect(projectNameInput).toBeFocused();
  await expect(projectNameInput).toHaveAttribute("placeholder", "Filter existing projects");
  const projectNames = page.locator("#project-list .card-name");
  await expect(projectNames).toHaveText(["loom", "LoopTools", "catalog", "LOOKOUT"]);

  await projectNameInput.fill("loo");
  await expect(projectNames).toHaveText(["loom", "LoopTools", "LOOKOUT"]);
  expect(projectRequests).toBe(1);

  await projectNameInput.fill("log");
  await expect(projectNames).toHaveCount(0);
  await expect(page.locator("#project-list")).toHaveText("No matching projects");

  await projectNameInput.fill("  ");
  await expect(projectNames).toHaveText(["loom", "LoopTools", "catalog", "LOOKOUT"]);
  expect(projectRequests).toBe(1);

  await projectNameInput.fill("LOOPT");
  await page.locator("#project-list .card").click();
  await expect(page.locator("#agent-view")).toHaveClass(/visible/);
});

test("project picker separates known projects, folder opening, and project creation", async ({ page }) => {
  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);

  await expect(page.getByText("Projects", { exact: true })).toBeVisible();
  await expect(page.locator("#new-project-name")).toHaveAttribute("placeholder", "Filter existing projects");
  await expect(page.locator("#open-folder-action")).toContainText("Open a folder");
  await expect(page.locator("#create-project-action")).toContainText("Create a project");

  await page.locator("#open-folder-action").click();
  await expect(page.locator("#directory-browser-path")).toHaveAttribute("placeholder", "/absolute/path/to/project");
  await expect(page.getByRole("button", { name: "Go to path" })).toHaveText("Go");
  const directoryBack = page.locator("#directory-browser-back");
  if (await directoryBack.isVisible()) await directoryBack.click();
  else await page.locator("#back-btn").click();

  await page.locator("#create-project-action").click();
  await expect(page.locator("#new-project-create-name")).toHaveAttribute("placeholder", "my-project");
  await expect(page.getByRole("button", { name: "Change parent folder" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create project", exact: true })).toBeVisible();
});

test("project picker preserves exact explicit server directory text in browser requests", async ({ page }) => {
  const projectDir = "/srv/worktrees/path with spaces ";
  const nextNameQueries: URL[] = [];
  const createRequests: Array<Record<string, unknown>> = [];
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["alpha"] }) });
  });
  await page.route("**/api/settings", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ effective: { cmds: ["pi"], agentCmd: "pi" } }),
    });
  });
  await page.route(/\/api\/next-session-name\?/, async (route) => {
    nextNameQueries.push(new URL(route.request().url()));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ name: "path_with_spaces" }) });
  });
  const directoryQueries: Array<string | null> = [];
  await page.route("**/api/directories**", async (route) => {
    const requestedPath = new URL(route.request().url()).searchParams.get("path");
    directoryQueries.push(requestedPath);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        current: projectDir,
        parent: "/srv/worktrees",
        breadcrumbs: [{ name: "/", path: "/" }, { name: "path with spaces ", path: projectDir }],
        directories: [],
      }),
    });
  });
  await page.route("**/api/create", async (route) => {
    createRequests.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, session: "path_with_spaces" }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.locator("#open-folder-action").click();
  await page.locator("#directory-browser-path").fill(projectDir);
  await page.getByRole("button", { name: "Go to path" }).click();
  await page.locator("#directory-browser-select").click();
  await expect(page.locator("#agent-view")).toHaveClass(/visible/);
  await expect(page.locator("#session-name-input")).toHaveValue("path_with_spaces");
  await page.getByRole("button", { name: "Start pi", exact: true }).click();

  expect(directoryQueries).toEqual([null, projectDir]);
  expect(nextNameQueries).toHaveLength(1);
  expect(nextNameQueries[0].searchParams.get("projectDir")).toBe(projectDir);
  expect(nextNameQueries[0].searchParams.has("project")).toBe(false);
  await expect.poll(() => createRequests).toEqual([{
    projectDir,
    cmd: "pi",
    sessionName: "path_with_spaces",
  }]);
});

test("restricted Pi creation pins the new terminal to the returned ID before refresh", async ({ page }) => {
  const sockets: URL[] = [];
  await page.routeWebSocket(/\/ws\/pty/, socket => { sockets.push(new URL(socket.url())); });
  await page.route("**/api/projects", route => route.fulfill({ json: { projects: ["alpha"] } }));
  await page.route("**/api/settings", route => route.fulfill({ json: { effective: { cmds: ["pi"], agentCmd: "pi" } } }));
  await page.route(/\/api\/next-session-name\?project=/, route => route.fulfill({ json: { name: "alpha", restrictedPi: true } }));
  await page.route("**/api/create", route => route.fulfill({ json: { ok: true, session: "alpha", sessionId: "restricted-id" } }));
  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.locator("#project-list .card", { hasText: "alpha" }).click();
  await page.getByRole("button", { name: "Start restricted Pi" }).click();
  await expect.poll(() => sockets.find(url => url.searchParams.get("session") === "alpha")?.searchParams.get("sessionId")).toBe("restricted-id");
});

test("project picker starts ChatGPT Pi with an inline model choice and one confirmed launch", async ({ page }) => {
  const chatgpt: unknown[] = [];
  const creates: unknown[] = [];
  const id = "321afaae-5741-474a-864c-b972fb3b0459";
  await page.route("**/api/projects", route => route.fulfill({ json: { projects: ["alpha"] } }));
  await page.route("**/api/settings", route => route.fulfill({ json: { effective: { cmds: ["pi"], agentCmd: "pi" } } }));
  await page.route(/\/api\/next-session-name\?project=/, route => route.fulfill({ json: { name: "alpha", restrictedPi: true, chatgpt: true } }));
  await page.route("**/api/chatgpt", route => {
    const body = route.request().postDataJSON();
    chatgpt.push(body);
    if (body.action === "models") return route.fulfill({ json: { profile: "work", models: ["first", "second"] } });
    if (body.action === "launch") return route.fulfill({ json: { id, model: body.model } });
    return route.fulfill({ json: { profile: "personal", status: "saved" } });
  });
  await page.route("**/api/create", route => {
    creates.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { error: "Approval expired" } });
  });
  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.locator("#project-list .card", { hasText: "alpha" }).click();
  const card = page.getByRole("button", { name: /Pi · Restricted · ChatGPT/ });
  await expect(card).toContainText("plan usage");
  await expect(page.getByRole("button", { name: "Start restricted Pi", exact: true })).toContainText("review before running on this host");
  await expect(page.getByRole("button", { name: "Start pi", exact: true })).toContainText("pi · Host");
  const loaded = chatgpt.length;
  await card.click();
  await expect(card).toHaveAttribute("aria-expanded", "true");
  const model = page.getByRole("combobox", { name: "Model" });
  await model.selectOption("second");
  await expect(page.locator("#chatgpt-launch")).toContainText("Pi can edit or delete files in alpha");
  // The account the models came from is shown, and Start uses exactly that one.
  await expect(page.locator("#chatgpt-launch")).toContainText("Using ChatGPT plan, profile work (Manage usage).");
  await expect(page.locator("#chatgpt-launch").getByRole("link", { name: "Manage usage" })).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
  // Pi's edits are live: whatever runs them later on the host runs them unsandboxed.
  await expect(page.locator("#chatgpt-launch")).toContainText("Review its changes before you build, test or run Git on this host.");
  expect(chatgpt.slice(loaded)).toEqual([{ action: "models" }]);
  expect(creates).toEqual([]);
  await page.locator("#chatgpt-launch").getByRole("button", { name: "Start" }).click();
  await expect(page.locator("#agent-create-error")).toContainText("Approval expired");
  expect(chatgpt.slice(loaded)).toEqual([{ action: "models" }, { action: "launch", project: "alpha", model: "second", confirm: true, profile: "work" }]);
  const request = { project: "alpha", cmd: "pi", sessionName: "alpha", restricted: true };
  expect(creates).toEqual([{ ...request, chatgptApproval: id }]);
  // Plain restricted Pi never carries a ChatGPT approval.
  await page.getByRole("button", { name: "Start restricted Pi", exact: true }).click();
  await expect.poll(() => creates).toEqual([{ ...request, chatgptApproval: id }, request]);
});

test("project picker hides ChatGPT Pi without a saved login", async ({ page }) => {
  await page.route("**/api/projects", route => route.fulfill({ json: { projects: ["alpha"] } }));
  await page.route("**/api/settings", route => route.fulfill({ json: { effective: { cmds: ["pi"], agentCmd: "pi" } } }));
  await page.route(/\/api\/next-session-name\?project=alpha/, route => route.fulfill({ json: { name: "alpha" } }));
  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.locator("#project-list .card", { hasText: "alpha" }).click();
  await expect(page.getByRole("button", { name: "Start pi" })).toBeVisible();
  await expect(page.getByRole("button", { name: /ChatGPT/ })).toHaveCount(0);
});

test("project picker keeps restricted Pi separate from host Pi after a launch failure", async ({ page }) => {
  const requests: unknown[] = [];
  await page.route("**/api/projects", route => route.fulfill({ json: { projects: ["alpha"] } }));
  await page.route("**/api/settings", route => route.fulfill({ json: { effective: { cmds: ["pi"], agentCmd: "pi" } } }));
  await page.route(/\/api\/next-session-name\?project=/, route => route.fulfill({ json: { name: "alpha", restrictedPi: true } }));
  await page.route("**/api/create", route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { error: "Restricted Pi unavailable" } });
  });
  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.locator("#project-list .card", { hasText: "alpha" }).click();
  await page.getByRole("button", { name: "Start restricted Pi" }).click();
  await expect(page.locator("#agent-create-error")).toContainText("Restricted Pi unavailable");
  const host = { project: "alpha", cmd: "pi", sessionName: "alpha" };
  expect(requests).toEqual([{ ...host, restricted: true }]);
  await page.getByRole("button", { name: "Start pi", exact: true }).click();
  await expect.poll(() => requests).toEqual([{ ...host, restricted: true }, host]);
});

test("project picker surfaces directory validation before entering agent selection", async ({ page }) => {
  const validationError = "directory not found";
  let settingsRequested = false;
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["alpha"] }) });
  });
  await page.route("**/api/settings", async (route) => {
    settingsRequested = true;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ effective: { cmds: ["pi"], agentCmd: "pi" } }),
    });
  });
  await page.route("**/api/directories**", async (route) => {
    const requestedPath = new URL(route.request().url()).searchParams.get("path");
    if (requestedPath === null) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ current: "/srv/worktrees", parent: "/srv", breadcrumbs: [], directories: [] }),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: validationError, code: "not_found" }),
    });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.locator("#open-folder-action").click();
  await page.locator("#directory-browser-path").fill("/srv/worktrees/missing");
  await page.getByRole("button", { name: "Go to path" }).click();

  await expect(page.locator("#directory-browser-error")).toHaveText(validationError);
  expect(settingsRequested).toBe(false);
  await expect(page.locator("#projects-view")).toHaveClass(/visible/);
});

test("project creation controls retain practical target sizes", async ({ page }) => {
  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.locator("#create-project-action").click();

  const inputBox = await page.locator("#new-project-create-name").boundingBox();
  const buttonBox = await page.getByRole("button", { name: "Create project", exact: true }).boundingBox();
  expect(inputBox?.height).toBeGreaterThanOrEqual(44);
  expect(buttonBox?.height).toBeGreaterThanOrEqual(44);
});

test("desktop project picker keeps a large catalog scrollable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop project picker layout");
  const projects = Array.from({ length: 41 }, (_, index) => `project-${String(index).padStart(2, "0")}`);
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);

  const projectList = page.locator("#project-list");
  await expect(projectList.locator(".card")).toHaveCount(projects.length);
  const dimensions = await projectList.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(dimensions.scrollHeight).toBeGreaterThan(dimensions.clientHeight);
});

test("desktop project picker cards retain a practical target size", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop project picker layout");
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["wolfpack"] }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);

  const cardBox = await page.locator("#project-list .card").boundingBox();
  expect(cardBox?.height).toBeGreaterThanOrEqual(44);
});

test("enter in project search never creates a directory", async ({ page }) => {
  const selectedProjects: string[] = [];
  const newProjects: string[] = [];
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["alpha"] }) });
  });
  await page.route("**/api/next-session-name**", async (route) => {
    const url = new URL(route.request().url());
    const project = url.searchParams.get("project");
    const newProject = url.searchParams.get("newProject");
    if (project) selectedProjects.push(project);
    if (newProject) newProjects.push(newProject);
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ name: "brand-new" }) });
  });
  await page.route("**/api/settings", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ effective: { cmds: ["shell"] } }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  const search = page.locator("#new-project-name");
  await search.fill("brand-new");
  await search.press("Enter");

  await expect(page.locator("#projects-view")).toHaveClass(/visible/);
  expect(selectedProjects).toEqual([]);
  await page.locator("#create-project-action").click();
  await page.getByLabel("Project name").fill("brand-new");
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.locator("#agent-view")).toHaveClass(/visible/);
  expect(selectedProjects).toEqual([]);
  expect(newProjects).toEqual(["brand-new"]);
});

test("desktop new-session pickers use arrow navigation only after it starts", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop keyboard navigation");
  const createRequests: unknown[] = [];
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["alpha", "beta"] }) });
  });
  await page.route("**/api/settings", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ effective: { cmds: ["shell", "pi"], agentCmd: "shell" } }),
    });
  });
  await page.route(/\/api\/next-session-name\?project=/, async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ name: "alpha-session" }) });
  });
  await page.route("**/api/create", async (route) => {
    createRequests.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ session: "alpha-session" }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  const projectCards = page.locator("#project-list .card");
  await expect(projectCards).toHaveText(["alpha", "beta"]);
  await expect(page.locator("#project-list .card.keyboard-selected")).toHaveCount(0);

  await page.keyboard.press("ArrowDown");
  await expect(projectCards.nth(0)).toHaveClass(/keyboard-selected/);
  await page.keyboard.press("ArrowDown");
  await expect(projectCards.nth(1)).toHaveClass(/keyboard-selected/);
  await page.keyboard.press("ArrowUp");
  await expect(projectCards.nth(0)).toHaveClass(/keyboard-selected/);
  await page.keyboard.press("Enter");

  const agentCards = page.locator("#agent-list .card");
  await expect(agentCards).toHaveText(["shell", "pi"]);
  await expect(page.locator("#agent-list .card.keyboard-selected")).toHaveCount(0);
  await expect(page.locator("#initial-task-input")).toHaveCount(0);
  await page.keyboard.press("ArrowUp");
  await expect(agentCards.nth(1)).toHaveClass(/keyboard-selected/);
  await page.keyboard.press("Enter");
  await expect.poll(() => createRequests).toEqual([{
    project: "alpha",
    cmd: "pi",
    sessionName: "alpha-session",
  }]);
});

test("desktop selects a filtered project instead of creating its typed prefix", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop keyboard navigation");
  const selectedProjects: string[] = [];
  const createRequests: unknown[] = [];
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["alpha", "wolfpack"] }) });
  });
  await page.route("**/api/settings", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ effective: { cmds: ["shell"], agentCmd: "shell" } }) });
  });
  await page.route(/\/api\/next-session-name\?project=/, async (route) => {
    const project = new URL(route.request().url()).searchParams.get("project");
    if (project) selectedProjects.push(project);
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ name: "wolfpack-session" }) });
  });
  await page.route("**/api/create", async (route) => {
    createRequests.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ session: "wolfpack-session" }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  const projectCards = page.locator("#project-list .card");
  await expect(projectCards).toHaveCount(2);
  await page.locator("#new-project-name").fill("wo");
  await expect(projectCards).toHaveText(["wolfpack"]);
  await page.keyboard.press("ArrowDown");
  await expect(projectCards.nth(0)).toHaveClass(/keyboard-selected/);
  await page.keyboard.press("Enter");
  await expect.poll(() => selectedProjects).toEqual(["wolfpack"]);

  await page.locator("#agent-list .card", { hasText: "shell" }).click();
  await expect.poll(() => createRequests).toEqual([{ project: "wolfpack", cmd: "shell", sessionName: "wolfpack-session" }]);
});

test("click selects a filtered project through final create", async ({ page }) => {
  const createRequests: unknown[] = [];
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["alpha", "wolfpack"] }) });
  });
  await page.route("**/api/settings", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ effective: { cmds: ["shell"], agentCmd: "shell" } }) });
  });
  await page.route(/\/api\/next-session-name\?project=/, async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ name: "wolfpack-session" }) });
  });
  await page.route("**/api/create", async (route) => {
    createRequests.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ session: "wolfpack-session" }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  const projectCards = page.locator("#project-list .card");
  await expect(projectCards).toHaveCount(2); // the asynchronous picker load resets its filter
  await page.locator("#new-project-name").fill("wo");
  await expect(projectCards).toHaveText(["wolfpack"]);
  await projectCards.first().click();

  await page.locator("#agent-list .card", { hasText: "shell" }).click();
  await expect.poll(() => createRequests).toEqual([{ project: "wolfpack", cmd: "shell", sessionName: "wolfpack-session" }]);
});

test("desktop enter selects the first filtered project without arrow navigation", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop keyboard navigation");
  const selectedProjects: string[] = [];
  const createRequests: unknown[] = [];
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["alpha", "wolfpack", "wolfpack-tools"] }) });
  });
  await page.route("**/api/settings", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ effective: { cmds: ["shell"], agentCmd: "shell" } }) });
  });
  await page.route(/\/api\/next-session-name\?project=/, async (route) => {
    const project = new URL(route.request().url()).searchParams.get("project");
    if (project) selectedProjects.push(project);
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ name: "wolfpack-session" }) });
  });
  await page.route("**/api/create", async (route) => {
    createRequests.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ session: "wolfpack-session" }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await expect(page.locator("#project-list .card")).toHaveCount(3);
  await page.locator("#new-project-name").fill("wo");
  await expect(page.locator("#project-list .card")).toHaveText(["wolfpack", "wolfpack-tools"]);
  await page.keyboard.press("Enter");
  await expect.poll(() => selectedProjects).toEqual(["wolfpack"]);

  await page.locator("#agent-list .card", { hasText: "shell" }).click();
  await expect.poll(() => createRequests).toEqual([{ project: "wolfpack", cmd: "shell", sessionName: "wolfpack-session" }]);
});

test("create failure returns to the agent form with the entered session name and an inline error", async ({ page }) => {
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["wolfpack"] }) });
  });
  await page.route("**/api/settings", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ effective: { cmds: ["shell"], agentCmd: "shell" } }),
    });
  });
  await page.route(/\/api\/next-session-name\?project=/, async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ name: "wolfpack-session" }) });
  });
  await page.route("**/api/create", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "broker unavailable" }) });
  });

  await page.goto(srv.baseUrl);
  await openProjectPickerFromUi(page);
  await page.getByRole("button", { name: "Open project wolfpack" }).click();
  const sessionName = page.locator("#session-name-input");
  await expect(sessionName).toHaveValue("wolfpack-session");
  await sessionName.fill("my-session");
  await page.getByRole("button", { name: "Start shell" }).click();

  await expect(page.locator("#agent-view")).toHaveClass(/visible/);
  await expect(sessionName).toHaveValue("my-session");
  await expect(page.locator("#agent-create-error")).toContainText("broker unavailable");
  await expect(sessionName).toBeFocused();
});

test("stop confirmation is styled, cancellable, and restores focus", async ({ page }, testInfo) => {
  const killRequests: unknown[] = [];
  await page.route("**/api/kill", async (route) => {
    killRequests.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await page.goto(srv.baseUrl);
  const stop = page.getByRole("button", { name: "Stop test-project" });
  await stop.focus();
  await stop.click();

  const dialog = page.getByRole("dialog", { name: "Stop session" });
  await expect(dialog).toContainText('Stop session "test-project"?');
  expect(await dialog.evaluate((element) => {
    const title = element.querySelector("h2");
    const cancel = element.querySelector<HTMLButtonElement>("#app-dialog-cancel");
    const confirm = element.querySelector<HTMLButtonElement>("#app-dialog-confirm");
    if (!title || !cancel || !confirm) throw new Error("missing dialog controls");
    const titleStyle = getComputedStyle(title);
    const cancelStyle = getComputedStyle(cancel);
    const confirmStyle = getComputedStyle(confirm);
    return {
      titleColor: titleStyle.color,
      titleTransform: titleStyle.textTransform,
      cancelBackground: cancelStyle.backgroundColor,
      cancelBorderRadius: cancelStyle.borderRadius,
      cancelTransform: cancelStyle.textTransform,
      confirmBackground: confirmStyle.backgroundColor,
      confirmBorderRadius: confirmStyle.borderRadius,
      confirmTransform: confirmStyle.textTransform,
    };
  })).toEqual({
    titleColor: testInfo.project.name === "desktop" ? "rgb(230, 238, 232)" : "rgb(237, 243, 239)",
    titleTransform: "none",
    cancelBackground: testInfo.project.name === "desktop" ? "rgb(27, 36, 30)" : "rgb(28, 33, 30)",
    cancelBorderRadius: "9px",
    cancelTransform: "none",
    confirmBackground: "rgba(204, 51, 51, 0.12)",
    confirmBorderRadius: "9px",
    confirmTransform: "none",
  });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(stop).toBeFocused();
  expect(killRequests).toEqual([]);
});

test("desktop escape from new-session picker returns to expanded sessions, not an empty terminal",  async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop expanded-session regression");

  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "test-project");
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);

  await page.locator("#sidebar-expand-btn").click();
  await expect(page.locator("body")).toHaveClass(/sessions-expanded/);
  await expect(page.locator("#sessions-view")).toHaveClass(/visible/);

  await page.locator(".machine-add-btn").first().click();
  await expect(page.locator("#projects-view")).toHaveClass(/visible/);

  await page.keyboard.press("Escape");

  await expect(page.locator("body")).toHaveClass(/sessions-expanded/);
  await expect(page.locator("#sessions-view")).toHaveClass(/visible/);
  await expect(page.locator("#terminal-view")).not.toHaveClass(/visible/);
});

test("desktop escape from the picker retains the restricted terminal ID across name reuse", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop terminal-origin regression");
  let replaced = false;
  await page.route("**/api/sessions", async route => {
    const response = await route.fetch();
    const body = await response.json();
    const row = body.sessions.find((session: { name: string }) => session.name === "test-project");
    row.identity = { ...row.identity, wolfpackSessionId: replaced ? "host-id" : "restricted-id", restricted: replaced ? undefined : true };
    row.lastLine = replaced ? "replacement host" : "original Pi";
    await route.fulfill({ response, json: body });
  });
  const sockets = await routeHydratedPty(page);
  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "test-project");
  await expect.poll(() => sockets.has("test-project")).toBe(true);
  const original = sockets.get("test-project");
  await openProjectPickerFromUi(page);
  replaced = true;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator("#sidebar-session-list")).toContainText("replacement host");
  await page.keyboard.press("Escape");
  await expect.poll(() => sockets.get("test-project") !== original).toBe(true);
  expect(new URL(sockets.get("test-project")!.url()).searchParams.get("sessionId")).toBe("restricted-id");
});

test("desktop escape from new-session picker reopens the previous terminal", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop terminal-origin regression");

  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "test-project");
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expect(page.locator("#desktop-terminal-container canvas").first()).toBeVisible({ timeout: 10_000 });
  await openProjectPickerFromUi(page);
  await expect(page.locator("#projects-view")).toHaveClass(/visible/);

  await page.keyboard.press("Escape");

  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expect(page.locator("#desktop-terminal-container canvas").first()).toBeVisible({ timeout: 10_000 });
});

test("offline Tailnet candidates stay out of workspace navigation but remain in settings inventory", async ({ page }, testInfo) => {
  let candidateRequests = 0;
  await page.addInitScript(() => {
    localStorage.setItem("wolfpack-machines", JSON.stringify([
      { name: "Offline one", url: "https://offline-one.example.ts.net" },
      { name: "Offline two", url: "https://offline-two.example.ts.net" },
    ]));
  });
  await page.route("**/api/tailnet/v1/candidates", async (route) => {
    candidateRequests++;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ candidates: [
        { hostname: "offline-one.example.ts.net", tailnetNodeId: "n-offline-one", origin: "https://offline-one.example.ts.net", online: false },
        { hostname: "offline-two.example.ts.net", tailnetNodeId: "n-offline-two", origin: "https://offline-two.example.ts.net", online: false },
      ] }),
    });
  });

  await page.goto(srv.baseUrl);
  const remoteGroups = page.locator('#session-list .machine-group[data-machine^="candidate:n-offline-"]');
  await expect(remoteGroups).toHaveCount(0);
  if (testInfo.project.name === "desktop") {
    await expect(page.locator('#sidebar-session-list .machine-group[data-machine^="candidate:n-offline-"]')).toHaveCount(0);
  }

  await openSettingsFromUi(page);
  const machines = page.locator("#machines-list .machine-item");
  await expect(machines).toHaveCount(2);
  await expect(machines.nth(0)).toContainText("Offline one");
  await expect(machines.nth(0).locator(".dot")).toHaveAttribute("title", "tailnet reports this peer offline");
  await expect(machines.nth(1)).toContainText("Offline two");
  await expect(machines.nth(1).locator(".dot")).toHaveAttribute("title", "tailnet reports this peer offline");
  expect(candidateRequests).toBeGreaterThan(0);
});

test("desktop settings back from a terminal reopens that terminal", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop terminal-origin regression");

  await page.goto(srv.baseUrl);
  await openSessionFromUi(page, "test-project");
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expect(page.locator("#desktop-terminal-container canvas").first()).toBeVisible({ timeout: 10_000 });

  await page.locator("#sidebar-settings-btn").click();
  await expect(page.locator("#settings-view")).toHaveClass(/visible/);

  await page.locator("#settings-back-btn").click();

  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expect(page.locator("#desktop-terminal-container canvas").first()).toBeVisible({ timeout: 10_000 });
});

test("settings shows provider readiness and adds an installed provider", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop provider readiness");

  let configuredCommands = [{ cmd: "shell", enabled: true }];
  const updateBodies: unknown[] = [];
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { addCmd?: string; removeCmd?: string };
      updateBodies.push(body);
      if (body.addCmd && !configuredCommands.some((entry) => entry.cmd === body.addCmd)) {
        configuredCommands = [...configuredCommands, { cmd: body.addCmd, enabled: true }];
      }
      if (body.removeCmd) {
        configuredCommands = configuredCommands.filter((entry) => entry.cmd !== body.removeCmd);
      }
    }
    const effectiveCommands = configuredCommands.filter((entry) => entry.enabled).map((entry) => entry.cmd);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        settings: { agentCmd: "shell", cmds: configuredCommands },
        effective: { agentCmd: "shell", cmds: effectiveCommands.length > 0 ? effectiveCommands : ["shell"] },
      }),
    });
  });
  await page.route("**/api/providers", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        providers: [
          {
            id: "codex",
            displayName: "Codex",
            command: "codex",
            status: "installed",
            executablePath: "/opt/homebrew/bin/codex",
            version: "codex-cli 7.6.5",
            authStatus: "unknown",
            loginCommand: "codex login",
          },
          {
            id: "gemini",
            displayName: "Gemini CLI",
            command: "gemini",
            status: "missing",
            installGuidance: "npm install -g @google/gemini-cli",
          },
        ],
      }),
    });
  });

  await page.goto(srv.baseUrl);
  await openSettingsFromUi(page);
  await expect(page.locator("#setting-snapshotTtl")).toHaveCount(0);

  const shellRow = page.locator("#agents-list .agent-row").filter({ hasText: "shell" });
  await expect(shellRow.locator(".agent-row-checkbox")).toBeEnabled();
  await expect(shellRow.locator(".agent-row-delete")).toHaveCount(1);

  const shell = page.locator('[data-provider-id="shell"]');
  await expect(shell.getByRole("button", { name: "Shell added" })).toBeDisabled();
  await shellRow.locator(".agent-row-delete").click();
  expect(updateBodies).toEqual([{ removeCmd: "shell" }]);
  await shell.getByRole("button", { name: "Add Shell" }).click();
  expect(updateBodies).toEqual([{ removeCmd: "shell" }, { addCmd: "shell" }]);
  await expect(shell.getByRole("button", { name: "Shell added" })).toBeDisabled();

  const codex = page.locator('[data-provider-id="codex"]');
  await expect(codex).toContainText("Codex");
  await expect(codex).toContainText("codex-cli 7.6.5");
  await expect(codex).toContainText("auth unknown");
  await expect(codex).toContainText("codex login");
  const gemini = page.locator('[data-provider-id="gemini"]');
  await expect(gemini).toContainText("missing");
  await expect(gemini).toContainText("npm install -g @google/gemini-cli");

  await codex.getByRole("button", { name: "Add Codex" }).click();

  expect(updateBodies).toEqual([
    { removeCmd: "shell" },
    { addCmd: "shell" },
    { addCmd: "codex" },
  ]);
  await expect(codex.getByRole("button", { name: "Codex added" })).toBeDisabled();
  await expect(page.locator("#agents-list")).toContainText("codex");
});
