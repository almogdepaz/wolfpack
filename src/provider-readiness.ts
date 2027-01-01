import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { AGENT_KIND } from "./agent-kind.js";
import type { OpenableHarness } from "./agent-kind.js";

export interface ProviderDefinition {
  readonly id: OpenableHarness;
  readonly displayName: string;
  readonly command: string;
  readonly installGuidance: string;
  readonly loginCommand: string;
}

export const PROVIDER_DEFINITIONS: readonly ProviderDefinition[] = [
  {
    id: AGENT_KIND.CLAUDE.id,
    displayName: "Claude Code",
    command: AGENT_KIND.CLAUDE.cmd,
    installGuidance: "npm install -g @anthropic-ai/claude-code",
    loginCommand: AGENT_KIND.CLAUDE.cmd,
  },
  {
    id: AGENT_KIND.CODEX.id,
    displayName: "Codex",
    command: AGENT_KIND.CODEX.cmd,
    installGuidance: "npm install -g @openai/codex",
    loginCommand: `${AGENT_KIND.CODEX.cmd} login`,
  },
  {
    id: AGENT_KIND.GEMINI.id,
    displayName: "Gemini CLI",
    command: AGENT_KIND.GEMINI.cmd,
    installGuidance: "npm install -g @google/gemini-cli",
    loginCommand: AGENT_KIND.GEMINI.cmd,
  },
  {
    id: AGENT_KIND.CURSOR.id,
    displayName: "Cursor",
    command: AGENT_KIND.CURSOR.cmd,
    installGuidance: "curl https://cursor.com/install -fsS | bash",
    loginCommand: AGENT_KIND.CURSOR.cmd,
  },
  {
    id: AGENT_KIND.PI.id,
    displayName: "Pi",
    command: AGENT_KIND.PI.cmd,
    installGuidance: "npm install -g @mariozechner/pi-coding-agent",
    loginCommand: AGENT_KIND.PI.cmd,
  },
] as const;

export function getProviderDisplayName(providerId: OpenableHarness): string {
  const provider = PROVIDER_DEFINITIONS.find(({ id }) => id === providerId);
  if (!provider) throw new Error(`Missing provider definition for ${providerId}`);
  return provider.displayName;
}

export interface InstalledProviderReadiness {
  readonly id: OpenableHarness;
  readonly displayName: string;
  readonly command: string;
  readonly status: "installed";
  readonly executablePath: string;
  /** Part of the published API. Never read: only the program itself could tell, by running. */
  readonly version: null;
  readonly authStatus: "unknown";
  readonly loginCommand: string;
}

export interface MissingProviderReadiness {
  readonly id: OpenableHarness;
  readonly displayName: string;
  readonly command: string;
  readonly status: "missing";
  readonly installGuidance: string;
}

export type ProviderReadiness = InstalledProviderReadiness | MissingProviderReadiness;

export interface ProviderDetectionOptions {
  readonly path: string | undefined;
}

function findExecutable(command: string, pathValue: string | undefined): string | null {
  if (!pathValue) return null;
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing and non-executable PATH entries are ordinary probe results.
    }
  }
  return null;
}

export function detectInstalledProviderCommands(pathValue: string | undefined): OpenableHarness[] {
  return PROVIDER_DEFINITIONS
    .filter((provider) => findExecutable(provider.command, pathValue) !== null)
    .map((provider) => provider.id);
}

/** What is installed, by looking only: these programs act with the owner's access, so they run when the owner starts them. */
export function detectProviderReadiness({ path }: ProviderDetectionOptions): ProviderReadiness[] {
  return PROVIDER_DEFINITIONS.map(({ id, displayName, command, installGuidance, loginCommand }): ProviderReadiness => {
    const executablePath = findExecutable(command, path);
    return executablePath
      ? { id, displayName, command, status: "installed", executablePath, version: null, authStatus: "unknown", loginCommand }
      : { id, displayName, command, status: "missing", installGuidance };
  });
}
