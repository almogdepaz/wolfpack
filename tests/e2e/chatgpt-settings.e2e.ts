import { expect, test } from "@playwright/test";
import { openSettingsFromUi, startTestServer, type TestServer } from "./helpers.ts";

let server: TestServer;
/** Access refreshes on load and on each Settings entry, concurrently with status; compare the rest exactly. */
const withoutAccess = <T extends { action?: unknown } | string>(calls: readonly T[]) =>
  calls.filter(call => (typeof call === "string" ? call : call.action) !== "access");
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

test("ChatGPT Settings opens sign-in, clears the return address and only connects or disconnects", async ({ page, context }) => {
  const signIn = "https://auth.openai.com/api/accounts/authorize?state=test";
  await context.route("https://auth.openai.com/**", route => route.fulfill({ body: "offline sign-in" }));
  const calls: unknown[] = [];
  await page.route("**/api/chatgpt", route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    const body = request.postDataJSON();
    calls.push(body);
    const replies = {
      status: { profile: "personal", status: "signed-out" },
      begin: { key: "pending", url: signIn },
      finish: { profile: "personal", status: "saved", summary: "Connected as personal." },
      logout: { profile: "personal", status: "signed-out", message: "Disconnected. Model access for this profile has ended; stop its sessions to close their terminals." },
      access: { access: [] },
    };
    return route.fulfill({ json: replies[body.action as keyof typeof replies] });
  });
  await page.goto(`${server.baseUrl}#settings-chatgpt`);
  const section = page.locator("#settings-chatgpt");
  const connect = section.getByRole("button", { name: "Continue with ChatGPT" });
  await expect(connect).toBeVisible({ timeout: 4000 });
  await expect(section).toContainText("start Pi with Isolated on");
  await expect.poll(() => withoutAccess(calls as { action: string }[])).toEqual([{ action: "status" }]);
  const opened = context.waitForEvent("page");
  await connect.click();
  const tab = await opened;
  await expect(tab).toHaveURL(signIn);
  expect(await tab.evaluate(() => window.opener === null)).toBe(true);
  await tab.close();
  const callback = "http://127.0.0.1:34567/auth/callback?code=fixture&state=test";
  const field = section.getByLabel("Return address");
  await field.fill(callback);
  await section.getByRole("button", { name: "Finish sign-in" }).click();
  await expect(section).toContainText("Connected as personal.");
  await expect(field).toHaveValue("");
  for (const removed of ["Approve one session", "Withdraw approval", "Open session picker", "Refresh choices"]) {
    await expect(section.getByRole("button", { name: removed })).toHaveCount(0);
  }
  await expect(section.getByRole("combobox")).toHaveCount(0);
  await expect(section).toContainText("Model access: none");
  expect(withoutAccess(calls as { action: string }[])).toEqual([{ action: "status" }, { action: "begin", profile: "personal" }, { action: "finish", key: "pending", callback }]);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href]))).not.toMatch(/code=fixture|"pending"/);
  await section.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(connect).toBeVisible();
  await expect(section).toContainText("Disconnected");
  expect(withoutAccess(calls as { action: string }[]).at(-1)).toEqual({ action: "logout", profile: "personal" });
});

test("a login without plan access offers plan consent again; a blocked popup offers a link and cancellation clears it", async ({ page }) => {
  await page.addInitScript(() => { window.open = () => null; });
  const actions: string[] = [];
  const begins: unknown[] = [];
  let status = "plan-disabled";
  const url = "https://auth.openai.com/api/accounts/authorize?state=synthetic";
  await page.route("**/api/chatgpt", route => {
    const body = route.request().postDataJSON();
    const { action } = body;
    actions.push(action);
    if (action === "begin") begins.push(body);
    if (action === "status") return route.fulfill({ json: { profile: "work", status, ...(status === "plan-disabled" && { summary: "work is signed in without plan access." }) } });
    if (action === "logout") { status = "signed-out"; return route.fulfill({ json: { profile: "work", status, message: "Disconnected" } }); }
    if (action === "begin") return route.fulfill({ json: { key: "attempt", url } });
    if (action === "finish") return route.fulfill({ status: 409, json: { error: "ChatGPT rejected the sign-in code" } });
    return route.fulfill({ json: { message: action } });
  });
  await page.goto(`${server.baseUrl}#settings-chatgpt`);
  const section = page.locator("#settings-chatgpt");
  await expect(section).toContainText("work is signed in without plan access", { timeout: 4000 });
  // Consent again for the same profile; disconnecting first would drop the registration it needs.
  await section.getByRole("button", { name: "Enable plan use", exact: true }).click();
  const connect = section.getByRole("button", { name: "Continue with ChatGPT" });
  await expect(section.getByRole("link", { name: "Open ChatGPT" })).toHaveAttribute("href", url);
  await expect(section).toContainText("lose model access", { timeout: 1500 });
  const field = section.getByLabel("Return address");
  await field.fill("not a callback");
  await section.getByRole("button", { name: "Cancel" }).click();
  await expect(connect).toBeVisible();
  await expect(field).toHaveValue("");
  await expect(section.locator("#chatgpt-link")).not.toHaveAttribute("href", url);
  await connect.click();
  await field.fill("http://127.0.0.1:34567/auth/callback?code=fixture&state=synthetic");
  await section.getByRole("button", { name: "Finish sign-in" }).click();
  await expect(section).toContainText("rejected the sign-in code");
  await expect(connect).toBeVisible();
  expect(withoutAccess(actions)).toEqual(["status", "begin", "cancel", "begin", "finish"]);
  expect(begins).toEqual([{ action: "begin", profile: "work" }, { action: "begin", profile: "work" }]);
});

