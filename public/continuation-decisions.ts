import type { AcceptanceGate } from "../src/continuation/autonomy";
import { continuationBranch } from "../src/continuation/branch";
import type { Continuation, ContinuationStep, Decision, Outcome, StepStatus } from "../src/continuation/domain";
import { continuationApprovalTarget, DECISION_ACTIONS, MAX_GATE_LIMIT, MAX_RECOVERIES, reminderKind, wakeWouldRetry } from "../src/continuation-actions";
import type { showAppDialog as confirmDialog } from "./app-dialog";
import type { DelegationSessionLike } from "./delegation-sessions";

type Request = (path: string, options: RequestInit | undefined, machine: string) => Promise<unknown>;
export const reasonLabels: Readonly<Record<string, string>> = {
  gate_reassessment: "Reassess approach",
  human_gate: "Approval needed", no_progress_after_wake: "Agent stalled",
  wake_undelivered: "Wake could not be delivered", owner_gone: "Owner session is gone",
  ambiguous_side_effect: "Step outcome unknown", conflicting_outcome: "Conflicting reports",
  owner_request: "Agent asks for a decision",
};
export const actionLabels: Readonly<Record<string, string>> = {
  acknowledge: "Continue in terminal", dismiss: "Dismiss reminder",
  extend: "Extend limit", redirect: "Redirect", accept_limitation: "Accept limitation", stop: "Stop gate",
  approve: "Approve", reject: "Reject", retry_wake: "Wake again", pause: "Pause", resume: "Resume",
  abandon: "Abandon", skip: "Skip step", retry: "Retry step", mark_succeeded: "Mark succeeded",
  mark_failed: "Mark failed", accept: "Accept report", clear: "Clear outcome", replace_owner: "Replace owner",
};
const detailHints: Readonly<Record<string, string>> = { not_writable: "The owner session is not accepting input.", no_program_status: "The owner session is not reporting its status." };
const destructiveActions = new Set(["reject", "abandon", "skip", "mark_failed", "redirect", "stop", "accept_limitation"]);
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
  const message = (error as { data?: { error?: { message?: unknown } } } | null)?.data?.error?.message;
  return typeof message === "string" ? message : error instanceof Error ? error.message : String(error);
}

function gateProgress(gate: AcceptanceGate): HTMLElement {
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
  const history = element("details", "continuation-ids");
  history.append(element("summary", "", "Approach history"));
  for (const a of [...gate.approaches].reverse()) {
    history.append(element("strong", "", `${a.id} · ${a.status}: ${a.hypothesis}`),
      element("p", "", `${a.difference} · Test: ${a.test} · Evidence: ${a.evidence}`));
    for (const r of a.recoveries) history.append(element("p", "", `Recovery: ${r.diagnosis} · ${r.evidence}`));
    if (a.result) history.append(element("p", "", `Result: ${a.result.evidence} · Lessons: ${a.result.lessons}`));
    if (a.resolution) history.append(element("p", "", `${actionLabels[a.resolution.action]}: ${a.resolution.ref}`));
  }
  panel.append(history);
  return panel;
}

