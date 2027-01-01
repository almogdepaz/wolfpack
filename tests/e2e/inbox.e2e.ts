import { expect, type Page, type TestInfo } from "@playwright/test";
import { test } from "./all-sessions";
import AxeBuilder from "@axe-core/playwright";
import { startTestServer, toggleSessionGridFromUi, type TestServer } from "./helpers";
import { projectContinuationOwner } from "../../src/continuation/projection";
import type { Continuation } from "../../src/continuation/domain";

let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const PEER_ORIGIN = "https://inbox-peer.example.ts.net";
const PEER = "n-inbox:2af8af29-c4fe-44f9-8a99-2a0e35952d74";

interface Options { kind?: string; message?: string; request?: { reason: string; text: string; decisionId?: string }; minutes?: number; unseen?: boolean; parent?: string; decisions?: number; id?: string; fresh?: boolean; lastLine?: string; output?: number }
function session(name: string, state: string, options: Options = {}) {
  const fresh = options.fresh !== false;
  return {
    name, lastLine: options.lastLine ?? `${name} output`,
    identity: { wolfpackSessionId: options.id ?? `id-${name}`, agentKind: "pi",
      ...(options.parent && { parentSession: { wolfpackSessionId: `id-${options.parent}`, wolfpackSessionName: options.parent } }) },
    runtimeState: { state, authority: options.kind ? "program" : "manifest", source: options.kind ? "program-status" : "local-manifest",
      ...(options.kind && { inputKind: options.kind, message: options.message }), freshness: fresh ? "fresh" : "stale", stale: !fresh,
      unseen: options.unseen ?? false, transitionSequence: 3, changedAt: ago(options.minutes ?? 10) },
    ...(options.output !== undefined && { activity: { lastRenderedActivityAt: ago(options.output) } }),
    ...(options.decisions && { continuation: { state: "needs_decision", headline: "Move billing to the new provider", active: 1, paused: 0,
      openDecisions: options.decisions, unavailable: false, ...(options.request && { request: { decisionId: "decision-1", ...options.request, openedAt: ago(12) } }), records: [{ id: "record-1", summary: "needs_decision", openDecisions: options.decisions }] } }),
  };
}

interface Fixture {
  sessions: ReturnType<typeof session>[];
  peer: ReturnType<typeof session>[] | null;
  peerOnline: boolean;
  attaches: string[];
  input: string[];
  writes: string[];
  snapshots: string[];
  snapshotStatus: number;
}

async function open(page: Page, sessions: Fixture["sessions"], peer: Fixture["peer"] = null, inbox = true): Promise<Fixture> {
  const f: Fixture = { sessions, peer, peerOnline: true, attaches: [], input: [], writes: [], snapshots: [], snapshotStatus: 200 };
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/")) f.writes.push(new URL(request.url()).pathname);
  });
  await page.route("**/api/tailnet/v1/candidates", route => route.fulfill({ json: { candidates: peer
    ? [{ hostname: "inbox-peer.example.ts.net", tailnetNodeId: "n-inbox", origin: PEER_ORIGIN, online: true }] : [] } }));
  await page.route(`${PEER_ORIGIN}/api/info`, route => route.fulfill({ status: 404, headers: cors }));
  await page.route(`${PEER_ORIGIN}/api/machine`, route => route.fulfill({ headers: cors, json: {
    protocol: { name: "wolfpack-machine", major: 1, minor: 0 },
    machine: { tailnetNodeId: "n-inbox", installationId: PEER.split(":")[1], displayName: "Laptop", origin: PEER_ORIGIN },
    wolfpack: { version: "test" }, capabilities: ["sessions", "terminal-websocket", "push-subscription"],
  } }));
  await page.route("**/api/sessions", route => {
    if (new URL(route.request().url()).origin !== PEER_ORIGIN) return route.fulfill({ json: { sessions: f.sessions } });
    return f.peerOnline ? route.fulfill({ headers: cors, json: { sessions: f.peer } }) : route.fulfill({ status: 500, headers: cors, json: {} });
  });
  await page.route("**/api/agent-runtime-state/ack", route => {
    const { sessionId, transitionSequence, keep } = route.request().postDataJSON();
    const sessions = new URL(route.request().url()).origin === PEER_ORIGIN ? f.peer : f.sessions;
    const target = sessions?.find(s => s.identity.wolfpackSessionId === sessionId);
    if (!target || target.runtimeState.transitionSequence !== transitionSequence) return route.fulfill({ status: 404, headers: cors });
    if (keep !== undefined) {
      if (typeof keep !== "boolean" || target.runtimeState.unseen) return route.fulfill({ status: 400, headers: cors });
      Object.assign(target.runtimeState, { laterSequence: keep ? transitionSequence : undefined });
    } else Object.assign(target.runtimeState, { unseen: false, acknowledgedSequence: transitionSequence });
    return route.fulfill({ headers: cors, json: { runtimeState: target.runtimeState } });
  });
  await page.route("**/api/session-control/snapshot?*", route => {
    const id = new URL(route.request().url()).searchParams.get("sessionId")!;
    f.snapshots.push(id);
    return route.fulfill({ status: f.snapshotStatus, headers: cors, json: { session: id.replace("id-", ""), sessionId: id, text: `screen of ${id}\nWhich account <b>now</b>?\n\n`,
      capturedAt: new Date().toISOString(), cols: 80, rows: 24, truncated: false, freshness: "fresh" } });
  });
  await page.route("**/api/continuations/v1/get?*", route => route.fulfill({ headers: cors, json: { record: {
    id: "record-1", state: "active", revision: 4, goal: "Move billing to the new provider",
    owner: { sessionId: "id-decides" }, items: [], steps: [{ id: "publish", title: "Publish", gate: "human", status: "pending", after: [] }],
    decisions: [{ id: "decision-1", reason: "human_gate", scope: { kind: "step", id: "publish" } }] } } }));
  await page.routeWebSocket(/\/ws\/pty/, socket => socket.onMessage(message => {
    if (typeof message !== "string") { f.input.push("binary"); return; }
    const data = JSON.parse(message);
    if (data.type !== "attach") { if (data.type === "input") f.input.push(message); return; }
    f.attaches.push(new URL(socket.url()).searchParams.get("session")!);
    for (const type of ["attach_ack", "prefill_done", "pty_ready"]) socket.send(JSON.stringify({ type }));
  }));
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-list .card").first()).toBeVisible();
  if (inbox) await expect(page.locator("#inbox-recent")).toBeVisible();
  return f;
}

const desktop = (info: TestInfo) => info.project.name === "desktop";
const refresh = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const row = (page: Page, name: string) => page.locator(`#session-list .needs-you .card-open[data-session="${name}"]`);
const brief = (page: Page, info: TestInfo) => page.locator(desktop(info) ? "#inbox-detail" : "#inbox-dialog");
const fold = (page: Page, label: string) => page.locator("#session-list .attention .session-group-toggle").filter({ hasText: label });
const names = (page: Page, group: string) => page.locator(`#session-list ${group} .card-name-text`);

test("task completions never request human review, even in a family or after refresh", async ({ page }, info) => {
  const f = await open(page, [
    session("lead", "working"), session("child", "done", { parent: "lead", unseen: true, lastLine: "agent_task_done" }),
    session("result", "done", { unseen: true }), session("failed", "failed", { unseen: true }),
  ]);
  await expect(page.locator("#session-summary")).toContainText("0 need you");
  await expect(page.locator("#session-list .attention")).toHaveCount(0);
  await expect(page.locator("#inbox-detail")).toBeHidden();
  expect(f.snapshots).toEqual([]);
  f.sessions[0] = session("lead", "needs-input");
  await refresh(page);
  await expect(names(page, ".needs-you")).toHaveText(["lead"]);
  await row(page, "lead").click();
  await expect(brief(page, info).locator(".brief-next")).toHaveCount(0);
  await brief(page, info).getByRole("button", { name: "Close", exact: true }).click();
  f.sessions[0] = session("lead", "done", { unseen: true });
  f.sessions[1] = session("child", "needs-input", { parent: "lead", unseen: true });
  await refresh(page);
  await expect(names(page, ".needs-you")).toHaveText(["child"]);
  await expect(page.locator("#session-summary")).toContainText("1 need you");
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
});

test("Inbox only promotes decisions and input; failures and results remain in inventory", async ({ page }) => {
  await open(page, [
    session("worker", "working"), session("failed", "failed", { minutes: 30 }), session("asks", "needs-input", { minutes: 11 }),
    session("decides", "idle", { decisions: 1 }), session("finished", "done", { unseen: true }), session("reviewed", "done"),
    session("stale-done", "done", { unseen: true, fresh: false }), session("quiet", "idle"),
  ]);
  await expect(page.getByRole("heading", { name: "Inbox", exact: true, level: 1 })).toHaveCount(1);
  await expect(names(page, ".needs-you")).toHaveText(["decides", "asks"]);
  await expect(page.locator("#session-list .ready-review")).toHaveCount(0);
  await expect(page.locator("#session-summary")).toContainText("8 sessions across 1 machine · 2 need you");
  const inventory = names(page, ".machine-group:not(.attention)");
  expect((await inventory.allTextContents()).sort()).toEqual(["failed", "finished", "quiet", "reviewed", "stale-done", "worker"]);
  await expect(page.locator(".machine-session-count")).toHaveText("8 sessions");
  // A decision outranks the owner's idle label.
  const decision = page.locator("#session-list .needs-you .card").first();
  await expect(decision.locator(".continuation-badge")).toBeVisible();
  await expect(decision.locator(".status")).toBeHidden();
});

test("filters keep their full inventory without promoting twice", async ({ page }) => {
  await open(page, [session("failed", "failed"), session("finished", "done", { unseen: true }), session("asks", "needs-input")]);
  const filter = (view: string) => page.locator(`#dashboard-session-filter [data-session-card-view="${view}"]`);
  await filter("need").click();
  await expect(names(page, "")).toHaveText(["asks"]);
  await filter("idle").click();
  await expect(page.locator("#session-list .attention")).toHaveCount(0);
  await expect(names(page, "")).toHaveText(["finished"]);
  await filter("fail").click();
  await expect(names(page, "")).toHaveText(["failed"]);
});

test("rows and reviews lead with the exact request as plain text, and call a screen line a snapshot", async ({ page }, info) => {
  const f = await open(page, [
    session("asks", "needs-input", { kind: "permission", message: "Allow <b>bun</b>\nrun\u202e migrate?", unseen: true, minutes: 8 }),
    session("silent", "needs-input", { lastLine: "Continue? (y/n)", unseen: true, minutes: 5 }),
    session("plans", "working", { decisions: 1, request: { reason: "human_gate", text: "Publish 2.0" } }),
    session("prose", "idle", { lastLine: "Do you approve this deployment?" }),
  ]);
  const card = (name: string) => page.locator("#session-list .needs-you .card").filter({ has: page.locator(`[data-session="${name}"]`) });
  // Text that only looks like a question never becomes a request.
  await expect(page.locator("#session-summary")).toContainText("3 need you");
  await expect(card("prose")).toHaveCount(0);
  await expect(card("asks").locator(".card-kind")).toHaveText("Permission");
  await expect(card("asks").locator(".card-request")).toHaveText("Allow <b>bun</b> run migrate?");
  await expect(card("asks").locator(".card-request b")).toHaveCount(0);
  await expect(card("plans").locator(".card-kind")).toHaveText("Approval");
  await expect(card("plans").locator(".card-request")).toHaveText("Publish 2.0");
  await expect(card("silent").locator(".card-request")).toHaveCount(0);
  await expect(card("silent").locator(".card-snapshot")).toHaveText("No prompt reported. Last screen line:");
  await expect(card("silent").locator(".card-preview")).toHaveText("Continue? (y/n)");
  const view = brief(page, info);
  // The list itself reads no screens. The pane reads one.
  expect(new Set(f.snapshots).size).toBeLessThanOrEqual(desktop(info) ? 1 : 0);
  await row(page, "asks").click();
  await expect(view.getByRole("heading", { name: "Allow <b>bun</b> run migrate?", exact: true })).toBeVisible();
  await expect(view).not.toContainText("a snapshot, not a verified question");
  await expect(view.getByRole("textbox")).toHaveCount(0);
  await view.getByRole("button", { name: "Close", exact: true }).click();
  await row(page, "silent").click();
  await expect(view.getByRole("heading", { name: "silent", exact: true })).toBeVisible();
  await expect(view).toContainText("a snapshot, not a verified question");
  expect(f.attaches).toEqual([]);
  expect(f.input).toEqual([]);
});

