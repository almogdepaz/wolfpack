#!/usr/bin/env bun
/**
 * Records the site/README/promo demo scenes against fixture servers (synthetic
 * sessions, real app, real websocket relay, real ghostty renderer).
 *
 *   bun run demo:record [--scene desktop|mobile|cli|cards|stills|all] [--dry] [--out .demo-out] [--dpr 1] [--forbid a,b]
 *
 * --dry          checkpoint screenshots only (no screencast frames)
 * --scene        one scene or "all" (default)
 * --out          output root (default .demo-out); each scene writes <out>/<scene>/
 * --dpr          device scale factor for the desktop and card scenes (mobile is always 2);
 *                the browser is launched with a matching --force-device-scale-factor so
 *                screencast frames are device pixels, not CSS pixels
 * --forbid       extra strings the privacy gate must never see (comma separated)
 *
 * Every scene writes <out>/<scene>/checkpoints/NN-<name>.png and scene.json
 * (checkpoint timeline, frame count). Without --dry it also writes
 * <out>/<scene>/frames/ (CDP screencast PNGs + frames.json) for demo:encode.
 * The page HTML is checked by the privacy gate at every checkpoint and at
 * screencast start/stop; a hit aborts the run.
 */
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadFixtures, type DemoFixtures } from "./fixtures";
import {
  CURSOR_SCRIPT,
  DEMO_OUT,
  acknowledgeAll,
  Pointer,
  assertFreeDisk,
  browserArgs,
  freezeClock,
  guardPage,
  installPeer,
  parseArgs,
  startCapture,
  startFixtureServer,
  waitLive,
  type Capture,
  type FixtureServer,
} from "./lib";
import { forbiddenStrings, parseForbidList } from "./privacy-gate";

export const SCENES = ["desktop", "mobile", "cli", "cards", "stills"] as const;
type SceneName = typeof SCENES[number];

/** Same size as the stills so the hero poster (desktop-sessions) matches the loop's first frame. */
const DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const;
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
const MOBILE_SCALE = 2;
const CARD_VIEWPORT = { width: 1920, height: 1080 } as const;
const STILL_VIEWPORT = { width: 1440, height: 900 } as const;
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const CARDS_DIR = join(import.meta.dirname, "cards");
const CARD_ORDER = ["title", "privacy", "install", "end"] as const;

interface Options {
  readonly dry: boolean;
  readonly out: string;
  readonly dpr: number;
  readonly forbidden: readonly string[];
}

interface Checkpoint {
  readonly name: string;
  readonly atMs: number;
  readonly file: string;
  /** Screencast segment and frame count when the checkpoint was taken (encode cuts by these). */
  readonly segment: string | undefined;
  readonly frame: number | undefined;
}

/** One scene's output directory, checkpoint log and optional screencast. */
class SceneRecorder {
  readonly dir: string;
  private readonly checkpoints: Checkpoint[] = [];
  private readonly started = Date.now();
  private capture: Capture | undefined;
  private segment = 0;
  private segmentDir = "frames";

  constructor(readonly scene: string, private readonly options: Options) {
    this.dir = join(options.out, scene);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(join(this.dir, "checkpoints"), { recursive: true });
  }

  async checkpoint(page: Page, name: string): Promise<void> {
    await guardPage(page, `${this.scene}/${name}`, this.options.forbidden);
    const file = join(this.dir, "checkpoints", `${String(this.checkpoints.length + 1).padStart(2, "0")}-${name}.png`);
    const frame = this.capture?.count();
    await page.screenshot({ path: file, animations: "allow", caret: "initial" });
    this.checkpoints.push({ name, atMs: Date.now() - this.started, file, segment: this.capture ? this.segmentDir : undefined, frame });
  }

  /** Records where the screencast is (no screenshot, no pause) so encode can split scenes there. */
  mark(name: string): void {
    if (!this.capture) return;
    this.checkpoints.push({ name, atMs: Date.now() - this.started, file: "", segment: this.segmentDir, frame: this.capture.count() });
  }

  /** Starts a screencast segment (none in --dry). Cards record one segment per card. */
  async startFrames(context: BrowserContext, page: Page, label = ""): Promise<void> {
    if (this.options.dry) return;
    await guardPage(page, `${this.scene}/screencast-start`, this.options.forbidden);
    this.segment += 1;
    this.segmentDir = label ? `frames-${label}` : "frames";
    this.capture = await startCapture(context, page, join(this.dir, this.segmentDir));
  }

