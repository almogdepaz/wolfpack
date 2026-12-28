import { expect, type Page } from "@playwright/test";
import { test } from "./all-sessions";
import AxeBuilder from "@axe-core/playwright";
import { startTestServer, type TestServer } from "./helpers";
let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

test("open decisions count once per session and include an otherwise idle session in Needs you", async ({ page }) => {
  const continuation = { state: "needs_decision", active: 1, paused: 0, openDecisions: 2, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 2 }] };
  const runtimeState = { state: "needs-input", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false };
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [
    { name: "decision-only", continuation }, { name: "both", runtimeState, continuation }, { name: "quiet" },
  ] } }));
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-summary strong")).toHaveText("2 need you");
  const filter = page.locator('#dashboard-session-filter [data-session-card-view="need"]');
  await expect(filter.locator(".n")).toHaveAttribute("data-count", "2");
  await filter.click();
  const cards = page.locator("#session-list .needs-you .card-name-text:visible");
  await expect(cards).toHaveCount(2);
  expect((await cards.allTextContents()).sort()).toEqual(["both", "decision-only"]);
  await expect(page.locator("#session-list .machine-group:not(.needs-you) .card, #session-list .idle-session-empty")).toHaveCount(0);
});

test("terminal continuation retires the reminder in Needs you and an already open Plan", async ({ page }, info) => {
  let resumed = false;
  let decisionsPosted = 0;
  const id = "build-plan";
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{
    name: "builder", identity: { wolfpackSessionId: "builder-id" },
    continuation: { state: resumed ? "active" : "needs_decision", openDecisions: resumed ? 0 : 1, records: [{ id }] },
  }] } }));
  await page.route("**/api/continuations/v1/get?*", route => route.fulfill({ json: { record: {
    id, revision: resumed ? 8 : 7, state: "active", goal: "Fix the picker",
    steps: [{ id: "build", title: "Build", status: "started" }],
    decisions: [{ id: "stalled", reason: "no_progress_after_wake", scope: { kind: "step", id: "build" },
      ...(resumed && { resolution: { action: "superseded_by_progress", by: "server", source: "viewer_submission" } }) }],
  } } }));
  await page.route("**/api/continuations/v1/decide", route => { decisionsPosted++; return route.abort(); });
  await page.goto(server.baseUrl);
  await page.locator("#session-list .needs-you .continuation-badge").click();
  const dialog = page.locator(".continuation-dialog");
  await expect(dialog.getByRole("button", { name: "Continue in terminal" })).toBeVisible();
  const racingConfirmation = info.project.name === "desktop";
  if (racingConfirmation) {
    await dialog.getByText("More actions", { exact: true }).click();
    await dialog.getByRole("button", { name: "Skip step" }).click();
    await expect(page.getByRole("dialog", { name: "Skip step?" })).toBeVisible();
  }
  resumed = true;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator("#session-summary strong")).toHaveText("0 need you", { timeout: 12_000 });
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
  await expect(dialog.getByRole("article")).toHaveCount(0);
  if (racingConfirmation) {
    const confirmation = page.getByRole("dialog", { name: "Skip step?" });
    await confirmation.getByRole("button", { name: "Skip step" }).click();
    await expect(confirmation).toBeHidden();
    await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
  }
  expect(decisionsPosted).toBe(0);
});

test("sidebar gives session names and continuation controls separate space", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop sidebar");
  const states = ["needs_decision", "unavailable", "paused", "active", "none"];
  const sessions = states.map((state, i) => ({
    name: `assignment-continuation-${state}`, lastLine: "Checking the latest changes",
    // Failed child sessions have the least space: indented, with a text Close button.
    runtimeState: { state: i === 1 ? "failed" : "working", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false },
    identity: { wolfpackSessionId: state, agentKind: "pi", ...(i === 1 && {
      parentSession: { wolfpackSessionId: states[0], wolfpackSessionName: "assignment-continuation-needs_decision" },
    }) },
    continuation: { state, openDecisions: i === 0 ? 2 : 0, records: [{ id: state }] },
  }));
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions } }));
  await page.route("**/api/continuations/v1/get?*", route => route.fulfill({ json: {
    record: { id: "paused", state: "paused", goal: "Review the release", decisions: [], steps: [] },
  } }));
  await page.goto(server.baseUrl);
  await page.getByRole("button", { name: "Collapse sessions", exact: true }).click();
  const sidebar = page.locator("#sidebar-session-list");
  await sidebar.locator(".delegation-sidebar-toggle").click();
  await expect(sidebar.locator(".sub-session-card")).toBeVisible();
  for (const state of states) {
    const card = sidebar.locator(`[data-session-order-id="${state}"]`);
    await card.hover();
    const name = await card.locator(".card-name-text").boundingBox();
    expect.soft(name!.width, state).toBeGreaterThan(100);
    if (state === "none") continue;
    const badge = card.locator(".continuation-badge");
    const box = await badge.boundingBox();
    const actions = await card.locator(".session-card-actions").boundingBox();
    const preview = await card.locator(".card-preview").boundingBox();
    const runtime = await card.locator(".triage-badge").boundingBox();
    // A single footer keeps the plan visible even when all actions appear on hover.
    if (state === "active") expect.soft(box!.height, state).toBe(28);
    else expect.soft(box!.height, state).toBeGreaterThanOrEqual(32);
    expect.soft(box!.x + box!.width, state).toBeLessThan(actions!.x);
    expect.soft(box!.y + box!.height / 2, state).toBeCloseTo(actions!.y + actions!.height / 2, 0);
    expect.soft(runtime!.x + runtime!.width, state).toBeLessThan(preview!.x);
    expect.soft(preview!.y + preview!.height, state).toBeLessThan(box!.y);
    expect.soft(await badge.evaluate(el => el.scrollWidth <= el.clientWidth), state).toBe(true);
    await badge.click({ trial: true });
  }
  const paused = sidebar.getByRole("button", { name: "Plan paused. View details" });
  await paused.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toContainText("Review the release");
  await page.keyboard.press("Escape");
  await expect(paused).toBeFocused();

  await page.addStyleTag({ content: "#desktop-sidebar { width: 220px !important; }" });
  const search = page.locator(".sidebar-search");
  const filter = page.locator("#sidebar-session-filter .seg");
  expect((await filter.boundingBox())!.width).toBeCloseTo((await search.boundingBox())!.width, 0);
  for (const badge of await sidebar.locator(".continuation-badge").all()) {
    await badge.click({ trial: true });
    expect(await badge.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect((await badge.boundingBox())!.height).toBeLessThanOrEqual(44);
  }
  expect(await sidebar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.locator("#sidebar-search").fill("assignment-continuation-paused");
  await expect(sidebar.locator(".card:visible")).toHaveCount(1);
  await expect(paused).toBeVisible();
});

test("the goal appears once in the dialog title, not on either session pill", async ({ page }, info) => {
  const goal = "Improve recall and accuracy";
  const continuation = { state: "active", headline: goal, openDecisions: 0, records: [{ id: "edc" }] };
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "edc", continuation }] } }));
  await page.route("**/api/continuations/v1/get?id=edc", route => route.fulfill({ json: {
    record: { id: "edc", state: "active", goal, decisions: [], steps: [] },
  } }));
  await page.goto(server.baseUrl);
  for (const list of ["#session-list", "#sidebar-session-list"]) {
    if (list === "#sidebar-session-list") {
      if (info.project.name !== "desktop") break;
      await page.getByRole("button", { name: "Collapse sessions", exact: true }).click();
      await page.addStyleTag({ content: "#desktop-sidebar { width: 220px !important; }" });
    }
    const pill = page.locator(list).locator(".continuation-badge");
    await expect(pill).toHaveText("View plan");
    await expect(pill).toHaveAccessibleName("View plan");
    await pill.click();
    const dialog = page.getByRole("dialog", { name: goal, exact: true });
    await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(goal);
    await expect(dialog.getByText(goal, { exact: true })).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(pill).toBeFocused();
  }
});

