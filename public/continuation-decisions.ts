import type { Continuation, Decision, StepStatus } from "../src/continuation/domain";
import { continuationApprovalTarget, DECISION_ACTIONS } from "../src/continuation-actions";
import { showAppDialog } from "./app-dialog";

type Request = (path: string, options: RequestInit | undefined, machine: string) => Promise<unknown>;
export const reasonLabels: Readonly<Record<string, string>> = {
  human_gate: "Approval needed", no_progress_after_wake: "Agent did not respond after wake",
  wake_undelivered: "Wake could not be delivered", owner_gone: "Owner session is gone",
  ambiguous_side_effect: "Step outcome unknown", conflicting_outcome: "Conflicting reports",
  owner_request: "Agent asks for a decision",
};
export const actionLabels: Readonly<Record<string, string>> = {
  approve: "Approve", reject: "Reject", retry_wake: "Wake again", pause: "Pause", resume: "Resume",
  abandon: "Abandon", skip: "Skip step", retry: "Retry step", mark_succeeded: "Mark succeeded",
  mark_failed: "Mark failed", accept: "Accept report", clear: "Clear outcome", replace_owner: "Replace owner",
};
const destructiveActions = new Set(["reject", "abandon", "skip", "mark_failed"]);
const stepDisplay: Record<StepStatus | "waiting", [string, string]> = {
  pending: ["○", "Pending"], started: ["▷", "In progress"], succeeded: ["✓", "Done"],
  failed: ["×", "Failed"], skipped: ["–", "Skipped"], unknown: ["?", "Unknown"], waiting: ["!", "Needs decision"],
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(className: string, label: string): HTMLButtonElement {
  const control = element("button", className, label);
  control.type = "button";
  return control;
}
function errorMessage(error: unknown): string {
  const response = (error as { data?: { error?: { message?: unknown } } } | null)?.data;
  return typeof response?.error?.message === "string" ? response.error.message : error instanceof Error ? error.message : String(error);
}

function recordProgress(record: Continuation, open: Decision[]): HTMLElement {
  const group = element("section", "continuation-record");
  const done = record.steps.filter(step => step.status === "succeeded").length;
  group.append(element("h3", "", record.goal || record.id), element("p", "continuation-count", `${done} of ${record.steps.length} steps done`));
  if (!record.steps.length) return group;
  const list = element("ol", "continuation-steps");
  list.setAttribute("aria-label", "Step progress");
  const waiting = new Set(open.filter(d => d.scope.kind === "step").map(d => d.scope.id));
  for (const step of record.steps) {
    const state = waiting.has(step.id) ? "waiting" : step.status;
    const [symbol, label] = stepDisplay[state] ?? stepDisplay.unknown;
    const row = element("li"); row.dataset.state = state;
    const icon = element("span", "continuation-step-icon", symbol);
    icon.setAttribute("aria-hidden", "true");
    row.append(icon, element("span", "", step.title), element("small", "", label));
    list.append(row);
  }
  group.append(list);
  return group;
}

// Normal record IDs need no quoting. Never interpolate shell syntax from a peer into a copied command.
function cliArgument(id: string): string {
  return /^[a-z0-9-]+$/.test(id) ? id : "'" + id.replaceAll("'", "'\\''") + "'";
}

function cliAction(command: string, label: string, primary: boolean, status: HTMLElement): HTMLElement {
  const block = element("div", "continuation-cli");
  const header = element("div", "continuation-cli-header");
  const copy = button(`organization-secondary${primary ? " continuation-primary" : ""}`, "Copy");
  copy.setAttribute("aria-label", `Copy ${label.toLowerCase()} command`);
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(command);
      status.textContent = "Command copied. Replace the placeholder before running it.";
    } catch {
      status.textContent = "Could not copy. Select and copy the command below.";
    }
  };
  header.append(element("strong", "", `${label} on the owning machine`), copy);
  block.append(header, element("code", "", command));
  return block;
}

