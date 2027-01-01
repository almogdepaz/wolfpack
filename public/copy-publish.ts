/** After Apply: a commit of the applied files, then a push, each shown first and on its own press. */
import { call, el, LONG_MS, message, visible } from "./copies-shared";

interface CommitPlan { state: string; branch?: string; files: { path: string; kind: "added" | "changed" | "deleted" }[]; own: string[]; hooks: string[]; problem?: string }
interface PushPlan { state: string; to?: string; urls: string[]; isNew: boolean; commits: { id: string; subject: string }[]; more: number; hooks: string[]; problem?: string }

const some = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const soft = (text: string) => el("p", { className: "soft", textContent: text });
const warn = (text: string) => el("p", { className: "warn", textContent: text });
const skipped = (hooks: readonly string[]) => hooks.length ? [warn(`This project has its own checks (${hooks.join(", ")}). They do not run here, because applied files can change what they do.`)] : [];
/** Only names, however long the list is. */
const list = (lines: readonly string[]) => el("details", { open: lines.length <= 10 },
  el("summary", { textContent: some(lines.length, "file") }), el("ul", { className: "files" }, ...lines.map(line => el("li", { textContent: line }))));

/** Something true to start from; the owner writes the better one. */
export function suggestedMessage(files: CommitPlan["files"]): string {
  const kinds = new Set(files.map(file => file.kind));
  const verb = kinds.size > 1 ? "Change" : { added: "Add", changed: "Change", deleted: "Remove" }[files[0]!.kind];
  const names = files.map(({ path }) => visible(path.split("/").at(-1)!));
  return `${verb} ${names.length > 2 ? `${names[0]} and ${names.length - 1} more files` : names.join(" and ")}`;
}

/**
 * Fills `box` with what can be committed or pushed now; empty when there is nothing. `on`: the project's machine.
 * `busy` tells the page around it not to close meanwhile, `pushed` that all is done.
 */
export async function showPublish(box: HTMLElement, id: string, on: string, busy: (working: boolean) => void, pushed: (text: string) => void): Promise<void> {
  const note = el("p", { role: "status" });
  const act = (label: string, action: () => Promise<void>) => {
    const node = el("button", { type: "button", className: "main", textContent: label });
    node.addEventListener("click", () => {
      node.disabled = true;
      busy(true);
      note.className = "soft";
      note.textContent = "Working…";
      action().catch((error: unknown) => { note.className = "warn"; note.textContent = message(error); }).finally(() => { node.disabled = false; busy(false); });
    });
    return el("div", { className: "row" }, node);
  };
  const draw = (...parts: Node[]) => { note.textContent = ""; box.replaceChildren(el("div", { className: "box" }, ...parts, note)); };

  async function push(done?: string): Promise<void> {
    const plan = await call<PushPlan>("/copies/push", { id, only: "plan" }, on);
    const count = plan.commits.length + plan.more;
    const before = done ? [el("p", { textContent: done, role: "status" })] : [];
    if (plan.problem || (!count && !plan.isNew)) {
      if (done) draw(...before, ...(plan.problem ? [soft(`Push: ${plan.problem}`)] : []));
      return;
    }
    const to = visible(plan.to!);
    draw(...before, el("h2", { textContent: `Push to ${to}` }),
      soft(`${plan.isNew ? "This branch is new there. " : ""}To ${plan.urls.map(visible).join(" and ")}. Everything below becomes visible to whoever can read it.`),
      ...(count ? [el("ul", { className: "files" }, ...plan.commits.map(({ id: commit, subject }) => el("li", {}, el("span", { className: "soft", textContent: `${commit} ` }), visible(subject))), ...(plan.more ? [el("li", { textContent: `and ${plan.more} more` })] : []))] : []),
      ...skipped(plan.hooks),
      act(`Push ${some(count, "commit")} to ${to}`, async () => {
        const reply = await call<{ to?: string; pushed?: number }>("/copies/push", { id, state: plan.state }, on, LONG_MS);
        if (typeof reply.pushed !== "number") throw new Error("The answer was incomplete. Check the project before trying again.");
        const text = `Pushed ${some(reply.pushed, "commit")} to ${to}.`;
        draw(el("p", { textContent: text, role: "status" }));
        pushed(text);
      }));
  }

  const plan = await call<CommitPlan>("/copies/commit", { id, only: "plan" }, on);
  if (!plan.files.length && !plan.problem) return push();
  if (plan.problem) return draw(el("h2", { textContent: "Commit" }), soft(plan.problem));
  const text = el("textarea", { id: "message", rows: 3, maxLength: 20_000, value: suggestedMessage(plan.files), spellcheck: true });
  const signs = { added: "+", changed: "±", deleted: "−" };
  draw(el("h2", { textContent: `Commit to ${visible(plan.branch!)}` }),
    list(plan.files.map(({ path, kind }) => `${signs[kind]} ${visible(path)}`)),
    ...(plan.own.length ? [warn(`Also has edits of your own that were not committed before: ${plan.own.map(visible).join(", ")}`)] : []),
    ...skipped(plan.hooks),
    el("label", { htmlFor: "message", textContent: "Message" }), text,
    act(`Commit ${some(plan.files.length, "file")}`, async () => {
      const reply = await call<{ commit?: string; branch?: string }>("/copies/commit", { id, state: plan.state, message: text.value }, on, LONG_MS);
      if (!reply.commit) throw new Error("The answer was incomplete. Check the project before trying again.");
      const done = `Committed ${reply.commit} to ${visible(reply.branch ?? "")}. Nothing was pushed.`;
      await push(done).catch((error: unknown) => draw(el("p", { textContent: done, role: "status" }), soft(`Push: ${message(error)}`)));
    }));
}