test("runtime-pinned continuation badges retain 4.5:1 painted contrast", async ({ page, isMobile }, info) => {
  if (isMobile) await page.setViewportSize({ width: 375, height: 844 });
  const states = ["active", "paused", "unavailable", "needs_decision"];
  const runtimeState = { state: "needs-input", authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false };
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: states.map(state => ({ name: state, runtimeState,
    continuation: { state, openDecisions: Number(state === "needs_decision"), records: [] },
  })) } }));
  await page.goto(server.baseUrl);
  for (const state of states) {
    const badge = page.locator(`#session-list .needs-you .continuation-badge[data-state="${state}"]`);
    await expect(badge).toBeEnabled();
    // Preserve layout and ancestors; sample solid ink rather than antialiased glyph edges.
    await badge.evaluate(el => {
      const label = document.createElement("span");
      label.textContent = el.textContent;
      label.style.visibility = "hidden";
      const ink = document.createElement("span");
      ink.style.cssText = "position:absolute;inset:25% 60% 25% 15%;background:currentColor";
      el.replaceChildren(label, ink);
    });
    const png = await badge.screenshot({ scale: "css", animations: "disabled" });
    const ratio = await page.evaluate(async data => {
      const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(bitmap, 0, 0);
      const luminance = (x: number) => Array.from(ctx.getImageData(canvas.width * x, canvas.height / 2, 1, 1).data).slice(0, 3)
        .map(channel => channel / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
        .reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i]!, 0);
      return (luminance(.25) + .05) / (luminance(.75) + .05);
    }, png.toString("base64"));
    info.annotations.push({ type: "painted contrast", description: `${state}: ${ratio.toFixed(2)}:1` });
    expect.soft(ratio, state).toBeGreaterThanOrEqual(4.5);
  }
});

/** Tab forward (bounded) until the target has focus: the progress list must stay keyboard reachable. */
async function tabTo(page: Page, target: ReturnType<Page["locator"]>, limit = 12) {
  for (let i = 0; i < limit && !(await target.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

async function openTwoDecisions(page: Page, { progressSteps = 0, holdReload = false } = {}) {
  const releaseA = Promise.withResolvers<void>();
  const releaseB = Promise.withResolvers<void>();
  const posts: { id: string; expectRevision: number }[] = [];
  const releaseRead = Promise.withResolvers<void>();
  let reloaded = false;
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", continuation: {
    state: "needs_decision", openDecisions: 2, records: [{ id: "a" }, { id: "b" }],
  } }] } }));
  await page.route("**/api/continuations/v1/get?*", async route => {
    const id = new URL(route.request().url()).searchParams.get("id");
    const revision = reloaded ? 2 : 1;
    if (reloaded && id === "b" && holdReload) await releaseRead.promise;
    const steps = id === "b" ? Array.from({ length: progressSteps }, (_, i) => ({ id: String(i), title: `Step ${i}`, status: "pending" })) : [];
    return route.fulfill({ json: { record: { id, state: "active", revision, goal: `${id} revision ${revision}`, steps,
      decisions: reloaded && id === "a" ? [] : [{ id: `d-${id}`, reason: "owner_request", scope: { kind: "record" } }],
    } } });
  });
  await page.route("**/api/continuations/v1/decide", async route => {
    const body = route.request().postDataJSON();
    posts.push({ id: body.id, expectRevision: body.expectRevision });
    if (body.id === "a") {
      await releaseA.promise;
      reloaded = true;
      await route.fulfill({ json: { ok: true } });
    } else {
      await releaseB.promise;
      await route.fulfill({ status: 409, json: { error: { message: "B refused: revision changed" } } });
    }
  });
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.locator(".continuation-dialog");
  const resume = (id: string) => dialog.locator("section").filter({ has: page.getByRole("heading", { name: new RegExp(`^${id} revision`) }) })
    .getByRole("button", { name: "Resume", exact: true });
  const confirm = page.locator("#app-dialog-confirm");
  return { dialog, confirm, resume, posts, releaseA, releaseB, releaseRead };
}

test("decision ownership: native close cannot queue a second confirmation", async ({ page }) => {
  // Keep B on screen under the pointer when Enter closes A's native modal.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 1400 });
  const { dialog, confirm, resume, posts, releaseA, releaseB } = await openTwoDecisions(page);
  await resume("a").click();
  await expect(confirm).toBeFocused();
  const box = await resume("b").boundingBox();
  if (!box) throw new Error("missing B action");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // No locator auto-wait between native close and the real pointer click.
  await page.keyboard.down("Enter");
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up("Enter");

  await expect.poll(() => posts.length).toBe(1);
  releaseA.resolve();
  await expect(dialog.getByRole("heading", { name: "b revision 2" })).toBeVisible();
  await expect(confirm).toBeHidden();
  expect(posts).toEqual([{ id: "a", expectRevision: 1 }]);

  await resume("b").click();
  await expect(page.locator("#app-dialog-message")).toContainText("b revision 2");
  await page.keyboard.press("Escape");
  await expect(resume("b")).toBeFocused();
  await resume("b").click();
  await confirm.click();
  releaseB.resolve();
  await expect(dialog.getByRole("status")).toHaveText("B refused: revision changed");
  expect(posts).toEqual([{ id: "a", expectRevision: 1 }, { id: "b", expectRevision: 2 }]);
});

test("decision ownership: reload retains keyboard focus after Tab into progress during a write", async ({ page }) => {
  const { dialog, confirm, resume, posts, releaseA, releaseRead } = await openTwoDecisions(page, { progressSteps: 28, holdReload: true });
  await resume("a").click();
  await confirm.click();
  await expect.poll(() => posts.length).toBe(1);
  const close = dialog.getByRole("button", { name: "Close plan details" });
  await expect(close).toBeFocused();
  const list = dialog.getByRole("list", { name: "Step progress" });
  await tabTo(page, list);
  await page.keyboard.press("End");
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);

  releaseA.resolve();
  await expect(dialog.getByRole("status")).toHaveText("Loading decisions…");
  await expect.soft(close).toBeFocused();
  releaseRead.resolve();
  await expect(dialog.getByRole("status")).toHaveText("1 open decision");
  await expect(close).toBeFocused();
});

for (const ordering of ["B refused after A reloads", "B confirmed after A reloads"] as const) {
  test(`decision ownership: ${ordering}`, async ({ page }) => {
    const { releaseA, releaseB, posts, dialog, resume, confirm } = await openTwoDecisions(page);
    await resume("a").click();
    await confirm.click();
    await expect.poll(() => posts.length).toBe(1);
    // Try to open B during A's write. A real pointer must not activate the disabled control.
    await resume("b").click({ force: true });
    const openedEarly = await confirm.isVisible();
    expect.soft(openedEarly, "another confirmation opened during A's write").toBe(false);
    await expect.soft(resume("b")).toBeDisabled();
    // Exercise both original loss orderings if a regression allows the early confirmation.
    if (openedEarly && ordering === "B refused after A reloads") {
      await confirm.click();
      await expect.poll(() => posts.length).toBe(2);
    }
    releaseA.resolve();
    await expect(dialog.getByRole("heading", { name: "b revision 2" })).toBeVisible();
    if (!openedEarly) await resume("b").click();
    if (!openedEarly || ordering === "B confirmed after A reloads") {
      await expect(page.locator("#app-dialog-message")).toContainText(`b revision ${openedEarly ? 1 : 2}`);
      await confirm.click();
    }
    releaseB.resolve();
    await expect.poll(() => posts.length).toBe(2);
    await expect(dialog.getByRole("status")).toHaveText("B refused: revision changed");
    expect(posts).toEqual([{ id: "a", expectRevision: 1 }, { id: "b", expectRevision: 2 }]);
    await expect(resume("b")).toBeEnabled();
  });
}

