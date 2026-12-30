import { expect, test, type Page, type TestInfo } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { startTestServer, type TestServer } from "./helpers";

let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(async () => { await server?.close(); });

const PEER_ORIGIN = "https://studio.example.ts.net";
const PEER = "n-studio:2af8af29-c4fe-44f9-8a99-2a0e35952d74";
const started = Date.now();
const ago = (minutes: number) => new Date(started - minutes * 60_000).toISOString();
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };

interface Options { path?: string; parent?: string; ask?: [string, string]; line?: string; minutes?: number; plan?: "decides" | "active"; id?: string; seen?: boolean }
function session(name: string, state: string, { path = "/work/app", parent, ask, line = `${name} output`, minutes = 10, plan, id = `id-${name}`, seen = false }: Options = {}) {
  return {
    name, lastLine: line,
    identity: { wolfpackSessionId: id, agentKind: "pi", projectPath: path, createdAt: ago(minutes + 90),
      ...(parent && { parentSession: { wolfpackSessionId: `id-${parent}`, wolfpackSessionName: parent } }) },
    runtimeState: { state, authority: ask ? "program" : "manifest", source: ask ? "program-status" : "local-manifest", ...(ask && { inputKind: ask[0], message: ask[1] }),
      freshness: "fresh", stale: false, unseen: !seen && (state === "needs-input" || state === "done"), transitionSequence: 3, ...(seen && { acknowledgedSequence: 3 }), changedAt: ago(minutes) },
    ...(plan && { continuation: { state: plan === "decides" ? "needs_decision" : "active", headline: "Ship mobile", active: 1, paused: 0, openDecisions: plan === "decides" ? 1 : 0, unavailable: false,
      ...(plan === "decides" && { request: { decisionId: "decision-1", reason: "human_gate", text: "Publish", openedAt: ago(12) } }),
      records: [{ id: "record-1", summary: plan, openDecisions: plan === "decides" ? 1 : 0 }] } }),
  };
}
type Session = ReturnType<typeof session>;

/** Two machines, four projects. "app" is the same folder on both. */
const standard = (): Session[] => [
  session("lead", "idle", { plan: "decides" }),
  session("builder", "working", { parent: "lead", path: "/work/.worktrees/builder", minutes: 4 }),
  session("reviewer", "done", { parent: "lead", minutes: 20, line: "Two findings" }),
  session("solo", "working", { minutes: 7 }),
  session("shelf", "idle", { minutes: 400 }),
  session("intake", "needs-input", { path: "/work/shop", ask: ["question", "Which track?"], minutes: 6 }),
];
const elsewhere = (): Session[] => [
  session("deploy", "needs-input", { ask: ["permission", "Run migrate?"], minutes: 3 }),
  session("digest", "done", { path: "/work/zoo", minutes: 30, line: "Digest sent" }),
];

interface Fixture { planOwner?: string; childOpened?: (name: string) => void; local: Session[]; peer: Session[]; peerOnline: boolean; pending?: (() => void)[]; attaches: string[]; input: number; writes: { origin: string; path: string; body: Record<string, unknown> }[]; snapshots: string[]; planReads: number; revision: number }

async function openTree(page: Page, local = standard(), peer = elsewhere(), snapshot?: string): Promise<Fixture> {
  const f: Fixture = { local, peer, peerOnline: true, attaches: [], input: 0, writes: [], snapshots: [], planReads: 0, revision: 4 };
  page.on("request", request => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname.startsWith("/api/")) f.writes.push({ origin: url.origin, path: url.pathname, body: request.postDataJSON() });
  });
  await page.route("**/api/tailnet/v1/candidates", route => route.fulfill({ json: { candidates: peer.length
    ? [{ hostname: "studio.example.ts.net", tailnetNodeId: "n-studio", origin: PEER_ORIGIN, online: true }] : [] } }));
  await page.route(`${PEER_ORIGIN}/api/info`, route => route.fulfill({ status: 404, headers: cors }));
  await page.route(`${PEER_ORIGIN}/api/machine`, route => route.fulfill({ headers: cors, json: {
    protocol: { name: "wolfpack-machine", major: 1, minor: 0 },
    machine: { tailnetNodeId: "n-studio", installationId: PEER.split(":")[1], displayName: "Studio", origin: PEER_ORIGIN },
    wolfpack: { version: "test" }, capabilities: ["sessions", "terminal-websocket", "push-subscription"],
  } }));
  await page.route("**/api/sessions", route => {
    if (new URL(route.request().url()).origin !== PEER_ORIGIN) return route.fulfill({ json: { sessions: f.local } });
    return f.peerOnline ? route.fulfill({ headers: cors, json: { sessions: f.peer } }) : route.fulfill({ status: 500, headers: cors, json: {} });
  });
  await page.route("**/api/agent-runtime-state/ack", route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ headers: cors });
    const { sessionId, transitionSequence, keep } = route.request().postDataJSON();
    const list = new URL(route.request().url()).origin === PEER_ORIGIN ? f.peer : f.local;
    const { runtimeState } = list.find(entry => entry.identity.wolfpackSessionId === sessionId)!;
    Object.assign(runtimeState, keep === undefined ? { unseen: false, acknowledgedSequence: transitionSequence } : { laterSequence: keep ? transitionSequence : undefined });
    return route.fulfill({ headers: cors, json: { runtimeState } });
  });
  await page.route("**/api/session-control/snapshot?*", route => {
    const url = new URL(route.request().url()), id = url.searchParams.get("sessionId")!;
    f.snapshots.push(`${url.origin === PEER_ORIGIN ? "peer" : "local"}:${id}`);
    return route.fulfill({ headers: cors, json: { session: id, sessionId: id, text: snapshot ?? Array.from({ length: 80 }, (_, line) => `${id} line ${line}`).join("\n"),
      capturedAt: new Date().toISOString(), cols: 80, rows: 24, truncated: false, freshness: "fresh" } });
  });
  await page.route("**/api/continuations/v1/get?*", route => {
    f.planReads++;
    const decides = f.local.some(entry => entry.continuation?.openDecisions);
    return route.fulfill({ headers: cors, json: { record: { id: "record-1", state: "active", revision: f.revision, goal: "Ship mobile", owner: { sessionId: f.planOwner ?? "id-lead" }, items: [],
      steps: [{ id: "build", title: "Build it", gate: "approved", status: "succeeded", after: [] }, { id: "publish", title: "Publish", gate: "human", status: decides ? "pending" : "started", after: ["build"] }],
      decisions: decides ? [{ id: "decision-1", reason: "human_gate", scope: { kind: "step", id: "publish" }, openedAt: ago(12) }] : [] } } });
  });
  await page.route("**/api/continuations/v1/decide", route => {
    f.local = f.local.map(entry => entry.name === "lead" ? session("lead", "working", { plan: "active" }) : entry);
    f.revision++;
    return route.fulfill({ headers: cors, json: { record: {} } });
  });
  await page.routeWebSocket(/\/ws\/pty/, socket => socket.onMessage(message => {
    if (typeof message !== "string") { f.input++; return; }
    const data = JSON.parse(message);
    if (data.type === "input") f.input++;
    if (data.type !== "attach") return;
    const parentSession = new URL(socket.url()).searchParams.get("session")!;
    f.attaches.push(parentSession);
    f.childOpened = session => socket.send(JSON.stringify({ type: "sub_session_opened", parentSession, session }));
    const ready = () => {
      for (const type of ["attach_ack", "prefill_done", "pty_ready"]) socket.send(JSON.stringify({ type }));
    };
    if (f.pending) f.pending.push(ready);
    else ready();
  }));
  await page.goto(server.baseUrl);
  await expect(page.locator("#tree-start")).toBeVisible();
  return f;
}