/** One Plan for the "decides" session, with every decision request recorded. */
async function planFixture(page: Page, decision: object, more: object = {}) {
  const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
  const plan = { reads: 0, status: 200, saved: () => {}, posts: [] as { origin: string; body: Record<string, unknown> }[], record: { id: "record-1", state: "active", revision: 4,
    goal: "Ship mobile", owner: { sessionId: "id-decides" }, items: [] as object[], steps: [{ id: "publish", title: "Publish", gate: "human", status: "pending", after: [] as string[] }],
    decisions: [{ id: "decision-1", openedAt: ago(12), ...decision }] as object[], ...more } };
  await page.route("**/api/continuations/v1/get?*", route => { plan.reads++; return route.fulfill({ headers, json: { record: plan.record } }); });
  await page.route("**/api/continuations/v1/decide", route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ headers });
    plan.posts.push({ origin: new URL(route.request().url()).origin, body: route.request().postDataJSON() });
    if (plan.status !== 200) return route.fulfill({ status: plan.status, headers, json: { error: "stale revision" } });
    plan.record.decisions = [];
    plan.record.revision++;
    plan.saved();
    return route.fulfill({ headers, json: { record: plan.record } });
  });
  return plan;
}
const gateRequest = { decisions: 1, request: { reason: "human_gate", text: "Publish" } };