test("closing during a multi-record reload discards its partial snapshot", async ({ page }) => {
  const ids = ["a", "b"];
  const continuation = { state: "needs_decision", openDecisions: 2, records: ids.map(id => ({ id })) };
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", continuation }] } }));
  let resolvedA = false;
  let holdNextB = false;
  await page.route("**/api/continuations/v1/decide", route => {
    resolvedA = holdNextB = true;
    return route.fulfill({ json: { ok: true } });
  });
  const slowRead = Promise.withResolvers<void>();
  const startedSlowRead = Promise.withResolvers<void>();
  await page.route("**/api/continuations/v1/get?*", async route => {
    const id = new URL(route.request().url()).searchParams.get("id")!;
    const decisions = resolvedA && id === "a" ? [] : [{ id, reason: "human_gate", scope: { kind: "step", id: "gate" } }];
    if (id === "b" && holdNextB) { holdNextB = false; startedSlowRead.resolve(); await slowRead.promise; }
    await route.fulfill({ json: { record: { id, state: "active", revision: 1, goal: id, steps: [{ id: "gate", title: "Gate", gate: "human", status: "pending" }], decisions } } });
  });
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.locator(".continuation-dialog");
  await dialog.getByRole("button", { name: "Approve", exact: true }).first().click();
  await page.locator("#app-dialog-confirm").click();
  await startedSlowRead.promise;
  expect(await dialog.locator("section").count()).toBe(0); // A cannot appear before B is ready.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.locator("#session-list .continuation-badge").first().click();
  await expect(dialog.getByRole("status")).toHaveText("1 open decision");
  const late = page.waitForResponse(response => response.url().endsWith("get?id=b"));
  slowRead.resolve();
  await (await late).finished();
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  // Resolved A now follows B, which still needs a decision.
  await expect(dialog.locator("section h3")).toHaveText(["b", "a"]);
  await expect(dialog.getByRole("article")).toHaveCount(1);
  await expect(dialog.getByRole("status")).toHaveText("1 open decision");
});

test("destructive confirmation names the affected branch or whole continuation", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 844 });
  const goal = "x".repeat(190);
  const steps = [
    { id: "build", title: "Build", gate: "human", after: [] },
    { id: "stage", title: "Stage artifact", after: ["build"] },
    { id: "publish", title: "Publish", after: ["stage"] },
    ...Array.from({ length: 30 }, (_, i) => ({ id: `dep-${i}`, title: `Later step ${i}`, after: ["build"] })),
    { id: "independent", title: "Keep running", after: [] },
  ];
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", continuation: { state: "needs_decision", openDecisions: 2, records: [{ id: "r" }] } }] } }));
  await page.route("**/api/continuations/v1/get?id=r", route => route.fulfill({ json: { record: {
    id: "r", state: "active", goal, revision: 2, steps: steps.map(step => ({ ...step, status: "pending" })), decisions: ["human_gate", "no_progress_after_wake"].map(reason => ({ id: reason, reason, scope: { kind: "step", id: "build" } })),
  } } }));
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.locator(".continuation-dialog");
  const list = dialog.getByRole("list", { name: "Step progress" });
  await expect(list).toHaveAttribute("tabindex", "0");
  await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(goal);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByRole("button", { name: "Close plan details" }).focus();
  await tabTo(page, list);
  await page.keyboard.press("End");
  await expect.poll(() => list.evaluate(el => el.scrollTop + el.clientHeight >= el.scrollHeight - 1)).toBe(true);
  await dialog.getByText("More actions", { exact: true }).click();
  for (const action of ["Reject", "Skip step", "End this plan"]) {
    await dialog.getByRole("button", { name: action, exact: true }).click();
    const confirmation = page.locator("#app-dialog");
    if (action === "End this plan") {
      expect.soft(await confirmation.innerText()).toContain("ends the whole plan");
      expect.soft(await confirmation.innerText()).toContain(goal);
    } else {
      const message = await confirmation.innerText();
      expect.soft(message).toContain("Stage artifact");
      expect.soft(message).toContain("Publish");
      expect.soft(message).not.toContain("Keep running");
      expect.soft(message).toContain("28 more");
      expect.soft(message).not.toContain("Later step 29");
    }
    expect.soft(await confirmation.evaluate(el => {
      const heading = el.querySelector("h2")!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && el.scrollLeft === 0 && heading.left >= box.left && heading.right <= box.right;
    })).toBe(true);
    await confirmation.getByRole("button", { name: "Cancel" }).click();
  }
});

test("owner-request approval availability follows the scoped step gate and record input requirement", async ({ page }) => {
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", triage: "idle", identity: { wolfpackSessionId: "owner" }, continuation: { state: "needs_decision", active: 1, paused: 0, openDecisions: 4, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 4 }] } }] } }));
  await page.route("**/api/continuations/v1/get?id=record", route => route.fulfill({ json: { record: { id: "record", state: "active", revision: 3,
    steps: [{ id: "safe", title: "Safe step", gate: "approved" }, { id: "gated", title: "Human step", gate: "human" }],
    decisions: [
      { id: "safe-request", reason: "owner_request", question: "Use <b>staging</b>?", scope: { kind: "step", id: "safe" } },
      { id: "human-request", reason: "owner_request", scope: { kind: "step", id: "gated" } },
      { id: "item-request", reason: "owner_request", scope: { kind: "item", id: "result" } },
      { id: "record-request", reason: "owner_request", scope: { kind: "record" } },
    ],
  } } }));
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.getByRole("dialog", { name: "Plan details", exact: true });
  await expect(dialog.getByRole("heading", { name: "Agent asks for a decision" })).toHaveCount(4);
  const section = (scope: string) => dialog.getByRole("article").filter({ has: page.getByText(new RegExp(` · ${scope} · owner_request$`)) });
  await expect(section("step: safe").locator(".continuation-subject")).toHaveText("Use <b>staging</b>?");
  await expect(section("step: safe").locator("b")).toHaveCount(0);
  for (const scope of ["step: safe", "item: result"]) {
    await expect.soft(section(scope).getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect.soft(section(scope).getByText(/--action approve/)).toHaveCount(0);
    await expect(section(scope).getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  }
  await expect(section("step: gated").getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(section("record").getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await expect(section("record").getByText(/--decision record-request --action approve --step <id>/)).toBeVisible();
});

test("late Copy feedback does not replace a decision error", async ({ page }) => {
  await page.addInitScript(() => {
    const pending: (() => void)[] = [];
    Object.assign(window, { settleCopy: () => pending.shift()?.() });
    Object.defineProperty(navigator, "clipboard", { value: { writeText: () => new Promise<void>(resolve => pending.push(resolve)) } });
  });
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", continuation: {
    state: "needs_decision", openDecisions: 2, records: [{ id: "record" }],
  } }] } }));
  await page.route("**/api/continuations/v1/get?*", route => route.fulfill({ json: { record: { id: "record", state: "active", revision: 1, goal: "Release", steps: [
    { id: "publish", title: "Publish", gate: "human", status: "pending" },
  ], decisions: [
    { id: "gate", reason: "human_gate", scope: { kind: "step", id: "publish" } },
    { id: "owner", reason: "owner_gone", scope: { kind: "record" } },
  ] } } }));
  const retry = Promise.withResolvers<void>();
  let posts = 0;
  await page.route("**/api/continuations/v1/decide", async route => {
    if (++posts === 2) await retry.promise;
    await route.fulfill({ status: 409, json: { error: { message: "refused: revision changed" } } });
  });
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.getByRole("dialog", { name: "Release", exact: true });
  const status = dialog.getByRole("status");
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page.locator("#app-dialog-confirm").click();
  await expect(status).toHaveText("refused: revision changed");
  await dialog.getByRole("button", { name: "Copy replace owner command" }).click();
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page.locator("#app-dialog-confirm").click();
  await expect(status).toHaveText("Saving…");
  retry.resolve();
  await expect(status).toHaveText("refused: revision changed");
  await page.evaluate(() => (window as unknown as { settleCopy: () => void }).settleCopy());
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(status).toHaveText("refused: revision changed");
});