async function open(page: Page, local = standard(), peer = elsewhere(), snapshot?: string): Promise<Fixture> {
  const f = await openTree(page, local, peer, snapshot);
  await page.getByRole("button", { name: "Project overview" }).click();
  await expect(page.locator("#workspace h1")).toBeVisible();
  if (peer.length) await expect(page.locator("#workspace").getByRole("button", { name: /^app.*Studio/ }).first()).toBeVisible();
  return f;
}

const desktop = (info: TestInfo) => info.project.name === "desktop";
const refresh = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const title = (page: Page) => page.locator("#workspace h1");
const review = (page: Page) => page.locator("#ws-pane #inbox-detail");
const question = (page: Page, text: string) => review(page).getByRole("heading", { name: text, exact: true });
const project = (page: Page, name: RegExp) => page.locator('#workspace [data-act="project"]').filter({ hasText: name });
const row = (page: Page, text: string) => page.locator("#ws-scroll .ws-row").filter({ hasText: text });
const tab = (page: Page, name: string) => page.locator("#ws-tabs").getByRole("button", { name, exact: true });
const side = (page: Page) => page.locator("#ws-side");
const inbox = (page: Page) => page.locator('#ws-nav [data-act="home"]');
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

const startParent = (page: Page, name: string) => page.locator("#tree-start").getByRole("button", { name: new RegExp(`^Open parent ${name}\\b`) });
const treeParent = (page: Page) => page.locator("#tree-title");

test("Tree opens only the chosen parent and leaves input there while reading a worker", async ({ page }, info) => {
  const f = await openTree(page, standard(), [], "worker <b>output</b>");
  expect(f.attaches).toEqual([]);
  expect(f.snapshots).toEqual([]);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  const panel = page.locator("#tree-panel");
  if (!desktop(info)) await page.locator("#tree-plan").click();
  await expect(panel).toContainText("Build it");
  if (desktop(info)) await page.locator("#desktop-terminal-container textarea").focus();
  await panel.getByRole("button", { name: /^Watch reviewer\b/ }).click();
  await expect(panel.locator("pre")).toHaveText("worker <b>output</b>");
  await expect(panel.locator("pre b")).toHaveCount(0);
  await expect(panel).toContainText("not live");
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  expect(f.snapshots).toContain("local:id-reviewer");
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
  if (desktop(info)) {
    await expect(page.locator("#desktop-terminal-container textarea")).toBeFocused();
    await page.keyboard.press("p");
    await expect.poll(() => f.input).toBe(1);
  }
  f.local = f.local.map(s => s.name === "reviewer" ? session("reviewer", "working", { id: "new", parent: "lead" }) : s);
  await refresh(page);
  await expect(panel.locator("pre")).toBeHidden();
  expect(f.snapshots).not.toContain("local:new");
  expect(f.attaches).toEqual(["lead"]);
});

test("Tree keeps a newly delegated worker passive, including its human request", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop sub-session notification");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  f.local.push(session("late", "needs-input", { parent: "lead", ask: ["question", "Which branch?"] }));
  f.childOpened!("late");
  await expect(page.locator("#tree-workers")).toContainText("late");
  await page.locator("#tree-inbox").click();
  await expect(page.locator("#tree-questions")).toContainText("Which branch?");
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
  await page.locator("#tree-questions button").filter({ hasText: "Which branch?" }).click();
  await expect(page.locator("#inbox-dialog")).toContainText("late");
  await expect.poll(() => f.writes.map(write => write.body.sessionId)).toEqual(["id-late"]);
  await page.keyboard.press("Escape");
  await page.locator("#tree-inbox").click();
  await expect(page.locator("#tree-questions")).toContainText("Which branch?");
  await expect(page.locator("#tree-questions")).toContainText("Seen, still waiting");
  expect(f.attaches).toEqual(["lead"]);
});

test("Tree keeps same-named worktrees and peer parents separate, including Inbox navigation", async ({ page }, info) => {
  const f = await openTree(page, [...standard(), session("other", "working", { path: "/else/app" })]);
  await expect(page.locator("#tree-parents")).toContainText("Studio");
  await expect(page.locator("#tree-parents h3")).toHaveCount(5);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  if (!desktop(info)) await page.locator("#tree-nav").click();
  const projects = page.locator("#tree-projects");
  await expect(projects.locator(".tree-folder")).toHaveCount(5);
  await projects.getByRole("button", { name: /^Open project app · else/ }).click();
  await expect(treeParent(page)).toContainText("other");
  await page.locator("#tree-inbox").click();
  await page.locator("#tree-questions button").filter({ hasText: "Publish" }).click();
  await page.locator("#inbox-dialog").getByRole("button", { name: "Open terminal", exact: true }).click();
  await expect(treeParent(page)).toContainText("lead");
  expect(f.attaches).not.toContain("builder");
  expect(f.attaches).not.toContain("reviewer");
  expect(f.writes).toEqual([]);
});

test("Tree opens a newly created parent with its own Plan and no automatic worker grid", async ({ page }) => {
  const f = await openTree(page, standard(), []);
  await page.route("**/api/projects", route => route.fulfill({ json: { projects: ["app"] } }));
  await page.route("**/api/settings", route => route.fulfill({ json: { effective: { cmds: ["shell"], agentCmd: "shell" } } }));
  await page.route("**/api/next-session-name**", route => route.fulfill({ json: { name: "fresh" } }));
  await page.route("**/api/create", route => {
    f.planOwner = "id-fresh";
    f.local.push(session("fresh", "working", { plan: "active" }), session("child", "working", { parent: "fresh" }));
    return route.fulfill({ json: { ok: true, session: "fresh", sessionId: "id-fresh" } });
  });
  await page.locator("#tree-start [data-action=new-session]").click();
  await page.getByRole("button", { name: "Open project app", exact: true }).click();
  await page.getByRole("button", { name: "Start shell" }).click();
  await expect(treeParent(page)).toContainText("fresh");
  if (!await page.locator("#tree-panel").isVisible()) await page.locator("#tree-plan").click();
  await expect(page.locator("#tree-progress")).toContainText("Plan of fresh");
  await expect(page.locator("#tree-progress")).toContainText("Build it");
  await expect(page.locator("#tree-workers")).toContainText("child");
  await expect.poll(() => f.attaches).toEqual(["fresh"]);
  expect(f.writes).toEqual([{ origin: new URL(server.baseUrl).origin, path: "/api/create",
    body: { project: "app", cmd: "shell", sessionName: "fresh" } }]);
});

test("Tree returns to Workspaces, including after reload", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  if (!desktop(info)) await page.locator("#tree-nav").click();
  await page.getByRole("navigation", { name: "Projects and workspaces" }).getByRole("button", { name: "All workspaces" }).click();
  await expect(page.getByRole("region", { name: "Workspaces" }).getByRole("heading", { name: "Workspaces", exact: true })).toBeVisible();
  await expect(page.locator("#tree-resume")).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!history.state?.wolfpackTerminal)).toBe(false);
  await page.reload();
  await expect(page.locator("#tree-resume")).toContainText("lead");
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
});

