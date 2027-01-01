/**
 * Smoke test — validates Playwright + test server wiring works.
 */
import { expect } from "@playwright/test";
import { test } from "./all-sessions";
import { startTestServer, type TestServer } from "./helpers.ts";

let srv: TestServer;

test.beforeAll(async () => {
  srv = await startTestServer();
});

test.afterAll(async () => {
  await srv?.close();
});

test("serves the PWA index page", async ({ page }) => {
  await page.goto(srv.baseUrl);
  // Page should load without errors — check for some known content
  const body = await page.textContent("body");
  expect(body).toBeTruthy();
});

test("api/info returns server metadata", async ({ page }) => {
  const res = await page.request.get(`${srv.baseUrl}/api/info`);
  expect(res.ok()).toBe(true);
  const body = await res.json();
  expect(body).toHaveProperty("name");
  expect(body).toHaveProperty("version");
});

test("api/sessions returns mock sessions", async ({ page }) => {
  const res = await page.request.get(`${srv.baseUrl}/api/sessions`);
  expect(res.ok()).toBe(true);
  const body = await res.json();
  expect(body.sessions.length).toBeGreaterThanOrEqual(2);
  const names = body.sessions.map((s: { name: string }) => s.name);
  expect(names).toContain("test-project");
  expect(names).toContain("another-project");
});

test("malformed wp-effects storage does not brick the app", async ({ page }) => {
  await page.goto(srv.baseUrl);
  await page.evaluate(() => {
    localStorage.setItem("wp-effects", "{not-json");
  });
  await page.reload();
  await page.waitForSelector(".card", { timeout: 15_000 });
  await expect(page.locator(".card").first()).toBeVisible();
});
