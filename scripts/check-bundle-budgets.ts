#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const root = join(import.meta.dirname, "..");
/** Approved raw/gzip caps; also enforced on the embedded assets by tests/unit/asset-content-hash.test.ts. */
export const BUNDLE_BUDGETS: ReadonlyArray<readonly [string, number, number]> = [
  // Phase-2 extension host: approved base 349590/85735; reviewed 385409/94531.
  // Selected-machine extensions + current main: approved gzip cap 97000; measured 96008.
  // OSC 7501 program status + current main: approved gzip cap 97500; measured 97087.
  // One-tap notifications + peer relay ui: approved gzip cap 98000; measured 97793.
  // UI redesign after final control removals: measured 335835/100662; approved gzip cap 101100.
  // USER APPROVED widget pin follow-up: app gzip cap 101100 → 101600; raw cap unchanged.
  // USER APPROVED round14 authoritative grid hydration fix: app gzip cap 101600 → 101700; all other caps unchanged.
  // Sidebar/session freshness: approved gzip cap 102000; measured 101756.
  // USER APPROVED merge of main #460 into redesign: app gzip cap 102000 -> 105500; measured 104968
  // USER APPROVED #198 session labels/editor: gzip 105500 -> 109000; raw cap unchanged.
  // USER APPROVED #198 grouping accessibility corrections: gzip 109000 -> 110000; measured 109096; all other caps unchanged.
  // USER APPROVED #455 continuation UI action lock: gzip 110000 -> 110500; measured 110035; all other caps unchanged.
  ["public/app.bundle.js", 386_000, 110_500],
  // The Inbox is part of the dashboard shell. Budget both embedded assets.
  ["public/inbox.bundle.js", 24_000, 8_000],
  ["public/inbox.css", 14_000, 3_500],
  // Isolated-copies page, loaded only there: measured at introduction, with headroom.
  ["public/copies.bundle.js", 40_000, 14_000],
  // For that page only; the panel below carries its own copy (measured 4426/1441).
  ["public/copies.css", 6_000, 2_000],
  // The review as a panel over the terminal; fetched when it is first opened.
  ["public/copy-panel.bundle.js", 30_000, 11_000],
  // Loaded with the terminal app: Review link, requests, and isolated starts from the new session page (measured 17105/6875).
  ["public/copy-review.bundle.js", 18_000, 7_000],
  // The ChatGPT settings panel, moved out of the app bundle to keep that at its cap.
  ["public/chatgpt-settings.bundle.js", 8_000, 3_500],
  // Only fetched when a session plan is opened; not in the startup shell.
  ["public/plan.bundle.js", 15_000, 5_500],
  // Split renderer + binary stay below the original combined 700000/210000.
  ["public/ghostty-web.bundle.js", 100_000, 30_000],
  ["public/ghostty-vt.wasm", 450_000, 130_000],
  // Phase-1 shell controls/full-view recovery: base 96978/17005; measured 100603/17595.
  // Selected-machine extensions + current main: approved raw cap 103000; measured 102177.
  // Harness icon chips + current main: approved raw cap 104000; measured 103477.
  // Notification prompt/test button: approved raw cap 104500; measured 104051.
  // UI redesign after final control removals: measured 112770/20859; approved caps 113200/21000.
  // USER APPROVED #198 session labels/editor: raw 113200 -> 115000, gzip 21000 -> 21600.
  ["public/styles.css", 115_000, 21_600],
];
if (import.meta.main) {
  let failed = false;
  for (const [file, rawLimit, gzipLimit] of BUNDLE_BUDGETS) {
    const bytes = readFileSync(join(root, file));
    const gzipBytes = gzipSync(bytes, { level: 9 }).byteLength;
    console.log(`${file}: ${bytes.byteLength} raw, ${gzipBytes} gzip`);
    if (bytes.byteLength > rawLimit || gzipBytes > gzipLimit) {
      console.error(`budget exceeded: ${file} (limits ${rawLimit} raw / ${gzipLimit} gzip)`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}
