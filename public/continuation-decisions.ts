import type { AcceptanceGate } from "../src/continuation/autonomy";
import { continuationBranch } from "../src/continuation/branch";
import type { Continuation, ContinuationStep, Decision, Outcome, StepStatus } from "../src/continuation/domain";
import { continuationApprovalTarget, decisionActions, MAX_GATE_LIMIT, MAX_RECOVERIES, reminderKind, wakeWouldRetry } from "../src/continuation-actions";
import type { showAppDialog as confirmDialog } from "./app-dialog";
import type { DelegationSessionLike } from "./delegation-sessions";

type Request = (path: string, options: RequestInit | undefined, machine: string, interactive?: boolean) => Promise<unknown>;
function template(id: string): DocumentFragment {
  return document.querySelector<HTMLTemplateElement>("#plan-" + id)!.content;
}
function clone<T extends HTMLElement>(id: string): T {
  return template(id).firstElementChild!.cloneNode(true) as T;
}

/** Fixed wording lives in index.html's #plan-notes, including every action and reason label. */
function planNote(id: string): string {
  return template("notes").getElementById(id)?.textContent ?? "";
}
/** An unlabeled action is treated as destructive, never as an ordinary choice. */
const isDestructive = (action: string): boolean => template("notes").getElementById("do-" + action)?.className !== "";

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
function recordSection(record: Continuation, open: Decision[], cards: HTMLElement[], multiple: boolean, target: string): HTMLElement {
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

// Normal record IDs need no quoting. Never interpolate shell syntax from a peer into a copied command.
function cliArgument(id: string): string {
  return /^[a-z0-9-]+$/.test(id) ? id : "'" + id.replaceAll("'", "'\\''") + "'";
}

type BeginStatus = () => (message: string) => void;
function cliAction(command: string, label: string, primary: boolean, beginStatus: BeginStatus): HTMLElement {
  const block = clone("cli");
  const copy = block.querySelector("button")!;
  if (primary) copy.classList.add("continuation-primary");
  copy.setAttribute("aria-label", `Copy ${label.toLowerCase()} command`);
  copy.onclick = async () => {
    const publish = beginStatus();
    let message = planNote("copied");
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      message = planNote("copy_failed");
    }
    publish(message);
  };
  block.querySelector("strong")!.prepend(label);
  block.querySelector("code")!.textContent = command;
  return block;
}

// References can contain credentials or local paths. Report their presence, not their contents.
function reportLabel(outcome: Outcome | NonNullable<ContinuationStep["outcome"]>): string {
  const attachment = "digest" in outcome && outcome.digest ? " · digest recorded"
    : "ref" in outcome && outcome.ref ? " · reference only" : "";
  return `${outcome.status} · reported by ${outcome.by}${attachment}`;
}

type ReportRead = ((query: URLSearchParams) => Promise<Response>) | undefined;

function evidence(record: Continuation, decision: Decision, read: ReportRead, step?: ContinuationStep): HTMLElement {
  function offer(parent: HTMLElement, itemId: string, outcome: Outcome, index?: number): void {
    const { digest, status } = outcome;
    if (!read || !digest || !outcome.resultRef) return;
    const details = clone<HTMLDetailsElement>("report");
    const pre = details.querySelector("pre")!, note = details.querySelector("span")!;
    let generation = 0;
    details.ontoggle = async () => {
      const token = ++generation;
      pre.textContent = "";
      if (!details.open) return;
      note.textContent = planNote("reading");
      const query = new URLSearchParams({ id: record.id, revision: String(record.revision), owner: record.owner.sessionId,
        itemId, status, digest });
      if (index !== undefined) {
        query.set("decisionId", decision.id);
        query.set("reportIndex", String(index));
      }
      const current = () => token === generation && details.open && details.isConnected;
      try {
        const response = await read(query);
        if (!response.ok || !response.headers.get("Content-Type")?.startsWith("text/plain")) throw new Error();
        const bytes = await response.arrayBuffer();
        if (!current()) return;
        pre.textContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        note.textContent = planNote("matched");
      } catch {
        if (current()) note.textContent = planNote("unavailable");
      }
    };
    parent.append(details);
  }
  const block = element("div", "continuation-evidence");
  const label = element("strong", "", planNote("unverified"));
  block.append(label);
  if (decision.reports?.length) {
    // Numbered from 0 to match the CLI's --report-index.
    const reports = clone("reports");
    decision.reports.forEach((report, index) => {
      const row = element("li", "", reportLabel(report));
      if (decision.scope.kind === "item" && decision.scope.id) offer(row, decision.scope.id, report, index);
      reports.append(row);
    });
    block.append(reports);
  } else {
    // A plan's other successes are not evidence for an unrelated step.
    for (const node of [...record.steps, ...(record.items ?? [])]) {
      const relevant = decision.scope.kind === "gate" ? node.gateId === decision.scope.id && !("title" in node)
        : decision.scope.kind === "record" || decision.scope.id === node.id || step?.after?.includes(node.id) || step?.background === node.id;
      if (!node.outcome || !relevant) continue;
      block.append(element("p", "", `${"title" in node ? node.title : node.id}: ${reportLabel(node.outcome)}`));
      if (!("title" in node)) offer(block, node.id, node.outcome);
    }
    if (!label.nextSibling) label.textContent = planNote("no-reports");
  }
  return block;
}

