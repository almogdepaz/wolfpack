import { expect, test, type Page, type TestInfo } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { PTY_LIVENESS_MESSAGE } from "../../src/pty-websocket-contract";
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

interface Fixture { planOwner?: string; childOpened?: (name: string) => void; local: Session[]; peer: Session[]; peerOnline: boolean; pending?: (() => void)[]; attaches: string[]; attachedHosts: string[]; input: number; inputTarget?: string; writes: { origin: string; path: string; body: Record<string, unknown> }[]; snapshots: string[]; planReads: number; revision: number }

async function loadSessions(page: Page, local: Session[], peer: Session[], snapshot?: string): Promise<Fixture> {
  const f: Fixture = { local, peer, peerOnline: true, attaches: [], attachedHosts: [], input: 0, writes: [], snapshots: [], planReads: 0, revision: 4 };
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
    const url = new URL(socket.url());
    const parentSession = url.searchParams.get("session")!;
    const type = typeof message === "string" ? JSON.parse(message).type : "input";
    // refresh() also probes live mobile terminals. Model a healthy server, not a stalled socket.
    if (type === PTY_LIVENESS_MESSAGE.PING) socket.send(JSON.stringify({ type: PTY_LIVENESS_MESSAGE.PONG }));
    if (type === "input") { f.input++; f.inputTarget = parentSession; }
    if (type !== "attach") return;
    f.attaches.push(parentSession);
    f.attachedHosts.push(url.hostname);
    f.childOpened = session => socket.send(JSON.stringify({ type: "sub_session_opened", parentSession, session }));
    const ready = () => {
      for (const type of ["attach_ack", "prefill_done", "pty_ready"]) socket.send(JSON.stringify({ type }));
    };
    if (f.pending) f.pending.push(ready);
    else ready();
  }));
  await page.goto(server.baseUrl);
  return f;
}

async function openTree(page: Page, local = standard(), peer = elsewhere(), snapshot?: string): Promise<Fixture> {
  const f = await loadSessions(page, local, peer, snapshot);
  await expect(page.locator("#tree-start")).toBeVisible();
  return f;
}

async function open(page: Page, local = standard(), peer = elsewhere(), snapshot?: string): Promise<Fixture> {
  // Restore the project review independently of the Workspaces landing page.
  const workspace = page.viewportSize()!.width <= 768
    ? { at: "home", key: "" }
    : { at: "project", key: JSON.stringify(["", local[0]!.identity.projectPath]) };
  await page.addInitScript(saved => {
    if (!history.state) history.replaceState({ workspace: saved }, "");
  }, workspace);
  const f = await loadSessions(page, local, peer, snapshot);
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

async function chooseProject(page: Page, info: TestInfo, name: string, parent: string) {
  const nav = page.locator("#tree-projects");
  const prefix = desktop(info) ? "Open project" : "Choose parent in";
  await nav.getByRole("button", { name: new RegExp(`^${prefix} ${name}\\b`) }).click();
  if (!desktop(info)) await nav.getByRole("button", { name: new RegExp(`^Open parent ${parent}\\b`) }).click();
}

async function showNavigation(page: Page, info: TestInfo) {
  if (desktop(info)) return;
  await page.locator("#session-chip").tap();
  await expect(page.locator("#session-drawer")).toHaveAttribute("aria-hidden", "false");
}

test("mobile Workspaces keeps extra keys flush with the keyboard without losing the closed safe area", async ({ page }, info) => {
  test.skip(desktop(info), "phone keyboard");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await expect(page.locator("#terminal-view")).not.toHaveClass(/swiping/);
  // Model the bottom safe area on phones where WebKit reports it even with the keyboard up.
  await page.addStyleTag({ content: "#terminal-view { padding-bottom:34px }" });
  const gap = () => page.locator("#kb-accessory").evaluate(keys =>
    visualViewport!.offsetTop + visualViewport!.height - keys.getBoundingClientRect().bottom);
  await page.locator("#kb-open-btn").tap();
  for (const [inset, top] of [[260, 0], [260, 40], [0, 0]] as const) {
    await page.evaluate(({ inset, top }) => {
      Object.defineProperties(visualViewport!, {
        height: { configurable: true, value: innerHeight - inset }, offsetTop: { configurable: true, value: top },
      });
      visualViewport!.dispatchEvent(new Event("resize"));
    }, { inset, top });
    await expect.poll(gap).toBeCloseTo(inset ? 0 : 34, 0);
  }
  await expect(page.locator("#terminal-view #tree-bar, #terminal-view #tree-panel").filter({ visible: true })).toHaveCount(0);
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
});

test("mobile Workspaces drawer expands projects and agents without attaching until selection", async ({ page }, info) => {
  test.skip(desktop(info), "phone drawer");
  const f = await openTree(page, standard(), [session("lead", "idle"), session("builder", "working", { parent: "lead" })]);
  await startParent(page, "lead").and(page.locator('[data-machine=""]')).click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  const drawer = page.locator("#session-drawer");
  await expect(drawer.locator("#tree-projects")).toBeVisible();
  await expect(page.locator("#drawer-list, #tree-agents, #tree-nav").filter({ visible: true })).toHaveCount(0);
  const project = drawer.locator("#tree-projects section").filter({ hasText: "Studio" });
  const folder = project.locator(".tree-folder");
  await expect(folder).toHaveAttribute("aria-expanded", "false");
  await folder.tap();
  const toggle = project.getByRole("button", { name: "Workers of lead" });
  const worker = project.getByRole("button", { name: /^Open worker builder/ });
  await expect(worker).toBeHidden();
  await toggle.tap();
  await expect(worker).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  // The other machine carries the same parent and worker IDs. Each disclosure is independent.
  const local = drawer.locator('#tree-projects section:has(.tree-folder[data-machine=""][aria-expanded=true])');
  await expect(local.getByRole("button", { name: /^Open worker builder/ })).toBeVisible();
  await folder.tap();
  await expect(worker).toBeHidden();
  await folder.tap();
  await expect(worker).toBeVisible();
  await toggle.tap();
  await expect(worker).toBeHidden();
  await toggle.tap();
  expect(f.attaches).toEqual(["lead"]);
  expect(f.planReads).toBe(0);
  await worker.tap();
  await expect(drawer).toHaveAttribute("aria-hidden", "true");
  await expect.poll(() => f.attaches).toEqual(["lead", "builder"]);
  expect(f.attachedHosts[1]).toBe(new URL(PEER_ORIGIN).hostname);
  expect(f.writes).toEqual([]);
  expect(f.input).toBe(0);
});

test("mobile drawer accepts consecutive deliberate chip activations", async ({ page }, info) => {
  test.skip(desktop(info), "phone drawer");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  const chip = page.locator("#session-chip");
  await chip.press("Enter");
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await chip.press("Enter");
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await chip.tap();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(chip).toBeFocused();
  expect(f.input).toBe(0);
  expect(f.attaches).toEqual(["lead"]);
});


for (const grid of [false, true]) test(`desktop overlays preserve the ${grid ? "grid" : "terminal"} rectangle and connections`, async ({ page }, info) => {
  test.skip(!desktop(info), "desktop overlays");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  if (grid) await page.locator('#tree-projects [data-tree=add][data-id=id-builder]').click();
  const panes = page.locator(grid ? ".grid-cell.hydrated" : "#desktop-terminal-container.hydrated");
  await expect(panes).toHaveCount(grid ? 2 : 1);
  const rects = () => panes.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
  const before = await rects(), attached = [...f.attaches];
  for (const name of ["agents", "plan", "inbox"]) {
    const trigger = page.locator(`#tree-${name}`);
    await trigger.press("Enter");
    const panel = page.locator(name === "inbox" ? "#tree-requests" : "#tree-panel");
    await expect(panel).toBeVisible();
    if (name === "plan") await expect(panel).toContainText("Build it");
    expect(await rects()).toEqual(before);
    const box = (await panel.boundingBox())!;
    expect(box.x + box.width).toBeGreaterThan(page.viewportSize()!.width - 24);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    expect(await rects()).toEqual(before);
  }
  if (grid) {
    await page.locator("#tree-agents").click();
    const focused = page.locator(".grid-focused");
    await expect(focused).toHaveAttribute("data-session", "builder");
    await page.mouse.click(before[0]!.x + 24, before[0]!.y + 50);
    await expect(page.locator("#tree-panel")).toBeHidden();
    await expect(focused).toHaveAttribute("data-session", "builder");
    await expect(focused.locator("textarea")).toBeFocused();
  }
  expect(f.attaches).toEqual(attached);
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
});

test("a desktop Plan does not cover the mobile terminal after a breakpoint change", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop to phone");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await page.locator("#tree-plan").click();
  await expect(page.locator("#tree-panel")).toContainText("Build it");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#plan-chip button")).toBeVisible();
  await expect(page.locator("#tree-panel")).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator("#tree-plan")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#plan-chip")).toBeHidden();
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
});