test("session badge supports keyboard decisions, confirmation, human identity and visible errors", async ({ page, context, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 375, height: 844 });
  let preview = "ready";
  await page.route("**/api/info", route => route.fulfill({ json: { name: "Studio", version: "1.7.0" } }));
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.baseUrl });
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "continuation-owner", triage: "idle", lastLine: preview, identity: { wolfpackSessionId: "owner" }, continuation: { state: "needs_decision", active: 1, paused: 0, openDecisions: 3, unavailable: false, records: [{ id: "record", summary: "needs_decision", openDecisions: 3 }] } }] } }));
  let resolved = false;
  await page.route("**/api/continuations/v1/get?id=record", route => route.fulfill({ json: { record: { id: "record", state: "active", revision: 3, goal: "Release update", owner: { sessionId: "owner" }, steps: [
    { id: "build", title: "Build update", status: "succeeded" },
    { id: "optional", title: "Optional check", status: "skipped" },
    { id: "publish", title: "Publish release", gate: "human", status: "pending" },
    { id: "review", title: "Review changes", gate: "approved", status: "pending" },
  ], decisions: resolved ? [] : [
    { id: "gate", reason: "human_gate", scope: { kind: "step", id: "publish" } },
    { id: "slow", reason: "no_progress_after_wake", scope: { kind: "step", id: "review" } },
    { id: "owner", reason: "owner_gone", scope: { kind: "record" } },
  ] } } }));
  const requests: Record<string, unknown>[] = [];
  await page.route("**/api/continuations/v1/decide", route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) return route.fulfill({ status: 409, json: { error: { message: "stale decision: reload required" } } });
    resolved = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(server.baseUrl);
  const badge = page.locator('#session-list .continuation-badge').first();
  await expect(badge).toHaveRole("button");
  if (isMobile) {
    await badge.scrollIntoViewIfNeeded();
    expect(await badge.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return [-21.5, 21.5].every(dy => document.elementFromPoint(x + width / 2, y + height / 2 + dy) === el);
    })).toBe(true);
  }
  await badge.focus(); await page.keyboard.press("Enter");
  const dialog = page.locator(".continuation-dialog");
  await expect(dialog).toHaveAccessibleName("Release update");
  await expect(dialog).toContainText("Machine: Studio · Owner: continuation-owner · Revision 3");
  await expect(dialog.getByRole("status")).toHaveText("2 open decisions");
  await expect(dialog.getByRole("heading", { name: "Approval needed" })).toBeVisible();
  const steps = dialog.getByRole("list", { name: "Step progress" });
  await expect.soft(dialog.locator(".continuation-count")).toHaveText("Needs you 2 of 4 done · 1 skipped");
  await expect(steps.getByRole("listitem").filter({ hasText: "Publish release" })).toContainText("Needs decision");
  const gate = dialog.getByRole("article").filter({ has: page.getByRole("heading", { name: "Approval needed" }) });
  await expect(gate.getByText("Publish release")).toBeVisible();
  await expect(gate.getByText(/human_gate/)).toBeHidden();
  await gate.getByText("Details", { exact: true }).click();
  await expect(gate.getByText("record record · decision gate · step: publish · human_gate")).toBeVisible();
  const wake = dialog.getByRole("article").filter({ has: page.getByRole("heading", { name: "Agent stalled" }) });
  await expect(wake.getByRole("button", { name: "Continue in terminal" })).toBeVisible();
  await expect(wake.getByRole("button", { name: "Skip step" })).toBeHidden();
  await wake.getByText("More actions", { exact: true }).click();
  await expect(wake.getByRole("button", { name: "Skip step" })).toBeVisible();
  const command = dialog.getByText(/env -u WOLFPACK_SESSION_ID.*--new-owner/);
  await expect(command).toBeVisible();
  const copy = dialog.getByRole("button", { name: "Copy replace owner command" });
  expect(await copy.evaluate(el => {
    const label = document.createRange();
    label.selectNodeContents(el);
    return label.getClientRects().length;
  })).toBe(1);
  await copy.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await command.textContent());
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const axe = await new AxeBuilder({ page }).exclude("canvas").analyze();
  expect(axe.violations.filter(v => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(requests).toHaveLength(0);
  await dialog.getByRole("button", { name: "Reject", exact: true }).click();
  await page.getByRole("dialog", { name: "Reject decision?" }).getByRole("button", { name: "Reject", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("stale decision: reload required");
  expect(requests[0]).toMatchObject({ id: "record", decisionId: "gate", action: "reject", expectRevision: 3 });
  expect(requests[0]).not.toHaveProperty("callerSession");
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("dialog", { name: "Approve decision?" }).getByRole("button", { name: "Approve", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
  await expect(dialog.getByRole("heading", { level: 2 })).toHaveText("Release update");
  await expect(dialog.getByRole("button", { name: "Close plan details" })).toBeVisible();
  preview = "owner refreshed";
  await expect(page.locator("#session-list .needs-you .card-preview")).toHaveText(preview, { timeout: 12_000 });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(badge).toBeFocused();
});

async function openRecords(page: Page, records: Record<string, unknown>[], state: string, size = { width: 375, height: 667 }) {
  await page.setViewportSize(size);
  const openDecisions = records.reduce((n, r) => n + (r.decisions as unknown[]).length, 0);
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", triage: "idle", continuation: {
    state, openDecisions, records: records.map(r => ({ id: r.id })),
  } }] } }));
  await page.route("**/api/continuations/v1/get?*", route => route.fulfill({ json: {
    record: records.find(r => r.id === new URL(route.request().url()).searchParams.get("id")),
  } }));
  await page.goto(server.baseUrl);
  await page.locator("#session-list .continuation-badge").first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("status")).not.toHaveText("Loading decisions…");
  return dialog;
}
const quietRecord = (id: string) => ({ id, state: "active", revision: 2, goal: `Update guide ${id}`, decisions: [],
  steps: ["Review feedback", "Update examples", "Check links", "Generate preview", "Review screenshots", "Translate", "Proofread"]
    .map((title, i) => ({ id: String(i), title, status: i < 4 ? "succeeded" : i === 4 ? "started" : "pending" })) });

test("decision brief identifies the owner, permission, branch and reported evidence", async ({ page, isMobile }) => {
  const size = isMobile ? { width: 320, height: 568 } : { width: 1440, height: 900 };
  const owner = "owner";
  const digest = "c".repeat(64);
  const dialog = await openRecords(page, [{ ...quietRecord("release"), owner: { sessionId: owner },
    items: [{ id: "checks", outcome: { status: "completed", by: "child", digest, resultRef: "/private/token" } }],
    steps: [
      { id: "build", title: "Build <b>412</b>", status: "succeeded", outcome: { status: "succeeded", by: "owner", ref: "secret-ref" } },
      { id: "publish", title: "Publish to staging", gate: "human", status: "pending", after: ["build", "checks"] },
      { id: "verify", title: "Smoke test", after: ["publish"], status: "pending" },
      { id: "announce", title: "Notify team", after: ["verify"], status: "pending" },
      { id: "other", title: "Unrelated", status: "succeeded", outcome: { status: "succeeded", by: "owner" } },
    ], decisions: [{ id: "approval", reason: "human_gate", scope: { kind: "step", id: "publish" } }],
  }], "needs_decision", size);
  const card = dialog.getByRole("article");
  await expect(dialog).toContainText(/Machine: .+ · Owner: owner · Revision 2/);
  await expect(card).toContainText(/permits this step.*does not start/i);
  await expect(card).toContainText(/reject.*skips/i);
  await expect(card).toContainText(/Downstream.*Smoke test.*Notify team/);
  await expect(card).not.toContainText("Unrelated");
  await expect(card).toContainText(/Evidence.*unverified/i);
  await expect(card).toContainText(/Build <b>412<\/b>.*succeeded.*owner.*reference/i);
  await expect(card).toContainText(/checks.*completed.*child.*digest/i);
  await expect(dialog.locator("b")).toHaveCount(0);
  for (const value of [digest, "/private/token", "secret-ref"]) await expect(dialog).not.toContainText(value);
  expect(await dialog.evaluate(el => el.matches(":modal") && el.scrollWidth <= el.clientWidth)).toBe(true);
  const box = (await dialog.boundingBox())!;
  if (isMobile) expect(box.y + box.height).toBeCloseTo(size.height, 0);
  else {
    expect(box.x).toBeGreaterThan(size.width / 2);
    expect(await dialog.evaluate(el => getComputedStyle(el, "::backdrop").backdropFilter)).toBe("none");
  }
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Approve decision?" });
  await expect(confirm).toContainText("Owner: owner");
  await expect(confirm).toContainText("Publish to staging");
  await expect(confirm).toContainText(/does not start/i);
});

