import { expect, type Page } from "@playwright/test";
import { test } from "./all-sessions";
import { startTestServer, type TestServer } from "./helpers";
let server: TestServer;
test.beforeAll(async () => { server = await startTestServer(); });
test.afterAll(() => server?.close());
const at = { old: "2026-10-20T10:00:00Z", recent: "2026-10-20T11:00:00Z" };
function session(name: string, state: string, time: string, parent?: string) {
  return { name, identity: { wolfpackSessionId: name, ...(parent ? { parentSession: { wolfpackSessionId: parent, wolfpackSessionName: parent } } : {}) }, runtimeState: { state, authority: "manifest", source: "local-manifest", freshness: "fresh", stale: false, changedAt: time }, activity: { lastRenderedActivityAt: time } };
}
async function fixture(page: Page, sessions: ReturnType<typeof session>[]) {
  await page.route("**/api/tailnet/v1/candidates", route => route.fulfill({ json: { candidates: [] } }));
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions } }));
}
const dashboardRows = (page: Page) => page.locator('#session-list .card');

test("A1 unequal timestamps permit manual keyboard ordering within a tier and survive reload", async ({ page }) => {
  await fixture(page, [session("alpha", "working", at.recent), session("beta", "working", at.old), session("need", "needs-input", at.old)]);
  await page.goto(server.baseUrl);
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['need', 'alpha', 'beta']);
  const alpha = dashboardRows(page).filter({ has: page.locator('[data-session="alpha"].card-open') }).locator('.card-open');
  await alpha.focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['need', 'beta', 'alpha']);
  await expect(page.locator('#session-order-status')).toContainText('alpha moved to position 2');
  await expect(page.locator('#session-order-instructions')).toContainText('within its attention tier');
  await page.reload();
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['need', 'beta', 'alpha']);
});

test("keyboard ordering skips a working session promoted for a Plan decision", async ({ page }) => {
  const decision = { ...session("decision", "working", at.recent), continuation: { openDecisions: 1, state: "needs_decision", records: [] } };
  await fixture(page, [session("alpha", "working", "2026-10-20T12:00:00Z"), decision, session("beta", "working", at.old)]);
  await page.goto(server.baseUrl);
  const names = dashboardRows(page).locator(".card-name-text");
  await expect(names).toHaveText(["decision", "alpha", "beta"]);
  await dashboardRows(page).locator('.card-open[data-session="alpha"]').focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(names).toHaveText(["decision", "beta", "alpha"]);
  await page.locator('#dashboard-session-filter [data-session-card-view="work"]').click();
  await expect(page.locator("#session-list .needs-you")).toHaveCount(0);
  await expect(dashboardRows(page).locator('.card-open[data-session="decision"]')).toHaveCount(1);
});

test("A1 unpositioned rows keep sorting by recency after manual rows across refreshes", async ({ page }) => {
  const sessions = [session('manual', 'working', at.old), session('beta', 'working', at.old), session('gamma', 'working', at.recent)];
  await page.addInitScript(() => localStorage.setItem('wolfpack-session-order', JSON.stringify({ version: 1, sessions: [{ machineUrl: '', sessionId: 'manual' }] })));
  await fixture(page, sessions);
  await page.goto(server.baseUrl);
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['manual', 'gamma', 'beta']);
  sessions[1] = session('beta', 'working', at.recent);
  sessions[2] = session('gamma', 'working', at.old);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['manual', 'beta', 'gamma']);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-session-order')!).sessions)).toEqual([{ machineUrl: '', sessionId: 'manual' }]);
});

test("per-row UI placement leaves untouched work and need rows automatic", async ({ page }) => {
  const sessions = [
    session('need-old', 'needs-input', at.old), session('need-new', 'needs-input', at.recent),
    session('alpha', 'working', at.recent), session('beta', 'working', '2026-10-20T10:59:00Z'),
    session('gamma', 'working', at.old), session('delta', 'working', '2026-10-20T09:00:00Z'),
  ];
  await fixture(page, sessions);
  await page.goto(server.baseUrl);
  const names = dashboardRows(page).locator('.card-name-text');
  await expect(names).toHaveText(['need-old', 'need-new', 'alpha', 'beta', 'gamma', 'delta']);
  await dashboardRows(page).locator('.card-open[data-session="alpha"]').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(names).toHaveText(['need-old', 'need-new', 'beta', 'alpha', 'gamma', 'delta']);
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-session-order')!).sessions);
  await expect.poll(stored).toEqual([{ machineUrl: '', sessionId: 'alpha', position: 1, tier: 'work' }]);
  sessions[0] = session('need-old', 'needs-input', at.recent);
  sessions[1] = session('need-new', 'needs-input', at.old);
  sessions[3] = session('beta', 'working', '2026-10-20T09:00:00Z');
  sessions[4] = session('gamma', 'working', at.recent);
  sessions[5] = session('delta', 'working', '2026-10-20T12:00:00Z');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(names).toHaveText(['need-new', 'need-old', 'delta', 'alpha', 'gamma', 'beta']);
  await page.reload();
  await expect(names).toHaveText(['need-new', 'need-old', 'delta', 'alpha', 'gamma', 'beta']);
  await dashboardRows(page).locator('.card-open[data-session="beta"]').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(names).toHaveText(['need-new', 'need-old', 'delta', 'alpha', 'beta', 'gamma']);
  await expect.poll(stored).toEqual([{ machineUrl: '', sessionId: 'alpha', position: 1, tier: 'work' }, { machineUrl: '', sessionId: 'beta', position: 2, tier: 'work' }]);
});