test("desktop overlay dismissal does not send Escape or clicks to the terminal", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop overlays");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  const terminal = page.locator("#desktop-terminal-container.hydrated textarea");
  await terminal.focus();
  await page.locator("#tree-agents").click();
  await expect(terminal).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#tree-panel")).toBeHidden();
  await expect(terminal).toBeFocused();
  expect(f.input).toBe(0);
  await page.locator("#tree-plan").click();
  await expect(page.locator("#tree-panel")).toBeVisible();
  const box = (await page.locator("#desktop-terminal-container canvas").boundingBox())!;
  await page.mouse.click(box.x + 24, box.y + 24);
  await expect(page.locator("#tree-panel")).toBeHidden();
  await expect(terminal).toBeFocused();
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
});

test("mobile header Plan shows the worker's parent, not another project's Plan, and returns to the same terminal", async ({ page }, info) => {
  test.skip(desktop(info), "phone header");
  await page.setViewportSize({ width: 320, height: 640 });
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await showNavigation(page, info);
  await page.locator('#tree-projects [data-tree=worker][data-id=id-builder]').click();
  const canvas = page.locator("#desktop-terminal-container.hydrated canvas");
  await expect(canvas).toBeVisible();
  const plan = page.locator("body > header").getByRole("button", { name: /^Plan/ });
  await expect(plan).toBeInViewport({ ratio: 1 });
  await expect(plan).toHaveAccessibleName(/1 decision/);
  const before = await canvas.boundingBox();
  expect(f.planReads).toBe(0);
  await plan.tap();
  const sheet = page.locator(".continuation-dialog");
  await expect(sheet).toContainText("Owner: lead");
  await expect(sheet).toContainText("Build it");
  expect((await sheet.boundingBox())!.height).toBeGreaterThan(600);
  await sheet.locator(".continuation-header button").tap();
  await expect(sheet).toBeHidden();
  await plan.tap();
  await expect(sheet).toContainText("Owner: lead");
  const drag = (selector: string, distance: number) => sheet.locator(selector).evaluate((node, dy) => {
    for (const [type, clientY] of [["pointerdown", 20], ["pointerup", 20 + dy]] as const) {
      node.dispatchEvent(new PointerEvent(type, { pointerType: "touch", isPrimary: true, clientY, bubbles: true }));
    }
  }, distance);
  await drag(".continuation-records", 120);
  await drag(".continuation-header", 30);
  await sheet.getByRole("button", { name: "Approve", exact: true }).tap();
  await expect(page.locator("#app-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#app-dialog")).toBeHidden();
  await expect(sheet).toBeVisible();
  await drag(".continuation-header", 120);
  await expect(sheet).toBeHidden();
  expect(await canvas.boundingBox()).toEqual(before);
  expect(f.attaches).toEqual(["lead", "builder"]);
  await showNavigation(page, info);
  await page.locator('#tree-projects [data-tree=parent][data-id=id-solo]').click();
  await expect(treeParent(page)).toContainText("solo");
  await expect(plan).toBeHidden();
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
});

for (const source of ["sidebar", "Agents"] as const) test(`Tree opens only the parent and selected child from the ${source} on desktop, or the child on mobile`, async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  expect(f.attaches).toEqual([]);
  expect(f.snapshots).toEqual([]);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  const panel = page.locator("#tree-panel");
  await expect(panel).toBeHidden();
  await expect(page.locator("#tree-plan")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#tree-agents")).toHaveAttribute("aria-expanded", "false");
  expect(f.planReads).toBe(0);
  if (desktop(info) && source === "Agents") {
    await page.locator("#tree-plan").click();
    await expect(panel).toContainText("Build it");
    await page.locator("#tree-agents").click();
  } else await showNavigation(page, info);
  const list = desktop(info) && source === "Agents" ? panel : page.locator("#tree-projects");
  if (!desktop(info) && source === "Agents") {
    const toggle = list.getByRole("button", { name: "Workers of lead" });
    await toggle.tap();
    await expect(list.getByRole("button", { name: /^Open worker builder/ })).toBeHidden();
    await toggle.tap();
  }
  await list.getByRole("button", { name: /^Open .*\bbuilder\b/ }).click();
  if (desktop(info)) {
    const cells = page.locator("#desktop-grid-container .grid-cell");
    await expect(cells.locator(".grid-cell-label")).toHaveText(["lead", "builder"]);
    await expect(page.locator(".grid-cell.hydrated")).toHaveCount(2);
    await expect(page.locator(".grid-focused")).toHaveAttribute("data-session", "builder");
    await expect(page.locator("#inbox-review")).toBeHidden();
    await expect(page.locator("#tree-projects")).toBeVisible();
    await expect(page.locator("#tree-bar").getByRole("button", { name: /^Kill builder/ })).toBeVisible();
    expect(f.attaches.slice(1).sort()).toEqual(["builder", "lead"]);
    expect(f.input).toBe(0);
    await page.keyboard.press("p");
    await expect.poll(() => f.inputTarget).toBe("builder");
    await cells.getByRole("button", { name: "Remove builder from grid" }).click();
    await expect(treeParent(page)).toContainText("app / lead");
  } else {
    await expect(treeParent(page)).toContainText("app / builder");
    await expect(page.locator(".grid-cell")).toHaveCount(0);
    await expect.poll(() => f.attaches).toEqual(["lead", "builder"]);
    expect(f.input).toBe(0);
  }
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await expect(panel).toBeHidden();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  expect(f.snapshots).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Tree keeps the project sidebar and edits grid panes without stopping sessions", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  const nav = page.locator("#tree-projects");
  const add = (name: string) => nav.getByRole("button", { name: `Add ${name} to grid`, exact: true });
  const remove = (name: string) => nav.getByRole("button", { name: `Remove ${name} from grid`, exact: true });
  if (!desktop(info)) {
    await expect(add("builder")).toHaveCount(0);
    return;
  }
  await expect(add("lead")).toHaveCount(0);
  await add("builder").click();
  const cells = page.locator("#desktop-grid-container .grid-cell.hydrated");
  await expect(cells.locator(".grid-cell-label")).toHaveText(["lead", "builder"]);
  await expect(nav).toBeVisible();
  await expect(page.locator("#sidebar-session-list")).not.toBeVisible();
  await expect(nav.locator("[aria-current]")).toContainText("builder");
  await expect(page.locator("#tree-working")).toBeVisible();
  await add("reviewer").press("Enter");
  await expect(cells.locator(".grid-cell-label")).toHaveText(["lead", "builder", "reviewer"]);
  await expect(nav.locator("[aria-current]")).toContainText("reviewer");
  await remove("builder").click();
  await expect(cells.locator(".grid-cell-label")).toHaveText(["lead", "reviewer"]);
  await expect(add("builder")).toBeVisible();
  await expect(page.locator(".grid-focused")).toHaveAttribute("data-session", "reviewer");
  await remove("reviewer").click();
  await expect(page.locator(".grid-cell")).toHaveCount(0);
  await expect(treeParent(page)).toContainText("app / lead");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  // Explicitly opening the completed reviewer acknowledges that result, not the other panes.
  expect(f.writes.map(write => [write.path, write.body.sessionId])).toEqual([["/api/agent-runtime-state/ack", "id-reviewer"]]);
  expect(f.input).toBe(0);
  expect(f.snapshots).toEqual([]);
});

test("Tree session shortcuts switch terminals without typing into the agent", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop shortcuts");
  const f = await openTree(page, [session("lead", "idle"), session("builder", "working", { parent: "lead" })], []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await page.keyboard.press("Meta+ArrowDown");
  await expect(treeParent(page)).toContainText("app / builder");
  await expect.poll(() => f.attaches).toEqual(["lead", "builder"]);
  await page.keyboard.press("Meta+ArrowUp");
  await expect(treeParent(page)).toContainText("app / lead");
  expect(f.input).toBe(0);
  await expect(page.locator(".grid-cell:visible")).toHaveCount(0);
});