test("Tree rejects a different Plan owner and dismisses Inbox only on the exposed terminal", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  f.planOwner = "id-solo";
  await startParent(page, "lead").click();
  const terminal = page.locator("#desktop-terminal-container.hydrated canvas");
  await expect(terminal).toBeVisible();
  if (!desktop(info)) await page.locator("#tree-plan").click();
  await expect(page.locator("#tree-progress")).toContainText("Plan details unavailable");
  await expect(page.locator("#tree-progress")).not.toContainText("Build it");
  await page.locator("#tree-inbox").click();
  await expect(terminal).toBeInViewport({ ratio: 1 });
  const box = (await terminal.boundingBox())!;
  const dialog = (await page.locator("#tree-requests").boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + 16;
  expect(y).toBeLessThan(dialog.y);
  if (desktop(info)) await page.mouse.click(x, y);
  else await page.touchscreen.tap(x, y);
  await expect(page.locator("#tree-requests")).toBeHidden();
  await expect(page.locator("#desktop-terminal-container textarea")).toBeFocused();
  expect(f.attaches).toEqual(["lead"]);
  expect(f.writes).toEqual([]);
  expect(f.input).toBe(0);
});

test("Tree asks for an explicit parent if a remembered session was replaced", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  await startParent(page, "solo").click();
  await expect(treeParent(page)).toContainText("solo");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  const projects = async () => { if (!desktop(info)) await page.locator("#tree-nav").click(); };
  await projects();
  await page.locator("#tree-projects").getByRole("button", { name: "Open project shop" }).click();
  await expect(treeParent(page)).toContainText("intake");
  f.local.find(row => row.name === "solo")!.identity.wolfpackSessionId = "replacement";
  await projects();
  await refresh(page);
  await page.locator("#tree-projects").getByRole("button", { name: "Choose parent in app" }).click();
  await expect(page.locator("#tree-projects [data-id=replacement]")).toBeVisible();
  await expect(treeParent(page)).toContainText("intake");
  expect(f.attaches).toEqual(["solo", "intake"]);
  await page.locator("#tree-projects [data-id=replacement]").click();
  await expect(treeParent(page)).toContainText("solo");
  // The old desktop terminal may still be parked. The replacement needs a fresh viewer.
  await expect.poll(() => f.attaches).toEqual(["solo", "intake", "solo"]);
});

test("Tree controls expose visible labels and keyboard navigation", async ({ page }, info) => {
  const f = await openTree(page);
  const check = async (...selectors: string[]) => {
    const audit = new AxeBuilder({ page });
    for (const selector of selectors) audit.include(selector);
    expect((await audit.analyze()).violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
  };
  await check("#tree-start");
  await startParent(page, "lead").press("Enter");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  if (!desktop(info)) await page.locator("#tree-plan").click();
  await expect(page.locator("#tree-progress")).toContainText("Build it");
  await check("#tree-bar", "#tree-panel", ...desktop(info) ? ["#tree-rail"] : []);
  await page.locator("#tree-inbox").press("Enter");
  await check("#tree-requests");
  await page.keyboard.press("Escape");
  await expect(page.locator("#tree-inbox")).toBeFocused();
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
});

test("Tree exposes search, overview and All sessions without attaching", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  if (!desktop(info)) await page.locator(".mobile-session-search summary").click();
  const input = page.locator(desktop(info) ? "#dashboard-search" : "#mobile-search");
  await input.fill("lead");
  await page.locator('#session-list [data-session="lead"].card-open').first().click();
  await expect(question(page, "Publish")).toBeVisible();
  if (!desktop(info)) await page.locator("#ws-tabs .ws-back").click();
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await expect(page.locator("#tree-start")).toBeVisible();
  await page.locator("#tree-start [data-act=sessions]").click();
  await expect(page.locator("#session-list")).toBeVisible();
  await page.locator("#inbox-projects").click();
  await expect(page.locator("#tree-start")).toBeVisible();
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Tree switches projects by exact folder, restores each parent, and never opens a replacement", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  await startParent(page, "solo").click();
  const projects = page.locator("#tree-projects");
  const choose = async (name: string) => {
    if (!await projects.isVisible()) await page.locator("#tree-nav").click();
    await projects.getByRole("button", { name: new RegExp(`^Open project ${name}\\b`) }).click();
  };
  await expect(treeParent(page)).toContainText("solo");
  await choose("shop");
  await expect(treeParent(page)).toContainText("intake");
  await choose("app");
  await expect(treeParent(page)).toContainText("solo");
  await expect(page.locator("#tree-panel")).not.toContainText("Build it");
  await expect.poll(() => f.attaches.includes("intake")).toBe(true);
  expect(f.attaches).not.toContain("builder");
  if (!desktop(info)) await expect(page.locator("#tree-projects")).toBeHidden();
  await page.reload();
  await expect(page.locator("#tree-start")).toBeVisible();
  await expect(page.locator("#tree-resume")).toContainText("solo");
  const visits = f.attaches.length;
  f.local = f.local.map(s => s.name === "solo" ? session("solo", "idle", { id: "replacement" }) : s);
  await refresh(page);
  await expect(page.locator("#tree-resume")).toBeHidden();
  expect(f.attaches).toHaveLength(visits);
});

