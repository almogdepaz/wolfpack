/** `test` for the All sessions dashboard. It selects that remembered home view, as its button in Projects does,
 * and changes nothing else. Projects, the default home, are covered by workspace.e2e.ts. */
import { test as base, type BrowserContext, type Page } from "@playwright/test";

export const HOME_VIEW_KEY = "wolfpack-home";
export async function chooseAllSessions(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(key => {
    try { localStorage.setItem(key, "sessions"); } catch { /* A document without storage has no home view. */ }
  }, HOME_VIEW_KEY);
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await chooseAllSessions(context);
    await use(context);
  },
});