type Decide = (action: string, label: string, context: string, control: HTMLButtonElement, choiceId?: string) => Promise<void>;
function decisionCard(record: Continuation, decision: Decision, read: ReportRead, decide: Decide, beginStatus: BeginStatus, multiple: boolean, lead: boolean, plan: string): HTMLElement {
  const card = clone("card");
  if (multiple) card.firstElementChild!.replaceWith(element("h4"));
  const [heading, asks, about, hint, brief, actions, ids] = card.children;
  const reminder = reminderKind(record, decision);
  const title = planNote("why-" + (reminder === "blocked" ? reminder : decision.reason)) || planNote("why");
  const gate = decision.scope.kind === "gate" ? record.autonomy?.gates.find(g => g.id === decision.scope.id) : undefined;
  const step = decision.scope.kind === "gate" ? undefined : record.steps.find(s => s.id === decision.scope.id);
  const scope = decision.scope.kind + (decision.scope.id ? `: ${decision.scope.id}` : "");
  const subject = decision.scope.kind === "step" && step ? step.title : decision.scope.kind === "item" ? `Item: ${decision.scope.id}` : record.goal || "This plan";
  const wholeRecord = decision.scope.kind === "record";
  // Most prominent: the agent's own question, else what is decided. The record heading already names a whole-record subject.
  const text = gate || (!decision.question && wholeRecord) ? "" : decision.question ?? subject;
  // The review heading already says Approval or Question, and shows the question or step itself.
  const lines = [lead && ["human_gate", "owner_request"].includes(decision.reason) ? "" : title,
    lead && (decision.question || step) ? "" : text,
    decision.question && !wholeRecord && (step ? `Step: ${subject}` : subject),
    reminder ? planNote(decision.acknowledgedAt ? "dismissed" : reminder) : decision.detail && planNote(decision.detail)];
  [heading, asks, about, hint].forEach((node, index) => {
    if (lines[index]) node!.textContent = lines[index]!;
    else node!.remove();
  });
  if (gate) heading!.after(gateProgress(gate));
  if (plan) card.prepend(element("p", "continuation-about", plan));
  const dependents = !gate && decision.scope.id ? continuationBranch(record.steps, decision.scope.id).filter(node => node.id !== decision.scope.id) : [];
  const titles = dependents.slice(0, 4).map(node => node.title);
  if (titles.length < dependents.length) titles.push(`${dependents.length - titles.length} more`);
  const downstream = titles.join(", ");
  const controls: HTMLElement[] = [];
  // Evidence first, then what each action would do.
  if (gate) brief!.append(element("p", "", planNote(gate.approaches.length ? "evidence" : "empty")));
  if (!gate || record.items?.some(item => item.gateId === gate.id && item.outcome)) brief!.append(evidence(record, decision, read, step));
  // Authority and order come from the shared matrix. The first eligible action is primary.
  const choices = [...decisionActions(decision)];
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
    const extra = planNote("cli-" + (approval?.kind ?? action));
    const effect = planNote(action);
    if (effect && approval?.kind !== "requires_step") brief!.append(element("p", "", effect));
    const label = planNote("do-" + (reminder && action === "abandon" ? "end" : action));
    const primary = controls.length === 0;
    if (extra) {
      const command = `${planNote("command")} ${cliArgument(record.id)} --decision ${cliArgument(decision.id)} --action ${action} ${extra}`;
      controls.push(cliAction(command, label, primary, beginStatus));
    } else {
      const tone = isDestructive(action) ? " continuation-destructive" : primary ? " continuation-primary" : "";
      const control = button(`organization-secondary${tone}`, label);
      if (action === "answer") {
        // Radio names are global to the page, and decision IDs repeat between Plans and surfaces.
        const list = clone("choices"), name = crypto.randomUUID();
        control.disabled = true;
        list.onchange = () => { control.disabled = false; };
        control.onclick = () => {
          const checked = list.querySelector<HTMLInputElement>("input:checked");
          if (checked) void decide(action, label, "", control, checked.value);
        };
        for (const choice of decision.choices!) {
          const option = clone("choice");
          const input = option.querySelector("input")!;
          input.name = name;
          input.value = choice.id;
          option.querySelector("span")!.prepend(choice.label);
          option.querySelector("small")!.textContent = choice.detail ?? "";
          list.append(option);
        }
        actions!.before(list);
      } else control.onclick = () => {
        let context = `${title}: ${subject} (${scope}).`;
        if (gate) context = `${gate.criterion} (${scope}). ${planNote("gate-" + action).replace("#", String(gate.limit))} ${planNote("gates")}`;
        if (action === "abandon") context += planNote("ends") + `${record.goal || record.id}.`;
        if (action === "approve" || action === "resume") context += ` ${effect}`;
        if (action === "acknowledge" || action === "dismiss") context += planNote("reminder");
        if ((action === "reject" || action === "skip") && step) {
          context += planNote("skips") + (downstream && planNote("skips-after") + `${downstream}.`);
        }
        return decide(action, label, context, control);
      };
      controls.push(control);
    }
  }
  // Sending an answer stands alone, away from ending the Plan.
  const direct = decision.choices ? 1 : 2;
  if (controls.length > direct * 2 - 1) {
    const more = clone("more");
    more.querySelector("div")!.append(...controls.splice(direct));
    controls.push(more);
  }
  actions!.append(...controls);
  ids!.querySelector("code")!.textContent = `record ${record.id} · decision ${decision.id} · ${scope} · ${decision.reason}`;
  if (downstream) brief!.append(element("p", "", `Downstream: ${downstream}`));
  return card;
}