  async stopFrames(page: Page): Promise<number> {
    if (!this.capture) return 0;
    await guardPage(page, `${this.scene}/screencast-stop`, this.options.forbidden);
    const count = this.capture.count();
    await this.capture.stop();
    this.capture = undefined;
    this.frameCounts.push(count);
    return count;
  }

  private readonly frameCounts: number[] = [];

  finish(extra: Record<string, unknown> = {}): void {
    const summary = {
      scene: this.scene,
      dry: this.options.dry,
      durationMs: Date.now() - this.started,
      frameCount: this.frameCounts.reduce((total, count) => total + count, 0),
      segments: this.segment,
      checkpoints: this.checkpoints.map((checkpoint) => ({ ...checkpoint, file: checkpoint.file ? checkpoint.file.slice(this.dir.length + 1) : "" })),
      ...extra,
    };
    writeFileSync(join(this.dir, "scene.json"), `${JSON.stringify(summary, null, 2)}\n`);
    console.log(JSON.stringify({ scene: this.scene, frameCount: summary.frameCount, checkpoints: summary.checkpoints.length }));
  }
}

interface Stage {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly home: FixtureServer;
  readonly peer: FixtureServer;
  readonly fixtures: DemoFixtures;
}

interface StageOptions {
  readonly viewport: { width: number; height: number };
  readonly dpr: number;
  readonly mobile: boolean;
  /** Draw the pointer (recordings); stills leave it out. */
  readonly cursor?: boolean;
  /** Runs against the context before the page loads (extra routes). */
  readonly prepare?: (context: BrowserContext) => Promise<void>;
}

async function openStage(browser: Browser, options: StageOptions): Promise<Stage> {
  const fixtures = loadFixtures();
  // Sequential on purpose: "Needs you" sorts by when each server first observed the
  // waiting state, so the workstation must be observed before the MacBook every take.
  const home = await startFixtureServer("workstation");
  await acknowledgeAll(home);
  const peer = await startFixtureServer("macbook");
  await acknowledgeAll(peer);
  const peerMachine = fixtures.machines.macbook!;
  const context = await browser.newContext({
    viewport: options.viewport,
    deviceScaleFactor: options.dpr,
    colorScheme: "dark",
    timezoneId: "UTC",
    locale: "en-US",
    ...(options.mobile ? { isMobile: true, hasTouch: true, userAgent: IPHONE_UA } : {}),
  });
  await freezeClock(context, fixtures.clock);
  await installPeer(context, home.baseUrl, {
    origin: `https://${peerMachine.host}`,
    host: peerMachine.host,
    tailnetNodeId: peerMachine.tailnetNodeId,
    server: peer,
  });
  if (options.cursor ?? !options.mobile) await context.addInitScript(CURSOR_SCRIPT);
  // These scenes show the complete session list, not the default Projects view.
  await context.addInitScript(() => {
    try { localStorage.setItem("wolfpack-home", "sessions"); } catch { /* about:blank has no storage. */ }
  });
  await options.prepare?.(context);
  const page = await context.newPage();
  await page.goto(`${home.baseUrl}/`);
  await page.locator(".card-open").first().waitFor({ timeout: 20_000 });
  await page.locator(`.card-open[data-session="mobile-app"]:not([data-machine=""])`).first().waitFor({ state: "attached", timeout: 20_000 });
  return { page, context, home, peer, fixtures };
}

async function closeStage(stage: Stage): Promise<void> {
  await stage.context.unrouteAll({ behavior: "ignoreErrors" });
  await stage.context.close();
  await Promise.all([stage.home.close(), stage.peer.close()]);
}

function localCard(page: Page, scope: string, session: string): Locator {
  return page.locator(`${scope} .card-open[data-session="${session}"][data-machine=""]`).first();
}

function remoteCard(page: Page, scope: string, session: string): Locator {
  return page.locator(`${scope} .card-open[data-session="${session}"]:not([data-machine=""])`).first();
}

