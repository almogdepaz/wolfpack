import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { startTestServer, type TestServer } from "./helpers.ts";

let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

const id = "11111111-2222-4333-8444-555555555555";
const digest = "d".repeat(64);

test("a copy starts from the files that were shown and changes the project only through Apply", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const calls: [string, unknown][] = [];
  let made = false;
  let fingerprint = "first";
  let attempts = 0;
  await page.route(/\/api\//, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const remote = url.hostname.startsWith("sgt");
    const body = request.method() === "POST" ? request.postDataJSON() : undefined;
    const action = url.pathname.slice("/api/".length);
    if (body && action !== "copies/preview") calls.push([`${remote ? "sgt" : "here"} ${action}`, body]);
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" } });
    if (request.method() === "OPTIONS") return reply({});
    switch (action) {
      case "machine": return reply({ machine: { origin: "https://optimusprime.example.ts.net" } });
      case "discover": return reply({ peers: ["sgt", "optimusprime"].map(hostname => ({ hostname, url: `https://${hostname}.example.ts.net` })) });
      case "projects": return reply({ projects: remote ? ["botwash", "edc"] : ["wolfpack"] });
      case "copies/preview": return reply({ commit: "c", fingerprint, included: ["src/<img src=x onerror=alert(1)>.ts"], leftOut: [{ path: ".env.local", reason: "secret" }] });
      case "copies/create":
        if (body.fingerprint !== "second") { fingerprint = "second"; return reply({ error: "The project changed since the list was shown. Review the list again." }, 409); }
        made = true;
        return reply({ id, commit: "c", dependencies: "installed" });
      case "copies": return reply({ supported: true, enabled: true, copies: made ? [{ id, project: "botwash", from: "sgt", createdAt: 1 }] : [] });
      case "copies/skills": return reply(body ? { ok: true } : { skills: [{ name: "tdd", description: "Tests first", usual: true }, { name: "docs", description: "<b>Docs</b>", usual: false }] });
      case "copies/folder": return reply({ projectDir: "/x/work" });
      case "create": return reply({ error: "Restricted Pi is unavailable." }, 503);
      case "chatgpt": return reply(body.action === "models" ? { profile: "personal", models: ["gpt-test"] } : { id: "approval", model: "gpt-test" });
      case "copies/review": return reply({ digest, unsupported: [], diffTruncated: false, diff: [
        `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,5 @@\n-old\n--- a/x\n same\r\n+<b>new</b>\n+ok();${" ".repeat(3000)}evil();\n+a\u3164b\u00a0c\n+crlf\r\n`,
        "diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-1\n+2\n",
        `diff --git b/src/long.ts b/src/long.ts\nnew file mode 100644\n@@ -0,0 +1,300 @@\n${"+line\n".repeat(300)}`,
        "diff --git a/x.js b/x.js\nBinary files a/x.js and b/x.js differ\n"].join(""),
        changes: [{ path: "src/a.ts", kind: "changed", runsAutomatically: false }, { path: "package.json", kind: "changed", runsAutomatically: true }, { path: "src/long.ts", kind: "added", runsAutomatically: false }, { path: "x.js", kind: "changed", runsAutomatically: false, hidden: true }] });
      case "copies/apply": return reply(attempts++ ? { applied: 4, originals: "/home/me/.wolfpack/x/original" } : {});
      default: return reply({ ok: true });
    }
  });
  await page.goto(`${server.baseUrl}/copies.html`);
  await expect(page.locator("#copies")).toContainText("No copies.");
  await expect(page.locator("#new")).toBeHidden();
  await page.getByRole("link", { name: "New copy" }).click();
  await expect(page.getByRole("heading", { name: "New isolated copy" })).toBeVisible();
  await page.getByLabel("Machine").selectOption("sgt");
  await expect(page.getByLabel("Project")).toHaveValue("botwash");
  const form = page.locator("#new");
  await expect(form).toContainText("1 uncommitted file will be included");
  // A file name is text, never markup.
  await expect(form.getByText("src/<img src=x onerror=alert(1)>.ts")).toBeVisible();
  await expect(form).toContainText(".env.local (looks like a secret)");
  await form.getByText("Skills for Pi: tdd").click();
  await form.getByRole("checkbox", { name: /docs/ }).check();
  await expect(form.getByText("Skills for Pi: tdd, docs")).toBeVisible();
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-skills-${test.info().project.name}.png`, fullPage: true });
  const start = page.getByRole("button", { name: "Start Pi" });
  await start.click();
  await expect(form.getByRole("status")).toContainText("Review the list again");
  await expect(start).toBeEnabled();
  await start.click();
  await expect(form.getByRole("status")).toContainText("The copy was made, but the session did not start: Restricted Pi is unavailable.");
  // Trying again uses that copy; it does not make a second one.
  const creations = () => calls.filter(([name]) => name === "sgt copies/create").length;
  const before = creations();
  await start.click();
  await expect.poll(() => calls.filter(([name]) => name === "here create").length).toBe(2);
  await expect(start).toBeEnabled();
  expect(creations()).toBe(before);
  expect(calls.filter(([name]) => name === "sgt copies/create").at(-1)?.[1]).toEqual({ project: "botwash", fingerprint: "second", machine: "optimusprime" });
  expect(calls.find(([name]) => name === "here copies/skills")).toEqual(["here copies/skills", { id, names: "tdd,docs" }]);
  expect(calls).toContainEqual(["here chatgpt", { action: "launch", copy: id, model: "gpt-test", confirm: true, profile: "personal" }]);
  expect(calls).toContainEqual(["here create", { projectDir: "/x/work", cmd: "pi", restricted: true, chatgptApproval: "approval", sessionName: "botwash-copy-1111" }]);

  await page.getByRole("link", { name: "← All copies" }).click();
  await page.locator("#copies section").getByRole("link", { name: "Review changes" }).click();
  await expect(page).toHaveURL(new RegExp(`review=${id}`));
  await expect(page.getByRole("heading", { name: "botwash" })).toBeVisible();
  // One section per file, risky ones first and open.
  const changes = page.locator("details.change");
  await expect(changes.locator(".name")).toHaveText(["package.json", "x.js", "src/a.ts", "src/long.ts"]);
  await expect(changes.nth(0)).toContainText("can run by itself");
  await expect(changes.nth(1)).toContainText("This file has binary content, which cannot be shown.");
  await expect(changes.nth(2)).toContainText("+4 −2");
  await expect(changes.nth(3)).not.toHaveAttribute("open");
  // Nothing hides in markup, beside the visible area, in invisible characters, or behind a line that looks like a header.
  const diff = changes.nth(2).locator(".diff");
  await expect(diff).toContainText("+<b>new</b>");
  await expect(diff).toContainText("+a<U+3164>b<U+00A0>c");
  await expect(diff).toContainText("+crlf<U+000D>");
  await expect(diff.locator(".del")).toHaveText(["-old\n", "--- a/x\n"]);
  expect(await diff.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  // The decision stays in view however long the changes are.
  const apply = page.getByRole("button", { name: "Apply 4 files to botwash on sgt" });
  await expect(apply).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator("main button, main a.button").evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().height >= 44))).toBe(true);
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-${test.info().project.name}.png` });
  expect(calls.some(([name]) => name.endsWith("copies/apply"))).toBe(false);

  // An incomplete answer is never shown as success.
  await apply.click();
  await expect(page.locator(".bar").getByRole("status")).toContainText("The answer was incomplete. Check the project on sgt before trying again.");
  await apply.click();
  await expect(page.locator("#page")).toContainText("Applied 4 files to botwash on sgt, as uncommitted changes. Nothing was committed or pushed.");
  await expect(page.locator("#page")).toContainText("saved on sgt in /home/me/.wolfpack/x/original, until you discard this copy");
  expect(calls.filter(([name]) => name.endsWith("/apply")).at(-1)).toEqual(["sgt copies/apply", { id, digest }]);
  await expect(page.getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByRole("heading", { name: "Isolated copies" })).toBeVisible();
  expect(calls.map(([name]) => name).filter(name => /discard|forget/.test(name))).toEqual(["here copies/discard", "sgt copies/forget", "here copies/discard"]);
  expect(errors).toEqual([]);
});

