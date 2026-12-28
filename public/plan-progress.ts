import type { AcceptanceGate } from "../src/continuation/autonomy";
import type { Continuation, Decision } from "../src/continuation/domain";
import { MAX_RECOVERIES, reminderKind } from "../src/continuation-actions";

// Read-only Plan markup, shared by the Plan views that can decide and the workspace's Plan context, which cannot.

export function template(id: string): DocumentFragment {
  return document.querySelector<HTMLTemplateElement>("#plan-" + id)!.content;
}
export function clone<T extends HTMLElement>(id: string): T {
  return template(id).firstElementChild!.cloneNode(true) as T;
}

/** Fixed wording lives in index.html's #plan-notes, including every action and reason label. */
export function planNote(id: string): string {
  return template("notes").getElementById(id)?.textContent ?? "";
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function gateProgress(gate: AcceptanceGate): HTMLElement {
  const panel = element("div", "continuation-gate");
  const last = gate.approaches.at(-1);
  panel.append(element("strong", "", gate.criterion),
    element("p", "", `${gate.failed} of ${gate.limit} failed · ${gate.status}`));
  if (!last) return panel;
  if (last.status === "active") {
    panel.append(element("p", "", last.hypothesis),
      element("small", "", `${last.recoveries.length} of ${MAX_RECOVERIES} recoveries used`));
  }
  if (gate.status === "blocked" && last.result) {
    panel.append(element("p", "", last.result.direction),
      element("small", "", `Cost: ${last.result.cost} · Risk: ${last.result.risks}`));
  }
  const history = clone("history");
  for (const a of [...gate.approaches].reverse()) {
    history.append(element("strong", "", `${a.id} · ${a.status}: ${a.hypothesis}`),
      element("p", "", `${a.difference} · Test: ${a.test} · Evidence: ${a.evidence}`));
    for (const r of a.recoveries) history.append(element("p", "", `Recovery: ${r.diagnosis} · ${r.evidence}`));
    if (a.result) history.append(element("p", "", `Result: ${a.result.evidence} · Lessons: ${a.result.lessons}`));
    if (a.resolution) history.append(element("p", "", `${planNote("do-" + a.resolution.action)}: ${a.resolution.ref}`));
  }
  panel.append(history);
  return panel;
}

// Decisions come before progress so the next action is never below a long step list.
export function recordSection(record: Continuation, open: Decision[], cards: HTMLElement[], multiple: boolean, target: string): HTMLElement {
  const group = clone("record");
  const [place, count, bar] = group.children as HTMLCollectionOf<HTMLElement>;
  const { steps } = record;
  const finished = steps.filter(step => step.status === "succeeded" || step.status === "skipped").length;
  const skipped = steps.filter(step => step.status === "skipped").length;
  // The first open entry is the most urgent. Only a true decision needs an answer.
  const state = open[0] ? reminderKind(record, open[0]) ?? "needs_decision" : record.state;
  group.dataset.state = state;
  // A paused record is never woken, so keep saying so beside an open decision or reminder.
  count!.firstElementChild!.textContent = (open.length && record.state === "paused" ? `paused · ${state}` : state).replace("needs_decision", "needs you").replace(/^./, c => c.toUpperCase());
  count!.append(steps.length ? `${finished} of ${steps.length} done${skipped ? ` · ${skipped} skipped` : ""}` : "No steps yet");
  if (multiple) group.prepend(element("h3", "", record.goal || record.id));
  place!.textContent = target;
  if (steps.length) bar!.style.setProperty("--done", `${finished / steps.length * 100}%`);
  else bar!.remove();
  group.append(...cards);
  for (const gate of record.autonomy?.gates ?? []) {
    if (!open.some(d => d.scope.kind === "gate" && d.scope.id === gate.id)) group.append(gateProgress(gate));
  }
  if (!steps.length) return group;
  const list = clone("steps");
  const waiting = new Set(open.filter(d => d.scope.kind === "step" && !reminderKind(record, d)).map(d => d.scope.id));
  for (const step of steps) {
    const state = waiting.has(step.id) ? "waiting" : step.status;
    const [symbol, label] = (planNote("step-" + state) || planNote("step-unknown")).split("|");
    const row = element("li"); row.dataset.state = state;
    const icon = element("span", "continuation-step-icon", symbol);
    icon.setAttribute("aria-hidden", "true");
    row.append(icon, element("span", "", step.title), element("small", "", label));
    list.append(row);
  }
  group.append(list);
  return group;
}