test("an inline approval needs an explicit confirmation on the exact machine and revision", async ({ page }, info) => {
  const f = await open(page, [session("quiet", "idle")], [session("decides", "idle", gateRequest)]);
  const plan = await planFixture(page, { reason: "human_gate", scope: { kind: "step", id: "publish" } });
  // The pane can have mounted its first preview before this fixture answered.
  await page.reload();
  await row(page, "decides").click();
  const view = brief(page, info), inline = view.locator(".continuation-inline");
  const approve = inline.getByRole("button", { name: "Approve", exact: true });
  await expect(view.getByRole("heading", { name: "Publish", exact: true })).toBeVisible();
  await expect(approve).toBeVisible();
  await expect(approve).not.toBeFocused();
  await expect(inline).toContainText("Approval permits this step but does not start it.");
  await expect(view.getByRole("button", { name: /Full Plan/ })).toBeVisible();
  if (!desktop(info)) for (const button of await inline.getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // Refreshes neither write nor replace the control under a pointer.
  await approve.evaluate(node => { (node as HTMLElement).dataset.same = "yes"; });
  await refresh(page);
  await refresh(page);
  await expect(approve).toHaveAttribute("data-same", "yes");
  expect(plan.posts).toEqual([]);
  await approve.click();
  const dialog = page.locator("#app-dialog");
  await expect(dialog).toContainText("Laptop");
  await expect(page.locator("#app-dialog-confirm")).not.toBeFocused();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(approve).toBeFocused();
  expect(plan.posts).toEqual([]);
  plan.saved = () => { f.peer = [session("decides", "working")]; };
  await approve.click();
  await page.locator("#app-dialog-confirm").click();
  await expect.poll(() => plan.posts.length).toBe(1);
  expect(plan.posts[0]!.origin).toBe(PEER_ORIGIN);
  expect(plan.posts[0]!.body).toMatchObject({ id: "record-1", decisionId: "decision-1", action: "approve", expectRevision: 4 });
  await expect(view).toContainText("no longer needs you");
  await expect(inline).toHaveCount(0);
  expect(plan.posts).toHaveLength(1);
  expect(f.attaches).toEqual([]);
  expect(f.input).toEqual([]);
});

test("a Plan that changes withdraws its inline decision, also under an open confirmation", async ({ page }, info) => {
  const f = await open(page, [session("decides", "idle", gateRequest)]);
  const plan = await planFixture(page, { reason: "human_gate", scope: { kind: "step", id: "publish" } });
  await page.reload();
  await row(page, "decides").click();
  const view = brief(page, info), inline = view.locator(".continuation-inline");
  await inline.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.locator("#app-dialog-confirm")).toBeVisible();
  plan.record.revision = 5;
  plan.record.decisions = [{ id: "decision-2", reason: "owner_request", question: "Which track?", scope: { kind: "record" }, openedAt: ago(1) }];
  f.sessions[0] = session("decides", "idle", { decisions: 1, request: { decisionId: "decision-2", reason: "owner_request", text: "Which track?" } });
  await refresh(page);
  await expect(inline.locator(".continuation-status")).toHaveText("This Plan changed. The decision shown may no longer apply.");
  await page.locator("#app-dialog-confirm").click();
  await expect(page.locator("#app-dialog")).toBeHidden();
  await expect(inline.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  expect(plan.posts).toEqual([]);
  await inline.getByRole("button", { name: "Show latest decision" }).click();
  await expect(view.getByRole("heading", { name: "Which track?", exact: true })).toBeVisible();
  await expect(inline.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
  await expect(inline.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  // A replacement at the same name is another session and inherits nothing, not even an open confirmation.
  await inline.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.locator("#app-dialog-confirm")).toBeVisible();
  f.sessions[0] = session("decides", "idle", { ...gateRequest, id: "replacement" });
  await refresh(page);
  await expect(inline).toHaveCount(0);
  await page.locator("#app-dialog-confirm").click();
  await expect(view).toContainText("This session is no longer available");
  expect(plan.posts).toEqual([]);
});

const choices = [{ id: "internal", label: "Internal", detail: "Only <i>the</i> team" }, { id: "beta", label: "Beta" }];
test("a choice is sent only after selection and Send answer, and a stale answer is not retried", async ({ page }, info) => {
  const f = await open(page, [session("decides", "idle", { decisions: 1, request: { reason: "owner_request", text: "Which track?" } })]);
  const plan = await planFixture(page, { reason: "owner_request", question: "Which track?", choices, scope: { kind: "record" } });
  await page.reload();
  await row(page, "decides").click();
  const view = brief(page, info), inline = view.locator(".continuation-inline");
  const send = inline.getByRole("button", { name: "Send answer", exact: true });
  await expect(inline.getByRole("radio")).toHaveCount(2);
  await expect(inline.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(send).toBeDisabled();
  await expect(inline).toContainText("Only <i>the</i> team");
  await expect(inline.locator("i")).toHaveCount(0);
  await expect(inline.getByRole("textbox")).toHaveCount(0);
  if (!desktop(info)) for (const label of await inline.locator("label").all()) expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // The only other way out ends the Plan. It is folded away and confirmed on its own.
  await expect(inline.getByRole("button", { name: /Resume|Approve/, includeHidden: true })).toHaveCount(0);
  const abandon = inline.getByRole("button", { name: "Abandon", exact: true });
  await expect(abandon).toBeHidden();
  await inline.getByText("More actions").click();
  await abandon.click();
  await expect(page.locator("#app-dialog")).toContainText("This ends the whole plan");
  await expect(page.locator("#app-dialog-confirm")).not.toBeFocused();
  await page.locator("#app-dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(send).toBeDisabled();
  await inline.getByRole("radio", { name: /Internal/ }).check();
  await inline.getByRole("radio", { name: /Beta/ }).check();
  expect(plan.posts).toEqual([]);
  plan.status = 409;
  await send.click();
  await expect(inline.locator(".continuation-status")).toContainText("stale revision");
  await expect(inline.getByRole("button", { name: "Show latest decision" })).toBeVisible();
  await refresh(page);
  expect(plan.posts).toHaveLength(1);
  plan.status = 200;
  plan.saved = () => { f.sessions[0] = session("decides", "working"); };
  await send.click();
  await expect.poll(() => plan.posts.length).toBe(2);
  expect(plan.posts[1]!.body).toMatchObject({ id: "record-1", decisionId: "decision-1", action: "answer", choiceId: "beta", expectRevision: 4 });
  expect(plan.posts[1]!.body.opId).not.toBe(plan.posts[0]!.body.opId);
  await expect(view).toContainText("no longer needs you");
  expect(f.attaches).toEqual([]);
  expect(f.input).toEqual([]);
});

test("Keep for later is explicit, counted across reload, and scoped to the reviewed machine and transition", async ({ page }, info) => {
  const id = "505b2148-9a16-472f-9986-6a3083e19eb1";
  const local = session("same", "needs-input", { unseen: true, id }), remote = session("same", "needs-input", { unseen: true, id });
  const f = await open(page, [local], [remote]);
  const view = brief(page, info), later = fold(page, "Later"), seen = fold(page, "Seen, still waiting");
  const keep = view.getByRole("button", { name: "Keep for later" }), remove = view.getByRole("button", { name: "Remove from Later" });
  await expect(row(page, "same")).toHaveCount(2);
  await expect(keep).toHaveCount(0);
  await row(page, "same").and(page.locator(`[data-machine="${PEER}"]`)).click();
  await expect(seen).toBeVisible();
  await expect(later).toHaveCount(0);
  await keep.click();
  await expect(remove).toBeVisible();
  // Saved is separate from Seen, and never listed twice.
  await expect(seen).toHaveCount(0);
  await page.reload();
  await expect(later.locator("small")).toHaveAttribute("data-count", "1");
  await expect(later).toHaveAttribute("aria-expanded", "false");
  // One row for each machine: the local request and the saved peer.
  await expect(row(page, "same")).toHaveCount(1);
  await expect(everywhere(page, "same")).toHaveCount(2);
  await later.click();
  await page.locator('#session-list .inbox-later .card-open[data-session="same"]').click();
  await remove.click();
  await expect(keep).toBeVisible();
  await expect(later).toHaveCount(0);
  await expect(seen).toBeVisible();
  await keep.click();
  await expect(remove).toBeVisible();
  await view.getByRole("button", { name: "Close", exact: true }).click();
  expect(local.runtimeState.unseen).toBe(true);
  Object.assign(remote.runtimeState, { transitionSequence: 4, unseen: true });
  await refresh(page);
  await expect(later).toHaveCount(0);
  await expect(row(page, "same")).toHaveCount(2);
  expect(f.writes).toEqual(Array(4).fill("/api/agent-runtime-state/ack"));
  expect(f.attaches).toEqual([]);
  expect(f.input).toEqual([]);
});

test("Later never hides a decision and does not follow a reused name", async ({ page }) => {
  const saved = session("owner", "done", { decisions: 1, id: "90a76701-4e79-400f-8ac2-73003f779975" });
  Object.assign(saved.runtimeState, { acknowledgedSequence: 3, laterSequence: 3 });
  const f = await open(page, [saved]);
  const later = fold(page, "Later");
  await expect(row(page, "owner")).toBeVisible();
  await expect(later).toHaveCount(0);
  await expect(everywhere(page, "owner")).toHaveCount(1);
  // Reminders alone are not requests, so the saved result returns to its fold.
  for (const state of ["blocked", "stalled"]) {
    Object.assign(saved.continuation!, { state, openDecisions: 0, records: [{ id: "record-1", summary: state, openDecisions: 0 }] });
    await refresh(page);
    await expect(row(page, "owner")).toHaveCount(0);
    await expect(later).toBeVisible();
  }
  f.sessions[0] = session("owner", "needs-input", { unseen: true });
  await refresh(page);
  await expect(later).toHaveCount(0);
  await expect(row(page, "owner")).toBeVisible();
  expect(f.writes).toEqual([]);
});

test("a refused Keep for later is retryable only for the reviewed transition", async ({ page }, info) => {
  const f = await open(page, [session("job", "needs-input", { unseen: true, id: "596fb71a-dd66-4aeb-86e6-aeb590f0339d" })]);
  await row(page, "job").click();
  const view = brief(page, info), keep = view.getByRole("button", { name: "Keep for later" });
  await expect(keep).toBeVisible();
  await page.route("**/api/agent-runtime-state/ack", route => route.fulfill({ status: 404, json: {} }));
  await keep.click();
  await expect(view.getByRole("alert")).toContainText("Could not update Later");
  await expect(keep).toBeEnabled();
  Object.assign(f.sessions[0]!.runtimeState, { unseen: true, transitionSequence: 4 });
  await refresh(page);
  await expect(keep).toHaveCount(0);
  await expect(fold(page, "Later")).toHaveCount(0);
  expect(f.writes).toEqual(Array(2).fill("/api/agent-runtime-state/ack"));
});

test("View report shows exact plain text from the selected machine without acting on a decision", async ({ page }, info) => {
  const f = await open(page, [session("quiet", "idle")], [session("decides", "idle", gateRequest)]);
  const digest = "b".repeat(64), report = "\uFEFF<script>bad()</script>\r\n" + "unbroken".repeat(200);
  const outcome = { digest, status: "completed", by: "child", resultRef: "/private/path" };
  const plan = await planFixture(page, { reason: "human_gate", scope: { kind: "step", id: "publish" } }, {
    items: ["review", "unrelated"].map(id => ({ id, outcome })),
    steps: [{ id: "build", title: "Build", after: [], outcome: { status: "succeeded", by: "owner", ref: "/private/step" } },
      { id: "publish", title: "Publish", gate: "human", status: "pending", after: ["build", "review"] }] });
  const requests: URL[] = [];
  await page.route("**/api/continuations/v1/artifact?*", route => {
    requests.push(new URL(route.request().url()));
    return route.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, contentType: "text/plain; charset=utf-8", status: requests.length === 1 ? 200 : 409, body: report });
  });
  await page.reload();
  await row(page, "decides").click();
  const inline = brief(page, info).locator(".continuation-inline");
  await expect(inline).toContainText("Evidence · unverified");
  await expect(inline).toContainText("reference only");
  await expect(inline).not.toContainText("/private/");
  expect(requests).toHaveLength(0);
  const toggle = inline.getByText("View report", { exact: true });
  await toggle.click();
  const text = inline.locator("pre");
  await expect(text).toHaveJSProperty("textContent", report);
  expect(await text.locator("script").count()).toBe(0);
  expect(await inline.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(requests[0]!.origin).toBe(PEER_ORIGIN);
  expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({ id: "record-1", owner: "id-decides", revision: "4", itemId: "review", status: "completed", digest });
  await toggle.press("Enter");
  await expect(text).toBeHidden();
  await toggle.press("Enter");
  await expect(inline).toContainText("Report unavailable");
  await expect(inline).not.toContainText("bad()");
  await expect(inline.getByRole("button", { name: "Approve" })).toBeEnabled();
  expect(plan.posts).toEqual([]);
  expect(f.attaches).toEqual([]);
  expect(f.input).toEqual([]);
});

// ── Several Plans, with session summaries from the real projection ──

const step = (id: string, title: string, more: object = {}) => ({ id, title, gate: "human", rerun: "never", status: "pending", approval: null, after: [], attempt: null, outcome: null, background: null, gen: 1, ...more });
function planRecord(id: string, goal: string, decisions: object[], more: object = {}): Continuation {
  return { id, goal, state: "active", revision: 4, owner: { sessionId: "id-decides" }, items: [], steps: [step("a", "Deploy A"), step("b", "Deploy B")],
    decisions: decisions.map((decision, i) => ({ id: `d${i + 1}`, openedAt: ago(12 - i), ...decision })), ...more } as unknown as Continuation;
}
const ask = (question: string, options: object[] = choices, more: object = {}) => ({ reason: "owner_request", question, scope: { kind: "record" }, choices: options, ...more });
const owns = (records: Continuation[]) => Object.assign(session("decides", "idle"), { continuation: projectContinuationOwner(records, "id-decides", false) });
/** Show `records` as the owner's Plans, on a fresh page with the review open. */
async function openPlans(page: Page, info: TestInfo, records: Continuation[], start = async () => {}) {
  const f = await open(page, [session("quiet", "idle")]);
  const p = { records, reads: 0, fail: false, gate: Promise.resolve(), posts: [] as Record<string, unknown>[] };
  await page.route("**/api/continuations/v1/get?*", async route => {
    p.reads++;
    const record = structuredClone(p.records.find(r => r.id === new URL(route.request().url()).searchParams.get("id")));
    const failed = p.fail;
    await p.gate;
    await (failed ? route.fulfill({ status: 503, json: { error: "offline" } }) : route.fulfill({ json: { record } })).catch(() => {});
  });
  await page.route("**/api/continuations/v1/decide", route => {
    const body = route.request().postDataJSON();
    p.posts.push(body);
    const record = p.records.find(r => r.id === body.id)!;
    if (record.revision !== body.expectRevision) return route.fulfill({ status: 409, json: { error: "stale revision" } });
    record.decisions = record.decisions.filter(d => d.id !== body.decisionId);
    record.revision++;
    show(p.records);
    return route.fulfill({ json: { record } });
  });
  const show = (next: Continuation[]) => { p.records = next; f.sessions[0] = owns(next) as unknown as Fixture["sessions"][0]; };
  show(records);
  await start();
  await page.reload();
  await row(page, "decides").click();
  const view = brief(page, info);
  return { f, p, show, view, inline: view.locator(".continuation-inline"), latest: view.getByRole("button", { name: "Show latest decision" }) };
}
const tracks = [{ id: "internal", label: "Internal" }, { id: "beta", label: "Beta" }], keys = [{ id: "rotate", label: "Rotate" }, { id: "wait", label: "Wait" }];

for (const phase of ["bundle", "read"]) test(`a request that changes while its ${phase} loads never shows another Plan's answer`, async ({ page }, info) => {
  const target = planRecord("record-2", "Rotate keys", [ask("Rotate the staging key?", keys)]), lead = planRecord("record-1", "Ship", [ask("Which track?", tracks)]);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let waiting = 0;
  const { p, show, view, inline } = await openPlans(page, info, [target], async () => {
    if (phase === "bundle") await page.route("**/plan.bundle.js?*", async route => { waiting++; await held; await route.continue().catch(() => {}); });
  }).catch(error => { release(); throw error; });
  if (phase === "bundle") await expect.poll(() => waiting).toBeGreaterThan(0);
  else {
    // Reopen with the read held.
    await view.getByRole("button", { name: "Close", exact: true }).click();
    p.gate = held;
    const reads = p.reads;
    await row(page, "decides").click();
    await expect.poll(() => p.reads).toBeGreaterThan(reads);
  }
  show([lead, target]);
  await refresh(page);
  await expect(view.getByRole("heading", { name: "Which track?", exact: true })).toBeVisible();
  release();
  // Nothing could be chosen yet, so the current request loads on its own.
  const cards = inline.getByRole("article");
  await expect(cards).toHaveCount(2);
  await expect(cards.first().getByRole("radio")).toHaveCount(2);
  await cards.first().getByRole("radio", { name: "Beta" }).check();
  await cards.first().getByRole("button", { name: "Send answer" }).click();
  await expect.poll(() => p.posts).toMatchObject([{ id: "record-1", choiceId: "beta" }]);
});

test("a changed request withdraws its controls at once, without a read and also when reads fail", async ({ page }, info) => {
  // Same count and same text: only the Plan that asks first is different.
  const one = planRecord("record-1", "Ship", [ask("Proceed?", tracks)]), two = planRecord("record-2", "Rotate", [ask("Proceed?", keys, { openedAt: ago(3) })]);
  const { f, p, show, view, inline, latest } = await openPlans(page, info, [one]);
  const send = inline.getByRole("button", { name: "Send answer" }), beta = inline.getByRole("radio", { name: "Beta" });
  await beta.check();
  await beta.focus();
  const before = (await send.boundingBox())!, reads = p.reads;
  p.fail = true;
  show([two]);
  await refresh(page);
  await expect(inline.getByRole("status")).toHaveText("This Plan changed. The decision shown may no longer apply.");
  await expect(send).toBeDisabled();
  await expect(beta).toBeDisabled();
  await expect(inline.getByRole("status")).toBeFocused();
  await expect(inline.locator("> fieldset")).toHaveCSS("opacity", "0.45");
  // The old card stays in place, so nothing else moves into its buttons.
  expect((await send.boundingBox())!.height).toBe(before.height);
  await expect(inline.getByRole("radio", { name: "Rotate", exact: true })).toHaveCount(0);
  expect(p.reads).toBe(reads);
  await latest.click();
  await expect(inline.getByRole("article")).toHaveCount(0);
  await expect(latest).toBeVisible();
  p.fail = false;
  await latest.click();
  await expect(inline.getByRole("radio", { name: "Rotate", exact: true })).toBeVisible();
  await expect(inline.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(view.getByRole("heading", { name: "Proceed?", exact: true })).toBeFocused();
  expect(p.posts).toEqual([]);
  expect(f.input).toEqual([]);
});

test("a Plan that no longer matches its heading offers no controls until the latest is shown", async ({ page }, info) => {
  const old = planRecord("record-1", "Ship", [ask("Delete the old bucket?", tracks)]);
  // The read already returns the next question. The session list has not caught up.
  const next = planRecord("record-1", "Ship", [ask("Keep the old bucket?", keys, { id: "d9", openedAt: ago(1) })], { revision: 6 });
  const { f, p, show, view, inline, latest } = await openPlans(page, info, [old]);
  await expect(inline.getByRole("radio")).toHaveCount(2);
  await view.getByRole("button", { name: "Close", exact: true }).click();
  p.records = [next];
  await row(page, "decides").click();
  await expect(inline.getByRole("status")).toContainText("This Plan changed");
  await expect(inline.getByRole("radio")).toHaveCount(0);
  show([next]);
  await latest.click();
  await expect(view.getByRole("heading", { name: "Keep the old bucket?", exact: true })).toBeVisible();
  await expect(inline.getByRole("radio", { name: "Wait" })).toBeEnabled();
  expect(p.posts).toEqual([]);
  expect(f.attaches).toEqual([]);
});

test("two approvals opened at the same moment are still told apart", async ({ page }, info) => {
  const openedAt = ago(5), gate = (id: string) => ({ id: `gate-${id}`, reason: "human_gate", openedAt, scope: { kind: "step", id } });
  const { p, show, view, inline, latest } = await openPlans(page, info, [planRecord("record-1", "Ship", [gate("a"), gate("b")])]);
  await expect(inline.getByRole("article")).toHaveCount(2);
  await view.getByRole("button", { name: "Close", exact: true }).click();
  // Another client approved Deploy A. The session list, and so the heading, has not caught up.
  p.records = [planRecord("record-1", "Ship", [gate("b")], { revision: 5 })];
  await row(page, "decides").click();
  await expect(view.getByRole("heading", { name: "Deploy A", exact: true })).toBeVisible();
  await expect(inline.getByRole("status")).toContainText("This Plan changed");
  await expect(inline.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  show(p.records);
  await latest.click();
  await expect(view.getByRole("heading", { name: "Deploy B", exact: true })).toBeVisible();
  await expect(inline.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
  expect(p.posts).toEqual([]);
});

test("a changed request cancels its open confirmation and a report that is still loading", async ({ page }, info) => {
  const outcome = { digest: "b".repeat(64), status: "completed", by: "child", resultRef: "/private/path" };
  const gated = () => planRecord("record-1", "Ship", [{ reason: "human_gate", scope: { kind: "step", id: "a" } }], { items: [{ id: "review", outcome, consumed: null, gen: 1 }], steps: [step("a", "Deploy A", { after: ["review"] })] });
  const { p, show, inline, latest } = await openPlans(page, info, [gated()]);
  let release = () => {}, asked = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/continuations/v1/artifact?*", async route => { asked++; await held; await route.fulfill({ contentType: "text/plain", body: "late report" }).catch(() => {}); });
  await inline.getByText("View report", { exact: true }).click();
  await expect.poll(() => asked).toBe(1);
  await inline.getByRole("button", { name: "Approve", exact: true }).click();
  const confirm = page.locator("#app-dialog-confirm");
  await expect(confirm).toBeVisible();
  show([planRecord("record-1", "Ship", [ask("Which track?", tracks, { openedAt: ago(1) })], { revision: 5 })]);
  await refresh(page);
  await expect(inline.getByRole("status")).toContainText("This Plan changed", { timeout: 5000 });
  release();
  await confirm.click();
  await expect(page.locator("#app-dialog")).toBeHidden();
  await expect(inline.getByRole("status")).toBeFocused();
  await expect(inline).not.toContainText("late report");
  expect(p.posts).toEqual([]);
  await latest.click();
  await expect(inline.getByRole("radio")).toHaveCount(2);
});

test("Plan progress behind the same question costs no reads and is refused by its revision", async ({ page }, info) => {
  const record = planRecord("record-1", "Ship", [{ reason: "human_gate", scope: { kind: "step", id: "a" } }]);
  const { p, inline, latest } = await openPlans(page, info, [record]);
  const approve = inline.getByRole("button", { name: "Approve", exact: true });
  await expect(approve).toBeVisible();
  const reads = p.reads;
  record.revision = 5;
  for (let i = 0; i < 3; i++) await refresh(page);
  await expect(approve).toBeEnabled();
  expect(p.reads).toBe(reads);
  await approve.click();
  await page.locator("#app-dialog-confirm").click();
  await expect(inline.getByRole("status")).toContainText("stale revision");
  expect(p.posts).toHaveLength(1);
  await latest.click();
  await approve.click();
  await page.locator("#app-dialog-confirm").click();
  await expect.poll(() => p.posts.length).toBe(2);
  expect(p.posts[1]).toMatchObject({ expectRevision: 5, action: "approve" });
});

test("only the choice that is shown as selected is sent, however many cards list the same decision", async ({ page }, info) => {
  // Decision IDs are only unique within a Plan.
  const { p, view, inline, latest } = await openPlans(page, info, [planRecord("record-1", "Ship", [ask("Which track?", tracks)]), planRecord("record-2", "Pack", [ask("Which key?", keys)])]);
  const cards = inline.getByRole("article"), dialog = page.locator(".continuation-dialog");
  const [track, key] = [cards.nth(0), cards.nth(1)];
  await track.getByRole("radio", { name: "Internal" }).check();
  await key.getByRole("radio", { name: "Wait" }).check();
  await expect(track.getByRole("radio", { name: "Internal" })).toBeChecked();
  await view.locator(".continuation-badge").click();
  await dialog.getByRole("radio", { name: "Beta" }).check();
  await expect(dialog.getByRole("radio", { checked: true })).toHaveCount(1);
  await dialog.getByRole("button", { name: "Close plan details" }).click();
  await expect(track.getByRole("radio", { name: "Internal" })).toBeChecked();
  await expect(key.getByRole("radio", { name: "Wait" })).toBeChecked();
  // Whatever clears the selection, an earlier choice is not a current one.
  await track.getByRole("radio", { name: "Internal" }).evaluate(input => { (input as HTMLInputElement).checked = false; });
  await track.getByRole("button", { name: "Send answer" }).click();
  expect(p.posts).toEqual([]);
  await track.getByRole("radio", { name: "Beta" }).check();
  await track.getByRole("button", { name: "Send answer" }).click();
  await expect(inline.getByRole("status")).toContainText("Answer sent");
  expect(p.posts).toMatchObject([{ id: "record-1", choiceId: "beta" }]);
  // The other Plan's question does not slide into the place of the one just answered.
  await refresh(page);
  for (const send of await inline.getByRole("button", { name: "Send answer" }).all()) await expect(send).toBeDisabled();
  await latest.click();
  await expect(view.getByRole("heading", { name: "Which key?", exact: true })).toBeVisible();
  await expect(inline.getByRole("radio", { checked: true })).toHaveCount(0);
});

test("a decision says why it is needed once, and names its Plan when there are several", async ({ page }, info) => {
  const work = step("a", "Deploy A", { status: "unknown" });
  const cases = [
    { decision: { reason: "ambiguous_side_effect", scope: { kind: "step", id: "a" } }, why: "Step outcome unknown" },
    { decision: { reason: "wake_undelivered", scope: { kind: "record" } }, why: "Wake could not be delivered" },
    { decision: { reason: "owner_gone", scope: { kind: "record" } }, why: "Owner session is gone" },
    { decision: { reason: "conflicting_outcome", scope: { kind: "item", id: "ci" }, reports: [] }, why: "Conflicting reports" },
    // The review label above already says Approval or Question.
    { decision: { reason: "human_gate", scope: { kind: "step", id: "b" } }, why: "" },
    { decision: ask("Which track?"), why: "" },
  ];
  const one = (decision: object) => [planRecord("record-1", "Ship", [decision], { steps: [work, step("b", "Deploy B")], items: [{ id: "ci", outcome: null, consumed: null, gen: 1 }] })];
  const { show, view, inline } = await openPlans(page, info, one(cases[0]!.decision));
  for (const { decision, why } of cases) {
    show(one(decision));
    await page.reload();
    await row(page, "decides").click();
    await expect(inline.getByRole("article")).toHaveCount(1);
    await expect(inline.getByRole("article").getByRole("heading")).toHaveText(why ? [why] : []);
    await expect(inline).not.toContainText("Approval needed");
    await expect(inline).not.toContainText("Plan 1 of");
  }
  show([planRecord("record-1", "Ship", [{ reason: "human_gate", scope: { kind: "step", id: "a" } }, { reason: "wake_undelivered", scope: { kind: "record" } }]),
    planRecord("record-2", "Ship", [{ reason: "human_gate", scope: { kind: "step", id: "a" } }]), planRecord("record-3", "Rebuild index", [ask("Proceed now?")])]);
  await page.reload();
  await row(page, "decides").click();
  const cards = inline.getByRole("article");
  await expect(cards).toHaveCount(4);
  // Equal names and equal steps are still told apart.
  for (const [i, plan] of ["Plan 1 of 3: Ship", "Plan 1 of 3: Ship", "Plan 2 of 3: Ship", "Plan 3 of 3: Rebuild index"].entries()) await expect(cards.nth(i)).toContainText(plan);
  await expect(cards.nth(1)).toContainText("Wake could not be delivered");
  await expect(cards.nth(2)).toContainText("Deploy A");
  await expect(cards.nth(3)).toContainText("Proceed now?");
  await expect(view.locator(".brief-goal")).toHaveCount(0);
  await cards.nth(2).getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.locator("#app-dialog")).toContainText("Plan 2 of 3: Ship");
});

test("closing a reviewed request returns focus to where it is now, without opening a fold", async ({ page }, info) => {
  const f = await open(page, [session("asks", "needs-input", { unseen: true }), session("quiet", "idle")]);
  const view = brief(page, info), seen = fold(page, "Seen, still waiting");
  const close = async () => { await view.getByRole("button", { name: "Close", exact: true }).focus(); await page.keyboard.press("Enter"); await expect(view).toBeHidden(); };
  await row(page, "asks").focus();
  await page.keyboard.press("Enter");
  await expect(seen).toBeVisible();
  await close();
  await expect(seen).toBeFocused();
  await expect(seen).toHaveAttribute("aria-expanded", "false");
  // Later refreshes keep that focus, and never take it back from the reader.
  await refresh(page);
  await expect(seen).toBeFocused();
  await page.locator("#inbox-recent").focus();
  await refresh(page);
  await expect(page.locator("#inbox-recent")).toBeFocused();
  // An open fold still returns to the row, and Later to its own fold.
  await seen.click();
  const waiting = page.locator('#session-list .inbox-seen .card-open[data-session="asks"]');
  await waiting.focus();
  await page.keyboard.press("Enter");
  await close();
  await expect(waiting).toBeFocused();
  await page.keyboard.press("Enter");
  await view.getByRole("button", { name: "Keep for later" }).click();
  await expect(view.getByRole("button", { name: "Remove from Later" })).toBeVisible();
  await close();
  await expect(fold(page, "Later")).toBeFocused();
  // A session that ended has no row at all. Focus still lands on a visible control.
  await fold(page, "Later").click();
  await page.locator('#session-list .inbox-later .card-open[data-session="asks"]').click();
  f.sessions = [f.sessions[1]!];
  await refresh(page);
  await expect(view).toContainText("no longer available");
  await close();
  await expect(page.locator(desktop(info) ? "#dashboard-search" : "#inbox-recent")).toBeFocused();
});

test("focus moves to the review title when its decision ends, and only then", async ({ page }, info) => {
  const { p, f, show, view, inline } = await openPlans(page, info, [planRecord("record-1", "Ship", [ask("Which track?", tracks)])]);
  await inline.getByRole("radio", { name: "Beta" }).check();
  await inline.getByRole("button", { name: "Send answer" }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => p.posts.length).toBe(1);
  await expect(inline).toHaveCount(0);
  await expect(view.getByRole("heading", { level: 2 })).toBeFocused();
  await expect(page.locator("#inbox-status")).toHaveText("Answer sent to the Plan. The agent reads it on its next turn.");
  const stop = view.getByRole("button", { name: "Open terminal" });
  await stop.focus();
  await refresh(page);
  await expect(stop).toBeFocused();
  // A decision that ends under its own confirmation must not strand focus either.
  show([planRecord("record-1", "Ship", [{ reason: "human_gate", scope: { kind: "step", id: "a" } }], { revision: 9 })]);
  await refresh(page);
  // Safari does not focus a tapped button, so use the keyboard.
  await inline.getByRole("button", { name: "Approve", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#app-dialog-confirm")).toBeVisible();
  f.sessions[0] = session("decides", "working");
  await refresh(page);
  await expect(inline).toHaveCount(0);
  await page.locator("#app-dialog-confirm").click();
  await expect(view.getByRole("heading", { level: 2 })).toBeFocused();
  expect(p.posts).toHaveLength(1);
});

test("folded counts follow the search and count requests, not their families", async ({ page }, info) => {
  const waits = (name: string, more: object = {}) => { const s = session(name, "needs-input", more); Object.assign(s.runtimeState, { acknowledgedSequence: 3 }); return s; };
  const saved = session("alpha-notes", "done");
  Object.assign(saved.runtimeState, { acknowledgedSequence: 3, laterSequence: 3 });
  await open(page, [session("now", "needs-input", { unseen: true }), waits("alpha"), waits("bravo"), waits("carol"), session("alpha-child", "working", { parent: "alpha" }), saved, session("other", "idle")]);
  const count = (label: string) => fold(page, label).locator("small");
  await expect(count("Seen, still waiting")).toHaveAttribute("data-count", "3");
  await expect(count("Later")).toHaveAttribute("data-count", "1");
  if (!desktop(info)) await page.locator(".mobile-session-search > summary").click();
  const search = page.locator(desktop(info) ? "#dashboard-search" : "#mobile-search");
  await search.fill("bravo");
  await expect(count("Seen, still waiting")).toHaveAttribute("data-count", "1");
  await expect(fold(page, "Seen, still waiting")).toHaveAttribute("aria-description", "1 session");
  await expect(names(page, ".inbox-seen").filter({ visible: true })).toHaveText(["bravo"]);
  await expect(fold(page, "Later")).toBeHidden();
  // Typing on does not rebuild the list. The count still follows.
  await search.fill("a");
  await expect(count("Seen, still waiting")).toHaveAttribute("data-count", "3");
  await search.fill("alpha");
  await expect(names(page, ".inbox-seen").filter({ visible: true })).toHaveText(["alpha"]);
  await expect(count("Seen, still waiting")).toHaveAttribute("data-count", "1");
  await expect(count("Later")).toHaveAttribute("data-count", "1");
  await search.fill("");
  await expect(count("Seen, still waiting")).toHaveAttribute("data-count", "3");
});

test("a long question and long choices are readable in full on a small phone", async ({ page }, info) => {
  const question = "Which of these very long release tracks should the agent use for the next mobile build, given the current state? ".repeat(3).slice(0, 279) + "?";
  const options = [{ id: "one", label: "W".repeat(80), detail: "d".repeat(160) }, ...["two", "three", "four", "five", "six"].map(id => ({ id, label: `Option ${id}`, detail: "Some detail about it" }))];
  if (!desktop(info)) await page.setViewportSize({ width: 320, height: 568 });
  const { view, inline } = await openPlans(page, info, [planRecord("record-1", "Ship", [ask(question, options)])]);
  await expect(inline.getByRole("radio")).toHaveCount(6);
  const title = view.getByRole("heading", { level: 2 });
  await expect(title).toHaveText(question);
  // No text is cut off or hidden behind a second scroller.
  expect(await title.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  const close = view.getByRole("button", { name: "Close", exact: true }), send = inline.getByRole("button", { name: "Send answer" });
  await inline.getByRole("radio", { name: /Option six/ }).check();
  await send.scrollIntoViewIfNeeded();
  // Close and the decision stay reachable together.
  for (const control of [close, send]) {
    await expect(control).toBeInViewport();
    expect(await control.evaluate(node => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)); })).toBe(true);
  }
  expect(await view.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  const results = await new AxeBuilder({ page }).include(desktop(info) ? "#inbox-detail" : "#inbox-dialog").analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(" ")}`)).toEqual([]);
});

test("the phone review keeps Stop reachable behind its confirmation", async ({ page }, info) => {
  test.skip(desktop(info), "the desktop row keeps its own Stop");
  await open(page, [session("reply", "needs-input", { unseen: true })]);
  const kills: unknown[] = [];
  await page.route("**/api/kill", route => { kills.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); });
  await row(page, "reply").click();
  await brief(page, info).getByRole("button", { name: "Stop session…" }).click();
  await expect(page.locator("#app-dialog")).toContainText("reply");
  expect(kills).toEqual([]);
  await page.locator("#app-dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator("#inbox-dialog")).toBeVisible();
  expect(kills).toEqual([]);
});

test("explicit review retires just that transition, never an automatic preview or a Plan decision", async ({ page }, info) => {
  const f = await open(page, [session("asks", "needs-input", { unseen: true }),
    session("failed", "failed", { unseen: true }), session("done", "done", { unseen: true })]);
  if (desktop(info)) await expect(brief(page, info).locator("pre")).toContainText("screen of id-asks");
  expect(f.writes).toEqual([]);
  for (const name of ["asks", "failed", "done"]) {
    const request = name === "asks";
    if (request) await row(page, name).click();
    else {
      await page.locator("#inbox-recent").click();
      await page.locator("#inbox-dialog").getByRole("button", { name: new RegExp("^" + name) }).click();
    }
    const view = request ? brief(page, info) : page.locator("#inbox-dialog");
    await expect(view.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(row(page, name)).toHaveCount(0);
    await expect(view).not.toContainText("no longer needs you");
    await view.getByRole("button", { name: "Close", exact: true }).click();
    if (!request) await expect(inventory(page, name)).toBeVisible();
  }
  await refresh(page);
  // Reviewing is not answering: the request waits in its own counted fold, not in the queue.
  await expect(page.locator("#session-list .needs-you")).toHaveCount(0);
  await expect(page.locator("#session-summary")).toContainText("· 0 need you");
  await expect(fold(page, "Seen, still waiting")).toHaveAttribute("aria-expanded", "false");
  await expect(fold(page, "Seen, still waiting").locator("small")).toHaveAttribute("data-count", "1");
  await expect(everywhere(page, "asks")).toBeHidden();
  await fold(page, "Seen, still waiting").click();
  await expect(names(page, ".inbox-seen")).toHaveText(["asks"]);
  await expect(everywhere(page, "asks")).toBeVisible();
  await expect(everywhere(page, "asks")).toHaveCount(1);
  expect(f.writes).toEqual(Array(3).fill("/api/agent-runtime-state/ack"));
  expect(f.attaches).toEqual([]);
  expect(f.input).toEqual([]);
  Object.assign(f.sessions[0]!.runtimeState, { transitionSequence: 4, unseen: true });
  f.sessions.push(session("decides", "idle", { decisions: 1, unseen: true }));
  await refresh(page);
  await expect(row(page, "asks")).toBeVisible();
  await expect(page.locator("#session-list .inbox-seen")).toHaveCount(0);
  await row(page, "decides").click();
  await expect(brief(page, info)).toContainText("Plan decision");
  await expect(row(page, "decides")).toHaveCount(1);
  expect(f.writes).toHaveLength(3);
});

test("reading the parent restores its quiet children but leaves its unread child in the queue", async ({ page }, info) => {
  const f = await open(page, [session("parent", "needs-input", { unseen: true }),
    session("waiting", "needs-input", { parent: "parent", unseen: true }), session("quiet", "working", { parent: "parent" })]);
  const toggle = disclosure(page, "parent");
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
  await toggle.click();
  await expect(row(page, "quiet")).toBeVisible();
  await row(page, "parent").click();
  await expect(row(page, "parent")).toHaveCount(0);
  await expect(brief(page, info).getByRole("heading", { name: "parent", exact: true })).toBeVisible();
  await brief(page, info).getByRole("button", { name: "Close", exact: true }).click();
  await fold(page, "Seen, still waiting").click();
  await expect(names(page, ".inbox-seen")).toHaveText(["parent"]);
  await expect(inventory(page, "quiet")).toBeVisible();
  await expect(names(page, ".needs-you")).toHaveText(["waiting"]);
  for (const name of ["parent", "waiting", "quiet"]) await expect(everywhere(page, name)).toHaveCount(1);
  await expect(page.locator("#session-summary")).toContainText("3 sessions across 1 machine · 1 need you");
  for (const surface of ["dashboard", "sidebar"]) {
    await expect(page.locator(`#${surface}-session-filter [data-session-card-view="need"] .n`)).toHaveAttribute("data-count", "1");
  }
  expect(f.writes).toEqual(["/api/agent-runtime-state/ack"]);
  expect(f.attaches).toEqual([]);
});

test("opening a parent grid marks only the focused parent as viewed", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop delegation grid");
  const f = await open(page, [session("parent", "done", { unseen: true }), session("child", "failed", { parent: "parent", unseen: true })]);
  await inventory(page, "parent").click();
  await expect.poll(() => [...f.attaches].sort()).toEqual(["child", "parent"]);
  await expect.poll(() => f.sessions.map(s => s.runtimeState.unseen)).toEqual([false, true]);
  await page.keyboard.press("Meta+Shift+ArrowRight");
  await expect.poll(() => f.sessions.map(s => s.runtimeState.unseen)).toEqual([false, false]);
  expect(f.writes.filter(path => path.endsWith("/ack"))).toHaveLength(2);
});

test("adding a grid cell reviews it, removing a cell does not review a new update underneath", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop grid");
  const f = await open(page, [session("base", "working"), session("two", "done", { unseen: true }), session("three", "working")]);
  await page.locator('#session-list .card-open[data-session="base"]').click();
  await expect.poll(() => f.attaches).toEqual(["base"]);
  await toggleSessionGridFromUi(page, "two", "");
  await expect.poll(() => f.sessions[1]!.runtimeState.unseen).toBe(false);
  await toggleSessionGridFromUi(page, "three", "");
  Object.assign(f.sessions[1]!.runtimeState, { state: "needs-input", transitionSequence: 4, unseen: true });
  await refresh(page);
  await expect(row(page, "two")).toHaveCount(1);
  await page.getByRole("button", { name: "Remove three from grid" }).click();
  await expect(page.locator('#desktop-grid-container .grid-focused[data-session="two"]')).toBeVisible();
  await page.locator('#desktop-grid-container .grid-cell[data-session="base"]').click();
  await expect(page.locator('#desktop-grid-container .grid-focused[data-session="base"]')).toBeVisible();
  expect(f.sessions[1]!.runtimeState.unseen).toBe(true);
});

test("review acts only on the selected machine, even with identical session IDs", async ({ page }, info) => {
  const f = await open(page, [session("same", "needs-input", { unseen: true })], [session("same", "needs-input", { unseen: true })]);
  await expect(row(page, "same")).toHaveCount(2);
  const peer = row(page, "same").and(page.locator(`[data-machine="${PEER}"]`));
  await peer.click();
  // The phone sheet refresh can be racing an older session list. Don't wait for the 5s poll.
  await expect(peer).toHaveCount(0, { timeout: 2500 });
  await expect(brief(page, info)).toContainText("Laptop");
  await expect(row(page, "same")).toHaveCount(1);
  expect(f.sessions[0]!.runtimeState.unseen).toBe(true);
  expect(f.peer![0]!.runtimeState.unseen).toBe(false);
});

test("manual grid keeps a reviewed input request visible only for its live identity", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop grid");
  const f = await open(page, [session("base", "working"), session("ask", "needs-input", { unseen: true })]);
  await page.locator('#session-list .card-open[data-session="base"]').click();
  await expect.poll(() => f.attaches).toEqual(["base"]);
  await toggleSessionGridFromUi(page, "ask", "");
  await expect.poll(() => f.sessions[1]!.runtimeState.unseen).toBe(false);
  const header = page.locator('#desktop-grid-container [data-session="ask"] .grid-cell-header');
  const badge = header.getByText("needs input");
  await expect(badge).toBeVisible();
  await expect(page.locator("#session-summary")).toContainText("0 need you");
  f.sessions[1] = session("ask", "working");
  await refresh(page);
  await expect(badge).toBeHidden();
  f.sessions[1] = session("ask", "needs-input", { id: "replacement" });
  await refresh(page);
  await expect(page.locator("#session-summary")).toContainText("1 need you");
  await expect(badge).toBeHidden();
  expect(f.input).toEqual([]);
});

for (const via of ["browser", "button"]) test(`terminal return via ${via} restores Inbox scroll and focus without input`, async ({ page }, info) => {
  const f = await open(page, Array.from({ length: 25 }, (_, i) => session(`worker-${100 + i}`, "working")));
  const list = page.locator("#session-list");
  const target = list.locator(".card-open").nth(15);
  await target.evaluate(el => el.scrollIntoView({ block: "center" }));
  const y = await list.evaluate(el => el.scrollTop);
  expect(y).toBeGreaterThan(0);
  await target.click();
  await expect.poll(() => f.attaches.length).toBe(1);
  if (via === "browser") await page.goBack();
  else await page.locator(desktop(info) ? "#inbox-home" : "#back-btn").click();
  await expect(list).toBeVisible({ timeout: 2500 });
  await expect(target).toBeFocused({ timeout: 2500 });
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(y);
  await refresh(page);
  await expect(target).toBeFocused();
  if (via === "browser") {
    await page.goForward();
    await expect(list).toBeVisible();
  }
  expect(f.input).toEqual([]);
  expect(f.attaches).toHaveLength(1);
});

test("a delayed review cannot acknowledge a later request with the same name", async ({ page }, info) => {
  const f = await open(page, [session("same", "needs-input", { unseen: true })]);
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const earlier = { ...f.sessions[0]!.runtimeState, unseen: false, acknowledgedSequence: 3 };
  await page.route("**/api/agent-runtime-state/ack", async route => {
    pending.resolve();
    await release.promise;
    await route.fulfill({ json: { runtimeState: earlier } });
  });
  await row(page, "same").click();
  await pending.promise;
  const response = page.waitForResponse(r => r.url().endsWith("/agent-runtime-state/ack"));
  try {
    Object.assign(f.sessions[0]!.runtimeState, { state: "needs-input", transitionSequence: 4 });
    await refresh(page);
    await expect(brief(page, info).locator(".brief-kind").first()).toHaveText("Needs input");
  } finally { release.resolve(); }
  await (await response).finished();
  await expect(row(page, "same")).toHaveCount(1);
  await expect(brief(page, info).locator(".brief-kind").first()).toHaveText("Needs input");
  expect(f.writes).toEqual(["/api/agent-runtime-state/ack"]);
});

test("a failed review acknowledgement leaves the update queued and does not attach", async ({ page }, info) => {
  const f = await open(page, [session("same", "needs-input", { unseen: true })]);
  await page.route("**/api/agent-runtime-state/ack", route => route.fulfill({ status: 404, json: {} }));
  const response = page.waitForResponse(r => r.url().endsWith("/agent-runtime-state/ack"));
  await row(page, "same").click();
  expect((await response).status()).toBe(404);
  await expect(brief(page, info)).toContainText("Needs input");
  await expect(row(page, "same")).toHaveCount(1);
  expect(f.attaches).toEqual([]);
});

test("preview exposes the prompt above Next and preserves reading position on refresh", async ({ page }, info) => {
  await checkPreview(page, info, desktop(info) ? { width: 1280, height: 720 } : { width: 390, height: 844 });
});

test("preview exposes the prompt above Next when the desktop brief wraps", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop pane");
  await checkPreview(page, info, { width: 1100, height: 680 });
});