/** Remote extension consent lives in page memory and names the peer origin; accept it off camera. */
async function trustRemoteExtensions(page: Page): Promise<void> {
  const prompt = page.locator('form.extension-access-prompt[aria-label="Trust selected machine browser code?"]');
  if (await prompt.waitFor({ timeout: 4000 }).then(() => true, () => false)) {
    await prompt.getByRole("button", { name: "Trust this inventory" }).click();
    await prompt.waitFor({ state: "detached", timeout: 5000 });
  }
}

/** S1–S4: dashboard, answer a needs-input session in its terminal, switch/resize/grid, delegation tree. */
async function recordDesktop(browser: Browser, options: Options): Promise<void> {
  const recorder = new SceneRecorder("desktop", options);
  const stage = await openStage(browser, { viewport: DESKTOP_VIEWPORT, dpr: options.dpr, mobile: false });
  const { page, context, home } = stage;
  // Start on empty space between the summary and the filters, so no card shows a hover state.
  const rest = { x: DESKTOP_VIEWPORT.width * 0.5, y: 120 };
  const pointer = new Pointer(page, rest);
  try {
    await page.locator("#session-list .needs-you .card").first().waitFor();
    await page.waitForTimeout(1200);
    await recorder.startFrames(context, page);
    await pointer.moveTo(rest.x, rest.y, 1);
    await page.waitForTimeout(900);
    await recorder.checkpoint(page, "s1-dashboard");
    // Hold "Needs you" for about 2.5 s (1.6 s still, then a ~0.9 s glide and settle) before the first click.
    await page.waitForTimeout(1600);
    await pointer.glide(page.locator("#session-list .needs-you .card").first(), 700);

    // S2: open the session that needs input and answer it in the terminal.
    recorder.mark("s2-start");
    await pointer.click(localCard(page, "#session-list .needs-you", "api-gateway"));
    await waitLive(page);
    await page.waitForTimeout(1100);
    await recorder.checkpoint(page, "s2-needs-input");
    await pointer.click(page.locator("#desktop-terminal-container canvas"), 450);
    await page.keyboard.type("y", { delay: 120 });
    await page.waitForTimeout(3600);
    await recorder.checkpoint(page, "s2-answered");
    recorder.mark("s3-start");

    // S3: instant switching through the sidebar, live resize, then a grid.
    for (const session of ["billing-service", "docs-site", "web-dashboard"]) {
      await pointer.click(localCard(page, "#sidebar-session-list", session), 120);
      await waitLive(page, 5000);
      await page.waitForTimeout(650);
    }
    await recorder.checkpoint(page, "s3-switched");
    const divider = page.locator("#workspace-context-divider:visible, #workspace-left-divider:visible").first();
    if (await divider.count()) {
      await pointer.drag(divider, 260);
      await page.waitForTimeout(700);
      await recorder.checkpoint(page, "s3-resized");
      await pointer.drag(divider, -260);
      await page.waitForTimeout(500);
    }
    for (const session of ["billing-service", "docs-site"]) {
      await pointer.click(page.locator(`#sidebar-session-list .grid-btn[data-session="${session}"][data-machine=""]`), 200);
      await page.waitForTimeout(900);
    }
    await page.locator("#desktop-grid-container .grid-cell").nth(2).waitFor({ timeout: 10_000 });
    await page.waitForTimeout(1200);
    await recorder.checkpoint(page, "s3-grid");
    recorder.mark("s4-start");

    // S4: the answered agent spawned two children; open its delegation tree.
    const toggle = page.locator('#sidebar-session-list [data-action="delegation-toggle"]').first();
    await toggle.waitFor({ timeout: 15_000 });
    await pointer.click(toggle, 300);
    await page.waitForTimeout(700);
    await pointer.click(localCard(page, "#sidebar-session-list", "api-gateway"), 200);
    await page.locator("#delegation-grid-container .delegation-grid-cell").nth(2).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1200);
    await recorder.checkpoint(page, "s4-delegation");
    await Promise.all([
      home.play("201-load-test", "201-load-test-done.ans"),
      home.play("api-gateway", "api-gateway-child-report.ans"),
    ]);
    await page.waitForTimeout(1800);
    await recorder.checkpoint(page, "s4-reported");
    await recorder.stopFrames(page);
    recorder.finish();
  } finally {
    await closeStage(stage);
  }
}