test("desktop opens the project of the first request, with its review and its Plan side by side", async ({ page }, info) => {
  test.skip(!desktop(info), "three columns");
  const f = await open(page);
  await expect(title(page)).toHaveText("app");
  await expect(question(page, "Publish")).toBeVisible();
  await expect(review(page).getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(side(page)).toContainText("Ship mobile");
  await expect(side(page)).toContainText("Plan of lead");
  await expect(side(page).locator('[data-state="waiting"]')).toContainText("Publish");
  // The Plan beside the review is context. Only the review and the Full Plan can decide.
  await expect(side(page).getByRole("button")).toHaveText(["Full Plan"]);
  const [main, aside] = [(await review(page).boundingBox())!, (await side(page).boundingBox())!];
  expect(aside.x).toBeGreaterThanOrEqual(main.x + main.width);
  // One project for each exact folder on each machine, with its own counts.
  await expect(project(page, /./)).toHaveText([/^app.*1 needs you · 2 working · 1 done · 1 idle$/, /^app Studio1 needs you$/, /^shop.*1 needs you$/, /^zoo Studio1 done$/]);
  await expect(inbox(page)).toContainText("3 need you");
  // A compact family: the lead, its folded children, and one fold for quiet work.
  await expect(page.locator("#ws-nav .ws-session")).toHaveText([/^lead/, /^solo/]);
  await expect(page.locator("#ws-nav .ws-fold")).toHaveText(["1 working · 1 done", "1 quiet session"]);
  await page.locator("#ws-nav .ws-fold").first().click();
  await expect(page.locator("#ws-nav .ws-session")).toHaveText([/^lead/, /^builder/, /^reviewer/, /^solo/]);
  expect(await overflow(page)).toBe(0);
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
});

test("looking through projects, sessions and screens never marks anything as seen, attaches or types", async ({ page }, info) => {
  const f = await open(page);
  if (!desktop(info)) await project(page, /^shop/).click();
  else for (const name of [/^app Studio/, /^zoo/, /^shop/]) await project(page, name).click();
  await expect(question(page, "Which track?")).toBeVisible();
  for (const name of ["Terminals", "Activity", "Overview"]) await tab(page, name).click();
  await refresh(page);
  await expect(question(page, "Which track?")).toBeVisible();
  if (desktop(info)) await expect(inbox(page)).toContainText("3 need you");
  expect(f.local.find(entry => entry.name === "intake")!.runtimeState.unseen).toBe(true);
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
  expect(f.input).toBe(0);
});

test("only Mark as seen or an explicit review acknowledges a request, on its own machine", async ({ page }, info) => {
  const f = await open(page);
  await project(page, /^app Studio/).click();
  await expect(question(page, "Run migrate?")).toBeVisible();
  await expect(review(page).getByRole("button", { name: "Keep for later" })).toHaveCount(0);
  await review(page).getByRole("button", { name: "Mark as seen" }).click();
  await expect(review(page)).toContainText("Seen, still waiting");
  await expect(review(page).getByRole("button", { name: "Mark as seen" })).toHaveCount(0);
  expect(f.writes).toEqual([{ origin: PEER_ORIGIN, path: "/api/agent-runtime-state/ack", body: { sessionId: "id-deploy", transitionSequence: 3 } }]);
  await review(page).getByRole("button", { name: "Keep for later" }).click();
  await expect(review(page).getByRole("button", { name: "Remove from Later" })).toBeVisible();
  // The Inbox lists it once, folded, and no longer counts it.
  await (desktop(info) ? inbox(page) : page.locator("#ws-tabs .ws-back")).click();
  await expect(title(page)).toHaveText("2 need you");
  await expect(row(page, "Run migrate?")).toHaveCount(0);
  await page.getByRole("button", { name: "1 seen or kept for later" }).click();
  await expect(row(page, "Run migrate?")).toHaveCount(1);
  // Opening a request row from the Inbox is an explicit review.
  await row(page, "Which track?").click();
  await expect(title(page)).toHaveText("shop");
  await expect.poll(() => f.writes.map(write => write.body.sessionId)).toEqual(["id-deploy", "id-deploy", "id-intake"]);
  expect(f.attaches).toEqual([]);
});

test("a Plan decision is approved in place after its confirmation, and offers no Later", async ({ page }, info) => {
  const f = await open(page);
  if (!desktop(info)) await row(page, "Publish").click();
  const approve = review(page).getByRole("button", { name: "Approve", exact: true });
  await expect(approve).toBeVisible();
  await expect(review(page).getByRole("button", { name: /later|Mark as seen/i })).toHaveCount(0);
  await approve.evaluate(node => { node.dataset.same = "yes"; });
  await refresh(page);
  await expect(approve).toHaveAttribute("data-same", "yes");
  await approve.click();
  await expect(page.locator("#app-dialog-confirm")).not.toBeFocused();
  await page.locator("#app-dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(approve).toBeFocused();
  expect(f.writes).toEqual([]);
  await approve.click();
  await page.locator("#app-dialog-confirm").click();
  await expect(review(page)).toContainText("no longer needs you");
  expect(f.writes.map(write => write.body)).toEqual([expect.objectContaining({ id: "record-1", decisionId: "decision-1", action: "approve", expectRevision: 4 })]);
  if (desktop(info)) {
    await expect(side(page)).toContainText("Revision 5");
    await expect(project(page, /^app/).first()).toContainText("3 working · 1 done · 1 idle");
  }
  expect(f.input).toBe(0);
});

for (const change of ["removed", "replaced", "all gone"]) test(`a confirmation cannot approve when its project disappears: ${change}`, async ({ page }, info) => {
  const f = await open(page, [session("lead", "idle", { plan: "decides" }), session("far", "idle", { path: "/work/far" })], []);
  if (!desktop(info)) await row(page, "Publish").click();
  const approve = review(page).getByRole("button", { name: "Approve", exact: true });
  await approve.click();
  const confirm = page.locator("#app-dialog-confirm");
  await expect(confirm).toBeVisible();
  f.local = change === "all gone" ? [] : f.local.slice(1);
  if (change === "replaced") f.local.push(session("lead", "idle", { id: "id-other", path: "/work/other" }));
  await refresh(page);
  if (change === "all gone") await expect(page.locator(".zero-session-card")).toBeVisible();
  else await expect(page.locator("#ws-before .ws-calm")).toContainText("No live sessions");
  await confirm.click();
  await expect(confirm).toBeHidden();
  await expect(review(page).locator(".continuation-inline")).toHaveCount(0);
  expect(f.writes).toEqual([]);
});

test("Next leads to the project of the next request, and Back returns to the previous one", async ({ page }, info) => {
  await open(page);
  if (!desktop(info)) await row(page, "Publish").click();
  await expect(question(page, "Publish")).toBeVisible();
  await review(page).getByRole("button", { name: /^Next: Which track/ }).click();
  await expect(title(page)).toHaveText("shop");
  await expect(question(page, "Which track?")).toBeFocused();
  await page.goBack();
  await expect(title(page)).toHaveText("app");
  await expect(question(page, "Publish")).toBeVisible();
});

test("a quiet project shows its work and results, and opens nothing by itself", async ({ page }, info) => {
  const f = await open(page, [session("lead", "working", { plan: "active", line: "Writing the announcement" }), session("report", "done", { minutes: 22, line: "No lost messages" }), session("asked", "needs-input", { seen: true })], []);
  if (!desktop(info)) {
    await expect(title(page)).toHaveText("Nothing needs you");
    await expect(row(page, "report")).toContainText("No lost messages");
    await project(page, /^app/).click();
  }
  await expect(page.locator("#ws-before .ws-calm")).toHaveText("Nothing in app needs you. 1 session is working.");
  await expect(review(page)).toBeHidden();
  await expect(page.locator("#ws-before h2")).toHaveText(["Seen or kept for later", "In progress", "Results"]);
  expect(f.snapshots).toEqual([]);
  if (desktop(info)) await expect(side(page)).toContainText("1 of 2 done");
  // Selected work opens in its own place, and closing it returns to its row.
  await row(page, "lead").click();
  await expect(question(page, "lead")).toBeFocused();
  await expect(page.locator("#ws-after h2")).toHaveText(["Results"]);
  await review(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(review(page)).toBeHidden();
  await expect(row(page, "lead")).toBeFocused();
  expect(f.writes).toEqual([]);
});

test("project tabs stay clear of New session at the narrow desktop breakpoint", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop tabs");
  await page.setViewportSize({ width: 769, height: 750 });
  await open(page, [session("lead", "working", { path: "/work/project-with-a-long-name" })], []);
  const action = page.locator("#ws-head .ws-action");
  const last = tab(page, "Activity");
  await expect(last).toBeVisible();
  const a = (await action.boundingBox())!, b = (await last.boundingBox())!;
  expect(b.x + b.width <= a.x || b.y >= a.y + a.height).toBe(true);
  await last.click();
  await expect(last).toHaveAttribute("aria-current", "page");
});

test("dark Workspace separates navigation, reading surface and grouped rows", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page);
  if (desktop(info)) await inbox(page).click();
  const [rail, canvas, list] = await page.locator("#ws-rail, #ws-scroll, #ws-before > .ws-rows").evaluateAll(nodes => nodes.map(node => {
    const css = getComputedStyle(node);
    return { background: css.backgroundColor, edge: css.borderRightWidth };
  }));
  expect(list!.edge).toBe("1px");
  expect(new Set([rail!.background, canvas!.background, list!.background]).size).toBe(3);
  expect([rail, canvas, list].map(panel => panel!.background)).not.toContain("rgba(0, 0, 0, 0)");
});