async function checkPreview(page: Page, info: TestInfo, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  const f = await open(page, [session("base", "working")]);
  await page.route("**/api/session-control/snapshot?*", route => route.fulfill({ json: {
    session: "ask", sessionId: "id-ask", text: "build output\n".repeat(20) + "Allow edit? (y/n)",
    capturedAt: new Date().toISOString(), cols: 80, rows: 24, truncated: false, freshness: "fresh",
  } }));
  f.sessions.push(session("ask", "needs-input", { minutes: 40 }), session("next", "needs-input"));
  await refresh(page);
  await row(page, "ask").click();
  const view = brief(page, info);
  const pre = view.locator("pre");
  await expect(pre).toContainText("Allow edit?");
  await expect(view.locator(".brief-next")).toBeVisible();
  await expect.poll(() => pre.evaluate(el => {
    const range = document.createRange();
    range.setStart(el.firstChild!, el.textContent!.indexOf("Allow edit?"));
    range.setEndAfter(el.firstChild!);
    const rect = range.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.left + 2, rect.bottom - 2));
  }), { timeout: 2000 }).toBe(true);
  await pre.evaluate(el => { el.scrollTop = 12; });
  f.sessions[1]!.runtimeState.changedAt = ago(55);
  await refresh(page);
  await expect(view.locator(".brief-where")).toContainText("55m");
  expect(await pre.evaluate(el => el.scrollTop)).toBe(12);
  expect(f.input).toEqual([]);
  expect(f.attaches).toEqual([]);
}