test("decision brief distinguishes absent evidence from conflicting reports", async ({ page }) => {
  const dialog = await openRecords(page, [{ ...quietRecord("review"), owner: { sessionId: "owner" }, decisions: [
    { id: "unknown", reason: "ambiguous_side_effect", scope: { kind: "step", id: "4" } },
    { id: "conflict", reason: "conflicting_outcome", scope: { kind: "item", id: "result" }, reports: [
      { by: "child", status: "completed", resultRef: "/private/report", digest: "a".repeat(64) }, { by: "owner", status: "failed" },
    ] },
  ] }], "needs_decision");
  const cards = dialog.getByRole("article");
  await expect(cards.first()).toContainText(/Evidence.*no reports/i);
  await expect(cards.first()).toContainText(/retry.*repeat/i);
  await expect(cards.last()).toContainText(/unverified/i);
  await expect(cards.last()).toContainText(/clear.*removes/i);
  const reports = dialog.getByRole("list", { name: "Reports" });
  await expect(reports).toHaveAttribute("start", "0");
  await expect(reports.getByRole("listitem").first()).toContainText(/completed.*child.*digest/i);
  await expect(reports.getByRole("listitem").last()).toContainText(/failed.*owner/);
  await expect(dialog).not.toContainText("/private/report");
  const request = page.waitForRequest("**/api/continuations/v1/artifact?*");
  await page.route("**/api/continuations/v1/artifact?*", route => route.fulfill({ contentType: "text/plain", body: "First report" }));
  await reports.getByText("View report").click();
  const query = new URL((await request).url()).searchParams;
  expect(query.get("decisionId")).toBe("conflict");
  expect(query.get("reportIndex")).toBe("0");
  await expect(reports.locator("pre")).toHaveText("First report");
});

test("decision brief: an answered question leaves its failed step blocked behind an explicit retry", async ({ page }) => {
  const failed = { id: "4", title: "Review screenshots", status: "failed", rerun: "safe", gate: "approved", after: [] };
  const record = { ...quietRecord("review"), owner: { sessionId: "owner" }, steps: [failed], decisions: [
    { id: "ask", reason: "owner_request", question: "Which track?", scope: { kind: "record" }, choices: [{ id: "a", label: "Internal" }, { id: "b", label: "Beta" }] },
  ] as Record<string, unknown>[] };
  const posts: Record<string, unknown>[] = [];
  await page.route("**/api/continuations/v1/decide", route => {
    posts.push(route.request().postDataJSON());
    record.revision++;
    // The server's result: the answer is resolved, and the failed step keeps its own blocker.
    record.decisions = posts.length > 1 ? [] : [{ id: "hold", reason: "no_progress_after_wake", scope: { kind: "step", id: "4" } }];
    return route.fulfill({ json: { record } });
  });
  const dialog = await openRecords(page, [record], "needs_decision");
  await expect(dialog).toContainText("It approves and retries nothing");
  await expect(dialog.getByRole("button", { name: /Resume|Approve|Retry/, includeHidden: true })).toHaveCount(0);
  await dialog.getByRole("radio", { name: "Beta" }).check();
  await dialog.getByRole("button", { name: "Send answer" }).click();
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
  await expect(dialog.getByRole("heading", { name: "Plan blocked" })).toBeVisible();
  // No reminder was ever sent for this step. Say what is true: it failed.
  await expect(dialog).toContainText("This work failed. It stays blocked until you choose what to do.");
  await expect(dialog).not.toContainText("after reminders");
  await expect(dialog.getByRole("button", { name: "Wake again", includeHidden: true })).toHaveCount(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ decisionId: "ask", action: "answer", choiceId: "b", expectRevision: 2 });
  await dialog.getByText("More actions").click();
  await dialog.getByRole("button", { name: "Retry step" }).click();
  expect(posts).toHaveLength(1);
  await page.locator("#app-dialog-confirm").click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toMatchObject({ decisionId: "hold", action: "retry", expectRevision: 3 });
});

test("decision brief withholds the snapshot if a plan changed owners", async ({ page }) => {
  const dialog = await openRecords(page, ["owner", "replacement"].map(sessionId => ({ ...quietRecord(sessionId),
    owner: { sessionId }, decisions: [{ id: "ask", reason: "owner_request", scope: { kind: "record" } }],
  })), "needs_decision");
  await expect(dialog.getByRole("status")).toContainText(/owner changed/i);
  await expect(dialog.getByRole("article")).toHaveCount(0);
  await expect(dialog).not.toContainText("replacement");
  await expect(dialog.getByRole("button", { name: "Close plan details" })).toBeFocused();
});

test("decision brief uses only exact owner labels and never shows the machine routing key", async ({ page }) => {
  await page.goto(server.baseUrl);
  const machine = "node-private:cf704316-53ca-4aaf-b167-d7b944e579d3";
  for (const mode of ["known", "missing", "no-group"]) {
    await page.evaluate(async ({ machine, mode }) => {
      const src = document.querySelector<HTMLMetaElement>('meta[name="wolfpack-plan-src"]')!.content;
      const { showPlan } = await import(src);
      const invoker = document.createElement("button");
      Object.assign(invoker.dataset, { machine, sessionId: "current", continuationRecords: "release" });
      const group = { machine: { name: "Studio" }, sessions: [
        { name: "old-owner", identity: { wolfpackSessionId: "old" } },
        { name: "billing-review", identity: { wolfpackSessionId: mode === "known" ? "current" : "other" } },
      ] };
      void showPlan(invoker, async () => ({ record: { id: "release", revision: 7, owner: { sessionId: "current" }, state: "active", steps: [],
        decisions: [{ id: "ask", reason: "owner_request", scope: { kind: "record" } }],
      } }), async () => null, mode === "no-group" ? undefined : group);
    }, { machine, mode });
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(`Machine: ${mode === "no-group" ? "remote machine" : "Studio"} · Owner: ${mode === "known" ? "billing-review" : "current"} · Revision 7`);
    await expect(dialog).not.toContainText(/node-private|cf704316|old-owner/);
    await expect(dialog).toContainText(/Resume.*without granting approval/);
    await expect(dialog).not.toContainText(/permits this step/);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});

test("plan reassessment shows the evidence and grants only the confirmed increment", async ({ page }) => {
  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/continuations/v1/decide", route => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { error: { message: "stale decision" } } });
  });
  const gate = { id: "accuracy", status: "blocked", criterion: "Prevent lost findings", failed: 1, limit: 1,
    approaches: [{ id: "first", status: "failed", hypothesis: "Preserve <script>reports</script>", test: "Replay",
      recoveries: [{ diagnosis: "Timeout", evidence: "offline" }],
      result: { evidence: "Lost two", lessons: "Invalid sibling", direction: "Try per-finding validation", cost: "offline", risks: "false positives" } }] };
  const outcome = { status: "completed", by: "child", digest: "a".repeat(64), resultRef: "/private/checks" };
  const dialog = await openRecords(page, [{ ...quietRecord("review"), autonomy: { gates: [gate] }, owner: { sessionId: "owner" },
    items: [{ id: "checks", gateId: gate.id, outcome }, { id: "other", gateId: "elsewhere", outcome }],
    decisions: [{ id: "budget", reason: "gate_reassessment", scope: { kind: "gate", id: gate.id } }] }], "needs_decision");
  await expect(dialog.getByRole("heading", { name: "Reassess approach" })).toBeVisible();
  await expect(dialog.getByText("View report")).toHaveCount(1);
  await expect(dialog.locator(".continuation-evidence")).toContainText("checks");
  await expect(dialog.getByText("Try per-finding validation")).toBeVisible();
  await expect(dialog.getByText(/1 of 1 failed/).first()).toBeVisible();
  await dialog.getByText("Approach history").click();
  await expect(dialog.getByText(/Preserve <script>reports/)).toBeVisible();
  await expect(dialog.getByText(/Lost two/)).toBeVisible();
  await expect(dialog.getByText(/Timeout/)).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const extend = dialog.getByRole("button", { name: "Extend limit" });
  await extend.press("Enter");
  const confirm = page.getByRole("dialog", { name: "Extend limit decision?" });
  await confirm.getByLabel("Additional approaches").fill("2");
  await confirm.getByLabel("Reason or direction").fill("Check validation");
  await confirm.getByRole("button", { name: "Extend limit" }).click();
  await expect(dialog.getByRole("status")).toHaveText("stale decision");
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ id: "review", decisionId: "budget", action: "extend", additional: 2, ref: "Check validation", expectRevision: 2 });
  expect(writes[0]).not.toHaveProperty("callerSession");
});

