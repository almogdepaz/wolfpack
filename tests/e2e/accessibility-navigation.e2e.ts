import { expect, test } from "@playwright/test";
import { mockLayoutWidget } from "./widget-fixture.ts";
import { collapseInitialSessionMenu, openSettingsFromUi, startTestServer, type TestServer } from "./helpers.ts";

let server: TestServer;

test.beforeAll(async () => {
  // Broker-shaped UUIDs: context views need one, and the PTY connection pins it.
  server = await startTestServer({ canonicalSessionIds: true });
});

test.afterAll(async () => {
  await server?.close();
});

test.beforeEach(async ({ page }) => {
  await page.goto(server.baseUrl);
  await expect(page.locator(".card").first()).toBeVisible({ timeout: 15_000 });
});

test("only the active view participates in keyboard focus", async ({ page }) => {
  await expect(page.locator("#sessions-view")).not.toHaveAttribute("inert", "");
  for (const id of ["projects-view", "agent-view", "settings-view", "terminal-view"]) {
    await expect(page.locator(`#${id}`)).toHaveAttribute("inert", "");
    await expect(page.locator(`#${id}`)).toHaveAttribute("aria-hidden", "true");
  }

  await expect(page.getByRole("button", { name: "Open another-project" })).toBeVisible();
  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: ["accessibility-project"] }) });
  });
  await page.getByRole("button", { name: /New session on/ }).first().click();

  await expect(page.locator("#projects-view")).not.toHaveAttribute("inert", "");
  await expect(page.locator("#sessions-view")).toHaveAttribute("inert", "");
  await expect(page.locator("#new-project-name")).toBeFocused();
  await expect(page.getByRole("button", { name: /^Open project / }).first()).toBeVisible();
});

test("mobile settings moves focus into the view and restores its trigger", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile navigation focus contract");

  const settings = page.locator("#mobile-settings");
  await settings.focus();
  await settings.press("Enter");

  await expect(page.locator("#settings-view")).toHaveClass(/visible/);
  await expect(page.locator("#back-btn")).toBeFocused();
  await page.locator("#back-btn").press("Enter");
  await expect(settings).toBeFocused();
});

test("mobile magnification and larger terminal type remain available", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile accessibility contract");

  const viewport = await page.locator('meta[name="viewport"]').getAttribute("content");
  expect(viewport).not.toContain("user-scalable=no");
  expect(viewport).not.toContain("maximum-scale=1");

  await page.locator("#mobile-settings").click();
  await expect(page.getByRole("button", { name: "Extra large 18px" })).toBeVisible();
});

test("mobile settings navigation opens progressive sections and supports deep links", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile settings information architecture");

  // A unique query forces a fresh document navigation so this exercises startup
  // deep-link handling rather than an in-document hash transition.
  await page.goto(`${server.baseUrl}?e2e=settings-deep-link#settings-agents`);
  await expect(page.locator("#settings-view")).toHaveClass(/visible/);
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
  await expect(page.locator("#settings-advanced")).toHaveAttribute("open", "");
  await expect(page.locator("#settings-agents")).toBeVisible();

  await page.getByRole("link", { name: "Terminal" }).click();
  await expect(page).toHaveURL(/#settings-terminal$/);
  await expect(page.locator("#settings-terminal")).toBeInViewport();
});

test("connection and asynchronous settings feedback expose status semantics", async ({ page }) => {
  await expect(page.locator("#conn-status")).toHaveAttribute("role", "status");
  await expect(page.locator("#conn-status")).toHaveAttribute("aria-live", "polite");
  await expect(page.locator("#discover-status")).toHaveAttribute("role", "status");
  await expect(page.locator("#agent-add-error")).toHaveAttribute("role", "alert");
});

test("quick command form is modal and restores focus when cancelled", async ({ page }) => {
  await openSettingsFromUi(page);
  await page.getByRole("link", { name: "Agents" }).click();
  const trigger = page.getByRole("button", { name: "Add Command" });
  await trigger.focus();
  await trigger.click();

  const dialog = page.getByRole("dialog", { name: "Add quick command" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Label")).toBeFocused();
  await dialog.getByLabel("Label").fill("  ");
  await dialog.getByLabel("Command").fill("bun run deploy");
  await dialog.getByRole("button", { name: "Add command" }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Label")).toHaveValue("  ");
  await dialog.getByLabel("Label").fill("Deploy");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("sidebar details and actions remain independently pointer-accessible", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop sidebar layout");
  await collapseInitialSessionMenu(page);

  const card = page.locator(".sidebar-sessions .card").filter({
    has: page.getByRole("button", { name: "Open test-project", exact: true }),
  });
  const name = card.locator(".card-name-text");
  await expect.poll(() => name.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

  await expect(card.getByRole("button", { name: "Inspect test-project", exact: true })).toHaveCount(0);

  await card.getByRole("button", { name: "Stop test-project", exact: true }).click();
  const stop = page.getByRole("dialog", { name: "Stop session", exact: true });
  await expect(stop).toBeVisible();
  await stop.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(stop).toBeHidden();

  // A grid needs a second session; adding the first opens a single terminal.
  await page.getByRole("button", { name: "Open another-project", exact: true }).click();
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible();
  await card.getByRole("button", { name: "Add to grid: test-project", exact: true }).click();
  const removeFromGrid = card.getByRole("button", { name: "Remove from grid: test-project", exact: true });
  await expect(removeFromGrid).toHaveAttribute("aria-pressed", "true");
  await removeFromGrid.click();
  await expect(card.getByRole("button", { name: "Add to grid: test-project", exact: true })).toHaveAttribute("aria-pressed", "false");

  await card.getByRole("button", { name: "Open test-project", exact: true }).click();
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible();
});

test("Transcript is absent while context full-view recovery remains keyboard accessible", async ({ page }, testInfo) => {
  await mockLayoutWidget(page);
  await page.reload();
  await page.getByRole("button", { name: "Open test-project" }).click();
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expect(page.getByRole("button", { name: "Read session transcript" })).toHaveCount(0);
  // Exercise recovery after initial attachment. Startup's existing autofocus can
  // otherwise land between focus() and Enter (also reproduced on deployed assets).
  await expect(page.locator("#desktop-terminal-container")).toHaveAttribute("data-terminal-load-state", "live");
  if (testInfo.project.name !== "desktop") {
    const show = page.locator("#workspace-restore");
    await show.focus(); await show.press("Enter");
    const back = page.getByRole("button", { name: "Back to terminal", exact: true });
    await expect(back).toBeFocused();
    await expect(page.locator("#workspace-terminal-region")).toBeHidden();
    await back.press("Enter");
    await expect(show).toBeFocused();
    await expect(page.locator("#workspace-terminal-region")).toBeVisible();
    return;
  }
  const full = page.locator("[data-widget-full]:visible");
  await expect(full).toHaveAccessibleName("Context full view");
  await full.focus(); await full.press("Enter");
  await expect(full).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#workspace-terminal-region")).toBeHidden();
  const restore = page.getByRole("button", { name: "Restore workspace", exact: true });
  await restore.focus(); await restore.press("Enter");
  await expect(full).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#workspace-terminal-region")).toBeVisible();
});