export type PlanRefresh = (sessions: readonly (DelegationSessionLike & { machineUrl: string })[]) => void;

type PlanGroup = {
  machine: { name: string };
  sessions: readonly { name: string; identity?: { wolfpackSessionId?: string } }[];
};

type FetchApi = (path: string, options: RequestInit, machine: string, interactive: boolean) => Promise<Response>;
/** The exact machine, owner UUID and records that a surface was opened for. */
export interface PlanTarget { readonly machine?: string; readonly sessionId?: string; readonly continuationRecords?: string; readonly state?: string }
export interface PlanSurface {
  readonly root: HTMLElement;
  /** Holds focus while a card that had it is replaced. Never an action. */
  readonly home: HTMLElement;
  /** The decision that the heading above inline cards asks for, or null from an older server. The dialog has no such heading. */
  readonly asked?: string | null;
  isOpen(): boolean;
  title?(text: string): void;
  /** The viewer chose to continue in the owner's terminal. */
  leave?(): void;
  recorded?(message: string): void;
  /** What is shown is no longer current. Offer an explicit way to the latest. */
  outdated?(): void;
}

/** Read, show and decide. The dialog and the review pane share this path, its guards and its wording.
 * Opening a view reads the Plan and never writes. */
export function planView(surface: PlanSurface, target: PlanTarget, request: Request, showAppDialog: typeof confirmDialog, group?: PlanGroup, fetchApi?: FetchApi) {
  const { root, home, asked } = surface;
  const { machine = "", sessionId } = target;
  const inline = asked !== undefined;
  const machineName = group?.machine.name || (machine && machine !== "local" ? "remote machine" : "local machine");
  const ids = (target.continuationRecords ?? "").split(",").filter(Boolean);
  const multiple = ids.length > 1;
  const status = root.querySelector("p")!, records = root.querySelector("fieldset")!;
  // Status ownership is per operation, not per string: consecutive requests can return identical errors.
  let statusGeneration = 0;
  const beginStatus: BeginStatus = () => {
    const token = ++statusGeneration;
    return message => { if (token === statusGeneration) status.textContent = message; };
  };
  const setStatus = (message: string) => beginStatus()(message);
  let actionPending = false, expired = false;
  let generation = 0;
  const shown = new Map<string, number>();
  const reportError = (error: unknown) => { setStatus(errorMessage(error)); surface.outdated?.(); };
  /** Nothing here may be used again. Keep it in place, so no other control moves under the pointer. */
  const expire = (message: string) => {
    generation++;
    // An empty inline status is hidden and cannot take focus.
    reportError(message);
    if (records.contains(document.activeElement)) home.focus();
    expired = records.disabled = records.inert = true;
    // Closing a report also drops its late response.
    for (const details of records.querySelectorAll("details")) details.open = false;
  };
  const read = async (id: string, interactive = !inline) =>
    (await request(`/continuations/v1/get?id=${encodeURIComponent(id)}`, undefined, machine, interactive) as { record: Continuation }).record;
  const load = async () => {
    const current = ++generation;
    const isCurrent = () => surface.isOpen() && current === generation;
    try {
      setStatus(planNote("loading"));
      if (records.contains(document.activeElement)) home.focus();
      records.replaceChildren();
      const groups: HTMLElement[][] = [[], [], []];
      let count = 0;
      for (const id of ids) {
        const record = await read(id);
        if (!isCurrent()) return;
        const owner = record.owner?.sessionId;
        if (owner && owner !== sessionId) throw new Error(planNote("owner_changed"));
        shown.set(id, record.revision);
        const name = owner && group?.sessions.find(s => s.identity?.wolfpackSessionId === owner)?.name;
        const plan = inline && multiple ? `Plan ${ids.indexOf(id) + 1} of ${ids.length}: ${record.goal}` : "";
        const place = `${plan && plan + ". "}Machine: ${machineName} · Owner: ${name || owner || sessionId || "unknown"} · Revision ${record.revision ?? "unknown"}`;
        // True decisions (-1) come before blocked and stalled reminders.
        const rank = (d: Decision) => ["blocked", "stalled"].indexOf(reminderKind(record, d)!);
        const open = record.decisions.filter(d => !d.resolution && !(inline && rank(d) >= 0)).sort((a, b) => rank(a) - rank(b));
        // The heading asks for the first decision of the first Plan. Never put another one under it.
        const first = asked && id === ids[0];
        if (first && open[0]?.id !== asked) throw new Error(planNote("changed"));
        const decisions = open.filter(d => rank(d) < 0).length;
        count += decisions;
        const report: ReportRead = fetchApi && owner && record.id === id
          ? query => fetchApi("/continuations/v1/artifact?" + query, { cache: "no-store" }, machine, false) : undefined;
        const cards = open.map(decision => decisionCard(record, decision, report, async (action, label, context, control, choiceId) => {
          // Native close releases modal input before showAppDialog's close event settles.
          if (actionPending || !isCurrent()) return;
          actionPending = true;
          try {
            let leave = action === "acknowledge";
            const acknowledged = leave && decision.acknowledgedAt;
            let additional: number | undefined, ref: string | undefined;
            // Choosing an option and sending it are already two deliberate steps.
            if (!acknowledged && !choiceId) {
              const fields = (action === "extend" ? ["additional", "ref"] : decision.reason === "gate_reassessment" ? ["ref"] : [])
                .map(name => ({ name, label: planNote(name) }));
              const confirmed = await showAppDialog({ fields, title: `${label}${rank(decision) < 0 ? " decision" : ""}?`, message: `${place}. ${context}`, confirmLabel: label, destructive: isDestructive(action), focusCancel: action === "approve" || isDestructive(action) });
              if (!isCurrent()) {
                // The control that opened this confirmation can no longer take focus back.
                if (surface.isOpen()) home.focus();
                return;
              }
              if (!confirmed) {
                if (control.isConnected) control.focus();
                return;
              }
              ref = confirmed.ref;
              additional = action === "extend" ? Number(confirmed.additional) : undefined;
              if (additional !== undefined && (!/^[1-9]\d*$/.test(confirmed.additional) || !Number.isSafeInteger(additional))) {
                setStatus(planNote("positive"));
                control.focus();
                return;
              }
            }
            setStatus(planNote("saving"));
            home.focus();
            records.disabled = true;
            // Without a write there is no revision guard, so check that the owner on screen still holds the plan.
            if (acknowledged) leave = (await read(id)).owner?.sessionId === owner;
            else {
              await request("/continuations/v1/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: record.id, decisionId: decision.id, action: action === "dismiss" ? "acknowledge" : action, additional, ref, choiceId, opId: crypto.randomUUID(), expectRevision: record.revision }) }, machine);
            }
            if (inline) {
              const message = planNote(choiceId ? "answered" : "recorded");
              expire(message);
              surface.recorded?.(message);
            } else if (!isCurrent()) return;
            else if (leave) surface.leave?.();
            else await load();
          } catch (error) { reportError(error); }
          finally { records.disabled = expired; actionPending = false; }
        }, beginStatus, multiple, !!first && decision === open[0], plan));
        groups[decisions ? 0 : open.length ? 1 : 2]!.push(...inline ? cards : [recordSection(record, open, cards, multiple, place)]);
        if (!multiple) surface.title?.(record.goal?.trim() || "Plan details");
      }
      // Records with an open decision first, then reminders, each group in badge order.
      records.replaceChildren(...groups.flat());
      setStatus(inline && count ? "" : (count ? `${count} open decision${count === 1 ? "" : "s"}` :
        !ids.length && target.state === "unavailable" ? planNote("none-unavailable") : planNote("none")));
    } catch (error) { if (isCurrent()) reportError(error); }
  };
  void load();
  return {
    load, records,
    /** The session now asks something else. False when nothing is on screen yet, so the caller can start again. */
    changed(): boolean {
      if (!expired && records.firstChild) expire(planNote("changed"));
      return expired;
    },
  };
}

export type PlanView = ReturnType<typeof planView>;

/** The group supplies display names only. Route and owner stay pinned to the invoker.
 * Resolves true only when the viewer chose to continue in the owner's terminal. */
export function showPlan(
  invoker: HTMLButtonElement, request: Request, showAppDialog: typeof confirmDialog,
  group?: PlanGroup, registerRefresh?: (refresh: PlanRefresh | undefined) => void, fetchApi?: FetchApi,
): Promise<boolean> {
  return new Promise(resolve => {
    let proceed = false;
    // Repaints can update the badge in place, so keep the state it was opened from.
    const target: PlanTarget = { ...invoker.dataset };
    const { machine = "", sessionId, state: initial } = target;
    // The static shell lives in index.html.
    const dialog = clone<HTMLDialogElement>("template");
    const heading = dialog.querySelector("h2")!, close = dialog.querySelector("button")!;
    const plans = (target.continuationRecords ?? "").split(",").length;
    heading.textContent = plans > 1 ? `${plans} plans` : "Plan details";
    close.onclick = () => dialog.close();
    document.body.append(dialog);
    const progressSize = new ResizeObserver(() => {
      for (const list of dialog.querySelectorAll("ol")) list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1;
    });
    dialog.addEventListener("close", () => { progressSize.disconnect(); dialog.remove(); resolve(proceed); }, { once: true });
    dialog.showModal();
    const view = planView({ root: dialog, home: close, isOpen: () => dialog.open, title: text => { heading.textContent = text; },
      // Called only while current: a queued native close must still resolve false.
      leave: () => { proceed = true; dialog.close(); } }, target, request, showAppDialog, group, fetchApi);
    progressSize.observe(view.records);
    // Another viewer can resume the owner while the Plan dialog is open.
    registerRefresh?.(sessions => {
      const owner = sessions.find(s => s.machineUrl === machine && (s.identity?.wolfpackSessionId || s.name) === sessionId);
      if (owner?.continuation?.openDecisions !== 0 || owner.continuation.unavailable || owner.continuation.state === initial) return;
      registerRefresh(undefined);
      // A save owns its own reload. Invalidate an outstanding confirmation
      // before it can submit a decision against a superseded snapshot.
      if (dialog.open && !view.records.disabled) void view.load();
    });
  });
}