/** S5: phone dashboard → Needs you → terminal → y + Enter → Back → a MacBook session. */
async function recordMobile(browser: Browser, options: Options): Promise<void> {
  const recorder = new SceneRecorder("mobile", options);
  const stage = await openStage(browser, { viewport: MOBILE_VIEWPORT, dpr: MOBILE_SCALE, mobile: true });
  const { page, context } = stage;
  try {
    // Pre-roll (not recorded): consent to the peer's extensions, then return to the top.
    const peerCard = remoteCard(page, "#session-list", "mobile-app");
    await peerCard.scrollIntoViewIfNeeded();
    await peerCard.tap();
    await page.locator("canvas").first().waitFor({ timeout: 15_000 });
    await trustRemoteExtensions(page);
    await page.locator("#back-btn:visible").first().tap();
    await page.locator(".card-open").first().waitFor();
    await page.evaluate(() => {
      for (const element of [document.scrollingElement, ...document.querySelectorAll("*")]) if (element && element.scrollTop) element.scrollTop = 0;
    });
    await page.waitForTimeout(800);

    await recorder.startFrames(context, page);
    await page.waitForTimeout(1300);
    await recorder.checkpoint(page, "s5-dashboard");
    // Hold the dashboard with "Needs you" for about 2.5 s before the tap, like the desktop scene.
    await page.waitForTimeout(1200);
    await localCard(page, "#session-list .needs-you", "api-gateway").tap();
    await page.locator("canvas").first().waitFor({ timeout: 15_000 });
    await waitLive(page).catch(() => undefined);
    await page.waitForTimeout(1600);
    await recorder.checkpoint(page, "s5-terminal");
    await page.locator("#kb-open-btn").tap();
    await page.waitForTimeout(500);
    await page.keyboard.type("y", { delay: 120 });
    await page.waitForTimeout(250);
    await page.locator('#kb-accessory .kb-key[data-key="Enter"]').tap();
    await page.waitForTimeout(3600);
    await recorder.checkpoint(page, "s5-answered");
    await page.locator("#back-btn:visible").first().tap();
    await page.waitForTimeout(900);
    const peer = remoteCard(page, "#session-list", "mobile-app");
    await peer.scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    await recorder.checkpoint(page, "s5-machines");
    await peer.tap();
    await page.locator("canvas").first().waitFor({ timeout: 15_000 });
    await waitLive(page).catch(() => undefined);
    await page.waitForTimeout(1800);
    await recorder.checkpoint(page, "s5-remote");
    await recorder.stopFrames(page);
    recorder.finish();
  } finally {
    await closeStage(stage);
  }
}

async function openCard(browser: Browser, options: Options, card: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: CARD_VIEWPORT, deviceScaleFactor: options.dpr, colorScheme: "dark", timezoneId: "UTC", locale: "en-US" });
  const page = await context.newPage();
  await page.goto(pathToFileURL(join(CARDS_DIR, `${card}.html`)).href, { waitUntil: "load" });
  return { context, page };
}

async function playCard(browser: Browser, options: Options, recorder: SceneRecorder, card: string): Promise<void> {
  const { context, page } = await openCard(browser, options, card);
  try {
    await recorder.startFrames(context, page, card);
    await page.locator("body[data-done]").waitFor({ timeout: 30_000 });
    await recorder.checkpoint(page, card);
    await recorder.stopFrames(page);
  } finally {
    await context.close();
  }
}

/** S6: the CLI card (spawn, events, --machine). */
async function recordCli(browser: Browser, options: Options): Promise<void> {
  const recorder = new SceneRecorder("cli", options);
  await playCard(browser, options, recorder, "cli");
  recorder.finish();
}

/** S0, S7, S8 and the end card. */
async function recordCards(browser: Browser, options: Options): Promise<void> {
  const recorder = new SceneRecorder("cards", options);
  for (const card of CARD_ORDER) await playCard(browser, options, recorder, card);
  recorder.finish({ cards: CARD_ORDER });
}

/** Device scale each scene renders at; the browser is launched to match (see browserArgs). */
function sceneScale(scene: SceneName, options: Options): number {
  if (scene === "mobile") return MOBILE_SCALE;
  // Stills are page.screenshot() captures, which are device pixels at any context scale.
  return scene === "stills" ? 1 : options.dpr;
}

