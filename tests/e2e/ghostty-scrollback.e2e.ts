import { expect, test } from "@playwright/test";
import { startTestServer } from "./helpers.ts";
import type { TestServer } from "./helpers.ts";

let server: TestServer;

interface BrowserTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly viewportY: number;
  scrollToLine(offset: number): void;
  readonly renderer: {
    cursorVisible: boolean;
    render(buffer: object, forceAll: boolean, viewportY: number, history: BrowserTerminal): void;
    renderCellText(cell: object, col: number, row: number): void;
    renderLine(cells: object[], row: number, cols: number): void;
    getDevicePixelRatio(): number;
  };
  open(element: HTMLElement): void;
  write(data: string): void;
  dispose(): void;
  readonly wasmTerm: {
    update(): number;
    getScrollbackLine(offset: number): readonly { readonly codepoint: number }[] | null;
    getScrollbackLength(): number;
  };
}

interface GhosttyWebApi {
  init(): Promise<void>;
  readonly Terminal: new (options: {
    readonly cols: number;
    readonly rows: number;
    readonly scrollback: number;
    readonly cursorBlink: boolean;
  }) => BrowserTerminal;
}

test.beforeAll(async () => {
  server = await startTestServer();
});

test.afterAll(async () => {
  await server?.close();
});

test("retains append-only scrollback below its configured line limit", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "browser terminal regression test");

  await page.goto(server.baseUrl);
  await page.waitForFunction(() => Boolean(
    (window as unknown as { readonly GhosttyWeb?: unknown }).GhosttyWeb,
  ));

  const scrollbackLengths = await page.evaluate(async () => {
    const ghosttyWeb = (window as unknown as { readonly GhosttyWeb: GhosttyWebApi }).GhosttyWeb;
    await ghosttyWeb.init();

    const term = new ghosttyWeb.Terminal({
      cols: 130,
      rows: 39,
      scrollback: 10_000,
      cursorBlink: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    term.open(container);

    try {
      const scrollbackLengths: number[] = [];
      for (let batch = 1; batch <= 14; batch++) {
        const lines: string[] = [];
        for (let line = 1; line <= 68; line++) {
          lines.push(
            `\x1b[1;3;38;5;${(batch * 17 + line) % 256}m`
            + `batch=${String(batch).padStart(2, "0")} line=${String(line).padStart(3, "0")} `
            + `${"#".repeat(52)}\x1b[0m`,
          );
        }
        term.write(lines.join("\r\n"));
        term.wasmTerm.update();
        scrollbackLengths.push(term.wasmTerm.getScrollbackLength());
      }
      return scrollbackLengths;
    } finally {
      term.dispose();
      container.remove();
    }
  });

  for (let index = 1; index < scrollbackLengths.length; index++) {
    const previous = scrollbackLengths[index - 1];
    const current = scrollbackLengths[index];
    expect(current, `scrollback dropped after batch ${index + 1}`).toBeGreaterThanOrEqual(previous!);
  }
  expect(scrollbackLengths.at(-1)).toBeGreaterThanOrEqual(14 * 68 - 39);
});