test("Tree lists offline machines and retries without attaching", async ({ page }) => {
  const f = await openTree(page);
  const landing = page.locator("#tree-start");
  await expect(startParent(page, "deploy")).toBeVisible();
  f.peerOnline = false;
  await refresh(page);
  const retry = landing.getByRole("button", { name: "Retry Studio" });
  await expect(retry).toBeVisible({ timeout: 9000 });
  await expect(startParent(page, "deploy")).toBeHidden();
  f.peerOnline = true;
  await retry.click();
  await expect(startParent(page, "deploy")).toBeVisible();
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Tree lists workers missing a parent and sessions without an ID", async ({ page }, info) => {
  const f = await openTree(page, [...standard(), session("lonely", "idle", { parent: "gone" }), session("legacy", "working", { id: "" })], []);
  const landing = page.locator("#tree-start");
  await expect(landing.getByRole("button", { name: /lonely.*missing parent/i })).toBeVisible();
  await expect(landing.getByRole("button", { name: /legacy/ })).toBeVisible();
  await expect(startParent(page, "lonely")).toHaveCount(0);
  expect(f.attaches).toEqual([]);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  await showNavigation(page, info);
  const nav = page.locator("#tree-projects");
  await expect(nav.getByRole("button", { name: /legacy/ })).toBeVisible();
  await nav.getByRole("button", { name: /lonely.*missing parent/i }).click();
  await expect.poll(() => f.attaches).toEqual(["lead", "lonely"]);
  expect(f.writes).toEqual([]);
});

test("Tree opens a session without an ID on its own machine", async ({ page }) => {
  const f = await openTree(page, standard(), [session("legacy", "idle", { id: "" })]);
  await page.locator('#tree-start [data-action=open-session][data-session=legacy]').click();
  await expect.poll(() => f.attaches).toEqual(["legacy"]);
  expect(f.attachedHosts).toEqual(["studio.example.ts.net"]);
  expect(f.writes).toEqual([]);
});

test("Tree keeps the parent identity when pairing from a focused family pane", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop grid");
  await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await page.locator("#tree-agents").click();
  await page.getByRole("button", { name: "Open family grid" }).click();
  await page.getByRole("button", { name: "Focus lead", exact: true }).click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await page.locator('#tree-projects [data-tree=pair][data-id=id-builder]').click();
  const cells = page.locator("#desktop-grid-container .grid-cell.hydrated");
  await expect(cells).toHaveCount(2);
  await cells.first().locator(".grid-cell-header").click({ position: { x: 8, y: 8 } });
  await expect(page.locator('#tree-stop[data-id=id-lead]')).toBeVisible();
  await expect(page.locator("#tree-rail")).toBeVisible();
});

test("Tree restores the family grid when New session is cancelled", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop grid");
  await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await page.locator("#tree-agents").click();
  await page.getByRole("button", { name: "Open family grid" }).click();
  const panes = page.locator("#delegation-grid-container .grid-cell.hydrated:visible");
  await expect(panes).toHaveCount(3);
  await page.keyboard.press("Meta+t");
  await expect(page.locator("#project-machine")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panes).toHaveCount(3);
  await expect(page.locator("#tree-bar")).toBeVisible();
});

test("Tree grid controls distinguish machines and never toggle a same-named replacement", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop grid");
  const f = await openTree(page, standard(), [...elsewhere(), session("builder", "working", { parent: "deploy", id: "remote" })]);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  const now = page.locator("#tree-working");
  const remote = now.locator('[data-id=remote][data-tree=add]');
  await remote.click();
  const cells = page.locator("#desktop-grid-container .grid-cell.hydrated");
  await expect(cells).toHaveCount(2);
  await expect(treeParent(page)).toContainText("builder · Studio");
  await expect(now.locator('[data-id=remote][data-tree=remove]')).toBeVisible();
  await expect(now.locator('[data-id=id-builder][data-tree=add]')).toBeVisible();
  await cells.first().locator(".grid-cell-header").click({ position: { x: 8, y: 8 } });
  await expect(treeParent(page)).toContainText("app / lead");
  f.peer = [...elsewhere(), session("builder", "working", { parent: "deploy", id: "replacement" })];
  await refresh(page);
  await expect(now.locator('[data-id=replacement][data-tree=worker]')).toBeVisible({ timeout: 9000 });
  // A name-only toggle would remove the old pane instead of adding its replacement.
  await expect(now.locator('[data-id=replacement]:is([data-tree=add],[data-tree=remove])')).toHaveCount(0);
  await expect(cells).toHaveCount(2);
  expect(f.writes).toEqual([]);
});

test("explicitly reopening a replaced single terminal attaches its new identity", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop terminal switch");
  const f = await openTree(page, [session("solo", "working")], []);
  await startParent(page, "solo").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await expect(page.locator('#tree-stop[data-id=id-solo]')).toBeVisible();
  f.local = [session("solo", "working", { id: "replacement" })];
  await refresh(page);
  await expect(page.locator("#tree-bar")).toBeHidden({ timeout: 9000 });
  expect(f.attaches).toEqual(["solo"]);
  await page.locator('#sidebar-session-list [data-action=open-session][data-session=solo]').click();
  await expect(page.locator('#tree-stop[data-id=replacement]')).toBeVisible();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  expect(f.attaches).toEqual(["solo", "solo"]);
  expect(f.writes).toEqual([]);
});

test("Escape cancels Kill without leaving a focused family terminal", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop family focus");
  const { f, stops } = await openTreeWithStops(page);
  await startParent(page, "lead").click();
  await page.locator("#tree-agents").click();
  await page.getByRole("button", { name: "Open family grid" }).click();
  await page.getByRole("button", { name: "Focus lead", exact: true }).click();
  const terminal = page.locator("#desktop-terminal-container.hydrated canvas");
  await expect(terminal).toBeVisible();
  const attached = [...f.attaches];
  await page.locator("#tree-stop").click();
  await expect(page.locator("#app-dialog-cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#app-dialog")).toBeHidden();
  await expect(terminal).toBeVisible();
  await expect(page.locator('#tree-stop[data-id=id-lead]')).toBeVisible();
  expect(f.attaches).toEqual(attached);
  expect(stops).toEqual([]);
});

test("Tree opens a replacement instead of focusing a stale grid pane", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop grid");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await page.locator('#tree-projects [data-tree=add][data-id=id-builder]').click();
  const cells = page.locator("#desktop-grid-container .grid-cell.hydrated");
  await expect(cells).toHaveCount(2);
  await cells.first().locator(".grid-cell-header").click({ position: { x: 8, y: 8 } });
  await expect(treeParent(page)).toContainText("app / lead");
  f.local[1] = session("builder", "working", { parent: "lead", id: "replacement" });
  await refresh(page);
  const before = f.attaches.length;
  await page.locator('#tree-projects [data-tree=worker][data-id=replacement]').click();
  await expect(page.locator('#tree-stop[data-id=replacement]')).toBeVisible();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  expect(f.attaches.slice(before)).toEqual(["builder"]);
  expect(f.writes).toEqual([]);
});

test("Tree keeps the new sidebar in the family grid and toggles a worker in place", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop family grid");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await page.locator("#tree-agents").click();
  await page.getByRole("button", { name: "Open family grid" }).click();
  const nav = page.locator("#tree-projects");
  const panes = page.locator("#delegation-grid-container .grid-cell.hydrated:visible");
  await expect(panes).toHaveCount(3);
  await expect(nav).toBeVisible();
  await expect(page.locator("#tree-bar")).toBeVisible();
  await panes.filter({ hasText: "builder" }).locator(".grid-cell-header").click({ position: { x: 8, y: 8 } });
  await expect(nav.locator("[aria-current]")).toContainText("builder");
  await expect(page.locator("#tree-stop")).toHaveAccessibleName(/^Kill builder on/);
  await nav.getByRole("button", { name: "Remove builder from grid" }).click();
  await expect(panes).toHaveCount(2);
  await expect(nav.locator("[aria-current]")).toContainText("lead");
  await expect(page.locator("#tree-stop")).toHaveAccessibleName(/^Kill lead on/);
  await nav.getByRole("button", { name: "Add builder to grid" }).click();
  await expect(panes).toHaveCount(3);
  await nav.getByRole("button", { name: "Add solo to grid" }).click();
  await expect(page.locator(".grid-cell:visible .grid-cell-label")).toHaveText(["lead", "builder", "reviewer", "solo"]);
  await expect(nav.getByRole("button", { name: "Remove builder from grid" })).toBeVisible();
  await page.locator("#tree-working").getByRole("button", { name: /Open parent solo/ }).click();
  await expect(page.locator(".grid-cell")).toHaveCount(0);
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await expect(treeParent(page)).toContainText("app / solo");
  expect(f.writes).toEqual([]);
  expect(f.input).toBe(0);
});

