/**
 * Reconnect visual feedback — simulate WS disconnect, verify reconnecting
 * UI state (orange banner), verify recovery (banner hidden).
 *
 * Mobile-only: tests the /ws/pty unified terminal path.
 *
 * Strategy: Use page.routeWebSocket() to intercept the WS connection,
 * proxy it to the real server, then close the page-facing side to simulate
 * a server disconnect. The client sees onclose → shows "reconnecting…"
 * banner → retries → new WS connects → banner hides.
 */
import { expect, type WebSocketRoute } from "@playwright/test";
import { test } from "./all-sessions";
import { startTestServer, type TestServer } from "./helpers.ts";
import { MOBILE_FOREGROUND_PROBE_MS } from "../../src/mobile-foreground.ts";

let srv: TestServer;

test.beforeAll(async () => {
  srv = await startTestServer();
});

test.afterAll(async () => {
  await srv?.close();
});

function proxyToServer(ws: WebSocketRoute): void {
  const server = ws.connectToServer();

  // Proxy messages bidirectionally
  ws.onMessage((msg) => server.send(msg));
  server.onMessage((msg) => ws.send(msg));

  // Forward close from either side (disables default auto-forwarding)
  ws.onClose((code, reason) => server.close({ code, reason }));
  server.onClose((code, reason) => ws.close({ code, reason }));
}

/** Helper: set up a WS proxy that exposes the page-facing route for later close(). */
function setupWsProxy(page: import("@playwright/test").Page) {
  // Tracks the FIRST (active) page-facing route for disconnect simulation.
  // routeWebSocket fires for each new WS connection (including reconnects),
  // so this gets overwritten on each reconnect — which is fine.
  let activeRoute: WebSocketRoute | null = null;
  let connectionCount = 0;

  const ready = page.routeWebSocket(/\/ws\/pty/, (ws) => {
    connectionCount++;
    activeRoute = ws;
    proxyToServer(ws);
  });

  return {
    ready,
    /** Close the page-facing WS to simulate a server disconnect */
    disconnect: (code = 1006, reason = "simulated disconnect") => {
      if (!activeRoute) throw new Error("no active WS route to disconnect");
      activeRoute.close({ code, reason });
    },
    get connectionCount() {
      return connectionCount;
    },
  };
}

test("visibility resume probes a healthy mobile terminal without reconnecting or hiding it", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile foreground lifecycle");
  let connections = 0;
  let pongs = 0;
  await page.routeWebSocket(/\/ws\/pty/, (socket) => {
    connections++;
    const upstream = socket.connectToServer();
    socket.onMessage((message) => upstream.send(message));
    upstream.onMessage((message) => {
      if (typeof message === "string") {
        const parsed: unknown = JSON.parse(message);
        if (parsed && typeof parsed === "object" && "type" in parsed && parsed.type === "pong") pongs++;
      }
      socket.send(message);
    });
    socket.onClose((code, reason) => upstream.close({ code, reason }));
    upstream.onClose((code, reason) => socket.close({ code, reason }));
  });
  await page.goto(srv.baseUrl);
  await page.locator(".card", { hasText: "test-project" }).first().click();
  const canvas = page.locator("#desktop-terminal-container canvas");
  await expect(canvas).toBeVisible();
  await page.evaluate(() => {
    let visible = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible ? "visible" : "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    visible = true;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => pongs).toBe(1);
  // Observe beyond the whole liveness deadline so a delayed replacement
  // connection cannot escape an instantaneous healthy-pong assertion.
  await page.waitForTimeout(MOBILE_FOREGROUND_PROBE_MS + 100);
  expect(connections).toBe(1);
  await expect(canvas).toBeVisible();
  await expect(page.locator("#conn-status")).toBeHidden();
});

test("WS disconnect shows reconnecting banner then recovers", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "desktop",
    "mobile-only viewport tests",
  );

  const proxy = setupWsProxy(page);
  await proxy.ready;

  // ── Navigate & open a session ──
  await page.goto(srv.baseUrl);
  await page.waitForSelector(".card", { timeout: 5000 });
  await page.locator(".card", { hasText: "test-project" }).first().click();

  // ghostty-web renders to canvas — verify terminal mounted
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible({ timeout: 5000 });

  // Verify conn-status is hidden (live state)
  const connStatus = page.locator("#conn-status");
  await expect(connStatus).toBeHidden();

  // ── Simulate server-side disconnect ──
  proxy.disconnect();

  // ── Verify reconnecting banner appears with its attempt countdown ──
  // The server answers the cause probe, so the drop stays a generic reconnect.
  await expect(connStatus).toBeVisible({ timeout: 3000 });
  await expect(connStatus).toContainText(/^reconnecting \(attempt \d+, (retry in \d+s|connecting…)\)$/, { timeout: 3000 });

  // ── Verify auto-recovery: banner disappears once reconnected ──
  // Client backoff starts at 500ms, so first retry hits within ~1s.
  // Once new WS connects and receives output, setConnState("live") hides banner.
  await expect(connStatus).toBeHidden({ timeout: 10000 });

  // Verify canvas still present after reconnect
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible({ timeout: 5000 });
});

test("WS disconnect keeps reconnecting banner visible during a network outage", async ({
  page,
  context,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "desktop",
    "mobile-only viewport tests",
  );

  const proxy = setupWsProxy(page);
  await proxy.ready;

  await page.goto(srv.baseUrl);
  await page.waitForSelector(".card", { timeout: 5000 });
  await page.locator(".card", { hasText: "test-project" }).first().click();
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible({ timeout: 5000 });

  const connStatus = page.locator("#conn-status");
  await expect(connStatus).toBeHidden();

  await context.setOffline(true);
  proxy.disconnect();

  try {
    await expect(connStatus).toBeVisible({ timeout: 3000 });
    // The cause probe cannot reach the server while offline.
    await expect(connStatus).toContainText(/server unreachable \(attempt \d+/, { timeout: 5000 });
  } finally {
    await context.setOffline(false);
  }

  await expect(connStatus).toBeHidden({ timeout: 15000 });
});

test("a 1012 close shows server restarting then recovers", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "desktop",
    "mobile-only viewport tests",
  );

  const proxy = setupWsProxy(page);
  await proxy.ready;

  await page.goto(srv.baseUrl);
  await page.waitForSelector(".card", { timeout: 5000 });
  await page.locator(".card", { hasText: "test-project" }).first().click();
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible({ timeout: 5000 });

  const connStatus = page.locator("#conn-status");
  await expect(connStatus).toBeHidden();

  proxy.disconnect(1012, "service restart");

  await expect(connStatus).toBeVisible({ timeout: 3000 });
  await expect(connStatus).toContainText(/server restarting — reconnecting \(attempt 1/, { timeout: 3000 });
  await expect(connStatus).toBeHidden({ timeout: 10000 });
});

test("WS disconnect during active session preserves terminal content", async () => {
  // TODO: Requires a live PTY to echo back command-output. Re-enable once
  // we have a mock PTY echo process for E2E tests.
  test.skip(true, "needs mock PTY process — Bun.spawn can't be stubbed");
});