test("an ambiguous result on an autonomous plan never offers a direct retry", async ({ page }) => {
  const dialog = await openRecords(page, [{ ...quietRecord("review"), autonomy: { gates: [] },
    decisions: [{ id: "unknown", reason: "ambiguous_side_effect", scope: { kind: "step", id: "4" } }] }], "needs_decision");
  await expect(dialog.getByRole("button", { name: "Mark failed" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Retry step", includeHidden: true })).toHaveCount(0);
});

test("at the ceiling, a limitation is explicitly not a measured pass", async ({ page }) => {
  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/continuations/v1/decide", async route => {
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });
  const gate = { id: "quality", status: "blocked", criterion: "No missing results", failed: 10, limit: 10, approaches: [] };
  const dialog = await openRecords(page, [{ ...quietRecord("review"), autonomy: { gates: [gate] },
    decisions: [{ id: "limit", reason: "gate_reassessment", scope: { kind: "gate", id: gate.id } }] }], "needs_decision");
  await expect(dialog.getByRole("button", { name: "Extend limit" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Stop gate" })).toBeVisible();
  await dialog.getByRole("button", { name: "Redirect" }).click();
  await expect(page.getByText(/Stop this gate and record a new direction/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByRole("button", { name: "Accept limitation" }).click();
  const confirm = page.getByRole("dialog", { name: "Accept limitation decision?" });
  await expect(confirm).toContainText("not a pass");
  await confirm.getByLabel("Reason or direction").fill("Keep existing limitations");
  await confirm.getByRole("button", { name: "Accept limitation" }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ decisionId: "limit", action: "accept_limitation", ref: "Keep existing limitations" });
  expect(writes[0]).not.toHaveProperty("additional");
});

for (const change of ["switch brief", "record replacement", "repaint"] as const) {
  test(`decision brief: delayed Plan import after ${change}`, async ({ page, isMobile }) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/plan.bundle.js?*", async route => {
      started.resolve();
      await release.promise;
      await route.continue();
    });
    let headline = "Original goal";
    let firstRecord = "first";
    await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: ["first", "other"].map(name => ({
      name, identity: { wolfpackSessionId: `id-${name}` }, continuation: {
        state: "needs_decision", headline, openDecisions: 1, records: [{ id: name === "first" ? firstRecord : name }],
      },
    })) } }));
    const reads: string[] = [];
    await page.route("**/api/continuations/v1/get?*", route => {
      const id = new URL(route.request().url()).searchParams.get("id")!;
      reads.push(id);
      const sessionId = id === "other" ? "id-other" : "id-first";
      return route.fulfill({ json: { record: { ...quietRecord(id), owner: { sessionId } } } });
    });
    await page.goto(server.baseUrl);
    await expect(page.locator("#inbox-recent")).toBeVisible();
    const row = (name: string) => page.locator(`#session-list .card-open[data-session="${name}"]`);
    const brief = page.locator(isMobile ? "#inbox-dialog" : "#inbox-detail");
    const plan = brief.locator(".continuation-badge");
    await row("first").click();
    await expect(brief).toContainText(headline);
    await plan.click();
    await started.promise;
    if (change === "switch brief") {
      if (isMobile) await page.keyboard.press("Escape");
      await row("other").click();
      await expect(plan).toHaveAttribute("data-session-id", "id-other");
      await plan.focus();
    } else {
      if (change === "record replacement") firstRecord = "new-record";
      headline = "Updated goal";
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(brief).toContainText(headline);
    }
    release.resolve();
    // Join the same module load, then let the click handler finish its import continuation.
    await page.evaluate(async () => {
      const src = document.querySelector<HTMLMetaElement>('meta[name="wolfpack-plan-src"]')!.content;
      await import(src);
      await new Promise(requestAnimationFrame);
    });
    const dialog = page.locator(".continuation-dialog");
    if (change !== "repaint") {
      await expect(dialog).toHaveCount(0);
      expect(reads).toEqual([]);
      await expect(plan).toBeFocused();
      await plan.click(); // The abandoned load must release the single-dialog lock.
    }
    const id = change === "switch brief" ? "other" : firstRecord;
    await expect(dialog).toHaveAccessibleName(`Update guide ${id}`);
    expect(reads).toEqual([id]);
    await dialog.getByRole("button", { name: "Close plan details" }).click();
    await expect(plan).toBeFocused();
  });
}

test("decision brief close control stays on the first title line at every title length", async ({ page }) => {
  let goal = "Fix the picker";
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", continuation: { state: "needs_decision", openDecisions: 1, records: [{ id: "r" }] } }] } }));
  await page.route("**/api/continuations/v1/get?id=r", route => route.fulfill({ json: { record: {
    id: "r", state: "active", goal, revision: 1, steps: [{ id: "build", title: "Build", status: "pending" }],
    decisions: [{ id: "gate", reason: "human_gate", scope: { kind: "step", id: "build" } }],
  } } }));
  if (page.viewportSize()!.width < 500) await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(server.baseUrl);
  const plan = page.locator("#session-list .continuation-badge").first();
  const dialog = page.locator(".continuation-dialog");
  const close = dialog.getByRole("button", { name: "Close plan details" });
  for (goal of ["Fix the picker", "Migrate every billing account to the new payment provider without downtime ".repeat(2).trim(), "x".repeat(120)]) {
    await plan.click();
    await expect(dialog).toHaveAccessibleName(goal);
    await expect(dialog.getByRole("button", { name: "Reject" })).toBeVisible();
    await dialog.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const layout = await close.evaluate(el => {
      const rect = (target: Element | Range) => target.getBoundingClientRect();
      const center = (box: DOMRect) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
      const text = document.createRange();
      text.selectNodeContents(el.closest("dialog")!.querySelector("h2")!);
      const box = rect(el);
      return {
        width: box.width, height: box.height, button: center(box), icon: center(rect(el.querySelector("svg") ?? el)),
        firstLine: center(text.getClientRects()[0]!).y, titleRight: rect(text).right, left: box.left, right: box.right,
        dialogRight: rect(el.closest("dialog")!).right, top: box.top, dialogTop: rect(el.closest("dialog")!).top,
      };
    });
    expect(Math.min(layout.width, layout.height)).toBeGreaterThanOrEqual(44);
    expect(Math.abs(layout.button.y - layout.firstLine)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.icon.x - layout.button.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(layout.icon.y - layout.button.y)).toBeLessThanOrEqual(0.5);
    expect(layout.titleRight).toBeLessThanOrEqual(layout.left);
    expect(layout.right).toBeLessThanOrEqual(layout.dialogRight);
    expect(layout.top).toBeGreaterThanOrEqual(layout.dialogTop); // Sticky while the records scroll.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(plan).toBeFocused();
  }
});

test("plan UI load failure is visible and never submits a request", async ({ page }) => {
  let requests = 0;
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [{ name: "owner", triage: "idle",
    continuation: { state: "active", openDecisions: 0, records: [{ id: "demo" }] } }] } }));
  await page.route("**/plan.bundle.js?*", route => route.abort());
  await page.route("**/api/continuations/**", route => { requests++; return route.abort(); });
  await page.goto(server.baseUrl);
  const invoker = page.locator("#session-list .continuation-badge").first();
  await invoker.click();
  const dialog = page.getByRole("dialog", { name: "Plan unavailable" });
  await expect(dialog).toContainText("Reload");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(invoker).toBeFocused();
  expect(requests).toBe(0);
});

test("a plan shows an active approach even without steps", async ({ page }) => {
  const dialog = await openRecords(page, [{ ...quietRecord("review"), steps: [], autonomy: { gates: [
    { id: "one", status: "open", criterion: "Find more", failed: 0, limit: 5,
      approaches: [{ status: "active", hypothesis: "Test the next lead", recoveries: [] }] },
  ] } }], "active");
  await expect(dialog.getByText("Test the next lead", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/0 of 5 failed/)).toBeVisible();
});