test("Working now opens only the selected live terminal across projects and families", async ({ page }, info) => {
  const f = await openTree(page, [...standard(), session("checks", "working", { parent: "solo" }),
    session("ship", "working", { path: "/work/shop" })], []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  const now = page.getByRole("region", { name: /^Working now/ });
  await expect(now.getByRole("button", { name: /^Open / })).toHaveCount(4);
  await expect(now.getByRole("button", { name: /^Close session / })).toHaveCount(4);
  await expect(now.locator(".tree-dot.green")).toHaveCount(4);
  await expect(now.getByRole("button", { name: /^Open .*ship/ })).toContainText("shop");
  const checks = now.getByRole("button", { name: /^Open .*\bchecks\b/ });
  await expect(checks).toContainText("solo");
  await expect(checks).toContainText("app");
  expect(f.snapshots).toEqual([]);
  await checks.click();
  await expect(treeParent(page)).toContainText("app / checks");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await expect(page.locator("#tree-panel")).toBeHidden();
  await expect(page.locator(".grid-cell")).toHaveCount(0);
  expect(f.attaches).toEqual(["lead", "checks"]);
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
  if (desktop(info)) {
    await page.keyboard.press("p");
    await expect.poll(() => f.inputTarget).toBe("checks");
  }
  await showNavigation(page, info);
  await expect(checks).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#tree-projects [aria-current]")).toContainText("checks");
  await now.getByRole("button", { name: /Open parent solo/ }).click();
  await expect(treeParent(page)).toContainText("app / solo");
  await expect.poll(() => f.attaches).toEqual(["lead", "checks", "solo"]);
  await showNavigation(page, info);
  f.local = f.local.map(s => s.name === "solo" ? session("solo", "idle") : s.name === "reviewer" ? session("reviewer", "working", { parent: "lead" }) : s);
  await expect(now.getByRole("button", { name: /Open worker reviewer/ })).toBeVisible({ timeout: 9000 });
  await expect(now.getByRole("button", { name: /Open parent solo/ })).toHaveCount(0);
  await expect(now.getByRole("button", { name: /^Open / })).toHaveCount(4);
  await expect(now.getByRole("button", { name: /^Close session / })).toHaveCount(4);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await now.getByRole("button", { name: /Open parent ship/ }).click();
  await expect(treeParent(page)).toContainText("shop / ship");
  await expect(page.locator("#tree-panel")).toBeHidden();
  await expect.poll(() => f.attaches).toEqual(["lead", "checks", "solo", "ship"]);
  expect(f.snapshots).toEqual([]);
});

test("Workspaces shows each parent and active worker's own agent icon without opening a terminal", async ({ page }, info) => {
  if (!desktop(info)) await page.setViewportSize({ width: 320, height: 640 });
  const local = standard(), peer = elsewhere();
  local.find(s => s.name === "builder")!.identity.agentKind = "claude";
  local.find(s => s.name === "shelf")!.identity.agentKind = "custom";
  peer[0].identity.agentKind = "codex";
  const f = await openTree(page, local, peer);
  for (const [name, kind] of [["lead", "pi"], ["shelf", "shell"], ["deploy", "codex"]]) {
    const badge = startParent(page, name).locator(":scope > .harness-icon");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute("data-harness", kind);
  }
  const lead = startParent(page, "lead");
  await expect(lead.locator(".harness-icon")).toHaveCount(2);
  await expect(lead.locator('span [data-harness="claude"]')).toBeVisible();
  await expect(lead).toContainText("Working: builder");
  expect(await lead.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Tree shows each session's agent icon in Working now, Projects and Agents", async ({ page }, info) => {
  const local = standard();
  local.find(s => s.name === "builder")!.identity.agentKind = "claude";
  local.find(s => s.name === "reviewer")!.identity.agentKind = "custom";
  const f = await openTree(page, local, []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  const icon = (list: string, name: string) => page.locator(`#tree-${list} [data-id="id-${name}"] .harness-icon`);
  for (const [list, name, kind] of [["working", "builder", "claude"], ["projects", "builder", "claude"],
    ["projects", "lead", "pi"], ["projects", "reviewer", "shell"]] as const) {
    await expect(icon(list, name)).toBeVisible();
    await expect(icon(list, name)).toHaveAttribute("data-harness", kind);
    await expect(icon(list, name)).toHaveCSS("flex-grow", "0");
  }
  if (desktop(info)) {
    await page.locator("#tree-agents").click();
    await expect(icon("workers", "builder")).toHaveAttribute("data-harness", "claude");
    await expect(icon("workers", "builder")).toBeVisible();
  } else await expect(page.locator("#tree-agents")).toBeHidden();
  expect(f.attaches).toEqual(["lead"]);
  expect(f.snapshots).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Working now folds without losing the live count or changing the terminal", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  await showNavigation(page, info);
  const now = page.getByRole("region", { name: /^Working now/ });
  const builder = now.getByRole("button", { name: /Open worker builder/ });
  const toggle = now.locator("summary");
  await expect(builder).toBeVisible();
  await expect(toggle).toHaveText("Working now 2");
  const input = page.locator("#desktop-terminal-container.hydrated textarea");
  if (desktop(info)) {
    await input.focus();
    await expect(input).toBeFocused();
  }
  await toggle.click();
  if (desktop(info)) await expect(input).toBeFocused();
  await expect(builder).toBeHidden();
  await expect(page.locator("#tree-projects")).toBeVisible();
  f.local = f.local.map(s => s.name === "solo" ? session("solo", "idle") : s);
  await expect(toggle).toHaveText("Working now 1", { timeout: 9000 });
  await expect(builder).toBeHidden();
  await toggle.press("Enter");
  await expect(builder).toBeVisible();
  await expect(now.getByRole("button", { name: /Open parent solo/ })).toHaveCount(0);
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
  expect(f.snapshots).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Working now opens the exact remote child and never attaches its same-named replacement", async ({ page }, info) => {
  const f = await openTree(page, standard(), [...elsewhere(), session("builder", "working", { parent: "deploy" })]);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  const now = page.getByRole("region", { name: /^Working now/ });
  const peer = now.getByRole("button", { name: /^Open .*builder.*Studio/ });
  await expect(peer).toContainText("deploy");
  await expect(now.getByRole("button", { name: /^Open .*\bbuilder\b/ })).toHaveCount(2);
  await peer.press("Enter");
  await expect(treeParent(page)).toContainText("app / builder · Studio");
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  expect(f.attaches).toEqual(["lead", "builder"]);
  expect(f.attachedHosts[1]).toBe(new URL(PEER_ORIGIN).hostname);
  await showNavigation(page, info);
  await expect(now.locator("[aria-current]")).toContainText("Studio");
  f.peer = [...elsewhere(), session("builder", "working", { parent: "deploy", id: "replacement" })];
  await expect(page.locator("#tree-bar")).toBeHidden({ timeout: 9000 });
  expect(f.snapshots).toEqual([]);
  expect(f.attaches).toEqual(["lead", "builder"]);
  expect(f.writes).toEqual([]);
});

test("Tree removes completed work and offline machines without opening any details", async ({ page }, info) => {
  const f = await openTree(page, [session("lead", "working"), session("done", "done")],
    [session("remote", "working")]);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  await showNavigation(page, info);
  const now = page.getByRole("region", { name: /^Working now/ });
  await expect(now.getByRole("button", { name: /^Open / })).toHaveCount(2);
  await expect(now.getByRole("button", { name: /^Close session / })).toHaveCount(2);
  await expect(now.getByRole("button", { name: /Open parent lead/ })).toHaveAttribute("aria-current", "page");
  f.peerOnline = false;
  f.local[0] = session("lead", "done");
  // Observe the normal five-second refresh. Foregrounding also probes the mobile terminal socket.
  await expect(now.getByRole("heading")).toHaveText("Working now 0", { timeout: 9000 });
  await expect(now.getByRole("button")).toHaveCount(0);
  await expect(page.locator("#tree-projects")).toContainText("lead");
  await expect(page.locator("#tree-panel")).toBeHidden();
  expect(f.attaches).toEqual(["lead"]);
  expect(f.snapshots).toEqual([]);
  expect(f.writes).toEqual([]);
});

test("Tree keeps a newly delegated worker passive, including its human request", async ({ page }, info) => {
  test.skip(!desktop(info), "desktop sub-session notification");
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await page.locator("#tree-agents").click();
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

test("Inbox separates requests, problems and completed work without opening any sessions", async ({ page }) => {
  const blocked = session("release", "done", { plan: "active" });
  Object.assign(blocked.continuation!, { state: "blocked", activity: { kind: "blocked", at: ago(4), text: "Ship mobile" } });
  const finished = session("digest", "idle");
  const completedAt = ago(1);
  Object.assign(finished, { continuation: { state: "none", records: [], openDecisions: 0,
    activity: { kind: "complete", text: "Verify <notes>", at: completedAt } } });
  const stale = session("expired", "done");
  stale.runtimeState.stale = true;
  const fault = session("build", "failed");
  Object.assign(fault.runtimeState, { message: "Tests failed" });
  const f = await openTree(page, [...standard(), blocked, finished, stale, fault], elsewhere());
  const trigger = page.locator("#tree-home-inbox");
  await expect(trigger).toHaveText("Inbox (3)");
  await trigger.click();
  const dialog = page.locator("#tree-requests");
  await expect(dialog.locator("h3")).toHaveText(["Needs you", "Problems", "Completed"]);
  await expect(dialog.locator("#tree-questions button")).toHaveCount(3);
  await expect(dialog.locator("#tree-questions button").first()).toContainText("Publish");
  const problems = dialog.locator("#tree-problems button");
  await expect(problems).toHaveCount(2);
  await expect(problems.first()).toContainText("Plan blocked");
  await expect(problems.last()).toContainText("Tests failed");
  const results = dialog.locator("#tree-completed button");
  await expect(results).toHaveCount(3);
  await expect(results.first()).toContainText("Verify <notes>");
  await expect(results.first().locator("time")).toHaveAttribute("datetime", completedAt);
  await expect(results.last()).toContainText("Studio");
  await expect(results.last()).toContainText("zoo");
  await expect(dialog).not.toContainText("expired");
  await expect(dialog.locator("notes")).toHaveCount(0);
  await refresh(page);
  await expect(results).toHaveCount(3);
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
  expect(f.snapshots).toEqual([]);
  expect(f.planReads).toBe(0);
  expect(f.input).toBe(0);
  await results.last().click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => f.attachedHosts).toEqual(["studio.example.ts.net"]);
  expect(f.attaches).toEqual(["digest"]);
});

test("Inbox labels the existing screen preview without inferring requests or replacing the result button", async ({ page }) => {
  const f = await openTree(page, [session("builder", "done", { line: "Should I merge?" })], []);
  const trigger = page.locator("#tree-home-inbox");
  await expect(trigger).toHaveText("Inbox");
  await trigger.click();
  const result = page.locator("#tree-completed button");
  await expect(result).toContainText("Screen: Should I merge?");
  const button = await result.elementHandle();
  f.local[0]!.lastLine = "<b>Latest output</b>";
  await refresh(page);
  await expect(result).toContainText("Screen: <b>Latest output</b>");
  expect(await button!.evaluate(node => node.isConnected)).toBe(true);
  await expect(result.locator("b")).toHaveCount(0);
  await expect(page.locator("#tree-questions button")).toHaveCount(0);
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
  expect(f.snapshots).toEqual([]);
});

test("Inbox opens a problem for review without treating it as an approval or retry", async ({ page }, info) => {
  const lead = session("lead", "idle", { plan: "active" });
  Object.assign(lead.continuation!, { state: "stalled", activity: { kind: "stalled", text: "Ship mobile", at: ago(6) } });
  const f = await openTree(page, [lead], []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  await expect(page.locator("#tree-inbox")).toHaveText("Inbox");
  await page.locator("#tree-inbox").click();
  await page.locator("#tree-problems").getByRole("button", { name: /Plan stalled/ }).click();
  const review = page.locator("#inbox-dialog");
  await expect(review).toContainText("Ship mobile");
  await expect(review.getByRole("button", { name: /Full Plan/ })).toBeVisible();
  await expect(review.getByRole("button", { name: /Approve|Retry/ })).toHaveCount(0);
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
});

test("Inbox shows a finished Plan even with no requests and drops a replaced owner", async ({ page }) => {
  const lead = session("lead", "idle");
  Object.assign(lead, { continuation: { state: "none", records: [], openDecisions: 0,
    activity: { kind: "complete", text: "Verify launch", at: ago(2) } } });
  const f = await openTree(page, [lead], []);
  await expect(page.locator("#tree-home-inbox")).toHaveText("Inbox");
  await page.locator("#tree-home-inbox").click();
  await expect(page.locator("#tree-completed")).toContainText("Verify launch");
  f.local = [session("lead", "idle", { id: "replacement", line: "Should I continue?" })];
  await refresh(page);
  await expect(page.locator("#tree-requests")).toContainText("No recent results");
  await expect(page.locator("#tree-requests")).not.toContainText("Verify launch");
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
});

test("Tree keeps same-named worktrees and peer parents separate, including Inbox navigation", async ({ page }, info) => {
  const f = await openTree(page, [...standard(), session("other", "working", { path: "/else/app" })]);
  await expect(page.locator("#tree-parents")).toContainText("Studio");
  await expect(page.locator("#tree-parents h3")).toHaveCount(5);
  await startParent(page, "lead").click();
  await expect(treeParent(page)).toContainText("lead");
  await showNavigation(page, info);
  const projects = page.locator("#tree-projects");
  await expect(projects.locator(".tree-folder")).toHaveCount(5);
  if (desktop(info)) await projects.getByRole("button", { name: /^Open project app · else/ }).click();
  else {
    await projects.getByRole("button", { name: /^Choose parent in app · else/ }).click();
    await projects.getByRole("button", { name: /^Open parent other/ }).click();
  }
  await expect(treeParent(page)).toContainText("other");
  await showNavigation(page, info);
  await page.locator("#tree-inbox").click();
  await page.locator("#tree-questions button").filter({ hasText: "Publish" }).click();
  await page.locator("#inbox-dialog").getByRole("button", { name: "Open terminal", exact: true }).click();
  await expect(treeParent(page)).toContainText("lead");
  expect(f.attaches).not.toContain("builder");
  expect(f.attaches).not.toContain("reviewer");
  expect(f.writes).toEqual([]);
});

test("New session chooses the machine before the project and starts only on that machine", async ({ page }, info) => {
  if (!desktop(info)) await page.setViewportSize({ width: 320, height: 640 });
  const f = await openTree(page);
  const peerProjects = Promise.withResolvers<void>();
  await page.route("**/api/projects", async route => {
    const peer = new URL(route.request().url()).origin === PEER_ORIGIN;
    if (peer) await peerProjects.promise;
    await route.fulfill({ headers: cors, json: { projects: peer ? ["remote", "shared"] : ["local", "shared"] } });
  });
  await page.route(`${PEER_ORIGIN}/api/settings`, route => route.fulfill({ headers: cors, json: { effective: { cmds: ["shell"] } } }));
  await page.route(`${PEER_ORIGIN}/api/next-session-name**`, route => route.fulfill({ headers: cors, json: { name: "studio-new" } }));
  await page.route(`${PEER_ORIGIN}/api/create`, route => route.request().method() === "OPTIONS"
    ? route.fulfill({ headers: cors })
    : route.fulfill({ headers: cors, status: 400, json: { error: "fixture stopped" } }));
  await expect(page.locator("#tree-parents")).toContainText("Studio");
  await page.locator("#tree-start [data-action=new-session]").click();
  const machine = page.getByRole("combobox", { name: "Machine", exact: true });
  const search = page.locator("#new-project-name");
  await expect(machine).toBeVisible();
  await expect(machine).toHaveValue("");
  await expect(page.getByRole("button", { name: "Open project local" })).toBeVisible();
  await search.fill("local");
  await machine.selectOption({ label: "Studio" });
  await expect(machine).toHaveValue(PEER);
  await expect(search).toHaveValue("");
  await expect(page.locator("#project-list .card")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open folder on Studio" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create project on Studio" })).toBeVisible();
  await search.fill("rem");
  peerProjects.resolve();
  await expect(page.getByRole("button", { name: "Open project remote" })).toBeVisible();
  await expect(page.locator("#project-list .card")).toHaveCount(1);
  await search.fill("");
  await expect(page.locator("#project-picker-main")).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Open project shared" }).click();
  await expect(page.locator("#agent-view")).toContainText("Studio");
  await expect(page.locator("#agent-view")).toContainText("shared");
  await expect(page.locator("#session-name-input")).toHaveValue("studio-new");
  expect(f.writes).toEqual([]);
  await page.getByRole("button", { name: "Start shell" }).click();
  await expect(page.locator("#agent-create-error")).toContainText("fixture stopped");
  expect(f.writes).toEqual([{ origin: PEER_ORIGIN, path: "/api/create", body: { project: "shared", cmd: "shell", sessionName: "studio-new" } }]);
  await page.keyboard.press("Escape");
  await expect(machine).toHaveValue(PEER);
  await machine.selectOption("");
  await expect(page.getByRole("button", { name: "Open project local" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open project remote" })).toHaveCount(0);
  expect(f.attaches).toEqual([]);
});

test("New session keeps machine keyboard navigation separate and ignores a late project response", async ({ page }, info) => {
  const f = await openTree(page);
  const local = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  await page.route("**/api/projects", async route => {
    if (new URL(route.request().url()).origin === PEER_ORIGIN) return route.fulfill({ headers: cors, json: { projects: ["peer-only"] } });
    pending.resolve();
    await local.promise;
    await route.fulfill({ json: { projects: ["late"] } });
  });
  await expect(page.locator("#tree-parents")).toContainText("Studio");
  await page.locator("#tree-start [data-action=new-session]").click();
  await pending.promise;
  const machine = page.getByRole("combobox", { name: "Machine" });
  const finished = page.waitForEvent("requestfinished", request => request.url() === server.baseUrl + "/api/projects");
  try {
    await machine.focus();
    // Native selects on macOS open a menu on ArrowDown; type ahead to the peer instead.
    if (desktop(info)) await machine.pressSequentially("Studio");
    else await machine.selectOption(PEER);
    await expect(machine).toHaveValue(PEER);
    await expect(machine).toBeFocused();
    await expect(page.locator("#project-list")).toHaveText("peer-only");
  } finally {
    local.resolve();
  }
  await finished;
  await page.getByRole("button", { name: "Open project peer-only" }).focus();
  await expect(page.locator("#project-picker-main")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#project-list")).toHaveText("peer-only");
  expect(f.writes).toEqual([]);
  expect(f.attaches).toEqual([]);
});

test("New session distinguishes same-named machines and keeps a missing peer selected", async ({ page }) => {
  await page.route("**/api/info", route => route.fulfill({ json: { name: "Studio" } }));
  const f = await openTree(page);
  await page.route("**/api/projects", route => route.fulfill({ headers: cors, json: { projects: ["shared"] } }));
  await expect(page.locator("#tree-parents")).toContainText("deploy");
  await page.locator("#tree-start [data-action=new-session]").click();
  const machine = page.getByRole("combobox", { name: "Machine" });
  await expect(machine.locator("option")).toHaveText(["Studio", "Studio · studio.example.ts.net"]);
  await machine.selectOption(PEER);
  await expect(page.getByRole("button", { name: "Open project shared" })).toBeVisible();
  await page.route("**/api/tailnet/v1/candidates", route => route.fulfill({ json: { candidates: [] } }));
  await refresh(page);
  await expect(machine.locator("option:checked")).toHaveText("Machine unavailable");
  await expect(machine).toHaveValue(PEER);
  await machine.selectOption("");
  await expect(machine.locator("option:checked")).toHaveText("Studio");
  expect(f.writes).toEqual([]);
});

test("Tree opens a newly created parent with its own Plan and no automatic worker grid", async ({ page }, info) => {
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
  await expect(page.locator("#tree-panel")).toBeHidden();
  if (desktop(info)) {
    await page.locator("#tree-plan").click();
    await expect(page.locator("#tree-progress")).toContainText("Plan of fresh");
    await expect(page.locator("#tree-progress")).toContainText("Build it");
  } else {
    await page.locator("#plan-chip button").tap();
    await expect(page.locator(".continuation-dialog")).toContainText("Owner: fresh");
    await expect(page.locator(".continuation-dialog")).toContainText("Build it");
    await page.keyboard.press("Escape");
  }
  if (desktop(info)) await page.locator("#tree-agents").click();
  else await showNavigation(page, info);
  await expect(page.locator(desktop(info) ? "#tree-workers" : "#tree-projects")).toContainText("child");
  await expect.poll(() => f.attaches).toEqual(["fresh"]);
  expect(f.writes).toEqual([{ origin: new URL(server.baseUrl).origin, path: "/api/create",
    body: { project: "app", cmd: "shell", sessionName: "fresh" } }]);
});

test("Tree returns to Workspaces, including after reload", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  await page.getByRole("navigation", { name: "Projects and workspaces" }).getByRole("button", { name: "All workspaces" }).click();
  await expect(page.getByRole("region", { name: "Workspaces" }).getByRole("heading", { name: "Workspaces", exact: true })).toBeVisible();
  await expect(page.locator("#tree-resume")).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!history.state?.wolfpackTerminal)).toBe(false);
  await page.reload();
  await expect(page.locator("#tree-resume")).toContainText("lead");
  await expect(page.locator('#tree-resume [data-harness="pi"]')).toBeVisible();
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
});

test("Tree rejects a different Plan owner and dismisses Inbox only on the exposed terminal", async ({ page }, info) => {
  const f = await openTree(page, standard(), []);
  f.planOwner = "id-solo";
  await startParent(page, "lead").click();
  const terminal = page.locator("#desktop-terminal-container.hydrated canvas");
  await expect(terminal).toBeVisible();
  await page.locator(desktop(info) ? "#tree-plan" : "#plan-chip button").click();
  const plan = page.locator(desktop(info) ? "#tree-progress" : ".continuation-dialog");
  await expect(plan).toContainText(desktop(info) ? "Plan details unavailable" : "Plan owner changed");
  await expect(plan).not.toContainText("Build it");
  if (!desktop(info)) await page.keyboard.press("Escape");
  await showNavigation(page, info);
  await page.locator("#tree-inbox").click();
  await expect(terminal).toBeInViewport({ ratio: 1 });
  const box = (await terminal.boundingBox())!;
  const dialog = (await page.locator("#tree-requests").boundingBox())!;
  const x = box.x + 16, y = box.y + 16;
  if (desktop(info)) expect(x).toBeLessThan(dialog.x);
  else expect(y).toBeLessThan(dialog.y);
  if (desktop(info)) await page.mouse.click(x, y);
  else await page.touchscreen.tap(x, y);
  await expect(page.locator("#tree-requests")).toBeHidden();
  await expect(page.locator("#session-drawer")).toHaveAttribute("aria-hidden", "true");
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
  await showNavigation(page, info);
  await chooseProject(page, info, "shop", "intake");
  await expect(treeParent(page)).toContainText("intake");
  f.local.find(row => row.name === "solo")!.identity.wolfpackSessionId = "replacement";
  await showNavigation(page, info);
  await refresh(page);
  await page.locator("#tree-projects").getByRole("button", { name: "Choose parent in app" }).click();
  await expect(page.locator("#tree-projects [data-tree=parent][data-id=replacement]")).toBeVisible();
  await expect(treeParent(page)).toContainText("intake");
  expect(f.attaches).toEqual(["solo", "intake"]);
  await page.locator("#tree-projects [data-tree=parent][data-id=replacement]").click();
  await expect(treeParent(page)).toContainText("solo");
  // The old desktop terminal may still be parked. The replacement needs a fresh viewer.
  await expect.poll(() => f.attaches).toEqual(["solo", "intake", "solo"]);
});

test("Workspaces keeps actions above the project list and shows worker counts without attaching", async ({ page }, info) => {
  if (!desktop(info)) await page.setViewportSize({ width: 320, height: 640 });
  const f = await openTree(page);
  const home = page.locator("#tree-start");
  await expect(home).toContainText("Studio");
  const projects = home.locator("#tree-parents");
  await expect(home.getByRole("button", { name: "Project overview" })).toHaveCount(0);
  for (const name of [/^New session$/, /^Inbox \(3\)/, /All sessions/]) {
    const action = home.getByRole("button", { name });
    await expect(action).toBeVisible();
    // WebKit rounds fractional text widths in IntersectionObserver. Check the actual edges and hit target.
    const rect = (await action.boundingBox())!;
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(rect.y + rect.height).toBeLessThanOrEqual(Math.min(page.viewportSize()!.height, (await projects.boundingBox())!.y));
    expect(await action.evaluate(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    if (!desktop(info)) expect(rect.height).toBeGreaterThanOrEqual(44);
  }
  const folderName = projects.locator("section").filter({ hasText: "lead" }).locator("h3 > span");
  await expect(folderName).toHaveText("app");
  expect(await folderName.evaluate(node => node.clientHeight <= parseFloat(getComputedStyle(node).lineHeight) + 1)).toBe(true);
  await expect(startParent(page, "lead")).toContainText("2 workers");
  await expect(startParent(page, "solo")).not.toContainText("worker");
  await expect(projects.getByRole("button", { name: /^Open / })).toHaveCount(6);
  await expect(projects.getByRole("button", { name: /^Close session / })).toHaveCount(6);
  expect(await home.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  expect(f.attaches).toEqual([]);
  expect(f.snapshots).toEqual([]);
  expect(f.writes).toEqual([]);
});

for (const surface of ["Workspaces", "sidebar"]) test(`${surface} highlights only folders with working sessions, including nested workers`, async ({ page }, info) => {
  const f = await openTree(page, [
    session("lead", "idle", { plan: "decides" }),
    session("builder", "idle", { parent: "lead" }),
    session("nested", "working", { parent: "builder", path: "/other/app" }),
    session("other", "idle", { path: "/other/app" }),
    session("solo", "working", { path: "/work/shop" }),
  ], [session("peer", "idle")]);
  const sidebar = surface === "sidebar";
  if (sidebar) {
    await startParent(page, "solo").click();
    await expect(treeParent(page)).toContainText("solo");
    await showNavigation(page, info);
  }
  const folders = page.locator(sidebar ? "#tree-projects .tree-folder" : "#tree-parents h3");
  const label = "span:not(.visually-hidden)";
  const green = "rgb(69, 237, 126)";
  const local = folders.filter({ hasText: "app · work" });
  const peer = folders.filter({ hasText: "Studio" });
  await expect(folders).toHaveCount(4);
  await expect(local.locator(label)).toHaveCSS("color", green);
  await expect(local.locator("svg")).toHaveCSS("stroke", green);
  await expect(folders.filter({ hasText: "shop" }).locator(label)).toHaveCSS("color", green);
  await expect(folders.filter({ hasText: "app · other" }).locator(label)).not.toHaveCSS("color", green);
  await expect(peer.locator(label)).not.toHaveCSS("color", green);
  f.local = f.local.filter(s => s.name !== "nested");
  f.peer = [session("peer", "working")];
  // An open phone drawer polls every five seconds, including when a refresh is in flight.
  await expect(local.locator(label)).not.toHaveCSS("color", green, { timeout: 9000 });
  await expect(peer.locator(label)).toHaveCSS("color", green, { timeout: 9000 });
  await expect(local.locator("svg")).not.toHaveCSS("stroke", green);
  await expect(peer.locator("svg")).toHaveCSS("stroke", green);
  expect(f.attaches).toEqual(sidebar ? ["solo"] : []);
  expect(f.writes).toEqual([]);
});

test("Workspaces highlights active families without changing parent state or hiding requests", async ({ page }) => {
  const f = await openTree(page, [...standard(), session("nested", "working", { parent: "builder" })], []);
  const lead = startParent(page, "lead"), solo = startParent(page, "solo"), intake = startParent(page, "intake");
  const green = "rgb(69, 237, 126)";
  await expect(lead).toHaveCSS("color", green);
  await expect(lead).toContainText("Parent idle");
  await expect(lead).toContainText("Working: builder, nested");
  await expect(lead).not.toContainText("reviewer");
  await expect(startParent(page, "shelf")).not.toHaveCSS("color", green);
  await expect(lead).toContainText("Needs you");
  await expect(solo).toHaveCSS("color", green);
  await expect(intake).not.toHaveCSS("color", green);
  await expect(intake).toContainText("needs input");
  f.local = standard().map(s => s.name === "builder" ? session("builder", "done", { parent: "lead" }) : s);
  await refresh(page);
  await expect(lead).not.toHaveCSS("color", green);
  await expect(lead).not.toContainText("Working:");
  await expect(lead).toContainText("Needs you");
  f.local.push(session("next", "working", { parent: "lead" }));
  await refresh(page);
  await expect(lead).toHaveCSS("color", green);
  await expect(lead).toContainText("Working: next");
  await expect(solo).toHaveCSS("color", green);
  expect(f.attaches).toEqual([]);
  expect(f.writes).toEqual([]);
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
  await showNavigation(page, info);
  await expect(page.locator("#tree-bar")).toBeVisible();
  await expect(page.locator("#tree-bar").getByRole("button", { name: "Review", exact: true })).toHaveCount(0);
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  if (desktop(info)) {
    await page.locator("#tree-plan").click();
    await expect(page.locator("#tree-progress")).toContainText("Build it");
  } else await expect(page.locator("#tree-agents")).toBeHidden();
  await check("#tree-bar", "#tree-panel", "#tree-rail", desktop(info) ? "#tree-plan" : "#plan-chip");
  await page.locator("#tree-inbox").press("Enter");
  await check("#tree-requests");
  await page.keyboard.press("Escape");
  await expect(page.locator("#tree-inbox")).toBeFocused();
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
  expect(f.writes).toEqual([]);
});

test("mobile search scrolls with the Workspaces heading and keeps focus when filtering", async ({ page }, info) => {
  test.skip(desktop(info), "phone search");
  await page.setViewportSize({ width: 320, height: 568 });
  const rows = Array.from({ length: 18 }, (_, i) => session(`task-${i}`, "idle"));
  const f = await openTree(page, rows, []);
  const search = page.locator(".mobile-session-search summary");
  const create = page.locator("#tree-start .ws-title button");
  const button = (await create.boundingBox())!;
  const icon = (await search.boundingBox())!;
  expect(icon.x).toBeGreaterThanOrEqual(button.x + button.width);
  expect(icon.y).toBeCloseTo(button.y, 0);
  await startParent(page, "task-17").evaluate(node => node.scrollIntoView({ block: "end" }));
  await expect(create).not.toBeInViewport();
  await expect(search).not.toBeInViewport();
  await create.scrollIntoViewIfNeeded();
  await search.tap();
  const input = page.locator("#mobile-search");
  await input.tap();
  await page.keyboard.type("task-12");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("task-12");
  await expect(page.locator("#session-list .card:not([hidden]) .card-name-text")).toHaveText(["task-12"]);
  await input.clear();
  await expect(create).toBeInViewport();
  await expect(search).toBeInViewport();
  expect(f.attaches).toEqual([]);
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
  await expect(treeParent(page)).toContainText("solo");
  await showNavigation(page, info);
  await chooseProject(page, info, "shop", "intake");
  await expect(treeParent(page)).toContainText("intake");
  await showNavigation(page, info);
  await chooseProject(page, info, "app", "solo");
  await expect(treeParent(page)).toContainText("solo");
  await expect(page.locator("#tree-panel")).not.toContainText("Build it");
  await expect.poll(() => f.attaches.includes("intake")).toBe(true);
  expect(f.attaches).not.toContain("builder");
  if (!desktop(info)) await expect(page.locator("#session-drawer")).toHaveAttribute("aria-hidden", "true");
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
  // Without a previous review, the fallback when Tree cannot load selects the first request.
  await page.route("**/tree.bundle.js*", route => route.abort());
  const f = await loadSessions(page, standard(), elsewhere());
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
  const openLead = page.getByRole("button", { name: "Open terminal lead" });
  if (phone) await expect(openLead).toBeInViewport({ ratio: 1 });
  const output = cell.locator("pre");
  await cell.getByRole("button", { name: "Wrap lines" }).click();
  await output.evaluate(node => { node.scrollTop = 30; node.scrollLeft = 60; });
  expect(await output.evaluate(node => [node.scrollTop, node.scrollLeft])).toEqual([30, 60]);
  const pin = page.getByRole("button", { name: "Pin lead" });
  const openX = phone ? (await openLead.boundingBox())!.x : null;
  if (phone) expect((await pin.boundingBox())!.width).toBeGreaterThanOrEqual(44);
  await pin.click();
  if (phone) {
    await expect(page.getByRole("button", { name: "Unpin lead" })).toBeVisible();
    expect((await openLead.boundingBox())!.x).toBe(openX);
    await expect(openLead).toBeInViewport({ ratio: 1 });
  }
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
  const current = page.locator('#tree-projects [data-tree=parent][data-id="id-lead"]');
  const child = page.locator('#tree-projects [data-tree=worker][data-id="id-builder"]');
  await expect(child.locator(".tree-dot")).toHaveCSS("background-color", "rgb(69, 237, 126)");
  await expect(child.locator("small")).toHaveText("working");
  await expect(current).toHaveAttribute("aria-current", "page");
  await expect(current.locator(".tree-dot")).not.toHaveCSS("background-color", "rgb(69, 237, 126)");
  // An unchanged refresh must not detach the row mid-gesture.
  const original = await child.elementHandle();
  const loaded = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions");
  await refresh(page);
  await (await loaded).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await original.evaluate(node => node.isConnected)).toBe(true);
  f.local[1] = session("builder", "done", { parent: "lead" });
  await refresh(page);
  await expect(child.locator("small")).toHaveText("done");
  await expect(child.locator(".tree-dot")).not.toHaveCSS("background-color", "rgb(69, 237, 126)");
});

for (const overlay of ["drawer", "review", "Plan", "sidebar Plan"]) test(`pressing the exposed terminal dismisses the ${overlay} and returns focus without typing`, async ({ page }, info) => {
  test.skip(overlay === "drawer" && desktop(info) || overlay === "sidebar Plan" && !desktop(info), "layout-specific controls");
  const viaInbox = desktop(info) && (overlay === "review" || overlay === "Plan");
  const f = await openTree(page, [session("lead", "working", { plan: viaInbox ? "decides" : "active" })], []);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await expect(page.locator("#terminal-view")).not.toHaveClass(/swiping/);
  const input = page.locator("#desktop-terminal-container textarea");
  const keyboard = !desktop(info) && overlay === "review";
  if (keyboard) await page.locator("#kb-open-btn").tap();
  if (overlay === "drawer") await page.locator("#session-chip").tap();
  else if (overlay === "sidebar Plan") {
    await page.locator("#tree-plan").click();
    await page.locator("#tree-progress .continuation-badge").click();
  }
  else {
    if (viaInbox) {
      await page.locator("#tree-inbox").click();
      await page.locator("#tree-questions").getByRole("button", { name: /Publish/ }).click();
    } else await page.locator("#inbox-mobile").click();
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
  await expect(page.locator("#tree-panel")).toBeHidden();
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
  await page.locator("#tree-plan").click();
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
  await page.locator("#tree-agents").click();
  f.pending = [];
  await page.getByRole("button", { name: "Open family grid" }).click();
  await expect.poll(() => f.pending?.length).toBe(3);
  const home = page.locator("#tree-inbox");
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

async function openTreeWithStops(page: Page) {
  const f = await openTree(page, standard(), [...elsewhere(), session("builder", "working", { parent: "deploy", id: "remote-worker" })]);
  const stops: unknown[] = [];
  await page.route("**/api/kill", route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ headers: cors });
    stops.push([new URL(route.request().url()).origin, route.request().postDataJSON()]);
    return route.fulfill({ headers: cors, json: { ok: true } });
  });
  return { f, stops };
}

test("cancelling a row close never steals focus from the next session action", async ({ page }) => {
  const { stops } = await openTreeWithStops(page);
  const parents = page.locator("#tree-parents");
  await parents.getByRole("button", { name: /^Close session lead on/ }).press("Enter");
  await expect(page.locator("#app-dialog-cancel")).toBeFocused();
  const next = parents.getByRole("button", { name: /^Close session solo on/ });
  // Native close is queued. Move focus before its listener runs, like fast keyboard navigation.
  await next.evaluate(next => new Promise<void>(resolve => {
    document.getElementById("app-dialog")!.addEventListener("close", () => resolve(), { once: true });
    document.getElementById("app-dialog-cancel")!.click();
    next.focus();
  }));
  await expect(next).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#app-dialog-message")).toContainText('"solo"');
  expect(stops).toEqual([]);
});

test("Tree row close buttons ask before stopping a parent or worker without opening it", async ({ page }, info) => {
  if (!desktop(info)) await page.setViewportSize({ width: 320, height: 640 });
  const { f, stops } = await openTreeWithStops(page);
  const cancel = async (list: string, name: string) => {
    const close = page.locator("#tree-" + list).getByRole("button", { name: new RegExp(`^Close session ${name} on`) });
    await expect(close).toBeVisible();
    const box = (await close.boundingBox())!;
    if (!desktop(info)) expect(Math.min(box.height, box.width)).toBeGreaterThanOrEqual(44);
    await close.click();
    await expect(page.locator("#app-dialog-message")).toContainText(`"${name}"`);
    await expect(page.locator("#app-dialog-cancel")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#app-dialog")).not.toBeVisible();
    expect(stops).toEqual([]);
  };
  await cancel("parents", "solo");
  expect(f.attaches).toEqual([]);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  if (desktop(info)) {
    await page.locator("#tree-agents").click();
    await cancel("workers", "reviewer");
    await page.locator("#tree-agents").click();
  } else {
    await showNavigation(page, info);
    await cancel("projects", "reviewer");
  }
  await cancel("projects", "builder");
  await cancel("projects", "lead");
  await page.locator("#tree-working").getByRole("button", { name: "Close session builder on Studio" }).press("Enter");
  await expect(page.locator("#app-dialog-message")).toContainText('"builder"? Machine: Studio');
  expect(stops).toEqual([]);
  await page.locator("#app-dialog-confirm").click();
  await expect.poll(() => stops).toEqual([[PEER_ORIGIN, { session: "remote-worker" }]]);
  await expect(treeParent(page)).toContainText("app / lead");
  await expect(page.locator(".grid-cell")).toHaveCount(0);
  expect(f.attaches).toEqual(["lead"]);
  expect(f.input).toBe(0);
  expect(f.snapshots).toEqual([]);
  expect(f.writes.map(write => write.path)).toEqual(["/api/kill"]);
});

test("Tree Kill asks first and targets only the selected worker on its own machine", async ({ page }, info) => {
  const { f, stops } = await openTreeWithStops(page);
  await startParent(page, "lead").click();
  await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
  await showNavigation(page, info);
  const bar = page.locator("#tree-bar");
  const kill = bar.locator("#tree-stop");
  await expect(kill).toHaveText("Kill");
  await expect(kill).toHaveAccessibleName(/^Kill lead on/);
  await expect(kill).toHaveCSS("color", "rgb(255, 138, 128)");
  await kill.click();
  await expect(page.locator("#app-dialog-confirm")).toHaveText("Kill session");
  await expect(page.locator("#app-dialog-message")).toContainText('"lead"');
  await expect(page.locator("#app-dialog-message")).toContainText("Linked workers may also stop");
  await expect(page.locator("#app-dialog-confirm")).not.toBeFocused();
  await page.locator("#app-dialog-cancel").click();
  expect(stops).toEqual([]);
  await page.locator("#tree-working").getByRole("button", { name: /^Open worker builder.*Studio/ }).click();
  await expect(treeParent(page)).toContainText("builder · Studio");
  await showNavigation(page, info);
  await bar.getByRole("button", { name: /^Kill builder.*Studio/ }).click();
  await expect(page.locator("#app-dialog-message")).toContainText('"builder"? Machine: Studio');
  expect(stops).toEqual([]);
  await page.locator("#app-dialog-confirm").click();
  await expect.poll(() => stops).toEqual([[PEER_ORIGIN, { session: "remote-worker" }]]);
  await expect(page.locator("#tree-start")).toBeVisible();
  expect(f.input).toBe(0);
  expect(f.snapshots).toEqual([]);
});

for (const source of ["Workspaces", "sidebar"]) test(`Tree puts New session next to each folder in ${source} and opens the selected machine and path without switching parents`, async ({ page }, info) => {
  const landing = source === "Workspaces";
  if (landing && !desktop(info)) await page.setViewportSize({ width: 320, height: 640 });
  const f = await openTree(page, standard(), [session("remote", "idle", { path: "/studio/app" })]);
  const browsed: URL[] = [];
  await page.route(`${PEER_ORIGIN}/api/projects`, route => route.fulfill({ headers: cors, json: { projects: [] } }));
  await page.route("**/api/directories*", route => {
    const url = new URL(route.request().url());
    browsed.push(url);
    const current = url.searchParams.get("path") || "/home";
    return route.fulfill({ headers: cors, json: { current, parent: "/", home: "/home", directories: [], breadcrumbs: [] } });
  });
  if (!landing) {
    await startParent(page, "lead").click();
    await expect(page.locator("#desktop-terminal-container.hydrated canvas")).toBeVisible();
    await showNavigation(page, info);
  }
  const nav = page.locator(landing ? "#tree-parents" : "#tree-projects");
  const heading = landing ? "h3" : ".tree-folder";
  await expect(nav.locator(heading)).toHaveCount(3);
  await expect(nav.getByRole("button", { name: /^New session in/ })).toHaveCount(3);
  if (!landing) await expect(nav.locator(".tree-actions")).not.toContainText("New session");
  const remote = nav.locator("section").filter({ hasText: "Studio" });
  const add = remote.getByRole("button", { name: /New session in app.*Studio/ });
  await expect(add).toBeVisible();
  // The drawer can still be sliding. Compare both controls in the same frame.
  const { folder, box } = await add.evaluate((button, heading) => ({
    folder: button.closest("section")!.querySelector(heading)!.getBoundingClientRect().toJSON(),
    box: button.getBoundingClientRect().toJSON(),
  }), heading);
  expect(box.x).toBeGreaterThanOrEqual(folder.x + folder.width);
  expect(box.y + box.height / 2).toBeGreaterThanOrEqual(folder.y);
  expect(box.y + box.height / 2).toBeLessThanOrEqual(folder.y + folder.height);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await add.click();
  await expect(page.locator("#directory-browser-title")).toContainText("Studio");
  await expect.poll(() => browsed.at(-1)?.searchParams.get("path")).toBe("/studio/app");
  expect(new Set(browsed.map(url => url.origin))).toEqual(new Set([PEER_ORIGIN]));
  expect(f.attaches).toEqual(landing ? [] : ["lead"]);
  expect(f.writes).toEqual([]);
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
