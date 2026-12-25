// Deliberate violations and near misses, checked by taxonomy-ownership.test.ts.
import { AGENT_KIND, type AgentKind as Tool } from "../../src/agent-kind";
import type { AgentStatusAuthority, AgentStatusFreshness, AgentStatusSourceKind } from "../../src/agent-status-contract";
import type { TerminalPrefillMode } from "../../src/terminal-prefill";

export function unrelated(agentDirectory: string, state: "custom" | "current", prefill: boolean) {
  const next = agentDirectory ? "custom" : "current";
  return { manual: state === "custom", next, display: prefill ? "block" : "none" };
}

export function comparisons(value: Tool, choice: TerminalPrefillMode, harness: string) {
  const label = harness + "shell"; // formatting is not a harness check
  if (value === AGENT_KIND.PI.id || value === "claude") return label;
  if ("custom" === value || harness === "codex") return false;
  switch (choice) {
    case "viewport": return true;
    default: return false;
  }
}

export const choices: Tool[] = ["pi", AGENT_KIND.CURSOR.id];
export const VALID_PREFILL_MODES = ["full", "viewport", "none"] as const;
export function choose(flag: boolean) {
  const harness = flag ? "pi" : AGENT_KIND.CLAUDE.id;
  return harness;
}
export const observation: { a: AgentStatusAuthority; b: AgentStatusFreshness; c: AgentStatusSourceKind } = {
  a: "program", b: "fresh", c: "program-status",
};