type Decide = (action: string, control: HTMLButtonElement, context: string) => Promise<void>;
function decisionCard(record: Continuation, decision: Decision, decide: Decide, status: HTMLElement): HTMLElement {
  const card = element("article", "continuation-card");
  const title = reasonLabels[decision.reason] ?? "Decision needed";
  const step = record.steps.find(s => s.id === decision.scope.id);
  const scope = decision.scope.kind + (decision.scope.id ? `: ${decision.scope.id}` : "");
  const subject = decision.scope.kind === "step" && step ? step.title : decision.scope.kind === "item" ? `Item: ${decision.scope.id}` : record.goal || "This continuation";
  card.append(element("h4", "", title), element("p", "continuation-subject", subject), element("code", "continuation-meta", `${scope} · ${decision.reason}`));
  const actions = element("div", "continuation-actions");
  const controls: HTMLElement[] = [];
  // Authority and order come from the shared matrix. The first eligible action is primary.
  for (const action of DECISION_ACTIONS[decision.reason] ?? []) {
    if (decision.reason === "no_progress_after_wake" && ["retry", "skip"].includes(action) && !step) continue;
    const approval = action === "approve" ? continuationApprovalTarget(record.steps, decision.scope) : undefined;
    if (approval?.kind === "unavailable") continue;
    const extra = action === "replace_owner" ? "--new-owner <uuid>" : action === "accept" ? "--report-index <n>" : approval?.kind === "requires_step" ? "--step <id>" : "";
    const label = actionLabels[action];
    const primary = controls.length === 0;
    if (extra) {
      const command = `env -u WOLFPACK_SESSION_ID wolfpack continuation decide ${cliArgument(record.id)} --decision ${cliArgument(decision.id)} --action ${action} ${extra}`;
      controls.push(cliAction(command, label, primary, status));
    } else {
      const tone = destructiveActions.has(action) ? " continuation-destructive" : primary ? " continuation-primary" : "";
      const control = button(`organization-secondary${tone}`, label);
      control.onclick = () => decide(action, control, `${title}: ${subject} (${scope})`);
      controls.push(control);
    }
  }
  if (controls.length > 3) {
    const more = element("details", "continuation-more");
    const rest = element("div", "continuation-actions");
    rest.append(...controls.splice(2));
    more.append(element("summary", "", "More"), rest);
    controls.push(more);
  }
  actions.append(...controls);
  card.append(actions);
  return card;
}

/** Uses the selected machine's authenticated transport, without a session identity. */
export function bindContinuationDecisions(request: Request): void {
  let active = false;
  document.addEventListener("click", event => {
    const invoker = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-continuation-records]") : null;
    if (!invoker || active) return;
    event.stopPropagation();
    active = true;
    const machine = invoker.dataset.machine ?? "";
    const ids = (invoker.dataset.continuationRecords ?? "").split(",").filter(Boolean);
    const dialog = element("dialog", "app-dialog continuation-dialog");
    dialog.setAttribute("aria-labelledby", "continuation-heading");
    const heading = element("h2", "", "Continuation decisions"); heading.id = "continuation-heading";
    const header = element("header", "continuation-header");
    const close = button("continuation-close", "×");
    close.setAttribute("aria-label", "Close continuation decisions");
    close.onclick = () => dialog.close();
    const status = element("p", "continuation-status"); status.setAttribute("role", "status");
    const records = element("div", "continuation-records");
    header.append(heading, close, status); dialog.append(header, records); document.body.append(dialog);
    dialog.addEventListener("close", () => { active = false; dialog.remove(); if (invoker.isConnected) invoker.focus(); }, { once: true });
    dialog.showModal();
    const load = async () => {
      status.textContent = "Loading decisions…";
      records.replaceChildren();
      let count = 0;
      for (const id of ids) {
        const { record } = await request(`/continuations/v1/get?id=${encodeURIComponent(id)}`, undefined, machine) as { record: Continuation };
        if (!dialog.open) return;
        const open = record.decisions.filter(d => !d.resolution);
        count += open.length;
        const group = recordProgress(record, open);
        for (const decision of open) {
          group.append(decisionCard(record, decision, async (action, control, context) => {
            control.disabled = true;
            try {
              const label = actionLabels[action];
              const confirmed = await showAppDialog({ title: `${label} decision?`, message: context, confirmLabel: label, destructive: destructiveActions.has(action) });
              if (!confirmed || !dialog.open) return;
              await request("/continuations/v1/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: record.id, decisionId: decision.id, action, opId: crypto.randomUUID(), expectRevision: record.revision }) }, machine);
              if (dialog.open) { close.focus(); await load(); }
            } catch (error) { status.textContent = errorMessage(error); }
            finally { control.disabled = false; }
          }, status));
        }
        records.append(group);
      }
      if (count) status.textContent = `${count} open decision${count === 1 ? "" : "s"} · Review an action before confirming.`;
      else status.textContent = !ids.length && invoker.dataset.state === "unavailable" ? "Continuation details unavailable." : "No open decisions.";
    };
    void load().catch(error => { status.textContent = errorMessage(error); });
  });
}
