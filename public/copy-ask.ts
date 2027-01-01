import type { Ask } from "./copies-shared";

type Send = (answer: "allow" | "refuse") => Promise<{ state?: string; detail?: string }>;
const SETTLE_MS = 700;
const plain = (text: string) => text.replace(/[\p{Cc}\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "\uFFFD");

export const askTitle = (ask: Ask) => plain(ask.kind === "package" ? `Pi asks for the package ${ask.name}${ask.version ? ` ${ask.version}` : ""}${ask.folder ? ` in ${ask.folder}` : ""}`
  : ask.kind === "page" ? `Pi asks to open ${ask.name}` : `Pi asks for your skill ${ask.name}`);

/** One request with its two answers. Used above the terminal and on the review page. */
export function askView(ask: Ask, send: Send): HTMLElement {
  const box = document.createElement("div");
  box.className = "ask";
  const words = document.createElement("span");
  const strong = document.createElement("strong");
  strong.textContent = askTitle(ask);
  words.append(strong, ` “${plain(ask.reason)}” `);
  if (ask.kind === "package") {
    const link = document.createElement("a");
    link.href = `https://www.npmjs.com/package/${ask.name.split("/").map(encodeURIComponent).join("/")}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "See it on npm";
    words.append(link);
  }
  // An address can carry anything Pi has read, so the owner should look at all of it.
  if (ask.kind === "page") words.append(`This address is sent to ${new URL(ask.name).hostname}. Check that it holds nothing private.`);
  const buttons = document.createElement("span");
  buttons.className = "answers";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const working = ask.state === "working";
  status.textContent = working ? "Fetching it…" : "";
  if (!working) for (const [answer, label] of [["allow", "Allow"], ["refuse", "Refuse"]] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    // It can appear right where the last one was: a second tap meant for that must not answer this.
    button.disabled = true;
    setTimeout(() => { button.disabled = false; }, SETTLE_MS);
    if (answer === "allow") button.className = "main";
    button.addEventListener("click", () => {
      buttons.remove();
      status.textContent = answer === "allow" ? "Fetching it…" : "Refusing…";
      send(answer).then(reply => { status.textContent = reply.state === "failed" ? `It did not work: ${reply.detail ?? "unknown reason"}` : reply.state === "done" ? "Done. Pi continues." : "Refused. Pi was told."; },
        (error: unknown) => { status.textContent = error instanceof Error ? error.message : String(error); });
    });
    buttons.append(button);
  }
  box.append(words, buttons, status);
  return box;
}
