import { expect, type Page } from "@playwright/test";
import { test } from "./all-sessions";
import { openSessionFromUi, startTestServer, terminalTail, type TestServer } from "./helpers.ts";

let srv: TestServer;

const HISTORY_LINE_COUNT = 160;
const CANVAS_SAMPLE_STRIDE = 3;

type AttachGeometry = {
  readonly cols: number;
  readonly rows: number;
};

type CanvasSnapshot = {
  readonly data: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly pixelRowHeight: number;
  readonly cssRowHeight: number;
};

function historyLine(prefix: string, index: number, cols: number): string {
  const rowWidth = Math.max(0, cols - 1);
  const marker = `${prefix}-`.slice(0, rowWidth);
  const patternWidth = rowWidth - marker.length;
  const token = index.toString(16).padStart(2, "0").toUpperCase();
  return token.repeat(Math.ceil(patternWidth / 2)).slice(0, patternWidth) + marker;
}

async function canvasSnapshot(page: Page, geometry: AttachGeometry): Promise<CanvasSnapshot> {
  return page.locator("#desktop-terminal-container canvas").evaluate(async (element, { rows, sampleStride }) => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const canvas = element as HTMLCanvasElement;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("missing canvas context");
    const rect = canvas.getBoundingClientRect();
    const sourceWidth = Math.max(1, Math.floor(canvas.width * 0.5));
    const sourceHeight = Math.max(1, Math.floor(canvas.height * 0.75));
    const source = context.getImageData(0, 0, sourceWidth, sourceHeight).data;
    const width = Math.max(1, Math.floor(sourceWidth / sampleStride));
    const height = Math.max(1, Math.floor(sourceHeight / sampleStride));
    const data: number[] = [];
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const offset = ((row * sampleStride * sourceWidth) + (column * sampleStride)) * 4;
        data.push(source[offset], source[offset + 1], source[offset + 2], source[offset + 3]);
      }
    }
    return {
      data,
      width,
      height,
      pixelRowHeight: canvas.height / rows / sampleStride,
      cssRowHeight: rect.height / rows,
    };
  }, { rows: geometry.rows, sampleStride: CANVAS_SAMPLE_STRIDE });
}

function averageMismatchAtShift(before: CanvasSnapshot, after: CanvasSnapshot, rowShift: number): number {
  const shiftPixels = Math.round(before.pixelRowHeight * rowShift);
  const overlapHeight = before.height - shiftPixels;
  if (overlapHeight <= 0) return Number.POSITIVE_INFINITY;
  const rowStride = before.width * 4;
  const mismatch = (beforeOffsetRows: number, afterOffsetRows: number): number => {
    let total = 0;
    let samples = 0;
    const beforeOffset = beforeOffsetRows * rowStride;
    const afterOffset = afterOffsetRows * rowStride;
    const length = overlapHeight * rowStride;
    for (let index = 0; index < length; index += 4) {
      total += Math.abs(before.data[beforeOffset + index] - after.data[afterOffset + index]);
      total += Math.abs(before.data[beforeOffset + index + 1] - after.data[afterOffset + index + 1]);
      total += Math.abs(before.data[beforeOffset + index + 2] - after.data[afterOffset + index + 2]);
      samples += 3;
    }
    return total / Math.max(1, samples);
  };
  return Math.min(mismatch(shiftPixels, 0), mismatch(0, shiftPixels));
}

function renderedRowDisplacement(before: CanvasSnapshot, after: CanvasSnapshot, dragDistance: number): number {
  if (before.width !== after.width || before.height !== after.height) throw new Error("canvas snapshot dimensions changed");
  const expectedRows = Math.trunc(dragDistance / before.cssRowHeight);
  const maxRows = Math.min(Math.floor(before.height / before.pixelRowHeight) - 1, expectedRows + 6);
  let best = { rows: 0, mismatch: averageMismatchAtShift(before, after, 0) };
  for (let rows = 1; rows <= maxRows; rows += 1) {
    const mismatch = averageMismatchAtShift(before, after, rows);
    if (mismatch < best.mismatch) best = { rows, mismatch };
  }
  return best.rows;
}

// Compare all pixels above the blinking cursor. Do not marshal millions
// of channel values across the browser boundary on high-DPI touch screens.
async function historyFrame(page: Page) {
  return page.locator("#desktop-terminal-container canvas").evaluate(async (element) => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const canvas = element as HTMLCanvasElement;
    const { width, height } = canvas;
    const frame = canvas.getContext("2d")!.getImageData(0, 0, width, Math.floor(height * 0.75));
    const hash = await crypto.subtle.digest("SHA-256", frame.data);
    return { width, height, pixels: Array.from(new Uint8Array(hash)) };
  });
}

