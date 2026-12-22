import { expect, test } from "@playwright/test";
import { startTestServer, type TestServer } from "./helpers.ts";

let server: TestServer;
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
      finish: { profile: "personal", status: "saved" },
      logout: { profile: "personal", status: "signed-out", message: "Disconnected. Model access for this profile has ended; stop its sessions to close their terminals." },
    };
    return route.fulfill({ json: replies[body.action as keyof typeof replies] });
  });
  await page.goto(`${server.baseUrl}#settings-chatgpt`);
  const section = page.locator("#settings-chatgpt");
  const connect = section.getByRole("button", { name: "Continue with ChatGPT" });
  await expect(connect).toBeVisible({ timeout: 4000 });
  await expect(section).toContainText("Pi · Restricted · ChatGPT");
  await expect.poll(() => calls).toEqual([{ action: "status" }]);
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
  expect(calls).toEqual([{ action: "status" }, { action: "begin", profile: "personal" }, { action: "finish", key: "pending", callback }]);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href]))).not.toMatch(/code=fixture|"pending"/);
  await section.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(connect).toBeVisible();
  await expect(section).toContainText("Disconnected");
  expect(calls.at(-1)).toEqual({ action: "logout", profile: "personal" });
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
    if (action === "status") return route.fulfill({ json: { profile: "work", status } });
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
  expect(actions).toEqual(["status", "begin", "cancel", "begin", "finish"]);
  expect(begins).toEqual([{ action: "begin", profile: "work" }, { action: "begin", profile: "work" }]);
});
