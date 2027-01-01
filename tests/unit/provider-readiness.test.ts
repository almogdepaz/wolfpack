import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  detectInstalledProviderCommands,
  detectProviderReadiness,
  PROVIDER_DEFINITIONS,
} from "../../src/provider-readiness.ts";

const tempDirs: string[] = [];

function fakeExecutable(name: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "wolfpack-provider-"));
  tempDirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("provider readiness", () => {
  test("covers every supported coding-agent provider with setup guidance", () => {
    expect(PROVIDER_DEFINITIONS.map((provider) => provider.id)).toEqual([
      "claude",
      "codex",
      "gemini",
      "cursor",
      "pi",
    ]);

    for (const provider of PROVIDER_DEFINITIONS) {
      expect(provider.command.length).toBeGreaterThan(0);
      expect(provider.installGuidance.length).toBeGreaterThan(0);
      expect(provider.loginCommand.length).toBeGreaterThan(0);
    }
  });

  test("detects Cursor Agent CLI as the cursor harness without probing versions", () => {
    const path = fakeExecutable("agent", "exit 99");

    expect(detectInstalledProviderCommands(path)).toEqual(["cursor"]);
  });

  test("lists installed providers without running any of them", () => {
    const marker = join(mkdtempSync(join(tmpdir(), "wolfpack-provider-ran-")), "ran");
    tempDirs.push(dirname(marker));
    const paths = PROVIDER_DEFINITIONS.map(({ command }) => fakeExecutable(command, `echo ran >> '${marker}'`));

    const providers = detectProviderReadiness({ path: paths.join(delimiter) });

    expect(providers).toEqual(PROVIDER_DEFINITIONS.map(({ id, displayName, command, loginCommand }, index) => ({
      id, displayName, command, status: "installed", executablePath: join(paths[index]!, command), version: null, authStatus: "unknown", loginCommand,
    })));
    expect(existsSync(marker)).toBe(false);
  });

  test("offers Cursor's documented Agent CLI install command when missing", () => {
    const cursor = detectProviderReadiness({ path: undefined }).find((provider) => provider.id === "cursor");

    expect(cursor).toEqual({
      id: "cursor",
      displayName: "Cursor",
      command: "agent",
      status: "missing",
      installGuidance: "curl https://cursor.com/install -fsS | bash",
    });
  });
});
