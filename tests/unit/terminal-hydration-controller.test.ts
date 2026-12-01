import { describe, expect, test } from "bun:test";
import { createInitialHydrationController } from "../../public/terminal-hydration.ts";

class FakeClassList {
  readonly values = new Set<string>();

  add(...tokens: string[]): void {
    for (const token of tokens) this.values.add(token);
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) this.values.delete(token);
  }
}

describe("initial terminal hydration", () => {
  test.each(["cancel", "restart", "cancel during finish"] as const)("%s invalidates the previous queued reveal", (action) => {
    const frames: FrameRequestCallback[] = [];
    const classList = new FakeClassList();
    classList.add("hydrating");
    let focuses = 0;
    let reveals = 0;
    const controller = createInitialHydrationController({
      getElement: () => ({ classList }),
      getTerm: () => ({ scrollToBottom() {}, focus() { focuses++; } }),
      shouldFocus: () => true,
      onReveal: () => { reveals++; },
      onDiagnostic: (kind) => {
        if (kind === "hydration.finish" && action === "cancel during finish") controller.cancel();
      },
      scheduleFrame: (callback) => frames.push(callback),
    });

    controller.start();
    controller.finish();
    if (action === "cancel") controller.cancel();
    else if (action === "restart") { controller.start(); controller.finish(); }
    frames[0]!(0);
    expect(classList.values).toEqual(new Set(["hydrating"]));
    expect([focuses, reveals]).toEqual([0, 0]);
    if (action === "restart") {
      frames[1]!(0);
      expect(classList.values).toEqual(new Set(["hydrated"]));
      expect([focuses, reveals]).toEqual([1, 1]);
    }
  });

  test("reveals, scrolls, and focuses only after hydration finishes", async () => {
    const classList = new FakeClassList();
    classList.add("hydrating");
    let scrolled = false;
    let focused = false;
    const controller = createInitialHydrationController({
      getElement: () => ({ classList }),
      getTerm: () => ({
        scrollToBottom: () => { scrolled = true; },
        focus: () => { focused = true; },
      }),
      shouldFocus: () => true,
      scheduleFrame: (callback) => {
        callback(0);
        return 0;
      },
    });

    controller.start();
    expect(controller.pending).toBe(true);
    controller.forceFinish();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(controller.pending).toBe(false);
    expect(scrolled).toBe(true);
    expect(focused).toBe(true);
    expect(classList.values).toEqual(new Set(["hydrated"]));
  });
});