// Decisions come before progress so the next action is never below a long step list.
function recordSection(record: Continuation, open: Decision[], cards: HTMLElement[], multiple: boolean, target: string): HTMLElement {
  const group = element("section", "continuation-record");
  const { steps } = record;
  const finished = steps.filter(step => step.status === "succeeded" || step.status === "skipped").length;
  const skipped = steps.filter(step => step.status === "skipped").length;
  // The first open entry is the most urgent. Only a true decision needs an answer.
  const state = open[0] ? reminderKind(record, open[0]) ?? "needs_decision" : record.state;
  group.dataset.state = state;
  const count = element("p", "continuation-count");
  // A paused record is never woken, so keep saying so beside an open decision or reminder.
  count.append(element("span", "continuation-state", (open.length && record.state === "paused" ? `paused · ${state}` : state).replace("needs_decision", "needs you").replace(/^./, c => c.toUpperCase())), " ",
    steps.length ? `${finished} of ${steps.length} done${skipped ? ` · ${skipped} skipped` : ""}`
      : "No steps yet");
  if (multiple) group.append(element("h3", "", record.goal || record.id));
  group.append(element("p", "continuation-target", target), count);
  if (steps.length) {
    const bar = element("div", "continuation-bar");
    bar.setAttribute("aria-hidden", "true");
    bar.style.setProperty("--done", `${finished / steps.length * 100}%`);
    group.append(bar);
  }
  group.append(...cards);
  for (const gate of record.autonomy?.gates ?? []) {
    if (!open.some(d => d.scope.kind === "gate" && d.scope.id === gate.id)) group.append(gateProgress(gate));
  }
  if (!steps.length) return group;
  const list = element("ol", "continuation-steps");
  list.setAttribute("aria-label", "Step progress");
  const waiting = new Set(open.filter(d => d.scope.kind === "step" && !reminderKind(record, d)).map(d => d.scope.id));
  for (const step of steps) {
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

type BeginStatus = () => (message: string) => void;
function cliAction(command: string, label: string, primary: boolean, beginStatus: BeginStatus): HTMLElement {
  const block = element("div", "continuation-cli");
  const header = element("div", "continuation-cli-header");
  const copy = button(`organization-secondary${primary ? " continuation-primary" : ""}`, "Copy");
  copy.setAttribute("aria-label", `Copy ${label.toLowerCase()} command`);
  copy.onclick = async () => {
    const publish = beginStatus();
    let message = "Command copied. Replace the placeholder before running it.";
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      message = "Could not copy. Select and copy the command below.";
    }
    publish(message);
  };
  header.append(element("strong", "", `${label} on the owning machine`), copy);
  block.append(header, element("code", "", command));
  return block;
}

// References can contain credentials or local paths. Report their presence, not their contents.
function reportLabel(outcome: Outcome | NonNullable<ContinuationStep["outcome"]>): string {
  const attachment = "digest" in outcome && outcome.digest ? " · digest recorded"
    : "ref" in outcome && outcome.ref ? " · reference only" : "";
  return `${outcome.status} · reported by ${outcome.by}${attachment}`;
}

function evidence(record: Continuation, decision: Decision, step?: ContinuationStep): HTMLElement {
  const block = element("div", "continuation-evidence");
  const label = element("strong", "", "Evidence · unverified");
  block.append(label);
  if (decision.reports?.length) {
    // Numbered from 0 to match the CLI's --report-index.
    const reports = element("ol", "continuation-reports");
    reports.start = 0;
    reports.setAttribute("aria-label", "Reports");
    for (const report of decision.reports) reports.append(element("li", "", reportLabel(report)));
    block.append(reports);
  } else {
    // A plan's other successes are not evidence for an unrelated step.
    for (const node of [...record.steps, ...(record.items ?? [])]) {
      const relevant = decision.scope.kind === "record" || decision.scope.id === node.id
        || step?.after?.includes(node.id) || step?.background === node.id;
      if (!node.outcome || !relevant) continue;
      block.append(element("p", "", `${"title" in node ? node.title : node.id}: ${reportLabel(node.outcome)}`));
    }
    if (!label.nextSibling) label.textContent = "Evidence · no reports";
  }
  return block;
}

const effects: Readonly<Record<string, string>> = {
  approve: "Approval permits this step but does not start it. Other requirements still apply.",
  reject: "Reject skips this step and its dependents.",
  resume: "Resume activates the plan without granting approval.",
  retry: "Retry resets the step to pending. Another attempt may repeat its effects.",
  retry_wake: "Wake again allows another wake attempt. It does not retry the work.",
  clear: "Clear removes the outcome and resets its consumption status.",
  replace_owner: "Replacing the owner transfers the plan to another session.",
};
type Decide = (action: string, label: string, context: string, control: HTMLButtonElement) => Promise<void>;
function decisionCard(record: Continuation, decision: Decision, decide: Decide, beginStatus: BeginStatus, multiple: boolean): HTMLElement {
  const card = element("article", "continuation-card");
  const reminder = reminderKind(record, decision);
  const title = reminder === "blocked" ? "Plan blocked" : reasonLabels[decision.reason] ?? "Decision needed";
  const gate = decision.scope.kind === "gate" ? record.autonomy?.gates.find(g => g.id === decision.scope.id) : undefined;
  const step = decision.scope.kind === "gate" ? undefined : record.steps.find(s => s.id === decision.scope.id);
  const scope = decision.scope.kind + (decision.scope.id ? `: ${decision.scope.id}` : "");
  const subject = decision.scope.kind === "step" && step ? step.title : decision.scope.kind === "item" ? `Item: ${decision.scope.id}` : record.goal || "This plan";
  const wholeRecord = decision.scope.kind === "record";
  card.append(element(multiple ? "h4" : "h3", "", title));
  // Most prominent: the agent's own question, else what is decided. The record heading already names a whole-record subject.
  if (gate) card.append(gateProgress(gate));
  else if (decision.question || !wholeRecord) card.append(element("p", "continuation-subject", decision.question ?? subject));
  if (decision.question && !wholeRecord) card.append(element("p", "continuation-about", step ? `Step: ${subject}` : subject));
  if (reminder) card.append(element("p", "continuation-hint", decision.acknowledgedAt ? "Reminder acknowledged. Work is still blocked."
    : "No progress recorded after reminders."));
  if (decision.detail) card.append(element("p", "continuation-hint", detailHints[decision.detail] ?? ""));
  const dependents = !gate && decision.scope.id ? continuationBranch(record.steps, decision.scope.id).filter(node => node.id !== decision.scope.id) : [];
  const titles = dependents.slice(0, 4).map(node => node.title);
  if (titles.length < dependents.length) titles.push(`${dependents.length - titles.length} more`);
  const downstream = titles.join(", ");
  const brief = element("div", "continuation-brief");
  const actions = element("div", "continuation-actions");
  const controls: HTMLElement[] = [];
  // Authority and order come from the shared matrix. The first eligible action is primary.
  const choices = [...DECISION_ACTIONS[decision.reason] ?? []];
  // Dismiss uses the same acknowledgement without requesting terminal navigation.
  if (reminder && !decision.acknowledgedAt) choices.push("dismiss");
  for (const action of choices) {
    // An autonomous retry must go through diagnosed, budgeted recovery.
    if (record.autonomy && action === "retry") continue;
    // Clearing this blocker would rerun the step. Only the explicit retry may do that.
    if (action === "retry_wake" && wakeWouldRetry(record, decision)) continue;
    if (decision.reason === "gate_reassessment" && (!gate || (action === "extend" && gate.limit >= MAX_GATE_LIMIT))) continue;
    if (reminder && ["retry", "skip"].includes(action) && !step) continue;
    const approval = action === "approve" ? continuationApprovalTarget(record.steps, decision.scope) : undefined;
    if (approval?.kind === "unavailable") continue;
    const extra = action === "replace_owner" ? "--new-owner <uuid>" : action === "accept" ? "--report-index <n>" : approval?.kind === "requires_step" ? "--step <id>" : "";
    if (effects[action] && approval?.kind !== "requires_step") brief.append(element("p", "", effects[action]));
    const label = reminder && action === "abandon" ? "End this plan" : actionLabels[action]!;
    const primary = controls.length === 0;
    if (extra) {
      const command = `env -u WOLFPACK_SESSION_ID wolfpack continuation decide ${cliArgument(record.id)} --decision ${cliArgument(decision.id)} --action ${action} ${extra}`;
      controls.push(cliAction(command, label, primary, beginStatus));
    } else {
      const tone = destructiveActions.has(action) ? " continuation-destructive" : primary ? " continuation-primary" : "";
      const control = button(`organization-secondary${tone}`, label);
      control.onclick = () => {
        let context = `${title}: ${subject} (${scope}).`;
        if (gate) {
          const effect = action === "extend" ? `Extend the current limit of ${gate.limit} (maximum ${MAX_GATE_LIMIT}).`
            : action === "accept_limitation" ? "Record a limitation, not a pass. Dependent gates stay blocked."
            : action === "redirect" ? "Stop this gate and record a new direction. No extra attempts."
            : "Stop this gate. Dependent gates stay blocked.";
          context = `${gate.criterion} (${scope}). ${effect} Independent gates are unchanged.`;
        }
        if (action === "abandon") context += ` This ends the whole plan: ${record.goal || record.id}.`;
        if (action === "approve") context += ` ${effects.approve}`;
        if (action === "acknowledge" || action === "dismiss") context += " This only removes the reminder. No work is retried or approved.";
        if ((action === "reject" || action === "skip") && step) {
          context += " Skips this step." + (downstream ? ` Also skips dependent steps: ${downstream}.` : "");
        }
        return decide(action, label, context, control);
      };
      controls.push(control);
    }
  }
  if (controls.length > 3) {
    const more = element("details", "continuation-more");
    const rest = element("div", "continuation-actions");
    rest.append(...controls.splice(2));
    more.append(element("summary", "", "More actions"), rest);
    controls.push(more);
  }
  actions.append(...controls);
  const ids = element("details", "continuation-ids");
  ids.append(element("summary", "", "Details"), element("code", "", `record ${record.id} · decision ${decision.id} · ${scope} · ${decision.reason}`));
  if (downstream) brief.append(element("p", "", `Downstream: ${downstream}`));
  if (gate) brief.append(element("p", "", gate.approaches.length ? "Approach evidence is reported, not independently verified." : "Evidence · no approach history"));
  else brief.append(evidence(record, decision, step));
  card.append(brief, actions, ids);
  return card;
}

export type PlanRefresh = (sessions: readonly (DelegationSessionLike & { machineUrl: string })[]) => void;

type PlanGroup = {
  machine: { name: string };
  sessions: readonly { name: string; identity?: { wolfpackSessionId?: string } }[];
};

/** The group supplies display names only. Route and owner stay pinned to the invoker.
 * Resolves true only when the viewer chose to continue in the owner's terminal. */
export function showPlan(
  invoker: HTMLButtonElement, request: Request, showAppDialog: typeof confirmDialog,
  group?: PlanGroup, registerRefresh?: (refresh: PlanRefresh | undefined) => void,
): Promise<boolean> {
  return new Promise(resolve => {
    let proceed = false;
    const machine = invoker.dataset.machine ?? "";
    const sessionId = invoker.dataset.sessionId;
    const machineName = group?.machine.name || (machine && machine !== "local" ? "remote machine" : "local machine");
    const ids = (invoker.dataset.continuationRecords ?? "").split(",").filter(Boolean);
    // The static shell lives in index.html.
    const dialog = document.querySelector<HTMLTemplateElement>("#plan-template")!.content.firstElementChild!.cloneNode(true) as HTMLDialogElement;
    const multiple = ids.length > 1;
    const heading = dialog.querySelector("h2")!, close = dialog.querySelector("button")!;
    const status = dialog.querySelector("p")!, records = dialog.querySelector("fieldset")!;
    heading.textContent = multiple ? `${ids.length} plans` : "Plan details";
    close.onclick = () => dialog.close();
    document.body.append(dialog);
    const updateScrollFocus = () => {
      for (const list of records.querySelectorAll("ol")) list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1;
    };
    const progressSize = new ResizeObserver(updateScrollFocus);
    progressSize.observe(records);
    dialog.addEventListener("close", () => { progressSize.disconnect(); dialog.remove(); resolve(proceed); }, { once: true });
    dialog.showModal();
    // Status ownership is per operation, not per string: consecutive requests can return identical errors.
    let statusGeneration = 0;
    const beginStatus: BeginStatus = () => {
      const token = ++statusGeneration;
      return message => { if (token === statusGeneration) status.textContent = message; };
    };
    const setStatus = (message: string) => beginStatus()(message);
    const reportError = (error: unknown) => setStatus(errorMessage(error));
    let actionPending = false;
    let generation = 0;
    const read = async (id: string) =>
      (await request(`/continuations/v1/get?id=${encodeURIComponent(id)}`, undefined, machine) as { record: Continuation }).record;
    const load = async () => {
      const current = ++generation;
      const isCurrent = () => dialog.open && current === generation;
      try {
        setStatus("Loading decisions…");
        if (records.contains(document.activeElement)) close.focus();
        records.replaceChildren();
        const groups: HTMLElement[][] = [[], [], []];
        let count = 0;
        for (const id of ids) {
          const record = await read(id);
          if (!isCurrent()) return;
          const owner = record.owner?.sessionId;
          if (owner && owner !== sessionId) {
            setStatus("Plan owner changed. Reopen the plan from its current session.");
            return;
          }
          const name = owner && group?.sessions.find(s => s.identity?.wolfpackSessionId === owner)?.name;
          const target = `Machine: ${machineName} · Owner: ${name || owner || sessionId || "unknown"} · Revision ${record.revision ?? "unknown"}`;
          // True decisions (-1) come before blocked and stalled reminders.
          const rank = (d: Decision) => ["blocked", "stalled"].indexOf(reminderKind(record, d)!);
          const open = record.decisions.filter(d => !d.resolution).sort((a, b) => rank(a) - rank(b));
          const decisions = open.filter(d => rank(d) < 0).length;
          count += decisions;
          const cards = open.map(decision => decisionCard(record, decision, async (action, label, context, control) => {
            // Native close releases modal input before showAppDialog's close event settles.
            if (actionPending) return;
            actionPending = true;
            try {
              let leave = action === "acknowledge";
              const acknowledged = leave && decision.acknowledgedAt;
              let additional: number | undefined, ref: string | undefined;
              if (!acknowledged) {
                const fields = decision.reason === "gate_reassessment" ? [{ name: "ref", label: "Reason or direction" }] : [];
                if (action === "extend") fields.unshift({ name: "additional", label: "Additional approaches" });
                const confirmed = await showAppDialog({ fields, title: `${label}${rank(decision) < 0 ? " decision" : ""}?`, message: `${target}. ${context}`, confirmLabel: label, destructive: destructiveActions.has(action) });
                if (!isCurrent()) return;
                if (!confirmed) {
                  if (control.isConnected) control.focus();
                  return;
                }
                ref = confirmed.ref;
                additional = action === "extend" ? Number(confirmed.additional) : undefined;
                if (additional !== undefined && (!/^[1-9]\d*$/.test(confirmed.additional) || !Number.isSafeInteger(additional))) {
                  setStatus("Enter a positive whole number of additional approaches.");
                  control.focus();
                  return;
                }
              }
              records.disabled = true;
              close.focus();
              setStatus("Saving…");
              // Without a write there is no revision guard, so check that the owner on screen still holds the plan.
              if (acknowledged) leave = (await read(id)).owner?.sessionId === owner;
              else await request("/continuations/v1/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: record.id, decisionId: decision.id, action: action === "dismiss" ? "acknowledge" : action, additional, ref, opId: crypto.randomUUID(), expectRevision: record.revision }) }, machine);
              if (!isCurrent()) return;
              // Set only while current: a queued native close must still resolve false.
              proceed = leave;
              if (leave) dialog.close();
              else await load();
            } catch (error) { reportError(error); }
            finally { records.disabled = false; actionPending = false; }
          }, beginStatus, multiple));
          groups[decisions ? 0 : open.length ? 1 : 2]!.push(recordSection(record, open, cards, multiple, target));
          if (!multiple) heading.textContent = record.goal?.trim() || "Plan details";
        }
        // Records with an open decision first, then reminders, each group in badge order.
        records.replaceChildren(...groups.flat());
        updateScrollFocus();
        setStatus(count ? `${count} open decision${count === 1 ? "" : "s"}` :
          !ids.length && invoker.dataset.state === "unavailable" ? "Plan details unavailable." : "No open decisions.");
      } catch (error) { if (isCurrent()) reportError(error); }
    };
    // Another viewer can resume the owner while the Plan dialog is open.
    // Repaints can update the badge in place, so compare with the state it was opened from.
    const initial = invoker.dataset.state;
    registerRefresh?.(sessions => {
      const owner = sessions.find(s => s.machineUrl === machine && (s.identity?.wolfpackSessionId || s.name) === sessionId);
      if (owner?.continuation?.openDecisions !== 0 || owner.continuation.unavailable || owner.continuation.state === initial) return;
      registerRefresh(undefined);
      // A save owns its own reload. Invalidate an outstanding confirmation
      // before it can submit a decision against a superseded snapshot.
      if (dialog.open && !records.disabled) void load();
    });
    void load();
  });
}
