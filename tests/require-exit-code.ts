/** A process killed by a signal must not satisfy a negative CLI test. */
export function requireExitCode(child: Pick<Bun.SyncSubprocess, "exitCode" | "signalCode">): number {
  if (child.exitCode === null) throw new Error(`subprocess terminated by signal ${child.signalCode ?? "unknown"}`);
  return child.exitCode;
}
