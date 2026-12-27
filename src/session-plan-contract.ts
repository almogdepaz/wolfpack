/**
 * `--plan` launch contract shared by the CLI and the server routes that run the
 * child. The server resolves `path` against the selected project directory, so
 * a relative plan means the same file the child reads.
 */
import { unicodeCodePointLength } from "./session-prompt-contract.js";

export interface SessionPlanRequest {
  readonly path: string;
  readonly notifyParent?: true;
}

export const SESSION_PLAN_MAX_PATH_LENGTH = 4096;
export const PLAN_FILE_UNREADABLE = "PLAN_FILE_UNREADABLE";
export const PLAN_FILE_UNREADABLE_MESSAGE = "plan file not readable";

export const NOTIFY_PARENT_PROMPT = "when done or blocked, run `wolfpack agent notify-parent` once, then summarize changes, verification, and concerns.";

export function isSessionPlanRequest(value: unknown, allowNotifyParent: boolean): value is SessionPlanRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const plan = value as Record<string, unknown>;
  return Object.keys(plan).every(key => key === "path" || (allowNotifyParent && key === "notifyParent"))
    && typeof plan.path === "string"
    && plan.path.length > 0
    && unicodeCodePointLength(plan.path) <= SESSION_PLAN_MAX_PATH_LENGTH
    && !plan.path.includes("\0")
    && (plan.notifyParent === undefined || plan.notifyParent === true);
}

/** Compact startup prompt: points the child at the plan without copying it. */
export function compactPlanPrompt(planPath: string, notifyParent?: true): string {
  const base = `implement ${planPath}. read repo instructions and the full plan first; update plan status as work progresses unless the plan restricts writes. preserve unrelated dirty work. follow the plan's commit/push boundary; if it states none, do not commit, push, merge, or deploy. for approved multi-step work, create a same-machine wolfpack continuation and record every remaining step unless the plan restricts writes. set deadlines on delegated items. children and background wrappers write artifacts, call wolfpack continuation report, then finish their tasks. before ending a turn, run wolfpack continuation show --owner --json and act only on approved runnable work; a continuation wake does not grant approval. when done or blocked, leave this session open and summarize changes, verification, and concerns.`;
  return notifyParent ? `${base} ${NOTIFY_PARENT_PROMPT}` : base;
}