/**
 * A demo context view loaded through the real extension loader (only the
 * catalog and asset transport are fulfilled here, as in tests/e2e/widget-fixture.ts),
 * so the widgets still shows genuine panel chrome around fictional content.
 */
const REVIEW_WIDGET_SOURCE = `export default host => {
  host.registerContextView({
    id: "review",
    title: "Review plan",
    mount(container) {
      const items = [
        ["done", "Token-bucket limiter on /v1/public"],
        ["done", "429 responses carry Retry-After"],
        ["done", "Load test: p95 38 ms at 50 rps"],
        ["open", "Security review: token expiry"],
        ["open", "Document limits in docs/api.md"],
      ];
      container.innerHTML = '<div style="padding:16px 18px;font:14px/1.5 system-ui,sans-serif;color:#e8ece9">'
        + '<div style="font-weight:700;margin-bottom:4px">.plans/200-review.md</div>'
        + '<div style="color:#8a938d;margin-bottom:14px">api-gateway · 3 of 5 done</div>'
        + items.map(([state, text]) => '<div style="display:flex;gap:10px;padding:7px 0;border-top:1px solid rgba(255,255,255,.07)">'
          + '<span style="color:' + (state === "done" ? "#45ed7e" : "#f6c35c") + '">' + (state === "done" ? "✓" : "○") + '</span>'
          + '<span style="color:' + (state === "done" ? "#8a938d" : "#e8ece9") + '">' + text + '</span></div>').join("")
        + '</div>';
      return { dispose() {}, setVisible(visible) { container.hidden = !visible; } };
    },
  });
};`;

async function installReviewWidget(context: BrowserContext): Promise<void> {
  const digest = createHash("sha256").update(REVIEW_WIDGET_SOURCE).digest("hex");
  const url = `/api/extensions/assets/demo-review/${digest}/ui.js`;
  await context.route("**/api/extensions", (route) => route.fulfill({
    json: {
      safeMode: false,
      installations: [{
        installationId: "44444444-4444-4444-8444-444444444444",
        extensionId: "demo-review",
        enabled: true,
        package: { name: "demo-review", version: "1.0.0", digest },
        documents: [],
        ui: { path: "ui.js", url, digest, mime: "text/javascript" },
      }],
    },
  }));
  await context.route(`**${url}`, (route) => route.fulfill({ contentType: "text/javascript", body: REVIEW_WIDGET_SOURCE }));
}

/**
 * Site, README and docs stills: desktop at 1440×900 @1×, phone at 390×844 @2×,
 * no pointer. Checkpoint names are the still names demo:encode reads.
 */
