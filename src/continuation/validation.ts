export class ContinuationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export function invalid(message: string): never { throw new ContinuationError(400, "CONTINUATION_INVALID", message); }
export function conflict(message: string): never { throw new ContinuationError(409, "CONTINUATION_CONFLICT", message); }
export function text(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.length || value.length > limit) invalid("invalid text field");
  return value;
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("expected object");
  return value as Record<string, unknown>;
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) invalid("expected array");
  return value;
}
export function id(value: unknown): string {
  const result = text(value, 36);
  if (!/^(?:[a-z0-9-]{1,32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(result)) invalid("invalid identifier");
  return result;
}