test("Workspace wraps snapshots without changing terminal text, focus, or session state", async ({ page }, info) => {
  const phone = !desktop(info);
  if (phone) await page.setViewportSize({ width: 320, height: 640 });
  const text = `❯ Inspect the output\n$ bun test\n  ✓ <button>literal</button>\n• ${"unbroken".repeat(40)}\n${"row\n".repeat(10)}last prompt`;
  const terminalText = "row\n".repeat(21) + text;
  const f = await open(page, standard(), [], terminalText);
  if (phone) await row(page, "Publish").click();
  const cell = page.locator(".ws-cell").first();
  for (const panel of [review(page), cell]) {
    if (panel === cell) await tab(page, "Terminals").click();
    const shown = panel === cell ? terminalText : "row\n" + text;
    const output = panel.locator("pre[tabindex]").last();
    const wrap = panel.getByRole("button", { name: "Wrap lines" });
    await expect(output).toContainText("last prompt");
    expect(await output.textContent()).toBe(shown);
    await expect(output.locator("button")).toHaveCount(0);
    await expect(wrap).toHaveAttribute("aria-pressed", "true");
    await expect(output).toHaveCSS("white-space", "pre-wrap");
    const horizontal = () => output.evaluate(node => node.scrollWidth - node.clientWidth);
    const atBottom = () => output.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
    expect(await horizontal()).toBe(0);
    expect(await atBottom()).toBeLessThan(2);
    const reads = f.snapshots.length;
    await wrap.press("Space");
    await expect(wrap).toBeFocused();
    await expect(wrap).toHaveAttribute("aria-pressed", "false");
    expect(await horizontal()).toBeGreaterThan(0);
    expect(await output.textContent()).toBe(shown);
    await wrap.press("Enter");
    expect(await atBottom()).toBeLessThan(2);
    expect(await horizontal()).toBe(0);
    expect(f.snapshots).toHaveLength(reads);
  }
  if (phone) await expect(page.getByRole("button", { name: "Open terminal lead" })).toBeInViewport({ ratio: 1 });
  const output = cell.locator("pre");
  await cell.getByRole("button", { name: "Wrap lines" }).click();
  await output.evaluate(node => { node.scrollTop = 30; node.scrollLeft = 60; });
  expect(await output.evaluate(node => [node.scrollTop, node.scrollLeft])).toEqual([30, 60]);
  await page.getByRole("button", { name: "Pin lead" }).click();
  await expect(output).toHaveCSS("white-space", "pre");
  expect(await output.evaluate(node => [node.scrollTop, node.scrollLeft])).toEqual([30, 60]);
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
  expect(f.input).toBe(0);
});