async function recordStills(browser: Browser, options: Options): Promise<void> {
  const recorder = new SceneRecorder("stills", options);
  const desktop = await openStage(browser, { viewport: STILL_VIEWPORT, dpr: 1, mobile: false, cursor: false });
  try {
    const { page, home } = desktop;
    await page.locator("#session-list .needs-you .card").first().waitFor();
    await page.waitForTimeout(1500);
    await recorder.checkpoint(page, "desktop-sessions");
    await localCard(page, "#session-list .needs-you", "api-gateway").click();
    await waitLive(page);
    await page.waitForTimeout(1200);
    await recorder.checkpoint(page, "desktop-terminal");
    await page.locator("#desktop-terminal-container canvas").click();
    await page.keyboard.type("y");
    await page.waitForTimeout(3800);
    for (const session of ["billing-service", "docs-site"]) {
      await page.locator(`#sidebar-session-list .grid-btn[data-session="${session}"][data-machine=""]`).click();
      await page.waitForTimeout(900);
    }
    await page.locator("#desktop-grid-container .grid-cell").nth(2).waitFor({ timeout: 10_000 });
    await page.mouse.move(STILL_VIEWPORT.width - 2, STILL_VIEWPORT.height - 2);
    await page.waitForTimeout(1500);
    await recorder.checkpoint(page, "desktop-grid");
    const toggle = page.locator('#sidebar-session-list [data-action="delegation-toggle"]').first();
    await toggle.waitFor({ timeout: 15_000 });
    await toggle.click();
    await localCard(page, "#sidebar-session-list", "api-gateway").click();
    await page.locator("#delegation-grid-container .delegation-grid-cell").nth(2).waitFor({ timeout: 15_000 });
    await Promise.all([
      home.play("201-load-test", "201-load-test-done.ans"),
      home.play("api-gateway", "api-gateway-child-report.ans"),
    ]);
    await page.locator('#delegation-grid-container .delegation-grid-cell[data-session="201-load-test"] .triage-badge', { hasText: "done" })
      .waitFor({ timeout: 15_000 });
    await page.mouse.move(STILL_VIEWPORT.width - 2, STILL_VIEWPORT.height - 2);
    await page.waitForTimeout(1200);
    await recorder.checkpoint(page, "desktop-delegation");
  } finally {
    await closeStage(desktop);
  }

  const widgets = await openStage(browser, { viewport: STILL_VIEWPORT, dpr: 1, mobile: false, cursor: false, prepare: installReviewWidget });
  try {
    const { page } = widgets;
    await localCard(page, "#session-list", "billing-service").click();
    await waitLive(page);
    await page.getByText(".plans/200-review.md").waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1500);
    await recorder.checkpoint(page, "desktop-widgets");
  } finally {
    await closeStage(widgets);
  }

  const phone = await openStage(browser, { viewport: MOBILE_VIEWPORT, dpr: MOBILE_SCALE, mobile: true });
  try {
    const { page } = phone;
    await page.waitForTimeout(1500);
    await recorder.checkpoint(page, "mobile-sessions");
    await localCard(page, "#session-list .needs-you", "api-gateway").tap();
    await waitLive(page);
    await page.locator("#kb-open-btn").tap();
    await page.waitForTimeout(400);
    await page.keyboard.type("y");
    await page.locator('#kb-accessory .kb-key[data-key="Enter"]').tap();
    await page.waitForTimeout(4200);
    await page.locator("#kb-open-btn").tap();
    await page.waitForTimeout(600);
    await recorder.checkpoint(page, "mobile-terminal");
    await page.locator("#session-chip").tap();
    await page.locator('#session-drawer .drawer-item[data-val="api-gateway"]').waitFor({ timeout: 10_000 });
    const drawerToggle = page.locator('#session-drawer .delegation-sidebar-toggle').first();
    await drawerToggle.waitFor({ timeout: 10_000 });
    await page.waitForTimeout(500);
    await drawerToggle.tap();
    await page.locator('#session-drawer .delegation-sidebar-toggle[aria-expanded="true"]').first().waitFor({ timeout: 5000 });
    await page.locator('#session-drawer .drawer-item[data-val="201-load-test"]').waitFor({ timeout: 5000 });
    await page.waitForTimeout(700);
    await recorder.checkpoint(page, "mobile-drawer");
  } finally {
    await closeStage(phone);
  }
  recorder.finish();
}

const RECORDERS: Record<SceneName, (browser: Browser, options: Options) => Promise<void>> = {
  desktop: recordDesktop,
  mobile: recordMobile,
  cli: recordCli,
  cards: recordCards,
  stills: recordStills,
};

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  for (const key of args.keys()) {
    if (!["scene", "dry", "out", "dpr", "forbid"].includes(key)) throw new Error(`unknown flag --${key}`);
  }
  const sceneArg = args.get("scene") ?? "all";
  const scenes = sceneArg === "all" ? [...SCENES] : sceneArg.split(",");
  for (const scene of scenes) {
    if (!SCENES.includes(scene as SceneName)) throw new Error(`unknown scene ${scene}; expected ${SCENES.join(", ")} or all`);
  }
  const options: Options = {
    dry: args.get("dry") === "true",
    out: resolve(args.get("out") ?? DEMO_OUT),
    dpr: Number(args.get("dpr") ?? 1),
    forbidden: forbiddenStrings(parseForbidList(args.get("forbid"))),
  };
  if (!(options.dpr >= 1 && options.dpr <= 3)) throw new Error("--dpr must be between 1 and 3");
  assertFreeDisk(options.out);
  for (const scene of scenes as SceneName[]) {
    const browser = await chromium.launch({ args: browserArgs(sceneScale(scene, options)) });
    try {
      await RECORDERS[scene](browser, options);
    } finally {
      await browser.close();
    }
  }
}