test("a brief explains the request and only explicit review acknowledges a request, without attaching or sending", async ({ page }, info) => {
  const f = await open(page, [
    session("reply", "needs-input", { unseen: true }),
    session("parent", "needs-input", { lastLine: "Which account?" }), session("child", "working", { parent: "parent" }),
  ]);
  await row(page, "parent").click();
  const view = brief(page, info);
  await expect(view.getByRole("heading", { name: "parent", exact: true })).toBeVisible();
  await expect(view.locator(".brief-kind")).toHaveText("Needs input");
  await expect(view).toContainText("a snapshot, not a verified question");
  await expect(view.locator("pre")).toHaveText("screen of id-parent\nWhich account <b>now</b>?");
  await expect(view.locator("pre b")).toHaveCount(0);
  await view.getByRole("button", { name: "Peek at child", exact: true }).click();
  await expect(page.locator("#session-inspector-title")).toHaveText("Inspect child");
  await page.locator("#session-inspector-close").click();
  await expect(view.getByRole("button", { name: "Peek at child", exact: true })).toBeFocused();
  await view.getByRole("button", { name: /^Next: reply/ }).click();
  await expect(view.getByRole("heading", { name: "reply", exact: true })).toBeVisible();
  await expect(row(page, "reply")).toHaveCount(0);
  await expect(view).toContainText("Needs input");
  expect(f.attaches).toEqual([]);
  expect(f.input).toEqual([]);
  expect(f.writes).toEqual(["/api/agent-runtime-state/ack"]);
  await view.getByRole("button", { name: "Open terminal", exact: true }).click();
  await expect.poll(() => f.attaches).toEqual(["reply"]);
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
});

