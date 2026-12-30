import { call, discardCopy, el, findMachines, LONG_MS, message, MINUTES, sessionPath, visible, type Copy } from "./copies-shared";
import { askView } from "./copy-ask";
import { diffSections, wholeDiff } from "./copy-diff";
import { showPublish } from "./copy-publish";

interface Change { path: string; kind: "added" | "changed" | "deleted"; runsAutomatically: boolean; hidden?: true; sameContent?: true }
interface Review { digest: string; unsupported: string[]; diff: string; diffTruncated: boolean; appliedBefore: boolean; changes: Change[] }

const REFRESH_MS = 3_000;
/** Longer files start closed, so a big one does not bury the others. */
const OPEN_LINES = 80;
const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

function isReview(value: unknown): value is Review {
  const { digest, unsupported, diff, changes } = (value ?? {}) as Record<string, unknown>;
  return typeof digest === "string" && typeof diff === "string" && Array.isArray(unsupported) && Array.isArray(changes);
}

/** One file's part of the diff, without the header lines the page already shows in its own words. */
function parseDiff(section: string): { lines: { kind: "add" | "del" | "at" | ""; text: string }[]; added: number; removed: number } {
  const all = section.split("\n");
  if (all.at(-1) === "") all.pop();
  const start = all.findIndex(line => line.startsWith("@@"));
  const body = start < 0 ? [] : all.slice(start);
  const lines = body.map(text => ({ kind: text.startsWith("@@") ? "at" as const : text.startsWith("+") ? "add" as const : text.startsWith("-") ? "del" as const : "" as const, text }));
  const changed = lines.filter(line => line.kind === "add" || line.kind === "del");
  // Windows line endings are noise when every changed line has them, but the whole change when only some do.
  const mixed = changed.some(line => line.text.endsWith("\r")) && !changed.every(line => line.text.endsWith("\r"));
  return {
    lines: lines.map(({ kind, text }) => ({ kind, text: visible(mixed ? text : text.replace(/\r$/, "")) })),
    added: lines.filter(line => line.kind === "add").length, removed: lines.filter(line => line.kind === "del").length,
  };
}

function fileView(change: Change, section: string | undefined): HTMLElement {
  const { lines, added, removed } = parseDiff(section ?? "");
  const mode = /^new mode 100755$/m.test(section?.split("\n@@")[0] ?? "");
  const badge = (text: string, warn = true) => el("span", { className: warn ? "badge warn" : "badge", textContent: text });
  const explain = section === undefined ? "The changes of this file are not shown."
    : change.hidden ? "This file has binary content, which cannot be shown."
    : lines.length ? undefined : mode ? "The file became executable. Its content did not change." : change.kind === "added" ? "Empty file." : "Only the file's permissions changed.";
  return el("details", { className: "change", open: change.runsAutomatically || !!change.hidden || lines.length <= OPEN_LINES },
    el("summary", {}, el("span", { className: "name", textContent: visible(change.path) }),
      ...(change.kind === "changed" ? [] : [badge(change.kind, false)]),
      ...(change.runsAutomatically ? [badge("can run by itself")] : []),
      ...(change.hidden || section === undefined ? [badge("content not shown")] : []),
      ...(added || removed ? [el("span", {}, el("span", { className: "plus", textContent: `+${added}` }), " ", el("span", { className: "minus", textContent: `−${removed}` }))] : [])),
    ...(explain ? [el("p", { className: "soft", textContent: explain, style: "padding: 0 14px 10px" } as never)] : []),
    ...(lines.length ? [el("pre", { className: "diff", tabIndex: 0, ariaLabel: `Changes in ${visible(change.path)}` },
      ...lines.map(({ kind, text }) => el("span", { className: kind === "at" ? "file" : kind, textContent: `${text}\n` })))] : []));
}

/** How the review ends when it is a panel over the terminal instead of a page of its own. */
export interface Panel { readonly signal: AbortSignal; close(done?: { short: string; text: string; applied?: true }): void }

