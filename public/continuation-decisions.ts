import type { Continuation } from "../src/continuation/domain";
import { continuationApprovalTarget, DECISION_ACTIONS } from "../src/continuation-actions";
import { showAppDialog } from "./app-dialog";

type Request = (path: string, options: RequestInit | undefined, machine: string) => Promise<unknown>;
function errorMessage(error: unknown): string {
  const response = (error as { data?: { error?: { message?: unknown } } } | null)?.data;
  return typeof response?.error?.message === "string" ? response.error.message : error instanceof Error ? error.message : String(error);
}

/** Uses the selected machine's authenticated transport, without a session identity. */
export function bindContinuationDecisions(request: Request): void {
  let active = false;
  document.addEventListener("click", event => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-continuation-records]") : null;
    if (!button || active) return;
    event.stopPropagation();
    active = true;
    const machine = button.dataset.machine ?? "";
    const ids = (button.dataset.continuationRecords ?? "").split(",").filter(Boolean);
    const dialog = document.createElement("dialog");
    dialog.className = "app-dialog continuation-dialog";
    dialog.setAttribute("aria-label", "Continuation decisions");
    const content = document.createElement("div");
    const heading = document.createElement("h2"); heading.textContent = "Continuation decisions";
    const status = document.createElement("p"); status.setAttribute("role", "status");
    const decisions = document.createElement("div");
    const close = document.createElement("button"); close.type = "button"; close.className = "organization-secondary"; close.textContent = "Close";
    close.onclick = () => dialog.close();
    content.append(heading, status, decisions, close); dialog.append(content); document.body.append(dialog);
    dialog.addEventListener("close", () => { active = false; dialog.remove(); if (button.isConnected) button.focus(); }, { once: true });
    dialog.showModal();
    const load = async () => {
      status.textContent = "Loading decisions…";
      decisions.replaceChildren();
      for (const id of ids) {
        const { record } = await request(`/continuations/v1/get?id=${encodeURIComponent(id)}`, undefined, machine) as { record: Continuation };
        if (!dialog.open) return;
        for (const decision of record.decisions.filter(d => !d.resolution)) {
          const section = document.createElement("section");
          const title = document.createElement("h3");
          const step = record.steps.find(s => s.id === decision.scope.id);
          title.textContent = `${decision.reason} — ${decision.scope.kind}${decision.scope.id ? `: ${decision.scope.id}` : ""}${step ? ` — ${step.title}` : ""}`;
          section.append(title);
          for (const action of DECISION_ACTIONS[decision.reason] ?? []) {
            if (decision.reason === "no_progress_after_wake" && ["retry", "skip"].includes(action) && !step) continue;
            const approval = action === "approve" ? continuationApprovalTarget(record.steps, decision.scope) : undefined;
            if (approval?.kind === "unavailable") continue;
            const extra = action === "replace_owner" ? "--new-owner <uuid>" : action === "accept" ? "--report-index <n>" : approval?.kind === "requires_step" ? "--step <id>" : "";
            if (extra) {
              const command = document.createElement("p");
              command.textContent = `Run on the owning machine: env -u WOLFPACK_SESSION_ID wolfpack continuation decide ${record.id} --decision ${decision.id} --action ${action} ${extra}`;
              section.append(command); continue;
            }
            const control = document.createElement("button"); control.type = "button"; control.className = "organization-secondary";
            const label = action[0]!.toUpperCase() + action.slice(1).replaceAll("_", " ");
            control.textContent = label;
            control.onclick = async () => {
              control.disabled = true;
              try {
                const confirmed = await showAppDialog({ title: `${label} decision?`, message: title.textContent ?? "", confirmLabel: label, destructive: ["reject", "abandon", "skip"].includes(action) });
                if (!confirmed || !dialog.open) return;
                await request("/continuations/v1/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: record.id, decisionId: decision.id, action, opId: crypto.randomUUID(), expectRevision: record.revision }) }, machine);
                await load();
              } catch (error) { status.textContent = errorMessage(error); }
              finally { control.disabled = false; }
            };
            section.append(control);
          }
          decisions.append(section);
        }
      }
      status.textContent = decisions.childElementCount ? "Choose an action to review and confirm." : "No open decisions.";
    };
    void load().catch(error => { status.textContent = errorMessage(error); });
  });
}