test("an attention row keeps a one-click Open beside its review", async ({ page }, info) => {
  const f = await open(page, [session("reply", "needs-input", { unseen: true }), session("worker", "working")]);
  const card = page.locator("#session-list .needs-you .card");
  const openButton = card.getByRole("button", { name: "Open reply", exact: true });
  const box = (await openButton.boundingBox())!;
  if (!desktop(info)) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  // On a phone, Stop is in the review and never beside Open.
  await expect(card.locator(".kill-btn")).toBeVisible({ visible: desktop(info) });
  for (const control of desktop(info) ? [".organize-btn", ".kill-btn"] : [".organize-btn"]) {
    const other = (await card.locator(control).boundingBox())!;
    expect(other.x + other.width <= box.x || other.y + other.height <= box.y).toBe(true);
  }
  // A refresh rebuilds the row under the focused control.
  await openButton.focus();
  f.sessions = [...f.sessions, session("later", "needs-input", { unseen: true, minutes: 1 })];
  await refresh(page);
  await expect(names(page, ".needs-you")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Open reply", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Open reply", exact: true }).click();
  await expect.poll(() => f.attaches).toEqual(["reply"]);
  await expect(page.locator("#inbox-dialog")).toBeHidden();
});

test("a refresh cannot turn a focused Review into an Open action", async ({ page }) => {
  const f = await open(page, [session("checkout", "needs-input")]);
  const review = row(page, "checkout");
  const openButton = page.locator("#session-list").getByRole("button", { name: "Open checkout", exact: true });
  await review.focus();
  await expect(review).toBeFocused();
  f.sessions = [session("checkout", "working")];
  await refresh(page);
  await expect(review).toHaveCount(0);
  await expect(openButton).not.toBeFocused();
  await page.keyboard.press("Enter");
  expect(f.attaches).toEqual([]);
  await openButton.focus();
  f.sessions = [session("checkout", "needs-input")];
  await refresh(page);
  await expect(review).toHaveCount(1);
  await expect(openButton).toBeFocused();
});

test("reviewing the last filtered request keeps its answer visible", async ({ page }, info) => {
  test.skip(!desktop(info), "side pane");
  await open(page, [session("asks", "needs-input", { unseen: true })]);
  await page.locator('#dashboard-session-filter [data-session-card-view="need"]').click();
  await row(page, "asks").press("Enter");
  await expect(row(page, "asks")).toHaveCount(0);
  const view = brief(page, info);
  await expect(view.locator("pre")).toContainText("screen of id-asks");
  await expect(view.getByRole("heading", { name: "asks", exact: true })).toBeFocused();
  await page.locator("#dashboard-search").fill("other");
  await expect(view).toBeHidden();
});

test("a filtered selection closes when a refresh takes its row out of the filter", async ({ page }, info) => {
  test.skip(!desktop(info), "side pane");
  const f = await open(page, [session("asks", "needs-input", { lastLine: "Need sandbox account" }), session("beta", "needs-input")]);
  await row(page, "asks").click();
  const view = brief(page, info);
  // Without a filter, the pane stays on its outcome.
  f.sessions = [session("asks", "working", { lastLine: "Need sandbox account" }), f.sessions[1]!];
  await refresh(page);
  await expect(view).toContainText("asks no longer needs you");
  f.sessions = [session("asks", "needs-input", { lastLine: "Need sandbox account" }), f.sessions[1]!];
  await refresh(page);
  await page.locator("#dashboard-search").fill("sandbox");
  await expect(view.getByRole("heading", { name: "asks", exact: true })).toBeVisible();
  f.sessions = [session("asks", "needs-input", { lastLine: "Pick an account" }), f.sessions[1]!];
  await refresh(page);
  await expect(page.locator("#dashboard-search-status")).toHaveText("No matching sessions");
  await expect(view).toBeHidden();
});

test("Inbox distinguishes blocked and stalled reminders from actual decisions", async ({ page }) => {
  const owner = session("owner", "idle", { decisions: 1 });
  const plan = owner.continuation!;
  plan.openDecisions = 0;
  plan.state = "blocked";
  plan.records = [{ id: "record-1", summary: "blocked", openDecisions: 0 }];
  const f = await open(page, [owner]);
  const badge = page.locator("#session-list .continuation-badge");
  await expect(page.locator("#session-list .needs-you")).toHaveCount(0);
  await expect(badge).toHaveText("Plan blocked");
  plan.state = "stalled";
  await refresh(page);
  await expect(badge).toHaveText("Agent stalled");
  plan.state = "active";
  await refresh(page);
  await expect(page.locator("#session-list .needs-you")).toHaveCount(0);
  await expect(page.locator("#session-list .continuation-badge")).toHaveText("View plan");
  plan.state = "needs_decision";
  plan.openDecisions = 1;
  await refresh(page);
  await expect(page.locator("#session-list .needs-you .continuation-badge")).toHaveText("1 decision");
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
});

for (const route of ["brief", "replacement", "fallback"]) test(`Continue in terminal acknowledges only the blocked reminder: ${route}`, async ({ page }, info) => {
  test.skip(route !== "brief" && !desktop(info), "desktop navigation guards");
  if (route === "fallback") await page.route("**/inbox.bundle.js*", intercept => intercept.abort());
  const owner = session("owner", "idle", { decisions: 1 });
  const plan = owner.continuation!;
  plan.openDecisions = 0;
  plan.state = "blocked";
  plan.records = [{ id: "record-1", summary: "blocked", openDecisions: 0 }];
  const f = await open(page, [owner], null, route !== "fallback");
  const decision = { id: "reminder", reason: "no_progress_after_wake", scope: { kind: "step", id: "publish" } };
  const record = { id: "record-1", state: "active", revision: 7, goal: "Publish changes", owner: { sessionId: "id-owner" },
    steps: [{ id: "publish", title: "Publish", status: "failed", gate: "approved", rerun: "safe", after: [] }], items: [], decisions: [decision] };
  await page.route("**/api/continuations/v1/get?*", route => route.fulfill({ json: { record } }));
  const posts: unknown[] = [];
  const replaced = route === "replacement";
  await page.route("**/api/continuations/v1/decide", route => {
    posts.push(route.request().postDataJSON());
    Object.assign(decision, { acknowledgedAt: new Date().toISOString() });
    record.revision++;
    plan.state = "active";
    if (replaced) f.sessions = [session("owner", "idle", { id: "replacement" })];
    return route.fulfill({ json: { ok: true, record } });
  });
  const view = route === "brief" ? page.locator("#inbox-dialog") : page.locator("#session-list");
  if (route === "brief") {
    await page.locator("#inbox-recent").click();
    await view.getByRole("button", { name: /^owner/ }).click();
    await expect(view.locator(".brief-kind")).toContainText("Plan blocked");
  }
  await view.locator(".continuation-badge").click();
  await page.locator(".continuation-dialog").getByRole("button", { name: "Continue in terminal" }).click();
  expect(f.attaches).toEqual([]);
  await page.locator("dialog:not(.continuation-dialog)").getByRole("button", { name: "Continue in terminal" }).click();
  if (replaced) {
    await expect(page.locator("#inbox-status")).toContainText("no longer available");
    expect(f.attaches).toEqual([]);
  } else await expect.poll(() => f.attaches).toEqual(["owner"]);
  expect(posts).toEqual([expect.objectContaining({ action: "acknowledge", id: "record-1", decisionId: "reminder", expectRevision: 7 })]);
  expect(f.input).toEqual([]);
  expect(f.writes).toEqual(["/api/continuations/v1/decide"]);
  await expect(page.locator("#inbox-dialog")).toBeHidden();
});

test("a tap in the middle of a request row reviews it, clear of the Plan and Open buttons", async ({ page }, info) => {
  for (const width of desktop(info) ? [1280] : [320, 375, 430]) {
    await page.setViewportSize({ width, height: 800 });
    await open(page, [session("decides", "working", { decisions: 1 })]);
    const card = page.locator("#session-list .needs-you .card");
    const hit = () => card.evaluate(element => {
      const box = element.getBoundingClientRect();
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.getAttribute("data-action");
    });
    await expect(card.locator(".continuation-badge")).toBeVisible();
    await expect.poll(hit, `${width}px`).toBe("review-session");
  }
});