test("the next decision is in view on open even after long progress-only records", async ({ page }) => {
  const waiting = { id: "release", state: "active", revision: 1, goal: "Publish the desktop update", steps: [
    { id: "build", title: "Build app", status: "succeeded" }, { id: "check", title: "Verify signatures", status: "succeeded" },
    { id: "publish", title: "Publish to the stable channel", gate: "human", status: "pending" }, { id: "notes", title: "Send release notes", status: "pending" },
  ], decisions: [{ id: "gate", reason: "human_gate", scope: { kind: "step", id: "publish" } }] };
  const dialog = await openRecords(page, [quietRecord("a"), quietRecord("b"), waiting], "needs_decision");
  await expect(dialog.getByRole("status")).toHaveText("1 open decision");
  const approve = dialog.getByRole("button", { name: "Approve", exact: true });
  const [box, bounds] = [await approve.boundingBox(), await dialog.boundingBox()];
  expect(box && bounds && box.y >= bounds.y && box.y + box.height <= bounds.y + bounds.height).toBe(true);
  // The decision comes first in reading and focus order, not only visually.
  await expect(dialog).toHaveAccessibleName("3 plans");
  await expect(dialog.locator("section h3").first()).toHaveText(waiting.goal);
  const card = dialog.getByRole("article");
  expect(await card.evaluate(el => !!(el.compareDocumentPosition(el.parentElement!.querySelector("ol")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await expect(card).toContainText("Publish to the stable channel");
  await expect(card.getByText(/human_gate/)).toBeHidden();
  await card.getByText("Details", { exact: true }).click();
  await expect(card.getByText(/decision gate/)).toBeVisible();
  const quiet = dialog.locator("section").filter({ has: page.getByRole("heading", { name: "Update guide a" }) });
  await expect(quiet).toContainText("4 of 7 done");
  await expect(quiet.locator(".continuation-state")).toHaveText("Active");
  await expect(quiet.getByRole("article")).toHaveCount(0);
});

test("paused and step-less records say what state they are in", async ({ page }) => {
  const paused = { id: "paused", state: "paused", revision: 1, goal: "Prepare release notes", steps: [], decisions: [] };
  const dialog = await openRecords(page, [paused], "paused");
  await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(paused.goal);
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
  const record = dialog.locator("section");
  await expect(record).toContainText("Paused");
  await expect(record).toContainText("No steps yet");
  await expect(record).not.toContainText("0 of 0");
  await expect(record).not.toContainText("No decision needed");
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a paused record with an open decision still says it is paused", async ({ page }) => {
  const paused = { id: "paused", state: "paused", revision: 1, goal: "Prepare release notes", steps: [],
    decisions: [{ id: "ask", reason: "owner_request", question: "Ship now?", scope: { kind: "record" } }] };
  const dialog = await openRecords(page, [paused], "needs_decision");
  await expect(dialog.locator(".continuation-state")).toHaveText("Paused · needs you");
});

type ReminderPlan = { step?: string; paused?: boolean; acknowledged?: boolean; approval?: boolean; item?: boolean; rerun?: "safe" | "never"; autonomous?: boolean };
/** Call the shipped Plan bundle directly: its result is the contract the app uses for navigation. */
async function openReminder(page: Page, plan: ReminderPlan = {}) {
  const posts: Record<string, unknown>[] = [];
  const reads = { owner: "owner", count: 0 };
  const reply = { status: 200, gate: Promise.resolve(), read: Promise.resolve() };
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [] } }));
  await page.route("**/api/continuations/v1/get?*", async route => {
    reads.count++;
    await reply.read;
    return route.fulfill({ json: { record: {
      id: "r", state: plan.paused ? "paused" : "active", revision: 4, goal: "Ship the picker", owner: { sessionId: reads.owner },
      ...(plan.autonomous && { autonomy: { gates: [], recoveries: [] } }),
      items: plan.item ? [{ id: "result", consumed: { status: "failed" } }] : [],
      steps: [{ id: "build", title: "Build", status: plan.step ?? "failed", gate: "approved", rerun: plan.rerun ?? "never" }, { id: "publish", title: "Publish", status: "pending", gate: "human", after: ["build"] }],
      decisions: [
        { id: "reminder", reason: "no_progress_after_wake", scope: plan.item ? { kind: "item", id: "result" } : { kind: "step", id: "build" },
          ...(plan.acknowledged && { acknowledgedAt: "2026-01-01T00:00:00.000Z" }) },
        ...(plan.approval ? [{ id: "gate", reason: "human_gate", scope: { kind: "step", id: "publish" } }] : []),
      ],
    } } });
  });
  await page.route("**/api/continuations/v1/decide", async route => {
    posts.push(route.request().postDataJSON());
    await reply.gate;
    await route.fulfill(reply.status === 200 ? { json: { ok: true } } : { status: reply.status, json: { error: { message: "decision refused" } } });
  });
  await page.goto(server.baseUrl);
  await page.evaluate(async () => {
    const src = document.querySelector<HTMLMetaElement>('meta[name="wolfpack-plan-src"]')!.content;
    const { showPlan } = await import(src) as typeof import("../../public/continuation-decisions");
    const invoker = document.createElement("button");
    Object.assign(invoker.dataset, { machine: "", sessionId: "owner", continuationRecords: "r", state: "blocked" });
    const request = async (path: string, options?: RequestInit) => {
      const response = await fetch("/api" + path, options);
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error("request failed"), { data });
      return data;
    };
    const confirm = ({ title, message, confirmLabel }: { title: string; message?: string; confirmLabel: string }) => new Promise<Record<string, string> | null>(resolve => {
      const dialog = document.createElement("dialog");
      dialog.id = "test-confirm";
      dialog.setAttribute("aria-label", title);
      const text = document.createElement("p"), ok = document.createElement("button"), cancel = document.createElement("button");
      text.textContent = message ?? ""; ok.textContent = confirmLabel; cancel.textContent = "Cancel";
      const settle = (value: Record<string, string> | null) => { dialog.close(); dialog.remove(); resolve(value); };
      ok.onclick = () => settle({}); cancel.onclick = () => settle(null);
      dialog.append(text, ok, cancel); document.body.append(dialog); dialog.showModal();
    });
    const target = window as unknown as { planResult: unknown; refreshPlan?: (sessions: unknown[]) => void };
    target.planResult = "open";
    void showPlan(invoker, request, confirm as never, undefined, refresh => { target.refreshPlan = refresh as never; })
      .then(result => { target.planResult = result; });
  });
  const dialog = page.locator(".continuation-dialog");
  await expect(dialog.getByRole("article").first()).toBeVisible();
  return {
    posts, reads, reply, dialog, confirm: page.locator("#test-confirm"),
    primary: dialog.getByRole("button", { name: "Continue in terminal", exact: true }),
    result: () => page.evaluate(() => (window as unknown as { planResult: unknown }).planResult),
    refresh: (continuation: object) => page.evaluate(continuation => {
      (window as unknown as { refreshPlan?: (sessions: unknown[]) => void }).refreshPlan?.([{ name: "owner", machineUrl: "", identity: { wolfpackSessionId: "owner" }, continuation }]);
    }, continuation),
  };
}

