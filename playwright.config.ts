import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "*.e2e.ts",
  outputDir: "tests/e2e/test-results",
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1, // each spec owns an isolated random-port fixture
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${process.env.WOLFPACK_TEST_PORT || 18799}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // Explicit local verification may use the approved installed Brave binary;
    // CI keeps Playwright-managed browser selection unchanged.
    ...(process.env.WOLFPACK_PLAYWRIGHT_EXECUTABLE ? { launchOptions: { executablePath: process.env.WOLFPACK_PLAYWRIGHT_EXECUTABLE } } : {}),
  },
  projects: [
    {
      name: "iphone-se",
      use: {
        ...devices["iPhone SE"],
        // override to ensure consistency
        viewport: { width: 375, height: 667 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        defaultBrowserType: "chromium",
      },
    },
    {
      name: "iphone-14",
      use: {
        ...devices["iPhone 14"],
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        defaultBrowserType: "chromium",
      },
    },
    {
      name: "desktop",
      use: {
        viewport: { width: 1280, height: 720 },
        isMobile: false,
        hasTouch: false,
        defaultBrowserType: "chromium",
      },
    },
    {
      name: "mobile-webkit",
      testMatch: [
        "accessibility-navigation.e2e.ts",
        "continuation-decisions.e2e.ts",
        "inbox.e2e.ts",
        "workspace.e2e.ts",
        "delegation-sessions.e2e.ts",
        "mobile-accessory-enter.e2e.ts",
        "mobile-scrolling.e2e.ts",
        "machine-groups.e2e.ts",
        "notification-routing.e2e.ts",
        "reconnect.e2e.ts",
        "refresh-coordinator.e2e.ts",
        "sidebar-freshness.e2e.ts",
        "session-switch.e2e.ts",
        "terminal.e2e.ts",
        "extension-loader-spike.e2e.ts",
        "extension-compiled-host.e2e.ts",
        "extensions-frontend.e2e.ts",
        "workspace-layout-broker.e2e.ts",
        "task-worker-settings.e2e.ts",
      ],
      grep: /(?:inbox|workspace)\.e2e\.ts|decision brief|decision ownership:|runtime-pinned continuation badges|closing during a multi-record reload|destructive confirmation names the affected branch or whole continuation|open mobile drawer reconciles while terminal remains active|drawer keyboard focus survives discovery diagnostic repaint|stream reconnect repairs missed lifecycle changes without replay|background peer 401 cannot prompt or stall healthy local refresh|installation replacement cancels an owned authentication dialog|clicking a session navigates|mobile card swipe opens|terminal receives output|mobile accessory Enter|mobile touch drag scrolls|compact machine headers make the name the reorder handle|machine move options use ordinary group semantics|machine name move options, keyboard, and pointer alternatives reorder|notification session route|open session drawer|mobile keyboard uses ghostty native input|mobile settings navigation|terminal transcript|visibility resume|WS disconnect shows reconnecting banner then recovers|authenticated bounded Blob loader rejects unsafe paths before import|compiled host loads authenticated runtime bundles outside the source checkout|authenticated installed packages compose qualified local views and refresh published data without terminal replacement|installed package disable re-enable remove reinstall and update preserve an unrelated package|real CLI invalid scope schema and CAS rejection keep the good browser document intact|extension safe mode uses the real settings control and makes no extension requests until disabled|ordinary context-hide controls pause polling and preserve retained workspace state|real broker mobile workspace recovery keeps the terminal attached|workspace shell mobile recovery keeps a visible terminal usable|task worker settings waits for Agents navigation readiness|task worker extension discovery persists an accessible confirmed server value|task worker extension discovery does not start a second load while the first is pending|task worker extension discovery does not start a load while saving|task worker extension discovery retains an isolated value when a later real load fails|task worker extension discovery reports real server failures and restores its confirmed value/,
      use: {
        ...devices["iPhone 14"],
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        defaultBrowserType: "webkit",
      },
    },
  ],
});