test("the brief opens the existing plan controls for its owner", async ({ page }, info) => {
  const f = await open(page, [session("decides", "working", { decisions: 1 })]);
  await row(page, "decides").click();
  const view = brief(page, info);
  await expect(view).toContainText("Move billing to the new provider");
  const plan = view.locator(".continuation-badge");
  await plan.click();
  const dialog = page.locator(".continuation-dialog");
  await expect(dialog.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Close plan details" }).click();
  await expect(plan).toBeFocused();
  expect(f.writes).toEqual([]);
});

test("a selected brief stays on its session when the request ends, the name is reused or the machine drops", async ({ page }, info) => {
  const f = await open(page, [session("alpha", "needs-input"), session("beta", "needs-input", { minutes: 5 })], [session("gamma", "needs-input")]);
  await expect(names(page, ".needs-you")).toHaveCount(3);
  await row(page, "alpha").click();
  const view = brief(page, info);
  await expect(view.getByRole("heading", { name: "alpha", exact: true })).toBeVisible();
  f.sessions = [session("alpha", "working"), f.sessions[1]!];
  await refresh(page);
  await expect(view).toContainText("no longer needs you");
  await expect(view.getByRole("heading", { name: "alpha", exact: true })).toBeVisible();
  // The same name with another UUID is another session.
  f.sessions = [session("alpha", "needs-input", { id: "replacement" }), f.sessions[1]!];
  await refresh(page);
  await expect(view).toContainText("This session is no longer available");
  await expect(view.getByRole("button", { name: "Open terminal", exact: true })).toBeDisabled();
  await expect(view.locator("pre")).toHaveCount(0);
  if (!desktop(info)) await view.getByRole("button", { name: "Close", exact: true }).click();
  await row(page, "gamma").click();
  await expect(view).toContainText("Laptop");
  await expect(view.getByRole("button", { name: "Open terminal", exact: true })).toBeEnabled();
  f.peerOnline = false;
  await refresh(page);
  await expect(view).toContainText("Laptop is not connected");
  await expect(view.getByRole("button", { name: "Open terminal", exact: true })).toBeDisabled();
  expect(f.attaches).toEqual([]);
});

test("a missing Plan or stale status does not resolve a request", async ({ page }, info) => {
  const f = await open(page, [session("decides", "needs-input", { decisions: 1 })]);
  await row(page, "decides").click();
  const view = brief(page, info);
  await expect(view).toContainText("Plan decision");
  f.sessions = [session("decides", "needs-input", { fresh: false })];
  await refresh(page);
  await expect(view).toContainText("Current status unavailable");
  await expect(view).not.toContainText("no longer needs you");
  const unavailable = session("decides", "working", { decisions: 1 });
  Object.assign(unavailable.continuation!, { state: "unavailable", unavailable: true, openDecisions: 0, records: [] });
  f.sessions = [unavailable];
  await refresh(page);
  await expect(view).toContainText("Plan unavailable");
  await expect(view).not.toContainText("no longer needs you");
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("the phone terminal identifies the machine for a reused session name", async ({ page }, info) => {
  test.skip(desktop(info), "phone terminal header");
  await page.route("**/api/info", route => route.fulfill({ json: { name: "Studio", version: "test" } }));
  await open(page, [session("checkout", "working")], [session("checkout", "working", { id: "peer-checkout" })]);
  for (const [machine, label] of [[PEER, "Laptop"], ["", "Studio"]] as const) {
    await page.locator(`#session-list .card-open[data-session="checkout"][data-machine="${machine}"]`).click();
    await expect(page.locator("#chip-label")).toHaveText("checkout");
    const host = page.locator("#header-machine-label");
    await expect(host).toHaveText(label);
    await expect(host).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#session-chip")).toHaveAccessibleDescription(`checkout ${label}`);
    await expect(page.locator("#session-chip")).toHaveAccessibleName(`Switch session checkout ${label}`);
    await expect(page.getByRole("main")).toHaveCount(1);
    const chrome = await new AxeBuilder({ page }).withRules(["label-content-name-mismatch", "landmark-main-is-top-level", "landmark-no-duplicate-main"]).analyze();
    expect(chrome.violations).toEqual([]);
    await expect(page.locator("#inbox-mobile")).toBeInViewport({ ratio: 1 });
    await page.locator("#back-btn").click();
  }
});

test("the terminal bar offers Inbox, review and an explicit next request", async ({ page }, info) => {
  const f = await open(page, [session("worker", "working"), session("asks", "needs-input", { minutes: 20 }), session("fails", "failed"), session("kid", "idle", { parent: "worker2" })]);
  await page.locator('#session-list .machine-group:not(.attention) .card-open[data-session="worker"]').click();
  await expect.poll(() => f.attaches).toEqual(["worker"]);
  const wide = desktop(info);
  const review = page.locator(wide ? "#inbox-review" : "#inbox-mobile");
  await expect(review).toBeVisible();
  // A new request changes the label, never the terminal.
  f.sessions = [...f.sessions, session("later", "needs-input", { minutes: 1 })];
  if (wide) await refresh(page);
  // Phones do not poll behind a terminal, so their button must not show a count that can go stale.
  if (wide) await expect(page.locator("#inbox-home")).toHaveText(/^Inbox\s*2$/);
  else await expect(page.locator("#inbox-mobile")).toHaveText("");
  expect(f.attaches).toEqual(["worker"]);
  await review.click();
  const dialog = page.locator("#inbox-dialog");
  await expect(dialog.getByRole("heading", { name: "worker", exact: true })).toBeVisible();
  await page.keyboard.type("yes");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(f.input).toEqual([]);
  if (wide) await page.locator("#inbox-next").click();
  else { await review.click(); await dialog.getByRole("button", { name: /^Open next: asks/ }).click(); }
  await expect.poll(() => f.attaches).toEqual(["worker", "asks"]);
  // Next cycles through every request instead of returning to the first one.
  if (wide) {
    await expect(page.locator("#inbox-next")).toContainText("later");
    await page.locator("#inbox-next").click();
    await expect.poll(() => f.attaches).toEqual(["worker", "asks", "later"]);
    await expect(page.locator("#inbox-next")).toContainText("asks");
    await page.locator("#inbox-home").click();
  } else await page.locator("#back-btn").click();
  await expect(page.locator("#sessions-view")).toHaveClass(/visible/);
  await expect(row(page, "asks")).toBeVisible();
});

test("a next target that disappears before the click opens nothing", async ({ page }, info) => {
  test.skip(!desktop(info), "terminal bar");
  const f = await open(page, [session("worker", "working"), session("asks", "needs-input")]);
  await page.locator('#session-list .card-open[data-session="worker"]').click();
  await expect.poll(() => f.attaches).toEqual(["worker"]);
  await expect(page.locator("#inbox-next")).toContainText("asks");
  f.sessions = [f.sessions[0]!, session("asks", "needs-input", { id: "other-uuid" })];
  // Keep the old label, as a click racing a refresh would see it.
  await page.evaluate(() => { const next = document.getElementById("inbox-next")!; next.dataset.sessionId = "id-gone"; next.click(); });
  await page.waitForTimeout(300);
  expect(f.attaches).toEqual(["worker"]);
});

test("the terminal bar keeps terminal focus and geometry stable", async ({ page }, info) => {
  test.skip(!desktop(info), "terminal bar");
  const f = await open(page, [session("worker", "working")]);
  await page.locator('#session-list .card-open[data-session="worker"]').click();
  await expect.poll(() => f.attaches).toEqual(["worker"]);
  const height = () => page.locator("#workspace-shell").evaluate(el => el.getBoundingClientRect().height);
  const before = await height();
  await expect(page.locator("#inbox-next")).toBeHidden();
  f.sessions = [f.sessions[0]!, session("a-very-long-session-name-that-does-not-fit-in-the-terminal-bar-of-a-narrow-desktop-window", "needs-input")];
  await refresh(page);
  await expect(page.locator("#inbox-next")).toBeVisible();
  expect(await height()).toBe(before);
  expect(await page.locator("#inbox-bar").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a working session in Recent changes is not an input request or a reviewable result", async ({ page }) => {
  const f = await open(page, [session("working", "working", { unseen: true })]);
  await page.locator("#inbox-recent").click();
  await page.locator("#inbox-dialog").getByRole("button", { name: /^working/ }).click();
  await expect(page.locator("#inbox-dialog .brief-kind").first()).toHaveText("Working");
  await expect(page.locator("#inbox-dialog .brief-next")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await refresh(page);
  expect(f.sessions[0]!.runtimeState.unseen).toBe(true);
  expect(f.writes).toEqual([]);
});

test("recent changes lists observed times and names what is missing", async ({ page }, info) => {
  const unknown = session("no-time", "idle"); delete (unknown.runtimeState as { changedAt?: string }).changedAt;
  const f = await open(page, [session("older", "working", { minutes: 90, output: 80 }), session("newer", "done", { minutes: 40, output: 2 }), session("partial", "working", { minutes: 95 }), unknown],
    [session("remote", "working", { minutes: 5 })]);
  await expect(page.locator("#session-list .card-open[data-session=remote]")).toBeVisible();
  await page.locator("#inbox-recent").click();
  const dialog = page.getByRole("dialog", { name: "Recent changes" });
  await expect(dialog).toContainText("does not record past events");
  await expect(dialog.locator(".recent-name")).toHaveText(["newer", "remote", "older", "partial", "no-time"]);
  await expect(dialog.getByRole("listitem").nth(0)).toContainText("Last output seen 2m ago");
  await expect(dialog.getByRole("listitem").nth(0)).toContainText("Status changed 40m ago");
  await expect(dialog.getByRole("listitem").nth(1)).toContainText("Output time not available from this machine");
  await expect(dialog.getByRole("listitem").nth(3)).toContainText("Output time unavailable");
  await expect(dialog.getByRole("listitem").nth(4)).toContainText("No time recorded");
  f.peerOnline = false;
  await refresh(page);
  await expect(dialog).toContainText("Laptop is not connected. Its sessions are not listed.");
  await dialog.getByRole("button", { name: /^newer/ }).click();
  await expect(page.locator("#inbox-dialog").getByRole("heading", { name: "newer", exact: true })).toBeVisible();
  await page.locator("#inbox-dialog").getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Recent changes" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#inbox-recent")).toBeFocused();
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
  if (desktop(info)) await expect(page.locator("#inbox-detail")).toBeHidden();
});

test("a failed preview keeps the last known line and says so", async ({ page }, info) => {
  const f = await open(page, [session("asks", "needs-input", { lastLine: "Continue?" })]);
  f.snapshotStatus = 503;
  await page.reload();
  await row(page, "asks").click();
  const view = brief(page, info);
  await expect(view).toContainText("Screen preview unavailable");
  await expect(view.locator("pre")).toHaveText("Continue?");
});

test("an input request cannot attach while its review is still loading", async ({ page }, info) => {
  const load = Promise.withResolvers<void>();
  const seen: string[] = [];
  await page.route("**/inbox.bundle.js*", async route => { await load.promise; await route.continue(); });
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [session("ready", "needs-input", { unseen: true })] } }));
  await page.routeWebSocket(/\/ws\/pty/, socket => { seen.push(socket.url()); });
  page.on("request", request => { if (request.url().includes("/agent-runtime-state/ack")) seen.push(request.url()); });
  await page.goto(server.baseUrl, { waitUntil: "domcontentloaded" });
  const ready = row(page, "ready");
  try {
    await expect(ready).toBeVisible();
    await expect(ready).toBeDisabled();
  } finally { load.resolve(); }
  expect(seen).toEqual([]);
  await ready.click();
  await expect(brief(page, info)).toContainText("Needs input");
  await expect.poll(() => seen).toHaveLength(1);
  expect(seen[0]).toContain("/agent-runtime-state/ack");
});

test("a focused terminal Plan cannot outlive its session", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop terminal bar");
  const f = await open(page, [session("decides", "working", { decisions: 1 })]);
  await row(page, "decides").click();
  await brief(page, info).getByRole("button", { name: "Open terminal", exact: true }).click();
  await expect.poll(() => f.attaches).toEqual(["decides"]);
  const badge = page.locator("#inbox-plan .continuation-badge");
  await badge.focus();
  await expect(badge).toBeFocused();
  f.sessions = [session("decides", "needs-input", { id: "replacement" })];
  await refresh(page);
  await expect(page.locator("#inbox-review")).toBeHidden();
  await expect(badge).toHaveCount(0);
  await expect(page.locator("#inbox-next")).toBeHidden();
  await expect(page.locator("#inbox-now")).toContainText("Reopen");
  expect(f.writes).toEqual([]);
});

test("desktop review navigation stays in the visible queue", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop detail pane");
  await page.setViewportSize({ width: 1440, height: 900 });
  const f = await open(page, [session("alpha", "needs-input", { minutes: 50 }), session("beta", "needs-input", { minutes: 35 }),
    session("gamma", "needs-input", { minutes: 30 }), session("checkout", "needs-input")], [session("checkout", "needs-input", { id: "peer-checkout" })]);
  await expect(row(page, "checkout")).toHaveCount(2);
  const view = brief(page, info);
  for (const name of ["alpha", "beta", "gamma"]) {
    await expect(view.getByRole("heading", { name, exact: true })).toBeVisible();
    // An empty value means "not current" to assistive technology.
    await expect(row(page, name)).toHaveAttribute("aria-current", "true");
    await expect(page.locator("#session-list .card-open[aria-current]")).toHaveCount(1);
    await view.locator(".brief-next").click();
  }
  const peer = row(page, "checkout").and(page.locator(`[data-machine="${PEER}"]`));
  await expect(peer).toHaveAccessibleName(/checkout.*Laptop/);
  await peer.press("Enter");
  await expect(view.locator("h2")).toBeFocused();
  const input = page.locator("#dashboard-search");
  await input.fill("alpha");
  await expect(view).toBeHidden();
  await row(page, "alpha").click();
  await expect(view).toBeVisible();
  await expect(view.locator(".brief-next")).toHaveCount(0);
  await input.fill("beta");
  await expect(view).toBeHidden();
  await input.fill("");
  await row(page, "beta").click();
  await page.locator('#dashboard-session-filter [data-session-card-view="fail"]').click();
  await expect(view).toBeHidden();
  expect(f.attaches).toEqual([]);
});

test("attention rows still open terminals when the Inbox module cannot load", async ({ page }) => {
  await page.route("**/inbox.bundle.js*", route => route.abort());
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [session("asks", "needs-input")] } }));
  await page.goto(server.baseUrl);
  await row(page, "asks").click();
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
});