async function openTerminalWithHistory(page: Page, onAttach?: (write: (data: string) => void) => void): Promise<AttachGeometry> {
  let geometry: AttachGeometry | undefined;
  await page.routeWebSocket(/\/ws\/pty/, (ws) => {
    ws.onMessage((message) => {
      if (typeof message !== "string") return;
      let parsed: { readonly type?: string; readonly cols?: number; readonly rows?: number };
      try { parsed = JSON.parse(message); } catch { return; }
      if (parsed.type !== "attach") return;
      const cols = parsed.cols ?? 80;
      geometry = { cols, rows: parsed.rows ?? 24 };
      onAttach?.(data => ws.send(Buffer.from(data)));
      ws.send(JSON.stringify({ type: "attach_ack" }));
      ws.send(Buffer.from(Array.from(
        { length: HISTORY_LINE_COUNT },
        (_, index) => `${historyLine("history", index, cols)}\r\n`,
      ).join("")));
      ws.send(JSON.stringify({ type: "prefill_done" }));
      ws.send(JSON.stringify({ type: "pty_ready" }));
    });
  });

  await page.goto(srv.baseUrl);
  await page.waitForSelector(".card", { timeout: 5000 });
  if ((page.viewportSize()?.width ?? 0) > 768) await openSessionFromUi(page, "test-project");
  else await page.locator(".card", { hasText: "test-project" }).first().click();
  await expect(page.locator("#desktop-terminal-container")).toHaveAttribute(
    "data-terminal-load-state",
    "live",
    { timeout: 5000 },
  );
  await expect.poll(() => terminalTail(page.locator("#desktop-terminal-container"), 80)).toContain("history-");
  if (!geometry) throw new Error("missing attach geometry");
  return geometry;
}

async function dragTerminal(page: Page, startY: number, endY: number): Promise<void> {
  await page.evaluate(({ startY, endY }) => {
    const canvas = document.querySelector("#desktop-terminal-container canvas");
    if (!canvas) throw new Error("missing mobile terminal");

    const dispatchTouch = (type: string, clientY: number): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", {
        value: type === "touchend" ? [] : [{ clientX: 100, clientY }],
      });
      canvas.dispatchEvent(event);
    };

    dispatchTouch("touchstart", startY);
    dispatchTouch("touchmove", endY);
    // Synthetic start/move/end in one task implies impossible real-world velocity.
    // Stationary samples complete the gesture without adding momentum to the assertion.
    for (let index = 0; index < 5; index += 1) dispatchTouch("touchmove", endY);
    dispatchTouch("touchend", endY);
  }, { startY, endY });
}

test.beforeAll(async () => {
  srv = await startTestServer();
});

test.afterAll(async () => {
  await srv?.close();
});

test("first mobile session opens with touch-scrollable history", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile-only first-open path");

  let geometry: AttachGeometry | undefined;
  await page.routeWebSocket(/\/ws\/pty/, (ws) => {
    ws.onMessage((message) => {
      if (typeof message !== "string") return;
      let parsed: { readonly type?: string; readonly cols?: number; readonly prefillMode?: string; readonly rows?: number };
      try { parsed = JSON.parse(message); } catch { return; }
      if (parsed.type !== "attach") return;
      const cols = parsed.cols ?? 80;
      geometry = { cols, rows: parsed.rows ?? 24 };
      const prefillMode = parsed.prefillMode ?? "full";
      ws.send(JSON.stringify({ type: "attach_ack" }));
      ws.send(Buffer.from(Array.from(
        { length: HISTORY_LINE_COUNT },
        (_, index) => `${historyLine("first-open-history", index, cols)}\r\n`,
      ).join("")));
      if (prefillMode === "viewport") {
        ws.send(JSON.stringify({ type: "prefill_viewport" }));
      }
      ws.send(JSON.stringify({ type: "prefill_done" }));
      ws.send(JSON.stringify({ type: "pty_ready" }));
    });
  });

  await page.goto(srv.baseUrl);
  await page.waitForSelector(".card", { timeout: 5000 });
  await page.locator(".card", { hasText: "test-project" }).first().click();
  await expect(page.locator("#desktop-terminal-container")).toHaveAttribute(
    "data-terminal-load-state",
    "live",
    { timeout: 5000 },
  );

  if (!geometry) throw new Error("missing attach geometry");
  const dragDistance = 170;
  const before = await canvasSnapshot(page, geometry);
  await dragTerminal(page, 200, 200 + dragDistance);
  const after = await canvasSnapshot(page, geometry);
  expect(renderedRowDisplacement(before, after, dragDistance)).toBeGreaterThanOrEqual(
    Math.trunc(dragDistance / before.cssRowHeight),
  );
});