test("terminals follow the selection beside pinned ones, with bounded reads and an explicit open", async ({ page }, info) => {
  const f = await open(page);
  if (!desktop(info)) await project(page, /^app/).first().click();
  await tab(page, "Terminals").click();
  const cells = page.locator(".ws-cell"), chip = (name: string) => page.locator(".ws-chip").filter({ hasText: name });
  await expect(cells).toHaveCount(1);
  await expect(cells.locator("strong")).toHaveText(["lead"]);
  await expect(cells.locator("pre")).toContainText("id-lead line 79");
  await expect(cells.locator("pre")).not.toContainText("id-lead line 39\n");
  await expect(cells.locator(".ws-note")).toContainText("not live");
  await page.getByRole("button", { name: "Pin lead" }).click();
  await chip("solo").click();
  await expect(cells.locator("strong")).toHaveText(["solo", "lead"]);
  await chip("builder").click();
  await expect(cells.locator("strong")).toHaveText(["builder", "lead"]);
  expect(f.snapshots.filter(id => !/id-(lead|solo|builder)$/.test(id))).toEqual([]);
  // A pin stays for the visit and names where it lives.
  if (!desktop(info)) await page.goBack();
  await project(page, /^app Studio/).click();
  await tab(page, "Terminals").click();
  await expect(cells.locator("strong")).toHaveText(["deploy", "lead"]);
  await expect(cells.nth(1).locator("small")).toContainText("Idle · app · ");
  // A closed session keeps its pin by name and is never replaced by another one.
  f.local = [...f.local.filter(entry => entry.name !== "lead"), session("lead", "idle", { id: "replacement" })];
  await refresh(page);
  await expect(cells.nth(1).locator(".ws-state")).toHaveText("Closed or replaced");
  await expect(cells.nth(1).getByRole("button", { name: /Open terminal/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Unpin lead" }).click();
  await expect(cells).toHaveCount(1);
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
  await page.getByRole("button", { name: "Open terminal deploy" }).click();
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await expect.poll(() => f.attaches).toEqual(["deploy"]);
});

test("pins are limited, and Open as grid uses the existing grid only on request", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop grid");
  const f = await open(page, ["one", "two", "three", "four", "five"].map(name => session(name, "working")), []);
  await tab(page, "Terminals").click();
  for (const name of ["one", "two", "three"]) {
    await page.locator(".ws-chip").filter({ hasText: name }).click();
    await page.getByRole("button", { name: `Pin ${name}` }).click();
  }
  await page.locator(".ws-chip").filter({ hasText: "four" }).click();
  await expect(page.locator(".ws-cell")).toHaveCount(4);
  await expect(page.getByRole("button", { name: "Pin four" })).toBeDisabled();
  await page.getByRole("button", { name: "Unpin three" }).click();
  await expect(page.locator(".ws-cell")).toHaveCount(3);
  expect(f.attaches).toEqual([]);
  await page.getByRole("button", { name: "Open as grid" }).click();
  await expect(page.locator("#desktop-grid-container .grid-cell")).toHaveCount(3);
  await expect.poll(() => [...new Set(f.attaches)].sort()).toEqual(["four", "one", "two"]);
});

async function enterTerminal(page: Page, info: TestInfo, sessions: Session[]) {
  const f = await open(page, sessions, []);
  if (!desktop(info)) await project(page, /^app/).click();
  if (sessions[0]!.runtimeState.state === "idle") await page.locator("#ws-scroll .ws-fold").click();
  await row(page, "lead").first().click();
  await review(page).getByRole("button", { name: "Open terminal" }).click();
  await expect(page.locator("#desktop-terminal-container canvas")).toBeVisible();
  await expect(page.locator("#terminal-view")).not.toHaveClass(/swiping/);
  await expect.poll(() => f.attaches).toEqual(["lead"]);
  return f;
}

test("a terminal tap closes the reopened drawer after a full swipe with no closing transition", async ({ page }, info) => {
  test.skip(desktop(info), "phone drawer");
  const f = await enterTerminal(page, info, [session("lead", "working")]);
  const chip = page.locator("#session-chip"), drawer = page.locator("#session-drawer");
  await chip.tap();
  await expect(drawer).toHaveClass(/open/);
  await drawer.evaluate(async target => {
    await Promise.all(target.getAnimations().map(animation => animation.finished));
    for (const type of ["touchstart", "touchmove", "touchend"]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = [{ clientX: 100, clientY: type === "touchstart" ? 400 : 5 }];
      Object.assign(event, { touches: type === "touchend" ? [] : touches, changedTouches: touches });
      target.dispatchEvent(event);
      target.getBoundingClientRect();
    }
  });
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#drawer-backdrop")).toBeHidden();
  await chip.tap();
  await expect(drawer).toHaveClass(/open/);
  await drawer.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
  await expect(page.locator("#drawer-backdrop")).toBeVisible();
  const box = (await page.locator("#desktop-terminal-container canvas").boundingBox())!;
  await page.touchscreen.tap(box.x + 12, box.y + box.height - 18);
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#desktop-terminal-container textarea")).toBeFocused();
  expect(f.input).toBe(0);
  expect(f.attaches).toEqual(["lead"]);
});

for (const via of ["tap", "drag"]) test(`mobile drawer dots follow runtime status, not the current terminal, after ${via}`, async ({ page }, info) => {
  test.skip(desktop(info), "phone drawer");
  const f = await enterTerminal(page, info, [session("lead", "idle"), session("builder", "idle", { parent: "lead" })]);
  f.local[1] = session("builder", "working", { parent: "lead" });
  if (via === "tap") await page.locator("#session-chip").tap();
  else await page.locator("#session-chip").evaluate(target => {
    for (const type of ["touchstart", "touchmove", "touchend"]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = [{ clientX: 100, clientY: type === "touchstart" ? 20 : 400 }];
      Object.assign(event, { touches: type === "touchend" ? [] : touches, changedTouches: touches });
      target.dispatchEvent(event);
    }
  });
  await expect(page.locator("#session-chip")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#session-drawer")).toHaveAttribute("aria-hidden", "false");
  const current = page.locator('#drawer-list [data-val="lead"]');
  const expand = page.locator('#drawer-list [data-val="lead"] + button[aria-expanded="false"]');
  if (await expand.count()) await expand.tap();
  const child = page.locator('#drawer-list [data-val="builder"] .dot');
  await expect(child).toHaveCSS("background-color", "rgb(69, 237, 126)");
  await expect(child).toHaveAttribute("title", "working");
  await expect(current).toHaveAttribute("aria-current", "page");
  await expect(current.locator(".dot")).not.toHaveCSS("background-color", "rgb(69, 237, 126)");
  // An unchanged refresh must not detach the row mid-gesture.
  const original = await child.elementHandle();
  const loaded = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions");
  await refresh(page);
  await (await loaded).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await original.evaluate(node => node.isConnected)).toBe(true);
  f.local[1] = session("builder", "done", { parent: "lead" });
  await refresh(page);
  await expect(child).toHaveAttribute("title", "done");
  await expect(child).not.toHaveCSS("background-color", "rgb(69, 237, 126)");
});

for (const overlay of ["drawer", "review", "Plan", "sidebar Plan"]) test(`pressing the exposed terminal dismisses the ${overlay} and returns focus without typing`, async ({ page }, info) => {
  test.skip(overlay === "drawer" && desktop(info) || overlay === "sidebar Plan" && !desktop(info), "layout-specific controls");
  const f = await enterTerminal(page, info, [session("lead", "working", { plan: "active" })]);
  const input = page.locator("#desktop-terminal-container textarea");
  const keyboard = !desktop(info) && overlay === "review";
  if (keyboard) await page.locator("#kb-open-btn").tap();
  if (overlay === "drawer") await page.locator("#session-chip").tap();
  else if (overlay === "sidebar Plan") await page.locator("#tree-progress .continuation-badge").click();
  else if (overlay === "Plan" && desktop(info)) {
    await page.locator("#tree-brief").click();
    await page.locator("#inbox-dialog .continuation-badge").click();
  }
  else {
    await page.locator(desktop(info) ? "#tree-brief" : "#inbox-mobile").click();
    if (overlay === "Plan") await page.locator("#inbox-dialog .continuation-badge").click();
  }
  const panel = page.locator(overlay === "drawer" ? "#session-drawer" : overlay.endsWith("Plan") ? ".continuation-dialog" : "#inbox-dialog");
  await expect(panel).toBeVisible();
  if (overlay === "Plan") {
    await panel.locator("h2").click();
    await expect(panel).toBeVisible();
    if (desktop(info)) {
      const start = (await panel.locator("h2").boundingBox())!;
      const end = (await page.locator("#desktop-terminal-container canvas").boundingBox())!;
      await page.mouse.move(start.x + 20, start.y + 8);
      await page.mouse.down();
      await page.mouse.move(end.x + 12, end.y + 16, { steps: 5 });
      await page.mouse.up();
      await expect(panel).toBeVisible();
    }
  }
  const box = (await page.locator("#desktop-terminal-container canvas").boundingBox())!;
  const x = box.x + 12, y = box.y + (overlay === "drawer" ? box.height - 18 : 16);
  expect(x).toBeGreaterThan(0);
  if (desktop(info)) await page.mouse.click(x, y);
  else await page.touchscreen.tap(x, y);
  await expect(page.locator('dialog[open], .continuation-dialog, #session-drawer.open')).toHaveCount(0);
  await expect(input).toBeFocused();
  if (!desktop(info)) await expect(input).toHaveAttribute("inputmode", keyboard ? "text" : "none");
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
});

test("a terminal press cannot dismiss or accept an open Plan confirmation", async ({ page }, info) => {
  test.skip(!desktop(info), "terminal Plan button");
  const f = await open(page, [session("lead", "working", { plan: "decides" })], []);
  await review(page).getByRole("button", { name: "Open terminal" }).click();
  await expect.poll(() => f.attaches).toEqual(["lead"]);
  await page.locator("#tree-progress .continuation-badge").click();
  await page.locator(".continuation-dialog").getByRole("button", { name: "Approve", exact: true }).click();
  const confirmation = page.locator("#app-dialog");
  await expect(confirmation).toBeVisible();
  const box = (await page.locator("#desktop-terminal-container canvas").boundingBox())!;
  await page.mouse.click(box.x + 12, box.y + 16);
  await expect(confirmation).toBeVisible();
  await expect(page.locator(".continuation-dialog")).toBeVisible();
  await expect(page.locator("#desktop-terminal-container textarea")).not.toBeFocused();
  expect(f.writes).toEqual([]);
  expect(f.input).toBe(0);
});

test("the way back from a terminal keeps the project, its tab and its selection", async ({ page }, info) => {
  await open(page);
  if (!desktop(info)) await project(page, /^app/).first().click();
  await row(page, "solo").click();
  await expect(question(page, "solo")).toBeVisible();
  await review(page).getByRole("button", { name: "Open terminal" }).click();
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  await page.goBack();
  await expect(title(page)).toHaveText("app");
  await expect(question(page, "solo")).toBeVisible();
  await expect(review(page).getByRole("button", { name: "Open terminal" })).toBeFocused();
  if (!desktop(info)) return;
  await review(page).getByRole("button", { name: "Open terminal" }).click();
  // The terminal retains the selected parent. Back still returns to the overview.
  await expect(treeParent(page)).toContainText("app / solo");
  await page.goBack();
  await expect(title(page)).toHaveText("app");
  await expect(question(page, "solo")).toBeVisible();
  await review(page).getByRole("button", { name: "Open terminal" }).click();
  await page.locator("#tree-inbox").click();
  await expect(page.locator("#tree-questions button")).toHaveCount(3);
  await refresh(page);
  await expect(page.locator("#tree-questions button")).toHaveCount(3);
  await page.getByRole("button", { name: "Close Inbox" }).click();
  await expect(treeParent(page)).toContainText("app / solo");
});

test("the phone drills down and back with one thumb, and keeps its place", async ({ page }, info) => {
  test.skip(desktop(info), "phone home");
  const f = await open(page, [...standard(), ...Array.from({ length: 8 }, (_, index) => session(`extra-${index}`, "working", { path: `/work/extra-${index}` }))]);
  for (const width of [page.viewportSize()!.width, 320]) {
    await page.setViewportSize({ width, height: 568 });
    await expect(title(page)).toHaveText("3 need you");
    await expect(page.locator("#ws-before .ws-row").first()).toContainText("Publish");
    await expect(page.locator("#mobile-tab-bar")).toBeVisible();
    const scroller = page.locator("#ws-scroll"), last = project(page, /^zoo/);
    await last.scrollIntoViewIfNeeded();
    const place = await scroller.evaluate(node => node.scrollTop);
    expect(place).toBeGreaterThan(0);
    await last.click();
    await expect(title(page)).toHaveText("zoo");
    await expect(title(page)).toBeFocused();
    await expect(page.locator("#mobile-tab-bar")).toBeHidden();
    await expect(page.locator("#ws-tabs button")).toHaveText(["Projects", "Overview", "Plan", "Terminals", "Activity"]);
    for (const control of await page.locator("#ws-tabs button, #ws-scroll button:visible").all()) {
      const box = (await control.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    const bar = (await page.locator("#ws-tabs").boundingBox())!;
    expect(bar.y + bar.height).toBeGreaterThan(560);
    for (const name of ["Plan", "Terminals", "Activity"]) {
      await tab(page, name).click();
      expect(await overflow(page)).toBe(0);
    }
    // Tabs are not steps: one Back leaves the project.
    await page.goBack();
    await expect(title(page)).toHaveText("3 need you");
    expect(await scroller.evaluate(node => node.scrollTop)).toBe(place);
    await scroller.evaluate(node => { node.scrollTop = 0; });
  }
  expect(f.writes).toEqual([]);
});

test("the same folder name on two machines stays two projects, also when one drops", async ({ page }, info) => {
  const f = await open(page);
  await project(page, /^app Studio/).click();
  await expect(page.locator("#ws-head p")).toHaveText("Studio · /work/app");
  await expect(question(page, "Run migrate?")).toBeVisible();
  f.peerOnline = false;
  await refresh(page);
  await expect(page.locator("#ws-before .ws-calm")).toContainText("Studio is not connected. The state of this project is unknown.");
  await expect(review(page)).toBeHidden();
  await page.getByRole("button", { name: "Open Inbox" }).click();
  await expect(title(page)).toHaveText("2 need you");
  await expect(page.locator("#workspace .ws-machines").first()).toContainText("Studio");
  await expect(project(page, /^app/)).toHaveCount(1);
  f.peerOnline = true;
  await page.locator(desktop(info) ? "#ws-nav" : "#ws-before").getByRole("button", { name: "Retry Studio" }).click();
  await expect(project(page, /^app Studio/)).toBeVisible();
});

test("an empty online peer still has its own New session action", async ({ page }, info) => {
  const f = await open(page);
  f.peer = [];
  await refresh(page);
  const area = page.locator(desktop(info) ? "#ws-nav" : "#ws-before");
  const create = area.getByRole("button", { name: "New session on Studio" });
  await expect(create).toBeVisible();
  await page.route(`${PEER_ORIGIN}/api/projects`, route => route.fulfill({ headers: cors, json: { projects: ["studio-only"] } }));
  await create.click();
  await expect(page.locator("#project-list")).toContainText("studio-only");
  expect(f.writes).toEqual([]);
});

test("the session shortcut cannot open the hidden dashboard order from Projects", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop keyboard");
  const f = await open(page);
  await expect(question(page, "Publish")).toBeVisible();
  for (const key of ["Meta+ArrowDown", "Meta+ArrowUp"]) {
    await page.keyboard.press(key);
    await expect(page.locator("#sessions-view")).not.toHaveAttribute("inert", "");
    await expect(question(page, "Publish")).toBeVisible();
    expect(f.attaches).toEqual([]);
  }
  await page.getByRole("button", { name: "All sessions", exact: true }).click();
  await expect(page.locator("#session-list .card").first()).toBeVisible();
  await page.keyboard.press("Meta+ArrowDown");
  await expect.poll(() => f.attaches.length).toBeGreaterThan(0);
});

test("a result selected passively in the tree can be marked as seen in place", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop tree");
  const f = await open(page);
  await page.locator("#ws-nav .ws-fold").first().click();
  await page.locator("#ws-nav .ws-session").filter({ hasText: "reviewer" }).click();
  await expect(question(page, "reviewer")).toBeVisible();
  expect(f.writes).toEqual([]);
  const seen = review(page).getByRole("button", { name: "Mark as seen" });
  await expect(seen).toBeVisible();
  await seen.click();
  await expect(seen).toHaveCount(0);
  expect(f.writes.map(w => w.body)).toEqual([expect.objectContaining({ sessionId: "id-reviewer", transitionSequence: 3 })]);
  expect(f.attaches).toEqual([]);
});

test("Projects on a phone goes back rather than stacking the same home twice", async ({ page }, info) => {
  test.skip(desktop(info), "phone navigation");
  await open(page);
  await page.evaluate(() => history.pushState(history.state, "", "#previous"));
  await project(page, /^zoo/).click();
  await expect(title(page)).toHaveText("zoo");
  await page.locator("#ws-tabs .ws-back").click();
  await expect(title(page)).toHaveText("3 need you");
  await page.goBack();
  await expect(title(page)).not.toHaveText("zoo");
  await expect(page).not.toHaveURL(/#previous$/);
});

test("stopping a project's last session leaves focus on the surviving project view", async ({ page }, info) => {
  const f = await open(page, [session("solo", "working"), session("other", "working", { path: "/work/other" })], []);
  await page.route("**/api/kill*", async route => {
    // The response may arrive after WebKit drops focus from the closed confirmation.
    await page.waitForFunction(() => !document.activeElement?.matches("dialog"));
    f.local = f.local.filter(entry => entry.name !== "solo");
    return route.fulfill({ json: { ok: true } });
  });
  if (!desktop(info)) await project(page, /^app/).click();
  await row(page, "solo").click();
  await review(page).getByRole("button", { name: "Stop session…" }).click();
  await page.locator("#app-dialog-confirm").click();
  await expect(page.locator("#ws-before .ws-calm")).toContainText("No live sessions");
  await expect(title(page)).toBeFocused();
});

test("late grid reveal leaves keyboard focus and input with the Inbox button", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop terminal bar");
  const f = await open(page);
  await review(page).getByRole("button", { name: "Open terminal", exact: true }).click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  expect(f.attaches).toEqual(["lead"]);
  f.pending = [];
  await page.getByRole("button", { name: "Open family grid" }).click();
  await expect.poll(() => f.pending?.length).toBe(3);
  const home = page.locator("#inbox-home");
  await home.focus();
  await expect(home).toBeFocused();
  for (const ready of f.pending) ready();
  await expect(page.locator(".grid-cell.hydrated")).toHaveCount(3);
  await expect(home).toBeFocused();
  await page.keyboard.press("n");
  expect(f.input).toBe(0);
});

test("shortcuts are off until chosen, never act while typing, and look without marking as seen", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop keyboard");
  const f = await open(page);
  await expect(question(page, "Publish")).toBeVisible();
  await page.locator("body").press("j");
  await expect(question(page, "Publish")).toBeVisible();
  await page.getByRole("button", { name: "Shortcuts" }).click();
  await page.getByRole("checkbox", { name: /single-key shortcuts/ }).check();
  await page.locator("#ws-keys").press("j");
  await page.locator("#ws-keys").getByRole("button", { name: "Close" }).click();
  await expect(question(page, "Publish")).toBeVisible();
  await page.reload();
  await expect(question(page, "Publish")).toBeVisible();
  await page.keyboard.press("j");
  await expect(question(page, "builder")).toBeFocused();
  await page.keyboard.press("j");
  await expect(question(page, "solo")).toBeFocused();
  await page.keyboard.press("k");
  await expect(question(page, "builder")).toBeFocused();
  await page.keyboard.press("Control+j");
  await expect(question(page, "builder")).toBeFocused();
  await page.keyboard.press("2");
  await expect(page.locator(".ws-cell strong")).toHaveText(["builder"]);
  await page.keyboard.press("p");
  await page.keyboard.press("j");
  await expect(page.locator(".ws-cell strong")).toHaveText(["reviewer", "builder"]);
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
  await page.keyboard.press("/");
  await page.keyboard.type("jnop");
  await expect(page.locator("#dashboard-search")).toHaveValue("jnop");
  await expect(page.locator("#terminal-view")).not.toHaveClass(/visible/);
  await page.locator("#dashboard-search").fill("");
  await page.locator("#dashboard-search").blur();
  await page.keyboard.press("n");
  await expect(title(page)).not.toHaveText("");
  await page.keyboard.press("1");
  await page.keyboard.press("o");
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  // Body is not focusable. Pressing there can type into the terminal once it is ready.
  const input = page.locator("#desktop-terminal-container textarea");
  await expect(input).toBeAttached();
  await page.locator("#tree-inbox").focus();
  await expect(page.locator("#tree-inbox")).toBeFocused();
  const sent = f.input;
  await page.keyboard.press("n");
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
  expect(f.input).toBe(sent);
  await input.press("n");
  await expect.poll(() => f.input).toBe(sent + 1);
  await expect(page.locator("#terminal-view")).toHaveClass(/visible/);
});

test("search uses the full session list, and a request found there opens in its project", async ({ page }, info) => {
  const f = await open(page);
  if (!desktop(info)) await page.locator(".mobile-session-search summary").click();
  const input = page.locator(desktop(info) ? "#dashboard-search" : "#mobile-search");
  await input.fill("digest");
  await expect(page.locator("#session-list .card:not([hidden]) .card-name-text")).toHaveText(["digest"]);
  await expect(title(page)).toBeHidden();
  await expect(page.locator("#dashboard-session-filter")).toBeVisible();
  await input.fill("intake");
  await page.getByRole("button", { name: /^Review intake/ }).click();
  await expect(title(page)).toHaveText("shop");
  await expect(question(page, "Which track?")).toBeFocused();
  await expect(input).toHaveValue("");
  expect(f.writes.map(write => write.body.sessionId)).toEqual(["id-intake"]);
  expect(f.attaches).toEqual([]);
});

test("All sessions stays one press away, is remembered, and leads back to the projects", async ({ page }) => {
  await open(page);
  const list = page.locator("#session-list");
  await expect(list).toBeHidden();
  if (await page.locator("#ws-tabs .ws-back").isVisible()) await page.locator("#ws-tabs .ws-back").click();
  await page.locator('[data-act="sessions"]:visible').click();
  await expect(list).toBeVisible();
  await expect(page.locator("#workspace")).toBeHidden();
  for (const id of ["#session-summary", "#inbox-recent", "#dashboard-session-filter"]) await expect(page.locator(id)).toBeVisible();
  await page.reload();
  await expect(list.locator(".card").first()).toBeVisible();
  await expect(page.locator("#workspace")).toBeHidden();
  await page.locator("#inbox-projects").click();
  await expect(title(page)).toBeVisible();
  await expect(title(page)).toBeFocused();
  await page.reload();
  await expect(title(page)).toBeVisible();
  await expect(list).toBeHidden();
});

for (const name of ["inbox", "workspace"]) test(`the session list takes over when the ${name} module cannot load`, async ({ page }) => {
  await page.route(`**/${name}.bundle.js*`, route => route.abort());
  await page.goto(server.baseUrl);
  await expect(page.locator("#session-list .card").first()).toBeVisible();
  await expect(page.locator("#workspace")).toBeHidden();
});

test("an installation without sessions keeps the first-session guide", async ({ page }) => {
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [] } }));
  await page.goto(server.baseUrl);
  await expect(page.locator(".zero-session-card")).toBeVisible();
  await expect(page.locator("#ws-main")).toBeHidden();
});

