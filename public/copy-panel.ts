/** The review of an isolated copy as a panel over the terminal. Loaded when it is first opened. */
import styles from "./copies.css" with { type: "text" };
import { showReview, type Panel } from "./copies-review";
import { el, message } from "./copies-shared";

/** Resolves when the panel is closed, with what was applied. */
export function openReview(id: string, project: string): Promise<Parameters<Panel["close"]>[0]> {
  const { promise, resolve } = Promise.withResolvers<Parameters<Panel["close"]>[0]>();
  const ended = new AbortController();
  const dialog = el("dialog", { ariaLabel: `Review of ${project}` });
  // Beside the terminal's text on a wide screen, all of a phone.
  dialog.style.cssText = "margin:0 0 0 auto;padding:0;border:0;width:min(760px,100vw);max-width:none;height:100dvh;max-height:none;overflow:auto;overscroll-behavior:contain;background:var(--bg-base)";
  const page = el("main", { id: "page" });
  // The page's own styles, and only for the page.
  const host = el("div");
  host.attachShadow({ mode: "open" }).append(el("style", { textContent: `*{box-sizing:border-box}${styles}` }), page);
  dialog.append(host);
  document.body.append(dialog);
  const close: Panel["close"] = applied => {
    ended.abort();
    dialog.close();
    dialog.remove();
    resolve(applied);
  };
  // Escape. Not while files are being written: the outcome must not go unseen.
  dialog.addEventListener("cancel", event => { event.preventDefault(); if (!page.ariaBusy) close(); });
  dialog.showModal();
  showReview(page, id, { signal: ended.signal, close }).catch((error: unknown) => page.replaceChildren(el("p", { className: "warn", textContent: message(error) })));
  return promise;
}