test("N-A3 a placed work row follows wait age after changing tier, including reload", async ({ page }) => {
  const sessions = [session('need-old', 'needs-input', at.old), session('need-new', 'needs-input', at.recent), session('placed', 'working', at.recent), session('worker', 'working', at.old)];
  await fixture(page, sessions);
  await page.goto(server.baseUrl);
  await dashboardRows(page).locator('.card-open[data-session="placed"]').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['need-old', 'need-new', 'worker', 'placed']);
  sessions[2] = session('placed', 'needs-input', '2026-10-20T12:00:00Z');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['need-old', 'need-new', 'placed', 'worker']);
  await page.reload();
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['need-old', 'need-new', 'placed', 'worker']);
});

for (const legacyPosition of [undefined, 1]) test(`legacy v1 placement (${legacyPosition ?? 'identity-only'}) binds to its first observed tier`, async ({ page }) => {
  await page.addInitScript(position => localStorage.setItem('wolfpack-session-order', JSON.stringify({ version: 1, sessions: [{ machineUrl: '', sessionId: 'placed', ...(position === undefined ? {} : { position }) }] })), legacyPosition);
  const sessions = [session('need-old', 'needs-input', at.old), session('need-new', 'needs-input', at.recent), session('placed', 'working', at.old), session('worker', 'working', at.recent)];
  await fixture(page, sessions);
  await page.goto(server.baseUrl);
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(legacyPosition === undefined ? ['need-old', 'need-new', 'placed', 'worker'] : ['need-old', 'need-new', 'worker', 'placed']);
  sessions[2] = session('placed', 'needs-input', '2026-10-20T12:00:00Z');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['need-old', 'need-new', 'placed', 'worker']);
});

test("A1 drag visibly reorders rows with distinct output timestamps", async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'desktop pointer; mobile keyboard and existing touch drag specs cover the shared move path');
  await fixture(page, [session('alpha', 'working', at.recent), session('beta', 'working', at.old)]);
  await page.goto(server.baseUrl);
  const alpha = dashboardRows(page).filter({ has: page.locator('[data-session="alpha"].card-open') });
  const beta = dashboardRows(page).filter({ has: page.locator('[data-session="beta"].card-open') });
  const a = await alpha.boundingBox(); const b = await beta.boundingBox();
  expect(a).not.toBeNull(); expect(b).not.toBeNull();
  await page.mouse.move(b!.x + 20, b!.y + b!.height / 2);
  await page.mouse.down();
  await page.mouse.move(a!.x + 20, a!.y + a!.height / 4, { steps: 8 });
  await expect(page.locator('.session-order-floating')).toBeVisible();
  await page.mouse.up();
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['beta', 'alpha']);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-session-order')!).sessions)).toEqual([{ machineUrl: '', sessionId: 'beta', position: 0, tier: 'work' }]);
});

test("A2 dashboard Cmd+Arrow includes the pinned session once", async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'desktop shortcut');
  await fixture(page, [session('n1', 'needs-input', at.old), session('w1', 'working', at.recent)]);
  const attaches: string[] = [];
  await page.routeWebSocket(/\/ws\/pty/, socket => socket.onMessage(message => {
    if (typeof message !== 'string') return;
    const data = JSON.parse(message);
    if (data.type !== 'attach') return;
    attaches.push(new URL(socket.url()).searchParams.get('session')!);
    for (const type of ['attach_ack', 'prefill_done', 'pty_ready']) socket.send(JSON.stringify({ type }));
  }));
  await page.goto(server.baseUrl);
  await page.locator('#session-list .needs-you .card-terminal').click();
  await expect.poll(() => attaches).toEqual(['n1']);
  await page.locator('#sidebar-expand-btn').click();
  await expect(page.locator('body')).toHaveClass(/sessions-expanded/);
  await page.keyboard.press('Meta+ArrowDown');
  await expect.poll(() => attaches).toEqual(['n1', 'w1']);
  await page.locator('#sidebar-expand-btn').click();
  await page.keyboard.press('Meta+ArrowDown');
  await expect.poll(() => attaches).toEqual(['n1', 'w1', 'n1']);
});

test("A3 a waiting descendant pulls its idle parent tree ahead of working roots", async ({ page }) => {
  await fixture(page, [session('worker', 'working', at.recent), session('parent', 'idle', at.old), session('child', 'needs-input', at.old, 'parent')]);
  await page.goto(server.baseUrl);
  await expect(dashboardRows(page).locator('.card-name-text')).toHaveText(['child', 'parent', 'worker']);
  // The only child has its own Inbox row. No empty inventory disclosure.
  await expect(dashboardRows(page).locator('button.delegation-sidebar-toggle')).toHaveCount(0);
  await expect(dashboardRows(page).getByRole('img', { name: '1 child agent: 1 needs you' })).toBeVisible();
  await expect(page.locator('#session-list .needs-you .card-name-text')).toHaveText(['child']);
});