for (const [name, plan, title, pill, stepLabel] of [
  ["failed step", {}, "Plan blocked", "Blocked", "Failed"],
  ["failed item", { item: true, step: "pending" }, "Plan blocked", "Blocked", "Pending"],
  ["started step", { step: "started" }, "Agent stalled", "Stalled", "In progress"],
  ["paused plan", { paused: true }, "Plan blocked", "Paused · blocked", "Failed"],
] as const) {
  test(`reminder: ${name} is not an open decision`, async ({ page }) => {
    const { dialog, primary } = await openReminder(page, plan);
    const card = dialog.getByRole("article");
    await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
    await expect(card.getByRole("heading")).toHaveText(title);
    // Failed work was never reminded. Only a real stall says that reminders ran.
    await expect(card).toContainText(title === "Plan blocked" ? "This work failed. It stays blocked until you choose what to do." : "No progress recorded after reminders.");
    if (title === "Plan blocked") await expect(card).not.toContainText("reminders");
    await expect(dialog.locator(".continuation-state")).toHaveText(pill);
    await expect(dialog.getByRole("listitem").filter({ hasText: "Build" })).toContainText(stepLabel);
    await expect(dialog).not.toContainText("Needs decision");
    await expect(primary).toHaveClass(/continuation-primary/);
    await expect(card.getByRole("button", { name: "End this plan" })).toBeVisible();
    const wake = card.getByRole("button", { name: "Wake again" });
    await expect(wake).toBeHidden();
    await card.getByText("More actions", { exact: true }).click();
    await expect(wake).toBeVisible();
    await expect(wake).not.toHaveClass(/continuation-primary/);
    await expect(card.getByText("Evidence · no reports", { exact: true })).toBeVisible();
    await expect(card.getByRole("button")).toHaveText(["Continue in terminal", "End this plan", "Pause", "Wake again", ...("item" in plan ? [] : ["Retry step", "Skip step"]), "Dismiss reminder"]);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

test("reminder: only a true decision is counted beside one", async ({ page }) => {
  const { dialog } = await openReminder(page, { approval: true });
  await expect(dialog.getByRole("status")).toHaveText("1 open decision");
  await expect(dialog.locator(".continuation-state")).toHaveText("Needs you");
  await expect(dialog.getByRole("listitem").filter({ hasText: "Build" })).toContainText("Failed");
  await expect(dialog.getByRole("listitem").filter({ hasText: "Publish" })).toContainText("Needs decision");
  await expect(dialog.getByRole("article").getByRole("heading")).toHaveText(["Approval needed", "Plan blocked"]);
  await expect(dialog.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
});

test("reminder: Continue in terminal confirms, acknowledges once and requests navigation", async ({ page }) => {
  const { dialog, primary, confirm, posts, result } = await openReminder(page);
  await primary.click();
  await expect(confirm).toHaveAccessibleName("Continue in terminal?");
  await expect(confirm).toContainText("This only removes the reminder. No work is retried or approved.");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(primary).toBeFocused();
  expect(posts).toEqual([]);
  expect(await result()).toBe("open");
  await primary.click();
  await confirm.getByRole("button", { name: "Continue in terminal" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(result).toBe(true);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ id: "r", decisionId: "reminder", action: "acknowledge", expectRevision: 4 });
});

test("reminder: an acknowledged one stays blocked and continues without a write", async ({ page }) => {
  const { dialog, primary, confirm, posts, reads, result } = await openReminder(page, { acknowledged: true });
  await expect(dialog.locator(".continuation-state")).toHaveText("Blocked");
  await expect(dialog.getByRole("article")).toContainText("Reminder acknowledged. Work is still blocked.");
  await expect(dialog.getByRole("article")).not.toContainText("removes the reminder");
  await primary.click();
  await expect.poll(result).toBe(true);
  await expect(confirm).toHaveCount(0);
  expect(posts).toEqual([]);
  expect(reads.count).toBe(2);
});

test("reminder: an acknowledged one never follows a replaced owner", async ({ page }) => {
  const { dialog, primary, reads, result } = await openReminder(page, { acknowledged: true });
  reads.owner = "replacement";
  await primary.click();
  await expect(dialog.getByRole("status")).toHaveText("Plan owner changed. Reopen the plan from its current session.");
  await expect(primary).toHaveCount(0);
  expect(await result()).toBe("open");
  await page.keyboard.press("Escape");
  await expect.poll(result).toBe(false);
});

test("reminder: a refused acknowledgement stays in the plan", async ({ page }) => {
  const { dialog, primary, confirm, reply, result } = await openReminder(page);
  reply.status = 409;
  await primary.click();
  await confirm.getByRole("button", { name: "Continue in terminal" }).click();
  await expect(dialog.getByRole("status")).toHaveText("decision refused");
  await expect(primary).toBeEnabled();
  expect(await result()).toBe("open");
  await dialog.getByRole("button", { name: "Close plan details" }).click();
  await expect.poll(result).toBe(false);
});

test("reminder: closing during the acknowledgement never requests navigation", async ({ page }) => {
  const { dialog, primary, confirm, reply, posts, result } = await openReminder(page);
  const held = Promise.withResolvers<void>();
  reply.gate = held.promise;
  await primary.click();
  await confirm.getByRole("button", { name: "Continue in terminal" }).click();
  await expect.poll(() => posts.length).toBe(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const saved = page.waitForResponse("**/api/continuations/v1/decide");
  held.resolve();
  await (await saved).finished();
  await expect.poll(result).toBe(false);
});

test("reminder: Dismiss stays in the Plan and keeps failed work and recovery controls", async ({ page }) => {
  const plan: ReminderPlan = { rerun: "safe" };
  const { dialog, confirm, posts, result, primary } = await openReminder(page, plan);
  const more = dialog.getByText("More actions", { exact: true });
  const dismiss = dialog.getByRole("button", { name: "Dismiss reminder" });
  await more.click();
  await dismiss.click();
  await expect(confirm).toContainText("No work is retried or approved.");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(dismiss).toBeFocused();
  expect(posts).toEqual([]);
  await dismiss.click();
  plan.acknowledged = true;
  await confirm.getByRole("button", { name: "Dismiss reminder" }).click();
  await expect(dialog).toContainText("Reminder acknowledged.");
  expect(posts).toEqual([{ action: "acknowledge", decisionId: "reminder", expectRevision: 4, id: "r", opId: expect.any(String) }]);
  expect(await result()).toBe("open");
  await expect(primary).toBeVisible();
  await more.click();
  await expect(dismiss).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Retry step" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Wake again" })).toHaveCount(0);
  await expect(dialog.getByRole("listitem").filter({ hasText: "Build" })).toContainText("Failed");
});

test("reminder: closing during the owner check never requests navigation", async ({ page }) => {
  const { dialog, primary, reads, reply, result } = await openReminder(page, { acknowledged: true });
  const held = Promise.withResolvers<void>();
  reply.read = held.promise;
  await primary.click();
  await expect.poll(() => reads.count).toBe(2);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const checked = page.waitForResponse("**/api/continuations/v1/get?*");
  held.resolve();
  await (await checked).finished();
  await expect.poll(result).toBe(false);
});

for (const [name, plan, offered] of [
  ["safe failed step", { rerun: "safe" }, false],
  ["failed step that never reruns", { rerun: "never" }, true],
  ["stalled safe step", { rerun: "safe", step: "started" }, true],
  ["failed item", { rerun: "safe", item: true }, true],
  ["autonomous safe failed step", { rerun: "safe", autonomous: true }, true],
] as const) test(`reminder: Wake again is ${offered ? "offered" : "withheld"} for a ${name}`, async ({ page }) => {
  const { dialog } = await openReminder(page, plan);
  await dialog.getByText("More actions", { exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Wake again" })).toHaveCount(offered ? 1 : 0);
  await expect(dialog.getByText("Wake again allows another wake attempt.")).toHaveCount(offered ? 1 : 0);
  if (!offered) await expect(dialog.getByRole("button", { name: "Retry step" })).toBeVisible();
});

test("reminder: no other action requests navigation", async ({ page }) => {
  const { dialog, confirm, posts, reads, result } = await openReminder(page);
  for (const [action, label] of [["abandon", "End this plan"], ["pause", "Pause"], ["retry_wake", "Wake again"], ["retry", "Retry step"], ["skip", "Skip step"]] as const) {
    const control = dialog.getByRole("button", { name: label, exact: true });
    if (!(await control.isVisible())) await dialog.getByText("More actions", { exact: true }).click();
    await control.click();
    await expect(confirm).toHaveAccessibleName(`${label}?`);
    await confirm.getByRole("button", { name: label }).click();
    await expect.poll(() => posts.at(-1)?.action).toBe(action);
    await expect.poll(() => reads.count).toBe(posts.length + 1); // Reloaded in place.
    await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
    expect(await result()).toBe("open");
  }
  expect(posts).toHaveLength(5);
  await page.keyboard.press("Escape");
  await expect.poll(result).toBe(false);
});

test("reminder: another viewer's change invalidates an open confirmation", async ({ page }) => {
  const { dialog, primary, confirm, posts, reads, refresh, result } = await openReminder(page);
  await refresh({ state: "blocked", openDecisions: 0, unavailable: false });
  expect(reads.count).toBe(1);
  await primary.click();
  await expect(confirm).toBeVisible();
  await refresh({ state: "active", openDecisions: 0, unavailable: false });
  await expect.poll(() => reads.count).toBe(2);
  await expect(dialog.getByRole("status")).toHaveText("No open decisions.");
  await confirm.getByRole("button", { name: "Continue in terminal" }).click();
  await expect(confirm).toHaveCount(0);
  expect(posts).toEqual([]);
  expect(await result()).toBe("open");
});