test("Inbox stays accessible, compact and inside a narrow viewport", async ({ page }, info) => {
  const long = "a-long-session-name-without-any-natural-break-that-must-stay-readable-on-a-small-phone";
  if (!desktop(info)) await page.setViewportSize({ width: 320, height: 640 });
  await open(page, [session(long, "needs-input", { decisions: 2 }), session("fails", "failed"), session("finished", "done", { unseen: true }), session("worker", "working")]);
  const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  expect(await noOverflow()).toBe(true);
  await row(page, long).click();
  const view = brief(page, info);
  await expect(view.getByRole("heading", { name: "Move billing to the new provider", exact: true })).toBeVisible();
  await expect(view.getByText(long, { exact: true })).toBeVisible();
  await expect(view.locator("pre")).toContainText("screen of");
  expect(await view.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (!desktop(info)) {
    for (const button of await view.getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  const results = await new AxeBuilder({ page }).include(desktop(info) ? "#sessions-view" : "#inbox-dialog").analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(" ")}`)).toEqual([]);
});

const inventory = (page: Page, name: string) => page.locator(`#session-list .machine-group:not(.attention) .card-open[data-session="${name}"]`);
const everywhere = (page: Page, name: string) => page.locator(`#session-list .card[data-machine] .card-name-text`).filter({ hasText: new RegExp(`^${name}$`) });

const disclosure = (page: Page, name: string) => everywhere(page, name).locator("..").locator("button.delegation-sidebar-toggle");

test("Inbox disclosure hides even unread children, without acknowledging them or losing Next", async ({ page }, info) => {
  const f = await open(page, [session("parent", "needs-input", { minutes: 60, unseen: true }),
    session("waiting", "needs-input", { parent: "parent", unseen: true }), session("leaf", "working", { parent: "waiting" })]);
  const toggle = disclosure(page, "parent");
  await expect(row(page, "waiting")).toBeVisible();
  const press = () => desktop(info) ? toggle.click() : toggle.tap();
  await press();
  await expect(everywhere(page, "waiting")).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#session-summary")).toContainText("2 need you");
  if (desktop(info)) await expect(brief(page, info).locator(".brief-next")).toContainText("waiting");
  f.sessions.push(session("refresh", "working"));
  await refresh(page);
  await expect(inventory(page, "refresh")).toBeVisible();
  await expect(everywhere(page, "waiting")).toHaveCount(0);
  await press();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, "waiting")).toBeVisible();
  await expect(everywhere(page, "leaf")).toHaveCount(0);
  if (!desktop(info)) expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
  if (desktop(info)) {
    await press();
    await brief(page, info).locator(".brief-next").click();
    await expect(brief(page, info).locator("h2")).toHaveText("waiting");
    await expect.poll(() => f.writes).toEqual(["/api/agent-runtime-state/ack"]);
    expect(f.sessions[0]!.runtimeState.unseen).toBe(true);
    expect(f.attaches).toEqual([]);
  }
});

test("Inbox disclosure keeps folded requests in Needs you navigation without leaking other filters", async ({ page }, info) => {
  test.skip(!desktop(info), "side pane");
  const f = await open(page, [session("parent", "needs-input", { minutes: 60, unseen: true }),
    session("waiting", "needs-input", { parent: "parent", unseen: true }), session("finished", "done", { unseen: true })]);
  const view = brief(page, info);
  await page.locator('#dashboard-session-filter [data-session-card-view="need"]').click();
  await disclosure(page, "parent").click();
  await expect(row(page, "waiting")).toHaveCount(0);
  await expect(view.locator(".brief-next")).toContainText("waiting");
  await page.locator("#dashboard-search").fill("parent");
  await expect(view.locator(".brief-next")).toHaveCount(0);
  await page.locator("#dashboard-search").fill("");
  await view.locator(".brief-next").click();
  await expect(view.locator("h2")).toHaveText("waiting");
  await expect.poll(() => f.writes).toEqual(["/api/agent-runtime-state/ack"]);
  // Next cycles back to the still-unread parent, never to the filtered completion.
  await expect(view.locator(".brief-next")).toContainText("parent");
  expect(f.sessions[0]!.runtimeState.unseen).toBe(true);
  expect(f.attaches).toEqual([]);
  await view.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(row(page, "parent")).toBeFocused();
});

test("Inbox disclosure never inherits an inventory fold when a parent is promoted", async ({ page }) => {
  const f = await open(page, [session("parent", "working"), session("child", "working", { parent: "parent" })]);
  const toggle = disclosure(page, "parent");
  await toggle.click();
  await expect(inventory(page, "child")).toBeVisible();
  await toggle.click();
  await expect(inventory(page, "child")).toHaveCount(0);
  f.sessions[1] = session("child", "needs-input", { parent: "parent", unseen: true });
  await refresh(page);
  await expect(row(page, "child")).toBeVisible();
  f.sessions[0] = session("parent", "needs-input", { unseen: true });
  await refresh(page);
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child"]);
  expect(f.writes).toEqual([]);
});

test("Inbox disclosure folds only the selected mixed family on the first click", async ({ page }) => {
  const f = await open(page, ["a", "b"].flatMap(parent => [session(parent, "needs-input", { unseen: true }),
    session(parent + "-urgent", "needs-input", { parent, unseen: true }), session(parent + "-quiet", "working", { parent })]));
  const toggle = disclosure(page, "a");
  await expect(row(page, "a-urgent")).toBeVisible();
  await expect(row(page, "a-quiet")).toHaveCount(0);
  await expect(toggle).toHaveText("1 needs you · 1 working · 1 of 2 shown");
  await toggle.click();
  await expect(row(page, "a-urgent")).toHaveCount(0);
  await expect(row(page, "a")).toBeVisible();
  await expect(row(page, "b-urgent")).toBeVisible();
  await expect(page.locator("#session-summary")).toContainText("4 need you");
  await refresh(page);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(row(page, "a-urgent")).toBeVisible();
  await expect(row(page, "a-quiet")).toBeVisible();
  await expect(toggle).toHaveText("1 needs you · 1 working");
  await expect(row(page, "b-quiet")).toHaveCount(0);
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
});

test("Inbox disclosure keeps keyboard focus and closes a mixed family including its urgent row", async ({ page }, info) => {
  test.skip(!desktop(info), "keyboard focus");
  const f = await open(page, [session("parent", "needs-input", { unseen: true }), session("asking", "needs-input", { parent: "parent" }),
    session("helper", "working", { parent: "parent" })]);
  const toggle = disclosure(page, "parent");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.press("Enter");
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Space");
  await expect(names(page, ".needs-you")).toHaveText(["parent", "asking", "helper"]);
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Space");
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(names(page, ".needs-you")).toHaveText(["parent", "asking", "helper"]);
  // Moving on before the next frame must not let a delayed restore steal focus back.
  await toggle.evaluate(button => new Promise<void>(resolve => {
    (button as HTMLButtonElement).click();
    document.querySelector<HTMLInputElement>("#dashboard-search")!.focus();
    requestAnimationFrame(() => resolve());
  }));
  await expect(page.locator("#dashboard-search")).toBeFocused();
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Inbox disclosure only hides urgent grandchildren on explicit collapse", async ({ page }) => {
  await open(page, [session("parent", "needs-input"), session("middle", "working", { parent: "parent" }),
    session("urgent", "needs-input", { parent: "middle" })]);
  const toggle = disclosure(page, "parent");
  await expect(names(page, ".needs-you")).toHaveText(["parent", "urgent"]);
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent", "middle", "urgent"]);
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
});

test("Inbox disclosure never offers a toggle with no children in this section", async ({ page }, info) => {
  await open(page, [session("quiet", "idle"), session("urgent", "needs-input", { parent: "quiet" }),
    session("group", "needs-input"), session("helper", "working", { parent: "group" })]);
  await expect(row(page, "urgent")).toBeVisible();
  await expect(inventory(page, "quiet")).toBeVisible();
  await expect(disclosure(page, "quiet")).toHaveCount(0);
  await expect(everywhere(page, "quiet").locator("..").getByRole("img", { name: "1 child agent: 1 needs you" })).toBeVisible();
  await expect(disclosure(page, "group")).toBeVisible();
  if (!desktop(info)) await page.locator(".mobile-session-search > summary").click();
  const search = page.locator(desktop(info) ? "#dashboard-search" : "#mobile-search");
  await search.fill("group");
  await expect(disclosure(page, "group")).toHaveCount(0);
  await search.fill("");
  await expect(disclosure(page, "group")).toHaveAttribute("aria-expanded", "false");
});

test("a promoted parent takes its subtree into the Inbox and returns it as one unit", async ({ page }, info) => {
  if (!desktop(info)) await page.setViewportSize({ width: 320, height: 640 });
  const f = await open(page, [session("parent", "needs-input"), session("child", "working", { parent: "parent" }),
    session("grandchild", "idle", { parent: "child" }), session("other", "idle")]);
  const family = ["parent", "child", "grandchild"];
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
  for (const name of family) await expect(inventory(page, name)).toHaveCount(0);
  await page.locator("#session-list .needs-you .delegation-sidebar-toggle").click();
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child"]);
  await page.locator('#session-list .needs-you .card:has([data-session="child"]) .delegation-sidebar-toggle').click();
  await expect(names(page, ".needs-you")).toHaveText(family);
  await expect(page.locator("#session-list .needs-you .sub-session-card")).toHaveCount(2);
  await expect(names(page, ".machine-group:not(.attention)")).toHaveText(["other"]);
  for (const name of [...family, "other"]) await expect(everywhere(page, name)).toHaveCount(1);
  await expect(page.locator("#session-summary")).toContainText("4 sessions across 1 machine · 1 need you");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  f.sessions[0]!.runtimeState.state = "idle";
  await refresh(page);
  await expect(page.locator("#session-list .attention")).toHaveCount(0);
  await expect(names(page, ".machine-group:not(.attention)")).toHaveText([...family, "other"]);
  for (const name of [...family, "other"]) await expect(everywhere(page, name)).toHaveCount(1);
  expect(f.attaches).toEqual([]);
});

test("a child with its own request keeps its row and Next; contextual children add no count or stop", async ({ page }, info) => {
  const f = await open(page, [session("parent", "needs-input", { minutes: 1, unseen: true }), session("child", "needs-input", { parent: "parent" }),
    session("sibling", "working", { parent: "parent" })]);
  // An automatically visible request makes this family collapsible on the first click.
  await expect(page.locator("#session-list .ready-review")).toHaveCount(0);
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child"]);
  await expect(row(page, "child")).toBeVisible();
  await expect(page.locator("#session-summary")).toContainText("· 2 need you");
  if (desktop(info)) await expect(brief(page, info).getByRole("heading", { name: "child", exact: true })).toBeVisible();
  const toggle = disclosure(page, "parent");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#session-summary")).toContainText("· 2 need you");
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child", "sibling"]);
  expect(f.writes).toEqual([]);
  // A contextual child keeps its one-click terminal Open.
  await page.locator('#session-list .needs-you .card-terminal[data-session="sibling"]').click();
  await expect.poll(() => f.attaches).toEqual(["sibling"]);
  if (desktop(info)) {
    await expect(page.locator("#inbox-home")).toHaveText(/^Inbox\s*2$/);
    await expect(page.locator("#inbox-next")).toContainText("child");
  } else {
    await page.locator("#inbox-mobile").click();
    await expect(page.locator("#inbox-dialog").getByRole("button", { name: /^Open next: child/ })).toBeVisible();
  }
});

test("an automatically visible child can expand its own subtree without revealing siblings", async ({ page }) => {
  await open(page, [session("parent", "needs-input"), session("child", "needs-input", { parent: "parent" }),
    session("grandchild", "working", { parent: "child" }), session("other", "working", { parent: "parent" })]);
  const toggle = page.locator('#session-list .needs-you .card:has([data-session="child"]) .delegation-sidebar-toggle');
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child"]);
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child", "grandchild"]);
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child"]);
});

test("the selected family member is the only current row, also after its review", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop detail pane");
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, [session("asks", "needs-input"), session("one", "needs-input", { unseen: true, parent: "asks" }),
    session("two", "needs-input", { unseen: true, parent: "asks" }), session("quiet", "idle", { parent: "asks" })]);
  const toggle = page.locator("#session-list .attention button.delegation-sidebar-toggle");
  await toggle.click();
  await toggle.click();
  await expect(names(page, ".needs-you")).toHaveCount(4);
  const current = page.locator("#session-list .card-open[aria-current]");
  for (const name of ["one", "two", "quiet", "asks"]) {
    await row(page, name).click();
    await expect(brief(page, info).getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(current).toHaveCount(1);
    await expect(current).toHaveAttribute("data-session", name);
  }
});

test("filters and search show contextual children only where they match", async ({ page }, info) => {
  await open(page, [session("parent", "needs-input"), session("child", "working", { parent: "parent" })]);
  await page.locator('#dashboard-session-filter [data-session-card-view="need"]').click();
  await expect(disclosure(page, "parent")).toHaveCount(0);
  await expect(names(page, "")).toHaveText(["parent"]);
  await page.locator('#dashboard-session-filter [data-session-card-view="need"]').click();
  await expect(disclosure(page, "parent")).toHaveAttribute("aria-expanded", "false");
  await disclosure(page, "parent").click();
  await expect(names(page, ".needs-you")).toHaveText(["parent", "child"]);
  await page.locator("#session-list .needs-you .delegation-sidebar-toggle").click();
  await expect(names(page, ".needs-you")).toHaveText(["parent"]);
  if (!desktop(info)) await page.locator(".mobile-session-search > summary").click();
  await page.locator(desktop(info) ? "#dashboard-search" : "#mobile-search").fill("child");
  await expect(page.locator("#session-list .card:not([hidden]) .card-name-text")).toHaveText(["child"]);
  // Shown alone, a family member still names its machine.
  await expect(page.locator("#session-list .needs-you .sub-session-card .machine-chip")).toBeVisible();
  await expect(page.locator("#session-list .needs-you")).toBeVisible();
});

test("a peer session that reuses a parent UUID claims no local children", async ({ page }) => {
  await open(page, [session("kid", "idle", { parent: "boss" })], [session("boss", "needs-input")]);
  await expect(names(page, ".needs-you")).toHaveText(["boss"]);
  await expect(inventory(page, "kid")).toBeVisible();
  await expect(everywhere(page, "kid")).toHaveCount(1);
});