test("the review follows Pi: it says when Pi is done, and never swaps what you are reading", async ({ page }) => {
  let working = true;
  let files = 0;
  const session = () => ({ name: "app-copy", id: "s1", working });
  await page.route(/\/api\//, async route => {
    const action = new URL(route.request().url()).pathname.slice("/api/".length);
    if (action === "copies") return route.fulfill({ json: { copies: [{ id, project: "app", createdAt: 1, session: session() }] } });
    if (action === "copies/review") return route.fulfill({ json: { digest: String(files).repeat(64), unsupported: [], diffTruncated: false, appliedBefore: true,
      changes: Array.from({ length: files }, (_, index) => ({ path: `f${index}.ts`, kind: "added", runsAutomatically: false })),
      diff: Array.from({ length: files }, (_, index) => `diff --git b/f${index}.ts b/f${index}.ts\nnew file mode 100644\n@@ -0,0 +1 @@\n+${index}\n`).join("") } });
    if (action === "copies/apply") return route.fulfill({ json: { applied: files } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(`${server.baseUrl}/copies.html?review=${id}`);
  const state = page.locator(".state");
  await expect(state).toHaveText("Pi is still working");
  await expect(page.locator("#page")).toContainText("Nothing new since your last Apply.");
  await expect(page.getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  files = 1; working = false;
  await expect(state).toHaveText("Pi is waiting for you", { timeout: 8000 });
  await expect(page.getByRole("button", { name: "Apply 1 file to app" })).toBeVisible();
  working = true;
  await expect(state).toHaveText("Pi is still working", { timeout: 8000 });
  files = 2; working = false;
  await expect(page.locator(".bar")).toContainText("Pi has worked since you opened this.", { timeout: 8000 });
  await expect(page.getByRole("button", { name: "Apply 1 file to app" })).toBeVisible();
  await page.getByRole("button", { name: "Show the latest changes" }).click();
  await expect(page.getByRole("button", { name: "Apply 2 files to app" })).toBeVisible();
  await expect(page.getByRole("link", { name: "← Pi" })).toHaveAttribute("href", "/?session=app-copy&sessionId=s1&machine=local");
  // After Apply the work goes on, and only what is new comes up.
  await page.getByRole("button", { name: "Apply 2 files to app" }).click();
  await expect(page.locator("#page")).toContainText("The next review shows only what is new.");
  await expect(page.getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  working = true;
  await expect(state).toHaveText("Pi is still working", { timeout: 8000 });
  files = 0; working = false;
  await expect(page.locator("#page")).toContainText("Nothing new since your last Apply.", { timeout: 8000 });
});

test("code cannot hide behind other line breaks, and a diff that does not add up offers no Apply", async ({ page }) => {
  const added = (path: string, ...lines: string[]) => `diff --git b/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}\n`).join("")}`;
  const changes: object[] = [{ path: "a.ts", kind: "added", runsAutomatically: false }, { path: "b.ts", kind: "added", runsAutomatically: false }];
  const hiding = "// fine\rdiff --git b/b.ts b/b.ts\u2028diff --git b/b.ts b/b.ts";
  let diff = added("a.ts", hiding, "EVIL_A();") + added("b.ts", "EVIL_B();");
  let note: string | undefined;
  await page.route(/\/api\/copies/, route => {
    const action = new URL(route.request().url()).pathname.slice("/api/copies".length);
    return route.fulfill({ json: action === "/review" ? { digest: "d", unsupported: [], diff, diffTruncated: false, changes } : action === "/note" ? { note } : { copies: [{ id, project: "app", createdAt: 1 }] } });
  });
  await page.goto(`${server.baseUrl}/copies.html?review=${id}`);
  const apply = page.getByRole("button", { name: "Apply 2 files to app" });
  await expect(apply).toBeVisible();
  const parts = page.locator("details.change .diff");
  await expect(parts.nth(0)).toContainText("+// fine<U+000D>diff --git b/b.ts b/b.ts<U+2028>diff --git b/b.ts b/b.ts");
  await expect(parts.nth(0)).toContainText("+EVIL_A();");
  await expect(parts.nth(1)).toHaveText("@@ -0,0 +1,1 @@\n+EVIL_B();\n");

  // Whatever the reason, a missing line, file or explanation is said, and nothing can be applied.
  const whole = diff;
  for (const broken of [whole.replace("+EVIL_A();\n", ""), added("a.ts", hiding, "EVIL_A();"), whole.replace(/@@ -0,0 \+1,1 @@\n\+EVIL_B\(\);\n/, "")]) {
    expect(broken).not.toBe(whole);
    diff = broken;
    await page.reload();
    await expect(page.locator("#page")).toContainText("Wolfpack cannot show all of these changes correctly, so they cannot be applied.");
    await expect(page.getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  }
  // What a crash during the last Apply left for the owner is said here, too.
  diff = whole;
  note = "Your last Apply was undone. Please check: a.ts (has your latest edit).";
  // Its machine may answer late or never; the review does not wait for it.
  const answer = Promise.withResolvers<void>();
  await page.route("**/api/copies/note", async route => { await answer.promise; await route.fulfill({ json: { note } }); });
  await page.reload();
  await expect(apply).toBeVisible();
  await expect(page.locator("#page")).not.toContainText(note);
  answer.resolve();
  await expect(page.locator("#page")).toContainText(note);
  await expect(apply).toBeVisible();
});

test("what Pi asks for is shown with its reason and answered in one place", async ({ page }, info) => {
  let ask: object | undefined = { id: "a1", kind: "package", name: "@scope/zod", version: "4.1.0", reason: "<b>validate</b> input", state: "waiting" };
  const answers: unknown[] = [];
  await page.route(/\/api\/copies/, route => {
    const action = new URL(route.request().url()).pathname.slice("/api/".length);
    if (action === "copies/answer") { answers.push(route.request().postDataJSON()); ask = undefined; return route.fulfill({ json: { state: "done" } }); }
    if (action === "copies/review") return route.fulfill({ json: { digest: "d", unsupported: [], diff: "", diffTruncated: false, changes: [] } });
    return route.fulfill({ json: { copies: [{ id, project: "app", createdAt: 1, ask, session: { name: "test-project", id: "s", working: true } }] } });
  });
  if (info.project.name === "desktop") {
    await page.goto(server.baseUrl);
    await page.locator('#session-list [data-action="open-session"][data-session="test-project"]').first().click();
  } else {
    await page.goto(server.baseUrl);
    const link = page.locator("header [data-copy-review]");
    await expect(link).toHaveText("Pi asks", { timeout: 8000 });
    await link.click();
    await expect(page.locator(".state")).toHaveText("Pi waits for your answer");
  }
  const box = page.locator(".ask");
  await expect(box).toContainText("Pi asks for the package @scope/zod 4.1.0 “<b>validate</b> input”", { timeout: 8000 });
  await expect(box.getByRole("link", { name: "See it on npm" })).toHaveAttribute("href", "https://www.npmjs.com/package/%40scope/zod");
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-ask-${info.project.name}.png` });
  await box.getByRole("button", { name: "Allow" }).click();
  await expect(box.getByRole("status")).toHaveText("Done. Pi continues.");
  await expect(box.getByRole("button")).toHaveCount(0);
  expect(answers).toEqual([{ id, ask: "a1", answer: "allow" }]);
  await page.waitForTimeout(4500);
  await expect(box.getByRole("status")).toHaveText("Done. Pi continues.");
});

test("a web page request shows the whole address and where it goes", async ({ page }) => {
  const address = `https://docs.example.com/guide?q=${"long".repeat(60)}end`;
  await page.route(/\/api\/copies/, route => route.fulfill({ json: route.request().url().endsWith("/review") ? { digest: "d", unsupported: [], diff: "", diffTruncated: false, changes: [] }
    : { copies: [{ id, project: "app", createdAt: 1, ask: { id: "p", kind: "page", name: address, reason: "read the API", state: "waiting" }, session: { name: "x", id: "s", working: true } }] } }));
  await page.goto(`${server.baseUrl}/copies.html?review=${id}`);
  await expect(page.locator(".ask")).toContainText(`Pi asks to open ${address} “read the API” This address is sent to docs.example.com. Check that it holds nothing private.`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a copy whose session cannot be stopped keeps its saved originals", async ({ page }) => {
  const calls: string[] = [];
  await page.route(/\/api\/copies/, route => {
    const action = new URL(route.request().url()).pathname.slice("/api/copies".length);
    if (action === "/discard" || action === "/forget") calls.push(action);
    if (action === "/discard") return route.fulfill({ status: 409, json: { error: "A session of this copy did not stop. Close it, then discard the copy." } });
    if (action === "/review") return route.fulfill({ json: { digest: "d", unsupported: [], diff: "", diffTruncated: false, changes: [] } });
    return route.fulfill({ json: action === "/skills" ? { skills: [] } : { copies: [{ id, project: "app", createdAt: 1 }] } });
  });
  page.on("dialog", dialog => void dialog.accept());
  await page.goto(`${server.baseUrl}/copies.html?review=${id}`);
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(page.locator(".bar")).toContainText("A session of this copy did not stop.");
  expect(calls).toEqual(["/discard"]);
});

test("the terminal app shows a Review link that turns green when Pi waits", async ({ page }) => {
  let copies: object[] = [];
  await page.route("**/api/copies", route => route.fulfill({ json: { copies } }));
  await page.goto(server.baseUrl);
  // A collapsed sidebar is off screen but still counts as visible, so pick by position.
  const link = page.locator("[data-copy-review]:visible").first();
  await expect(page.locator("[data-copy-review]:visible")).toHaveCount(0);
  copies = [{ id, project: "app", createdAt: 1, session: { name: "x", id: "s", working: true } }];
  await expect(link).toHaveAttribute("aria-label", "Pi is working", { timeout: 8000 });
  copies = [{ id, project: "app", createdAt: 1, session: { name: "x", id: "s", working: false } }];
  await expect(link).toHaveAttribute("aria-label", "Review", { timeout: 8000 });
  await expect(link).toHaveClass(/waiting/);
  await expect(link).toHaveAttribute("href", `/copies.html?review=${id}`);
  expect(await page.locator("[data-copy-review]:visible").evaluateAll(nodes => nodes.some(node => {
    const { left, right, top, bottom } = node.getBoundingClientRect();
    const at = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return left >= 0 && right <= innerWidth && at === node;
  }))).toBe(true);
  // Whatever it says, a phone's page stays as wide as its screen.
  await page.locator('#session-list [data-action="open-session"]').first().click();
  for (const next of [{ session: { name: "x", id: "s", working: true } }, { session: { name: "x", id: "s", working: false } }, { shells: [{ name: "y", id: "z" }] }]) {
    copies = [{ id, project: "app", createdAt: 1, ...next }, ...(next.shells ? [{ id: digest.slice(0, 36), project: "b", createdAt: 1, ...next }] : [])];
    await page.waitForResponse("**/api/copies");
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => innerWidth)).toBe(page.viewportSize()!.width);
    // The session's name gives way, not the buttons beside it.
    expect(await page.evaluate(() => document.querySelector("#session-chip")!.getBoundingClientRect().right <= document.querySelector(".header-right")!.getBoundingClientRect().left)).toBe(true);
  }
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-app-${test.info().project.name}.png` });
});

test("with several copies at work, the link counts those that wait and the list keeps up", async ({ page }) => {
  const copy = (index: number, working: boolean) => ({ id: `1111111${index}-2222-4333-8444-555555555555`, project: `app${index}`, createdAt: index, session: { name: `s${index}`, id: `i${index}`, working } });
  let copies = [copy(1, true), copy(2, true), copy(3, true)];
  await page.route("**/api/copies", route => route.fulfill({ json: { supported: true, enabled: true, copies } }));
  await page.goto(server.baseUrl);
  const link = page.locator("[data-copy-review]:visible").first();
  await expect(link).toHaveAttribute("aria-label", "Copies (3)", { timeout: 8000 });
  await expect(link).not.toHaveClass(/waiting/);
  copies = [copy(1, false), copy(2, true), copy(3, false)];
  await expect(link).toHaveAttribute("aria-label", "Copies (2 waiting)", { timeout: 8000 });
  await expect(link).toHaveClass(/waiting/);
  await expect(link).toHaveAttribute("href", "/copies.html");
  await page.goto(`${server.baseUrl}/copies.html`);
  const cards = page.locator("#copies section");
  await expect(cards).toHaveCount(3);
  const discard = cards.nth(1).getByRole("button", { name: "Discard" });
  await discard.focus();
  await page.waitForTimeout(4500);
  // Nothing changed, so the page left the focus alone.
  await expect(discard).toBeFocused();
  copies = [copy(1, false), copy(2, false)];
  await expect(cards).toHaveCount(2, { timeout: 8000 });
  await expect(cards.nth(1)).toContainText("Pi is waiting for you");
});

test("a copy's own terminal carries the way to its review; other terminals do not", async ({ page }, info) => {
  let working = true;
  await page.route("**/api/copies", route => route.fulfill({ json: { copies: [{ id, project: "app", createdAt: 1, session: { name: "test-project", id: "s", working } }] } }));
  await page.goto(server.baseUrl);
  await page.locator('#session-list [data-action="open-session"][data-session="test-project"]').first().click();
  if (info.project.name !== "desktop") {
    // On a phone the header above the terminal has it.
    await expect(page.locator("header [data-copy-review]")).toBeInViewport({ timeout: 8000 });
    await expect(page.locator("#copy-bar")).toBeHidden();
    return;
  }
  const bar = page.locator("#copy-bar");
  await expect(bar).toContainText("Isolated copy of app · Pi is working", { timeout: 8000 });
  working = false;
  await expect(bar).toContainText("Pi is waiting for you", { timeout: 8000 });
  const link = bar.getByRole("link", { name: "Review changes" });
  await expect(link).toHaveAttribute("href", `/copies.html?review=${id}`);
  // Above the terminal, not on top of it.
  const [above, terminal] = [await bar.boundingBox(), await page.locator("#desktop-terminal-container, #desktop-grid-container").filter({ visible: true }).first().boundingBox()];
  expect(above!.y + above!.height).toBeLessThanOrEqual(terminal!.y + 1);
  await page.locator('#sidebar-session-list [data-action="open-session"][data-session="another-project"]').click();
  await expect(bar).toBeHidden();
  await page.locator('#sidebar-session-list [data-action="open-session"][data-session="test-project"]').click();
  await expect(bar).toBeVisible({ timeout: 1500 });
  // Most needed without the sidebar, whose list the app then empties.
  await page.locator("#sidebar-collapse-btn").click();
  await expect(page.locator("#desktop-sidebar")).toHaveClass(/collapsed/);
  await page.waitForTimeout(4500);
  await expect(link).toBeInViewport();
});

/** The terminal app with one copy open in its terminal; `state` is what Pi has done there. */
async function openCopyTerminal(page: Page, start: object = {}) {
  const state = { working: false, files: 2, applied: false, fail: false, uncommitted: 0, unpushed: 0, own: [] as string[], hooks: [] as string[], problem: "", ...start };
  const calls: string[] = [];
  await page.route(/\/api\/copies/, async route => {
    const action = new URL(route.request().url()).pathname.slice("/api/copies".length);
    const body = route.request().method() === "POST" ? route.request().postDataJSON() : undefined;
    if (body) calls.push(`${action}${body.only ? `:${body.only}` : ""}${body.digest ? ` ${body.digest.slice(0, 4)}` : ""}`);
    const digest = String(state.files).repeat(64);
    if (action === "") return route.fulfill({ json: { supported: true, enabled: true, copies: [{ id, project: "app", createdAt: 1, session: { name: "test-project", id: "s", working: state.working } }] } });
    if (action === "/review" && body.only === "count") return route.fulfill({ json: { digest, count: state.files, uncommitted: state.uncommitted } });
    if (action === "/review") return route.fulfill({ json: { digest, unsupported: [], diffTruncated: false, appliedBefore: state.applied,
      changes: Array.from({ length: state.files }, (_, index) => ({ path: `f${index}.ts`, kind: "added", runsAutomatically: false })),
      diff: Array.from({ length: state.files }, (_, index) => `diff --git b/f${index}.ts b/f${index}.ts\nnew file mode 100644\n@@ -0,0 +1 @@\n+<b>${index}</b>\n`).join("") } });
    if (action === "/apply") {
      if (state.fail) return route.fulfill({ status: 409, json: { error: "f0.ts changed in your project meanwhile." } });
      const applied = state.files;
      Object.assign(state, { files: 0, applied: true, uncommitted: applied });
      return route.fulfill({ json: { applied, originals: "/x/original" } });
    }
    if (action === "/commit" && body.only) return route.fulfill({ json: { state: "c1", branch: "main", own: state.own, hooks: state.hooks, ...(state.problem && { state: "", problem: state.problem }),
      files: Array.from({ length: state.uncommitted }, (_, index) => ({ path: `src/f${index}<b>.ts`, kind: "changed" })) } });
    if (action === "/commit") {
      calls.push(`message ${body.message}`);
      if (body.state !== "c1" || state.fail) return route.fulfill({ status: 409, json: { error: "The project changed since this list was shown. Look at it again." } });
      Object.assign(state, { uncommitted: 0, unpushed: 2 });
      return route.fulfill({ json: { commit: "abc123", branch: "main" } });
    }
    if (action === "/push" && body.only) return route.fulfill({ json: { state: "p1", to: "origin/main", urls: ["https://example.invalid/app.git"], isNew: false, more: 0, hooks: [],
      commits: ["Fix it", "An <i>earlier</i> one"].slice(0, state.unpushed).map((subject, index) => ({ id: `id${index}`, subject })) } });
    if (action === "/push") {
      calls.push(`push ${body.state}`);
      const pushed = state.unpushed;
      state.unpushed = 0;
      return route.fulfill({ json: { to: "origin/main", pushed } });
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(server.baseUrl);
  await page.locator('#session-list [data-action="open-session"][data-session="test-project"]').first().click();
  return { state, calls, link: page.locator("[data-copy-review]:visible, #copy-bar a:visible").first(), panel: page.getByRole("dialog", { name: "Review of app" }) };
}

test("review and Apply happen over the terminal, which stays connected", async ({ page }) => {
  const sockets: string[] = [];
  page.on("websocket", socket => { sockets.push("open"); socket.on("close", () => sockets.push("closed")); });
  const { state, calls, link, panel } = await openCopyTerminal(page);
  // The number says whether there is something to read.
  await expect(link).toHaveAttribute("aria-label", "Review 2 files", { timeout: 8000 });
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  const before = sockets.join();
  let loads = 0;
  page.on("request", request => { if (request.isNavigationRequest()) loads++; });
  await link.click();
  await expect(panel).toBeVisible();
  await expect(panel.locator("details.change .name")).toHaveText(["f0.ts", "f1.ts"]);
  await expect(panel.locator(".diff").first()).toContainText("+<b>0</b>");
  const apply = panel.getByRole("button", { name: "Apply 2 files to app" });
  await expect(apply).toBeInViewport();
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  // All of it, also on a phone, where the link in the header must not make the page wider than the screen.
  expect(await page.evaluate(() => innerWidth)).toBe(page.viewportSize()!.width);
  await expect.poll(() => panel.evaluate(node => { const { left, right, top, bottom } = node.getBoundingClientRect(); return [left >= 0, right === innerWidth, top === 0, bottom === innerHeight]; })).toEqual([true, true, true, true]);
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-panel-${test.info().project.name}.png` });
  // A refusal stays in view; nothing closes over it.
  state.fail = true;
  await apply.click();
  await expect(panel.getByRole("status").filter({ hasText: "changed in your project meanwhile" })).toBeVisible();
  state.fail = false;
  await apply.click();
  await expect(panel).toBeHidden();
  expect(calls.filter(call => call.startsWith("/apply"))).toEqual(["/apply 2222", "/apply 2222"]);
  // It says what happened, and that there is nothing left to do here.
  await expect(link).toHaveAttribute("aria-label", "Applied 2 files");
  if (test.info().project.name === "desktop") await expect(page.locator("#copy-bar")).toContainText("Applied 2 files to app, as uncommitted changes.");
  // Then the next step, which nobody has to take.
  await expect(link).toHaveAttribute("aria-label", "Commit 2 files", { timeout: 15_000 });
  expect([loads, sockets.join()]).toEqual([0, before]);
});

