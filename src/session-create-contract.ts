import { PLAN_FILE_UNREADABLE } from "./session-plan-contract.js";

/** Rolling guard against runaway agent loops, not a spending cap; the ChatGPT plan's own limits still apply. */
export const PLAN_MAX_REQUESTS = 200;
export const PLAN_MINUTES = 15;

// A selector for a pending host approval, not a credential or a profile name.
export const CHATGPT_APPROVAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const SESSION_CREATE_ERROR = {
  INVALID_REQUEST: "INVALID_REQUEST",
  PROJECT_NOT_FOUND: "PROJECT_NOT_FOUND",
  UNSUPPORTED_HARNESS: "UNSUPPORTED_HARNESS",
  NAME_COLLISION: "NAME_COLLISION",
  BACKEND_UNAVAILABLE: "BACKEND_UNAVAILABLE",
  RESTRICTED_PI_UNAVAILABLE: "RESTRICTED_PI_UNAVAILABLE",
  TASK_WORKER_PREFLIGHT_FAILED: "TASK_WORKER_PREFLIGHT_FAILED",
  TASK_WORKER_NOT_READY: "TASK_WORKER_NOT_READY",
  PLAN_FILE_UNREADABLE,
} as const;

export type SessionCreateErrorCode = typeof SESSION_CREATE_ERROR[keyof typeof SESSION_CREATE_ERROR];

const SESSION_CREATE_ERROR_SET: ReadonlySet<string> = new Set(Object.values(SESSION_CREATE_ERROR));

export function isSessionCreateErrorCode(value: string): value is SessionCreateErrorCode {
  return SESSION_CREATE_ERROR_SET.has(value);
}
