import type { ScreenPreview } from "./screen-preview";

// Keep the choice with this read, not the name or position of a session in the grid.
const unwrapped = new WeakSet<ScreenPreview>();

export function atPrompt(output: Element): boolean {
  return output.scrollTop + output.clientHeight >= output.scrollHeight - 8;
}

/** Format only the bounded plain text. Markers are typography, never session state or actions. */
export function formatSnapshot(output: HTMLElement, preview: ScreenPreview | null | undefined): void {
  const box = output.parentElement!;
  const wrap = box.querySelector<HTMLButtonElement>(".snapshot-wrap") ?? document.createElement("button");
  if (!wrap.isConnected) {
    const bar = document.createElement("div");
    bar.className = "snapshot-bar";
    wrap.type = "button";
    wrap.className = "snapshot-wrap";
    wrap.dataset.k = `wrap:${output.dataset.k}`;
    wrap.setAttribute("aria-label", "Wrap lines");
    wrap.textContent = "↩ Wrap";
    bar.append(box.querySelector(".ws-note, .brief-note")!, wrap);
    output.before(bar);
  }
  function setWrap(enabled: boolean): void {
    output.classList.toggle("original", !enabled);
    wrap.setAttribute("aria-pressed", String(enabled));
  }
  setWrap(!preview || !unwrapped.has(preview));
  wrap.onclick = () => {
    const follow = atPrompt(output);
    const enabled = output.classList.contains("original");
    if (preview) {
      if (enabled) unwrapped.delete(preview);
      else unwrapped.add(preview);
    }
    setWrap(enabled);
    if (follow) output.scrollTop = output.scrollHeight;
  };

  const lines = (output.textContent ?? "").split("\n");
  output.replaceChildren();
  for (const [index, line] of lines.entries()) {
    if (index) output.append("\n");
    const prefix = line.match(/^[ \t]*([❯$•✓◌└])(?= )/);
    if (!prefix) { output.append(line); continue; }
    const row = document.createElement("span"), mark = document.createElement("span");
    if (line.startsWith("❯ ")) row.className = "prompt";
    if (line.startsWith("• ")) row.className = "prose";
    if (line.startsWith("$ ")) row.className = "command";
    if (prefix[1] === "✓") mark.className = "check";
    mark.textContent = prefix[0];
    row.append(mark, line.slice(prefix[0].length));
    output.append(row);
  }
}