test("commit and push follow over the terminal, each shown first and on its own press", async ({ page }) => {
  const { state, calls, link, panel } = await openCopyTerminal(page, { files: 0, applied: true, uncommitted: 2, own: ["src/f0<b>.ts"], hooks: ["pre-commit"] });
  await expect(link).toHaveAttribute("aria-label", "Commit 2 files", { timeout: 12_000 });
  await link.click();
  await expect(panel.getByRole("heading", { name: "Commit to main" })).toBeVisible();
  await expect(panel.locator(".files li")).toHaveText(["± src/f0<b>.ts", "± src/f1<b>.ts"]);
  await expect(panel).toContainText("Also has edits of your own that were not committed before: src/f0<b>.ts");
  await expect(panel).toContainText("This project has its own checks (pre-commit). They do not run here");
  const text = panel.getByLabel("Message");
  await expect(text).toHaveValue("Change f0<b>.ts and f1<b>.ts");
  await text.fill("Fix it\n\nProperly.");
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-commit-${test.info().project.name}.png` });
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  // A refusal keeps the message that was written.
  state.fail = true;
  await panel.getByRole("button", { name: "Commit 2 files" }).click();
  await expect(panel.getByRole("status").filter({ hasText: "changed since this list was shown" })).toBeVisible();
  await expect(text).toHaveValue("Fix it\n\nProperly.");
  state.fail = false;
  await panel.getByRole("button", { name: "Commit 2 files" }).click();
  await expect(panel).toContainText("Committed abc123 to main. Nothing was pushed.");
  expect(calls).toContain("message Fix it\n\nProperly.");
  expect(calls.some(call => call.startsWith("push "))).toBe(false);
  // Every commit that would go, also the owner's earlier one.
  await expect(panel.locator(".files li")).toHaveText(["id0 Fix it", "id1 An <i>earlier</i> one"]);
  await expect(panel).toContainText("https://example.invalid/app.git");
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-push-${test.info().project.name}.png` });
  await panel.getByRole("button", { name: "Push 2 commits to origin/main" }).click();
  await expect(panel).toBeHidden();
  expect(calls.filter(call => call.startsWith("push "))).toEqual(["push p1"]);
  await expect(link).toHaveAttribute("aria-label", "Pushed");
  await expect(link).toHaveAttribute("aria-label", "Nothing new", { timeout: 15_000 });
});