test("New session starts the ordinary picker on this machine at this exact folder", async ({ page }) => {
  await open(page);
  const browsed: URL[] = [];
  await page.route(`${PEER_ORIGIN}/api/projects`, route => route.fulfill({ headers: cors, json: { projects: ["other"] } }));
  await page.route("**/api/directories*", route => {
    const url = new URL(route.request().url());
    browsed.push(url);
    const current = url.searchParams.get("path") || "/home";
    return route.fulfill({ headers: cors, json: { current, parent: "/", home: "/home", directories: [], breadcrumbs: [] } });
  });
  await project(page, /^app Studio/).click();
  await page.getByRole("button", { name: "New session in app" }).click();
  await expect(page.locator("#directory-browser-title")).toContainText("Studio");
  await expect.poll(() => browsed.at(-1)?.searchParams.get("path")).toBe("/work/app");
  expect(new Set(browsed.map(url => url.origin))).toEqual(new Set([PEER_ORIGIN]));
});

test("refreshes keep focus and rows in place while live text changes", async ({ page }, info) => {
  const f = await open(page);
  if (!desktop(info)) await project(page, /^app/).first().click();
  const solo = row(page, "solo");
  await solo.focus();
  await solo.evaluate(node => { node.dataset.same = "yes"; });
  f.local.find(entry => entry.name === "solo")!.lastLine = "Second line";
  await refresh(page);
  await expect(solo).toContainText("Second line");
  await expect(solo).toHaveAttribute("data-same", "yes");
  await expect(solo).toBeFocused();
  // A row that moves keeps focus too.
  f.local.push(session("another", "working", { minutes: 1 }));
  await refresh(page);
  await expect(row(page, "another")).toBeVisible();
  await expect(solo).toBeFocused();
});

test("projects are accessible at every depth", async ({ page }, info) => {
  await open(page);
  const check = async () => expect((await new AxeBuilder({ page }).include("#sessions-view").analyze()).violations.map(violation => `${violation.id}: ${violation.nodes.map(node => node.target).join()}`)).toEqual([]);
  await check();
  await (desktop(info) ? inbox(page) : project(page, /^app/).first()).click();
  await check();
  if (desktop(info)) await project(page, /^app/).first().click();
  for (const name of ["Terminals", "Activity"]) { await tab(page, name).click(); await check(); }
});