test("history rendering reuses a row, not public cells, and ignores hidden cursor blinks", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "browser terminal regression test");
  await page.goto(server.baseUrl);
  await page.waitForFunction(() => Boolean((window as unknown as { GhosttyWeb?: unknown }).GhosttyWeb));
  const result = await page.evaluate(async () => {
    const api = (window as unknown as { GhosttyWeb: GhosttyWebApi }).GhosttyWeb;
    await api.init();
    const term = new api.Terminal({ cols: 80, rows: 24, scrollback: 2000, cursorBlink: true });
    const container = document.createElement("div");
    document.body.append(container);
    term.open(container);
    try {
      const canvas = container.querySelector("canvas")!;
      const { renderer, wasmTerm } = term;
      const render = (force = false) => renderer.render(wasmTerm, force, term.viewportY, term);
      term.write(Array.from({ length: 200 }, (_, i) => String.fromCharCode(65 + i % 26) + " history").join("\r\n"));
      term.scrollToLine(50);
      const snapshot = wasmTerm.getScrollbackLine(0);
      const cells = new Set<object>();
      const draw = renderer.renderLine.bind(renderer);
      const text = renderer.renderCellText.bind(renderer);
      const update = wasmTerm.update.bind(wasmTerm);
      let rows = 0, textVisits = 0, updates = 0;
      renderer.renderLine = (line, row, cols) => {
        rows++;
        for (const cell of line) cells.add(cell);
        draw(line, row, cols);
      };
      renderer.renderCellText = (...args) => { textVisits++; text(...args); };
      wasmTerm.update = () => { updates++; return update(); };
      render(true);
      const sparse = { visits: textVisits, rows, cells: cells.size, updates };
      const pixels = canvas.toDataURL();
      rows = 0;
      renderer.cursorVisible = !renderer.cursorVisible;
      render();
      const blink = { rows, unchanged: pixels === canvas.toDataURL() };

      term.write(Array.from({ length: 100 }, (_, i) =>
        `\x1b[38;5;${i % 254}m${i} glyphs: Æg Áç \x1b[1;4mstyled\x1b[0m abc 中文`
      ).join("\r\n"));
      const checks = [];
      for (const offset of [61, 68, 67, 24, 23, 0]) {
        term.scrollToLine(offset);
        updates = 0;
        render();
        const stateUpdates = updates;
        const frame = canvas.toDataURL();
        render(true);
        checks.push({ offset, stateUpdates, matches: frame === canvas.toDataURL(), moved: frame !== pixels });
      }
      return { sparse, blink, checks, first: snapshot?.[0]?.codepoint };
    } finally {
      term.dispose();
      container.remove();
    }
  });
  expect(result.sparse.rows).toBe(24);
  expect(result.sparse.visits).toBe(24 * 8);
  expect(result.sparse.cells).toBe(80);
  expect(result.sparse.updates).toBeLessThanOrEqual(3);
  expect(result.blink).toEqual({ rows: 0, unchanged: true });
  expect(result.first).toBe(65);
  for (const check of result.checks) {
    expect(check.matches && check.moved, `at ${check.offset}`).toBe(true);
    expect(check.stateUpdates, `at ${check.offset}`).toBeLessThanOrEqual(3);
  }
});

test("updates canvas renderer dpr after a browser scale change", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "browser terminal regression test");

  await page.goto(server.baseUrl);
  await page.waitForFunction(() => Boolean(
    (window as unknown as { readonly GhosttyWeb?: unknown }).GhosttyWeb,
  ));

  const observed = await page.evaluate(async () => {
    const ghosttyWeb = (window as unknown as { readonly GhosttyWeb: GhosttyWebApi }).GhosttyWeb;
    const originalMatchMedia = window.matchMedia;
    const originalDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    let devicePixelRatio = 1;
    const listeners: Array<() => void> = [];

    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      get: () => devicePixelRatio,
    });
    window.matchMedia = ((media: string) => ({
      media,
      addEventListener(type: string, callback: () => void): void {
        if (type === "change") listeners.push(callback);
      },
      removeEventListener(type: string, callback: () => void): void {
        if (type !== "change") return;
        const index = listeners.indexOf(callback);
        if (index >= 0) listeners.splice(index, 1);
      },
    })) as typeof window.matchMedia;

    await ghosttyWeb.init();
    const term = new ghosttyWeb.Terminal({
      cols: 80,
      rows: 24,
      scrollback: 100,
      cursorBlink: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    term.open(container);

    try {
      const initialDpr = term.renderer.getDevicePixelRatio();
      devicePixelRatio = 2;
      for (const listener of [...listeners]) listener();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      return { initialDpr, updatedDpr: term.renderer.getDevicePixelRatio() };
    } finally {
      term.dispose();
      container.remove();
      window.matchMedia = originalMatchMedia;
      if (originalDpr) Object.defineProperty(window, "devicePixelRatio", originalDpr);
      else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
    }
  });

  expect(observed.initialDpr).toBe(1);
  expect(observed.updatedDpr).toBe(2);
});