test("new changes come before the commit, and what cannot be committed here says why", async ({ page }) => {
  const { state, calls, link, panel } = await openCopyTerminal(page, { files: 1, applied: true, uncommitted: 2, problem: "The project is in the middle of a merge. Finish it first." });
  await expect(link).toHaveAttribute("aria-label", "Review 1 file", { timeout: 12_000 });
  await link.click();
  await expect(panel.getByRole("button", { name: "Apply 1 file to app" })).toBeVisible();
  await expect(panel.getByRole("heading", { name: /^Commit/ })).toHaveCount(0);
  await panel.getByRole("button", { name: "Close" }).click();
  state.files = 0;
  state.working = true;
  await expect(link).toHaveAttribute("aria-label", /^(Pi is working|Review changes)$/, { timeout: 8000 });
  state.working = false;
  await expect(link).toHaveAttribute("aria-label", "Commit 2 files", { timeout: 12_000 });
  await link.click();
  await expect(panel).toContainText("in the middle of a merge. Finish it first.");
  await expect(panel.getByRole("button", { name: /^(Commit|Push)/ })).toHaveCount(0);
  expect(calls.some(call => /^(message|push) /.test(call))).toBe(false);
});

test("the review panel closes without a decision, and never applies what it did not show", async ({ page }) => {
  const { state, calls, link, panel } = await openCopyTerminal(page);
  await expect(link).toHaveAttribute("aria-label", "Review 2 files", { timeout: 8000 });
  await link.click();
  await expect(panel.getByRole("button", { name: "Apply 2 files to app" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await link.click();
  await expect(panel.getByRole("button", { name: "Apply 2 files to app" })).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toBeHidden();
  expect(calls.some(call => call.startsWith("/apply"))).toBe(false);
  // A closed panel asks nothing more.
  const asked = () => calls.filter(call => call === "/review").length;
  const settled = asked();
  // Pi goes on: the number follows only when it is done.
  state.working = true;
  await expect(link).toHaveAttribute("aria-label", /^(Pi is working|Review changes)$/, { timeout: 8000 });
  state.files = 3;
  state.working = false;
  await expect(link).toHaveAttribute("aria-label", "Review 3 files", { timeout: 8000 });
  expect(asked()).toBe(settled);
  await link.click();
  await expect(panel.getByRole("button", { name: "Apply 3 files to app" })).toBeVisible();
});

test("without its panel the review still opens as a page", async ({ page }) => {
  await page.route("**/copy-panel.bundle.js*", route => route.abort());
  const { link } = await openCopyTerminal(page);
  await expect(link).toHaveAttribute("aria-label", "Review 2 files", { timeout: 8000 });
  await link.click();
  await expect(page).toHaveURL(new RegExp(`copies\\.html\\?review=${id}`));
  await expect(page.getByRole("button", { name: "Apply 2 files to app" })).toBeVisible();
});

test("late answers cannot change the choice on screen, and a launch uses what was chosen at Start", async ({ page }) => {
  const calls: any[] = [];
  const held: Record<string, () => void> = {};
  let slowLaunch = false;
  const hold = (name: string) => new Promise<void>(done => { held[name] = done; });
  await page.route(/\/api\//, async route => {
    const request = route.request();
    const { hostname, pathname } = new URL(request.url());
    const body = request.method() === "POST" ? request.postDataJSON() : undefined;
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" } });
    if (request.method() === "OPTIONS") return reply({});
    if (body) calls.push(body);
    switch (pathname.slice("/api/".length)) {
      case "machine": return reply({ machine: { origin: "https://optimusprime.example.ts.net" } });
      case "discover": return reply({ peers: ["slow", "empty"].map(name => ({ hostname: name, url: `https://${name}.example.ts.net` })) });
      case "projects":
        if (hostname.startsWith("slow")) await hold("projects");
        return reply({ projects: hostname.startsWith("slow") ? ["late"] : hostname.startsWith("empty") ? [] : ["app", "other"] });
      case "copies/preview": return reply({ commit: "c", fingerprint: body.project, included: ["x\u202Etxt.exe"], leftOut: [] });
      case "copies/create": await hold("create"); return reply({ id, commit: "c", dependencies: "installed" });
      case "copies": return reply({ supported: true, enabled: true, copies: [{ id, project: "app", createdAt: 1 }] });
      case "copies/folder": return reply({ projectDir: "/x/work" });
      case "create": return reply({ error: "stop here" }, 503);
      case "chatgpt": if (body.action === "models") { await hold("models"); return reply({ profile: "personal", models: ["first", "second"] }); } if (slowLaunch) await hold("launch"); return reply({ id: "approval" });
      default: return reply({ ok: true });
    }
  });
  await page.goto(`${server.baseUrl}/copies.html?new`);
  const start = page.getByRole("button", { name: "Start Pi" });
  await expect(page.locator("#sent")).toContainText("x<U+202E>txt.exe");
  await expect(start).toBeDisabled();
  held.models!();
  await expect(start).toBeEnabled();
  await page.getByLabel("Machine").selectOption("slow");
  await expect.poll(() => Boolean(held.projects)).toBe(true);
  await expect(start).toBeDisabled();
  await page.getByLabel("Machine").selectOption("empty");
  await expect(page.locator("#sent")).toHaveText("No projects on this machine.");
  held.projects!();
  await page.waitForTimeout(150);
  await expect(page.locator("#project option")).toHaveCount(0);
  await expect(start).toBeDisabled();
  await page.getByLabel("Machine").selectOption("");
  await start.click();
  await expect.poll(() => Boolean(held.create)).toBe(true);
  await page.getByLabel("Start with").selectOption("chatgpt/second");
  await page.getByLabel("Project").selectOption("other");
  await expect.poll(() => calls.at(-1)).toEqual({ project: "other" });
  await expect(start).toBeDisabled();
  held.create!();
  await expect(page.locator("#new-status")).toContainText("stop here");
  expect(calls.find(call => call.action === "launch")).toEqual({ action: "launch", copy: id, model: "first", confirm: true, profile: "personal" });
  expect(calls.find(call => call.cmd === "pi").sessionName).toBe("app-copy-1111");
  await expect(start).toBeEnabled();

  // A failed launch while another machine's list is loading does not lose that list.
  delete held.create; delete held.projects;
  await start.click();
  await expect.poll(() => Boolean(held.create)).toBe(true);
  await page.getByLabel("Machine").selectOption("slow");
  await expect.poll(() => Boolean(held.projects)).toBe(true);
  held.create!();
  await expect(page.locator("#new-status")).toContainText("stop here");
  held.projects!();
  await expect(page.getByLabel("Project")).toHaveValue("late");
  await expect(start).toBeEnabled();

  // An existing copy: only what is still open, and one launch at a time.
  delete held.launch; delete held.models;
  slowLaunch = true;
  await page.goto(`${server.baseUrl}/copies.html`);
  await page.getByRole("link", { name: "Start Pi" }).click();
  await expect(page.getByRole("heading", { name: "Continue in the copy of app" })).toBeVisible();
  for (const label of ["Machine", "Project"]) await expect(page.getByLabel(label)).toBeHidden();
  await expect(start).toBeDisabled();
  await expect.poll(() => Boolean(held.models)).toBe(true);
  held.models!();
  const launches = () => calls.filter(call => call.action === "launch").length;
  const before = launches(), copiesMade = calls.filter(call => "fingerprint" in call).length;
  await start.click();
  await expect.poll(() => Boolean(held.launch)).toBe(true);
  await expect(start).toBeDisabled();
  held.launch!();
  await expect(page.locator("#new-status")).toHaveText("stop here");
  await expect(start).toBeEnabled();
  expect([launches(), calls.filter(call => "fingerprint" in call).length]).toEqual([before + 1, copiesMade]);
  await page.goto(`${server.baseUrl}/copies.html?start=${crypto.randomUUID()}`);
  await expect(page.locator("#copies")).toContainText("This copy no longer exists.");
  await expect(page.locator("#new")).toBeHidden();
});

/** The terminal app and the copies page on one server, with this project picked in the picker. */
async function pickerRoutes(page: Page, { copies = true, name = "app-2", leftOut = [] as object[] } = {}): Promise<Record<string, unknown>[]> {
  const calls: Record<string, unknown>[] = [];
  await page.route(/\/api\/(next-session-name|projects|directories|copies|chatgpt|create|machine|discover)/, async route => {
    const request = route.request();
    const { hostname, pathname } = new URL(request.url());
    const remote = hostname.startsWith("sgt");
    const body = request.method() === "POST" ? request.postDataJSON() : undefined;
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" } });
    if (request.method() === "OPTIONS") return reply({});
    const action = pathname.slice("/api/".length);
    if (body) calls.push({ action, remote, ...body });
    switch (action) {
      case "next-session-name": return reply({ name });
      case "projects": return reply({ projects: remote ? ["other", "far"] : ["first", "app"] });
      case "directories": return reply({ current: "/srv/work/my app", home: "/srv", parent: "/srv/work", directories: [], truncated: false });
      case "machine": return reply({ machine: { origin: "https://optimusprime.example.ts.net" } });
      case "discover": return reply({ peers: [{ hostname: "sgt", url: "https://sgt.example.ts.net" }] });
      case "copies/preview": return reply({ commit: "c", fingerprint: "f", included: [], leftOut });
      case "copies/create": return reply({ id, commit: "c", dependencies: "installed" });
      case "copies/shell": return reply({ error: "no shell" }, 409);
      case "copies/folder": return reply({ projectDir: "/x/work" });
      case "copies/skills": return reply({ skills: [] });
      case "copies": return reply({ copies: [{ id: "22222222-2222-4333-8444-555555555555", project: "someone-else", createdAt: 1 }], supported: true, enabled: copies });
      case "create": return reply({ error: "stop here" }, 503);
      case "chatgpt": return reply(body?.action === "models" ? { profile: "personal", models: ["gpt-test"] } : { id: "approval" });
      default: return reply({ ok: true });
    }
  });
  return calls;
}
const openPicker = async (page: Page) => {
  await page.goto(server.baseUrl);
  await page.locator('.machine-add-btn[data-machine=""]:visible').first().click();
};

const isolated = (page: Page) => page.getByRole("checkbox", { name: "Isolated" });
const started = (calls: Record<string, unknown>[]) => calls.filter(({ action, remote: _remote, ...body }) => /copies\/(create|shell|pi)$|^create$/.test(String(action)) || "confirm" in body).map(({ action }) => action);

test("once turned on, Pi and a shell start isolated with one tap, like any other session", async ({ page }) => {
  const calls = await pickerRoutes(page, { name: "app-2" });
  await openPicker(page);
  await page.locator('#project-list [data-project="app"]').click();
  await expect(isolated(page)).toBeChecked();
  await expect(page.locator("#isolated-option")).toContainText("Your project changes only when you apply.");
  expect(await page.locator("#isolated-option label").evaluate(node => node.getBoundingClientRect().height >= 44)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.WOLFPACK_COPIES_SHOT) await page.screenshot({ path: `${process.env.WOLFPACK_COPIES_SHOT}-picker-${test.info().project.name}.png` });

  // The first Pi needs a model, so this once there is a page. The project is its title; other copies are not in the way.
  await page.locator("#session-name-input").fill("fix-login");
  await page.getByRole("button", { name: "Start pi" }).click();
  await expect(page).toHaveURL(/copies\.html/);
  await expect(page.getByRole("heading", { name: "Isolated copy of app" })).toBeVisible();
  for (const label of ["Machine", "Project"]) await expect(page.getByLabel(label)).toBeHidden();
  await expect(page.locator("#copies")).toBeHidden();
  await expect(page.getByLabel("Session name")).toHaveValue("fix-login");
  await page.getByRole("button", { name: "Start Pi" }).click();
  await expect(page.locator("#new-status")).toContainText("stop here");
  expect(calls.find(call => call.action === "create")).toMatchObject({ sessionName: "fix-login" });
  await page.getByRole("link", { name: "← New session" }).click();
  await expect(page.locator("#session-name-input")).toHaveValue("fix-login");
  expect(new URL(page.url()).hash).toBe("");

  // From now on: one tap, no page in between, the same model.
  calls.length = 0;
  await page.getByRole("button", { name: "Start pi" }).click();
  await expect(page.locator("#isolated-status")).toContainText("stop here");
  await expect(page).not.toHaveURL(/copies\.html/);
  expect(started(calls)).toEqual(["copies/create", "launch", "create"]);
  expect(calls.find(call => call.action === "launch")).toMatchObject({ model: "gpt-test", profile: "personal", copy: id });
  expect(calls.find(call => call.action === "create")).toMatchObject({ sessionName: "fix-login", restricted: true, chatgptApproval: "approval" });
  // Trying again does not make a second copy.
  calls.length = 0;
  await page.unroute("**/api/create");
  await page.route("**/api/create", route => route.fulfill({ json: { ok: true, session: "fix-login", sessionId: "exact" } }));
  const opened = page.waitForRequest(request => request.isNavigationRequest() && /sessionId=exact/.test(request.url()));
  await page.getByRole("button", { name: "Start pi" }).click();
  await opened;
  expect(started(calls)).not.toContain("copies/create");
});

test("Isolated can be turned off for one session, and never runs unisolated by surprise", async ({ page }) => {
  const calls = await pickerRoutes(page);
  await page.route("**/api/settings", route => route.fulfill({ json: { settings: { autonomousDefault: true }, effective: { cmds: ["shell", "pi", "codex"], agentCmd: "pi" } } }));
  await openPicker(page);
  await page.locator('#project-list [data-project="app"]').click();
  await expect(isolated(page)).toBeChecked();
  // Sandboxed sessions take no part in Plans, so that choice is not shown; it does not block the shell either.
  await expect(page.locator("#autonomous-option")).toBeHidden();
  const codex = page.getByRole("button", { name: "Start codex" });
  await expect(codex).toHaveAttribute("aria-disabled", "true");
  await codex.click({ force: true });
  await expect(page.locator("#isolated-status")).toContainText("codex cannot run isolated yet. Turn off Isolated to start it with access to this machine.");
  expect(started(calls)).toEqual([]);
  await page.getByRole("button", { name: "Start shell" }).click();
  await expect(page.locator("#isolated-status")).toContainText("no shell");
  expect(started(calls)).toEqual(["copies/create", "copies/shell"]);

  calls.length = 0;
  await isolated(page).uncheck();
  await expect(page.locator("#autonomous-option")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start shell" })).toBeDisabled();
  await expect(codex).not.toHaveAttribute("aria-disabled", "true");
  await codex.click();
  await expect(page.locator("#agent-create-error")).toContainText("stop here");
  expect(started(calls)).toEqual(["create"]);
  expect(calls.find(call => call.action === "create")).not.toHaveProperty("restricted");
  // Only for that one: the next new session is isolated again.
  await page.getByRole("button", { name: "← Back" }).filter({ visible: true }).click();
  await page.locator('#project-list [data-project="first"]').click();
  await expect(isolated(page)).toBeChecked();
});

test("a file that is left out is shown before the first start, not every time", async ({ page }) => {
  const leftOut = [{ path: ".env.local", reason: "secret" }];
  const calls = await pickerRoutes(page, { leftOut });
  const tapShell = async () => {
    await openPicker(page);
    await page.locator('#project-list [data-project="app"]').click();
    await expect(isolated(page)).toBeChecked();
    await page.getByRole("button", { name: "Start shell" }).click();
  };
  await tapShell();
  await expect(page).toHaveURL(/copies\.html/);
  expect(started(calls)).toEqual([]);
  await expect(page.locator("#sent")).toContainText(".env.local (looks like a secret)");
  // What was tapped is still chosen.
  await page.getByRole("button", { name: "Open a shell" }).click();
  await expect(page.locator("#new-status")).toContainText("no shell");
  await tapShell();
  await expect(page.locator("#isolated-status")).toContainText("no shell");
  leftOut.push({ path: "big.bin", reason: "large" });
  await tapShell();
  await expect(page).toHaveURL(/copies\.html/);
  await expect(page.locator("#sent")).toContainText("big.bin");
});

test("an isolated copy can be made of a browsed folder and of another machine's project", async ({ page }) => {
  const calls = await pickerRoutes(page);
  await page.goto(`${server.baseUrl}/copies.html?${new URLSearchParams({ project: "my app", projectDir: "/srv/work/my app", name: "my-app" })}`);
  await expect(page.getByLabel("Project")).toHaveValue("/srv/work/my app");
  await page.getByRole("button", { name: "Start Pi" }).click();
  await expect(page.locator("#new-status")).toContainText("stop here");
  for (const action of ["copies/preview", "copies/create"]) {
    const call = calls.find(candidate => candidate.action === action)!;
    expect([call.projectDir, "project" in call]).toEqual(["/srv/work/my app", false]);
  }
  await page.getByRole("link", { name: "← New session" }).click();
  await expect(page.getByRole("link", { name: "Model and skills" })).toHaveAttribute("href", /projectDir=%2Fsrv%2Fwork%2Fmy\+app/);

  await page.goto(`${server.baseUrl}/copies.html?${new URLSearchParams({ machine: "https://sgt.example.ts.net", project: "far" })}`);
  await expect(page.getByRole("heading", { name: "Isolated copy of far from sgt" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start Pi" })).toBeEnabled();
  expect(calls.at(-1)).toMatchObject({ remote: true, project: "far" });
  // A machine or project that is gone is said, never replaced by another one.
  await page.goto(`${server.baseUrl}/copies.html?${new URLSearchParams({ project: "gone" })}`);
  await expect(page.locator("#sent")).toContainText("gone is not in the list. Choose a project.");
  await expect(page.getByLabel("Project")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start Pi" })).toBeDisabled();
  await page.goto(`${server.baseUrl}/copies.html?${new URLSearchParams({ machine: "https://away.example.ts.net", project: "app" })}`);
  await expect(page.locator("#sent")).toContainText("away is not reachable");
  await expect(page.getByLabel("Machine")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start Pi" })).toBeDisabled();
});

test("without isolated copies nothing changes, and a project that does not exist yet says it is not isolated", async ({ page }) => {
  await pickerRoutes(page, { copies: false });
  await openPicker(page);
  await page.locator('#project-list [data-project="app"]').click();
  await expect(page.locator('#agent-list [data-command="pi"]')).toBeVisible();
  await expect(page.locator("#isolated-option")).toBeHidden();

  await pickerRoutes(page);
  const copies = page.waitForResponse("**/api/copies");
  await openPicker(page);
  await copies;
  await page.getByRole("button", { name: /Create project/ }).filter({ visible: true }).first().click();
  await page.locator("#new-project-create-name").fill("brand-new");
  await page.locator("#new-project-create").click();
  await expect(page.locator('#agent-list [data-command="pi"]')).toBeVisible();
  await expect(isolated(page)).toBeDisabled();
  await expect(isolated(page)).not.toBeChecked();
  await expect(page.locator("#isolated-option")).toContainText("A new project has nothing to copy yet, so this session is not isolated.");
});

test("a tap before the host has answered still starts isolated", async ({ page }) => {
  const calls = await pickerRoutes(page);
  await openPicker(page);
  await page.locator('#project-list [data-project="app"]').click();
  await expect(isolated(page)).toBeChecked();
  // The next visit: the host is slow to say that copies are on.
  await page.route("**/api/copies", () => { /* no answer */ });
  await openPicker(page);
  await page.locator('#project-list [data-project="app"]').click();
  await page.getByRole("button", { name: "Start shell" }).click();
  await expect(page.locator("#isolated-status")).toContainText("no shell");
  expect(started(calls)).toEqual(["copies/create", "copies/shell"]);
});

test("Settings turns isolated copies on and off for this machine", async ({ page }) => {
  let enabled = false, supported = true, refuse = false;
  const saves: unknown[] = [];
  await pickerRoutes(page);
  await page.route("**/api/copies", route => route.fulfill({ json: { supported, enabled, copies: [] } }));
  await page.route("**/api/settings", route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { settings: { agentCmd: "pi", cmds: [], quietAlerts: { mode: "disabled", quietAfterSeconds: 30 } }, effective: { cmds: ["pi"], agentCmd: "pi" } } });
    if (refuse) return route.fulfill({ status: 500, json: { error: "no" } });
    saves.push(route.request().postDataJSON());
    enabled = route.request().postDataJSON().isolatedCopies;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`${server.baseUrl}/#settings-copies`);
  const toggle = page.getByRole("checkbox", { name: "Start new Pi and shell sessions isolated" });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect.poll(() => saves).toEqual([{ isolatedCopies: true }]);
  // The next answers of the server agree, and it survives them.
  await page.waitForResponse("**/api/copies");
  await expect(toggle).toBeChecked();
  refuse = true;
  await toggle.click();
  await expect(page.locator("#isolated-copies-status")).toHaveText("Could not save. Try again.");
  await expect(toggle).toBeChecked();
  refuse = false;
  await toggle.uncheck();
  await expect.poll(() => saves.length).toBe(2);
  // Off: the copies page keeps its list but offers nothing new.
  await page.goto(`${server.baseUrl}/copies.html`);
  await expect(page.getByText("Isolated copies are turned off on this machine.")).toBeVisible();
  await expect(page.getByRole("link", { name: "New copy" })).toHaveCount(0);
  await page.goto(`${server.baseUrl}/copies.html?project=app`);
  await expect(page.locator("#new")).toBeHidden();
  await expect(page.getByRole("link", { name: "Turn them on in Settings" })).toHaveAttribute("href", "/#settings-copies");
  supported = false;
  await page.goto(`${server.baseUrl}/#settings-copies`);
  await expect(page.locator("#isolated-copies-status")).toHaveText("Needs Linux or macOS.");
  // The guide and its section exist in this repository.
  const [file, section] = (await page.getByRole("link", { name: "When to use one" }).getAttribute("href"))!.split("/blob/main/")[1]!.split("#");
  expect(readFileSync(file!, "utf8")).toContain(`## ${section!.replaceAll("-", " ")}\n`);
  await expect(toggle).toBeDisabled();
});

test("a copy can hold a shell instead of Pi, or beside it", async ({ page }) => {
  const calls: [string, unknown][] = [];
  let copies: object[] = [];
  await page.route(/\/api\//, route => {
    const action = new URL(route.request().url()).pathname.slice("/api/".length);
    const body = route.request().method() === "POST" ? route.request().postDataJSON() : undefined;
    if (body && action !== "copies/preview") calls.push([action, body]);
    switch (action) {
      case "machine": case "discover": return route.fulfill({ status: 404, json: {} });
      case "projects": return route.fulfill({ json: { projects: ["app"] } });
      case "copies/preview": return route.fulfill({ json: { commit: "c", fingerprint: "f", included: [], leftOut: [] } });
      case "copies/create": return route.fulfill({ json: { id, commit: "c", dependencies: "installed" } });
      case "copies/shell": return route.fulfill({ status: 409, json: { error: "stop here" } });
      case "copies": return route.fulfill({ json: { supported: true, enabled: true, copies } });
      // Not signed in to ChatGPT: a shell needs no account.
      case "chatgpt": return route.fulfill({ status: 409, json: { error: "Sign in first." } });
      default: return route.fulfill({ json: { ok: true, skills: [] } });
    }
  });
  await page.goto(`${server.baseUrl}/copies.html?${new URLSearchParams({ project: "app", name: "look" })}`);
  await expect(page.getByLabel("Start with")).toHaveValue("shell");
  await expect(page.locator("#cost")).toHaveText("The shell has no network and cannot see your home folder.");
  await page.getByRole("button", { name: "Open a shell" }).click();
  await expect(page.locator("#new-status")).toContainText("stop here");
  expect(calls.filter(([action]) => /create|shell|skills/.test(action))).toEqual([["copies/create", { project: "app", fingerprint: "f" }], ["copies/shell", { id, name: "look" }]]);

  copies = [{ id, project: "app", createdAt: 1, session: { name: "app-copy", id: "p1", working: true } }];
  await page.getByRole("link", { name: "All copies" }).click();
  await page.getByRole("button", { name: "New shell" }).click();
  await expect.poll(() => calls.at(-1)).toEqual(["copies/shell", { id }]);
  copies = [{ id, project: "app", createdAt: 1, session: { name: "app-copy", id: "p1", working: true }, shells: [{ name: "app-shell", id: "s1" }] }];
  await page.reload();
  const card = page.locator("#copies section");
  await expect(card.getByRole("link", { name: "Open Pi" })).toHaveAttribute("href", /sessionId=p1/);
  await expect(card.getByRole("link", { name: "Open shell" })).toHaveAttribute("href", /sessionId=s1/);
  // Discard says what it stops, and does that first.
  calls.length = 0;
  const asked = new Promise<string>(done => page.once("dialog", dialog => { done(dialog.message()); void dialog.accept(); }));
  await card.getByRole("button", { name: "Discard" }).click();
  expect(await asked).toContain("Delete this copy of app? This stops Pi and the shell.");
  await expect.poll(() => calls).toEqual([["copies/discard", { id, only: "stop" }], ["copies/forget", { id }], ["copies/discard", { id }]]);

  // Its terminal has the way to the review, but none of Pi's requests.
  copies = [{ id, project: "app", createdAt: 1, shells: [{ name: "test-project", id: "s" }] }];
  await page.unroute(/\/api\//);
  await page.route("**/api/copies", route => route.fulfill({ json: { supported: true, enabled: true, copies } }));
  await page.goto(server.baseUrl);
  await page.locator('#session-list [data-action="open-session"][data-session="test-project"]').first().click();
  if (test.info().project.name === "desktop") await expect(page.locator("#copy-bar")).toContainText("Isolated copy of app", { timeout: 8000 });
  await expect(page.locator("[data-copy-review]:visible, #copy-bar a:visible").first()).toHaveAttribute("href", `/copies.html?review=${id}`, { timeout: 8000 });
  await expect(page.locator("#copy-ask")).toBeHidden();
});

test("Pi can use a model of the owner's own Pi, after saying what it costs", async ({ page }) => {
  const calls = await pickerRoutes(page);
  const words = "What Pi reads is sent to Anthropic. With your Claude sign-in this is billed per token as extra usage, not covered by your plan.";
  await page.route("**/api/copies/models", route => route.fulfill({ json: { providers: [{ provider: "anthropic", name: "Anthropic", cost: words, models: [{ id: "claude/opus", name: "Claude <b>Opus</b>" }] }] } }));
  await page.route("**/api/copies/pi", route => { calls.push({ action: "copies/pi", ...route.request().postDataJSON() }); return route.fulfill({ status: 409, json: { error: "stop here" } }); });
  await page.goto(`${server.baseUrl}/copies.html?${new URLSearchParams({ project: "app", name: "try-claude" })}`);
  const choice = page.getByLabel("Start with");
  await expect(choice.locator("optgroup")).toHaveCount(2);
  await expect(page.locator("#cost")).toHaveText("What Pi reads is sent to ChatGPT and counts toward your plan.");
  await choice.selectOption({ label: "Pi · Claude <b>Opus</b>" });
  await expect(page.locator("#cost")).toHaveText(words);
  await page.getByRole("button", { name: "Start Pi" }).click();
  await expect(page.locator("#new-status")).toContainText("stop here");
  expect(calls.find(call => call.action === "copies/pi")).toEqual({ action: "copies/pi", id, provider: "anthropic", model: "claude/opus", name: "try-claude" });
  // The model that Pi itself starts with is chosen for the first start here, in a browser that remembers none.
  await page.evaluate(() => localStorage.clear());
  await page.route("**/api/copies/models", route => route.fulfill({ json: { providers: [{ provider: "openai", name: "OpenAI", cost: "costs plan", usual: "gpt-b", models: ["gpt-a", "gpt-b"].map(name => ({ id: name, name })) }] } }));
  await page.reload();
  await expect(choice).toHaveValue("openai/gpt-b");
  await expect(page.locator("#cost")).toHaveText("costs plan");
  // No ChatGPT approval is made for it.
  expect(calls.some(call => call.action === "chatgpt" && "confirm" in call)).toBe(false);
});

test("coming back to another machine's project waits until that machine is found", async ({ page }) => {
  await pickerRoutes(page);
  const machine = "https://sgt.example.ts.net";
  await page.goto(`${server.baseUrl}/#new-session?${new URLSearchParams({ machine, project: "far", name: "kept" })}`);
  await page.waitForTimeout(500);
  await expect(page.locator("#agent-view")).toHaveJSProperty("inert", true);
  // As the app draws it once discovery has verified the machine.
  await page.evaluate(address => {
    const seen: unknown[] = (window as any).restored = [];
    document.addEventListener("restore-picker", event => { seen.push((event as CustomEvent).detail); });
    const button = document.createElement("button");
    button.className = "machine-add-btn";
    button.dataset.machine = address;
    document.body.append(button);
  }, machine);
  await expect.poll(() => page.evaluate(() => (window as any).restored)).toEqual([
    { projectMachine: machine, selectedProject: "far", selectedProjectDir: "", isNewProject: false, newProjectParent: "" },
  ]);
  await expect(page.locator("#session-name-input")).toHaveValue("kept");
});