test("mobile touch drag scrolls at least one history row per rendered row", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile-only touch path");
  const geometry = await openTerminalWithHistory(page);

  const dragDistance = 170;
  const before = await canvasSnapshot(page, geometry);
  await dragTerminal(page, 200, 200 + dragDistance);
  const after = await canvasSnapshot(page, geometry);

  expect(renderedRowDisplacement(before, after, dragDistance)).toBeGreaterThanOrEqual(
    Math.trunc(dragDistance / before.cssRowHeight),
  );
});

test("line-mode wheel scrolls by rows and keyboard return follows the visible pooled terminal", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop wheel and terminal pool");
  const geometry = await openTerminalWithHistory(page);
  const latest = await canvasSnapshot(page, geometry);
  const jump = page.getByRole("button", { name: "Jump to latest output" });
  const wheel = async (deltaY: number) => page.locator("#desktop-terminal-container canvas").dispatchEvent("wheel", {
    deltaMode: 1, deltaY, bubbles: true, cancelable: true,
  });
  await wheel(-3);
  const scrolled = await canvasSnapshot(page, geometry);
  expect(renderedRowDisplacement(latest, scrolled, 3 * latest.cssRowHeight)).toBe(3);
  await expect(jump).toBeVisible();
  await openSessionFromUi(page, "another-project");
  // The cold switch paints a loading frame before parking the old terminal.
  await expect(page.locator("#desktop-terminal-container")).toHaveAttribute("data-terminal-load-state", "live");
  await expect(jump).toBeHidden();
  await openSessionFromUi(page, "test-project");
  await expect(jump).toBeVisible();
  await jump.press("Enter");
  await expect(jump).toBeHidden();
  await expect(page.locator("#desktop-terminal-container")).toBeFocused();
  await expect.poll(() => canvasSnapshot(page, geometry)).toEqual(latest);
});

test("page wheel pins history during output until the reader returns to live", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop page wheel");
  let write: (data: string) => void;
  await openTerminalWithHistory(page, send => { write = send; });
  const terminal = page.locator("#desktop-terminal-container");
  const latest = await historyFrame(page);
  await terminal.locator("canvas").dispatchEvent("wheel", {
    deltaMode: 2, deltaY: -1, bubbles: true, cancelable: true,
  });
  const pinned = await historyFrame(page);
  expect(pinned).not.toEqual(latest);
  write!("scroll-lock-marker\r\n".repeat(15));
  await expect.poll(() => terminalTail(terminal, 40)).toContain("scroll-lock-marker");
  expect(await historyFrame(page)).toEqual(pinned);
  await page.getByRole("button", { name: "Jump to latest output" }).click();
  expect(await historyFrame(page)).not.toEqual(pinned);
});

test("mobile touch drag scrolls into history and jump to latest returns from history without changing geometry or opening the soft keyboard", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile-only touch path");
  await openTerminalWithHistory(page);
  const latest = await historyFrame(page);
  const jump = page.getByRole("button", { name: "Jump to latest output" });
  await expect(jump).toBeHidden();
  await dragTerminal(page, 200, 370);
  await expect(jump).toBeVisible();
  expect((await historyFrame(page)).height).toBe(latest.height);
  await jump.tap();
  await expect(jump).toBeHidden();
  await expect(page.locator("#desktop-terminal-container textarea")).not.toBeFocused();
  await expect.poll(() => historyFrame(page)).toEqual(latest);
});

test("opening the mobile keyboard returns the terminal to latest output", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "mobile-only keyboard behavior");
  const geometry = await openTerminalWithHistory(page);

  const latestBottom = await canvasSnapshot(page, geometry);
  await dragTerminal(page, 200, 370);
  expect(await canvasSnapshot(page, geometry)).not.toEqual(latestBottom);

  await page.locator("#kb-open-btn").click();
  await expect(page.locator("#desktop-terminal-container textarea")).toBeFocused();
  await expect.poll(() => canvasSnapshot(page, geometry)).toEqual(latestBottom);
});