/** The screen a finished piece of work leads to: what changed, and one decision. */
export async function showReview(page: HTMLElement, id: string, panel?: Panel): Promise<void> {
  const state = el("span", { className: "state soft", role: "status" });
  const top = el("div");
  const request = el("div");
  let askShown = "";
  /** What the last Apply left for the owner to look at. */
  const lastApply = el("p", { className: "warn" });
  const content = el("div", {}, el("p", { className: "soft", textContent: "Loading the changes…" }));
  const publish = el("div");
  const note = el("p", { role: "status" });
  const actions = el("div", { className: "row" });
  const bar = el("div", { className: "bar", hidden: true }, note, actions);
  page.replaceChildren(top, state, request, lastApply, content, publish, bar);
  let copy: Copy | undefined;
  let shown: Review | undefined;
  let applying = false;
  let newer = false;

  const fail = (error: unknown) => { bar.hidden = false; note.className = "warn"; note.textContent = message(error); };
  const act = (label: string, action: () => Promise<void>, className = "") => {
    const node = el("button", { type: "button", textContent: label, className });
    node.addEventListener("click", () => {
      node.disabled = true;
      action().catch(fail).finally(() => { node.disabled = false; });
    });
    return node;
  };
  const closeButton = act("Close", async () => panel?.close());
  const place = () => copy!.from ?? "this machine";
  const discard = () => act("Discard", async () => { if (!await discardCopy(copy!)) return; if (panel) panel.close(); else location.assign("/copies.html"); });

  const drawTop = () => {
    const { session, project } = copy!;
    // Redrawn at every round: keep the button that a keyboard may be on.
    if (!panel || !top.childElementCount) top.replaceChildren(panel
      ? el("div", { className: "top" }, el("h1", { textContent: project }), closeButton)
      : el("div", { className: "top" }, el("a", session ? { href: sessionPath(session.name, session.id), textContent: "← Pi" } : { href: "/copies.html", textContent: "← Isolated copies" })),
      ...(panel ? [] : [el("h1", { textContent: project })]));
    state.className = `state soft ${!session ? "" : session.working && !copy!.ask ? "working" : "waiting"}`;
    state.textContent = !session ? "Pi is not running" : copy!.ask ? "Pi waits for your answer" : session.working ? "Pi is still working" : "Pi is waiting for you";
  };

  const drawAsk = () => {
    const { ask } = copy!;
    // Drawn once per request, so its answer stays readable and its buttons do not move under a finger.
    const key = ask ? `${ask.id} ${ask.state === "waiting"}` : "";
    if (key === askShown || (!ask && request.querySelector("[role=status]")?.textContent)) return;
    askShown = key;
    request.replaceChildren(...(ask ? [askView(ask, answer => call("/copies/answer", { id, ask: ask.id, answer }, "", LONG_MS))] : []));
  };

  /** What was applied before, once nothing new is in the way. The project's machine may be asleep or have an older Wolfpack: then nothing is offered. */
  const offerPublish = () => {
    void showPublish(publish, id, copy!.from ?? "", working => { applying = working; page.ariaBusy = working ? "true" : null; },
      text => { if (panel) panel.close({ short: "Pushed", text }); }).catch(() => undefined);
  };

  const drawActions = () => {
    if (!shown) return;
    const { changes, unsupported, diff, diffTruncated, digest } = shown;
    const possible = changes.length > 0 && !unsupported.length && !diffTruncated && wholeDiff(diff, changes);
    actions.replaceChildren(
      ...(newer ? [act("Show the latest changes", load, possible ? "" : "main")] : []),
      ...(possible ? [act(`Apply ${files(changes.length)} to ${copy!.project}${copy!.from ? ` on ${copy!.from}` : ""}`, async () => {
        applying = true;
        page.ariaBusy = "true";
        note.className = "soft";
        note.textContent = "Applying…";
        try {
          const reply = await call<{ applied?: number; originals?: string }>("/copies/apply", { id, digest }, copy!.from ?? "", LONG_MS);
          if (typeof reply.applied !== "number") throw new Error(`The answer was incomplete. Check the project on ${place()} before trying again.`);
          if (panel) return panel.close({ applied: true, short: `Applied ${files(reply.applied)}`, text: `Applied ${files(reply.applied)} to ${copy!.project}${copy!.from ? ` on ${copy!.from}` : ""}, as uncommitted changes.` });
          const done = `Applied ${files(reply.applied)} to ${copy!.project} on ${place()}, as uncommitted changes. Nothing was committed or pushed.`;
          // The approved result is no longer on offer, whatever the next request answers.
          shown = undefined;
          actions.replaceChildren(discard());
          content.replaceChildren(el("div", { className: "box" }, el("p", {}, done),
            ...(reply.originals ? [el("p", { className: "soft", textContent: `Your files as they were before are saved on ${place()} in ${reply.originals}, until you discard this copy.` })] : []),
            el("p", {}, "You can keep working with Pi here. The next review shows only what is new.")));
          note.textContent = "";
          offerPublish();
        } finally { applying = false; page.ariaBusy = null; }
      }, "main")] : []),
      discard());
    if (newer && !applying) { note.className = "soft"; note.textContent = "Pi has worked since you opened this. You are looking at the earlier changes."; }
    bar.hidden = false;
  };

  const draw = () => {
    const { changes, unsupported, diff, diffTruncated, appliedBefore } = shown!;
    const section = diffSections(diff, diffTruncated);
    // Risky files first: they matter most and are easiest to miss.
    const first = changes.filter(change => change.runsAutomatically || change.hidden);
    const views = [...first, ...changes.filter(change => !first.includes(change))].map(change => fileView(change, section(change.path)));
    content.replaceChildren(
      el("p", {}, changes.length ? `${files(changes.length)} changed. Your project changes only when you apply.` : appliedBefore ? "Nothing new since your last Apply." : "No changes yet."),
      ...(first.length ? [el("p", { className: "warn", textContent: `Read the first ${first.length === 1 ? "one" : first.length} carefully: marked files can run by themselves, instruct your tools, or have content that is not shown.` })] : []),
      ...(unsupported.length ? [el("p", { className: "warn", textContent: `This result cannot be applied. It has links, special or very large files, nested repositories, or a file replaced by a folder: ${unsupported.map(visible).join(", ")}` })] : []),
      ...(diffTruncated ? [el("p", { className: "warn", textContent: "The changes are too long to show in full, so they cannot be applied from here." })] : []),
      ...(!diffTruncated && !wholeDiff(diff, changes) ? [el("p", { className: "warn", textContent: "Wolfpack cannot show all of these changes correctly, so they cannot be applied. Please report this, and do not trust what is shown below." })] : []),
      ...views,
      ...(changes.length ? [el("p", { className: "soft", textContent: "The marks are hints, not a complete list: source files and tests run too. Files that Git ignores are not included." })] : []));
  };

  async function load(): Promise<void> {
    const reply = await call<unknown>("/copies/review", { id }, "", 2 * MINUTES);
    if (!isReview(reply)) throw new Error("The answer was incomplete. Try again.");
    shown = reply;
    newer = false;
    note.textContent = "";
    draw();
    drawActions();
    publish.replaceChildren();
    if (reply.appliedBefore && !reply.changes.length) offerPublish();
    // From the project's machine, which may be asleep, or have an older Wolfpack that does not know this question.
    void call<{ note?: string }>("/copies/note", { id }, copy?.from ?? "").then(answer => { lastApply.textContent = answer.note ?? ""; }, () => undefined);
  }

  async function follow(): Promise<void> {
    const { copies } = await call<{ copies: Copy[] }>("/copies");
    const found = copies.find(candidate => candidate.id === id);
    if (!found) throw new Error("This copy no longer exists.");
    const worked = copy?.session?.working === true && !found.session?.working;
    copy = found;
    drawTop();
    drawAsk();
    if (applying) return;
    // With nothing on screen to lose, just show the result; otherwise the reader decides when.
    if (worked && !shown?.changes.length) await load();
    else if (worked) { newer = true; drawActions(); }
  }

  try {
    await Promise.all([findMachines(), follow()]);
    await load();
  } catch (error) {
    content.replaceChildren(el("p", {}, el("a", { href: "/copies.html", textContent: "All isolated copies" })));
    fail(error);
    if (!copy) return;
  }
  const timer = setInterval(() => { if (!document.hidden) follow().catch(() => { /* offline: the next round tries again */ }); }, REFRESH_MS);
  if (panel?.signal.aborted) clearInterval(timer);
  panel?.signal.addEventListener("abort", () => clearInterval(timer));
}