test("Settings shows which session has model access, stops it, and links to plan usage", async ({ page }) => {
  const sessionId = "6f0c2b8e-4f3a-4b1c-9a2d-1e2f3a4b5c6d";
  const other = "7a1d3c9f-5a4b-4c2d-8b3e-2f3a4b5c6d7e";
  let active = [{ sessionId: other, message: "Model access: active for other (claude, profile Pi · Anthropic)." }, { sessionId, message: "Model access: active for demo (gpt-x, profile personal)." }];
  const calls: unknown[] = [];
  await page.route("**/api/chatgpt", route => {
    const body = route.request().postDataJSON();
    calls.push(body);
    if (body.action === "status") return route.fulfill({ json: { profile: "personal", status: "saved", summary: "Connected as personal." } });
    if (body.action === "access") return route.fulfill({ json: { access: active } });
    if (body.action === "stop") {
      active = active.filter(access => access.sessionId !== body.sessionId);
      return route.fulfill({ json: { stopped: true, message: "Model access stopped. The terminal stays open; stop the session to close it." } });
    }
    return route.fulfill({ status: 400, json: { error: "unexpected" } });
  });
  await page.goto(`${server.baseUrl}#settings-chatgpt`);
  const section = page.locator("#settings-chatgpt");
  await expect(section).toContainText("Model access: active for demo (gpt-x, profile personal).", { timeout: 4000 });
  await expect(section.getByRole("link", { name: "Manage usage" })).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
  // Each session has its own Stop, and says which one it is.
  const stops = section.getByRole("button", { name: "Stop model access", exact: true });
  await expect(stops).toHaveCount(2);
  await expect(stops.nth(1)).toHaveAccessibleDescription(/active for demo/);
  await stops.nth(1).click();
  await expect(section).toContainText("Model access stopped. The terminal stays open");
  await expect(stops).toHaveCount(1);
  await expect(section).toContainText("active for other (claude");
  expect(withoutAccess(calls as { action: string }[])).toEqual([{ action: "status" }, { action: "stop", sessionId }]);
  // The line after Stop comes from a fresh access read.
  expect((calls as { action: string }[]).slice(calls.findIndex(call => (call as { action: string }).action === "stop")).some(call => call.action === "access")).toBe(true);
});

test("opening Settings after a launch shows the new model access, even when the shown profile is signed out", async ({ page }) => {
  const sessionId = "0b7c5d2e-9f41-4c6a-8e3b-5a1d2c3b4e5f";
  let active = false;
  let reads = 0;
  await page.route("**/api/chatgpt", async route => {
    const body = route.request().postDataJSON();
    if (body.action === "status") return route.fulfill({ json: { profile: "personal", status: "signed-out" } });
    // The read of the first opening answers last: its stale "none" must not replace the newer "active".
    if (body.action === "access" && ++reads === 1) {
      await new Promise(resolve => setTimeout(resolve, 2500));
      return route.fulfill({ json: { access: [] } });
    }
    if (body.action === "access") return route.fulfill({ json: active
      ? { access: [{ sessionId, message: "Model access: active for work-demo (gpt-x, profile work)." }] }
      : { access: [] } });
    return route.fulfill({ status: 400, json: { error: "unexpected" } });
  });
  await page.goto(server.baseUrl);
  await expect(page.locator(".card").first()).toBeVisible({ timeout: 15_000 });
  // Nothing is asked before Settings is used.
  await page.waitForTimeout(300);
  expect(reads).toBe(0);
  await openSettingsFromUi(page);
  await expect.poll(() => reads).toBe(1);
  await page.locator("#settings-back-btn:visible, #back-btn:visible").first().click();
  // A session started (another tab or this one) now has model access.
  active = true;
  await openSettingsFromUi(page);
  const section = page.locator("#settings-chatgpt");
  await expect(section).toContainText("Model access: active for work-demo (gpt-x, profile work).");
  await expect(section.getByRole("button", { name: "Stop model access", exact: true })).toBeVisible();
  await page.waitForTimeout(3000);
  await expect(section).toContainText("Model access: active for work-demo (gpt-x, profile work).");
  await expect(section.getByRole("button", { name: "Stop model access", exact: true })).toBeVisible();
});
