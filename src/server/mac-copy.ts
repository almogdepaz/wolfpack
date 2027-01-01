/** Sessions in an isolated copy on macOS. See mac-sandbox.ts for the limits they run in. */
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isCopyWork } from "./copy-location.js";
import { IsolatedCopyError } from "./copy-package.js";
import { macDeveloperBin, macNode, macPath, macSession } from "./mac-sandbox.js";
import type { RestrictedPlanBinding } from "./restricted-pi.js";
import runtime from "./restricted-pi-runtime.py.txt" with { type: "text" };

/** Name and private copy of a tool that lives in the owner's home, which the sandbox cannot read. */
export type ToolCopy = readonly [name: string, path: string];

const SHELL_RC = `PROMPT='%F{green}isolated copy%f %1~ %# '
unset HISTFILE
echo 'A private copy of the project, without network or your home folder.'
echo 'Your project changes only when you apply the result.'
`;

const environment = (bin: string) => ({ PATH: macPath([bin]), TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8", GIT_CONFIG_NOSYSTEM: "1", SHELL: "/bin/zsh" });

/** A new home for one session, beside the copy's work folder. */
function sessionHome(projectDir: string, tools: readonly ToolCopy[]): { home: string; bin: string } {
  const copy = dirname(projectDir);
  if (!isCopyWork(projectDir) || realpathSync(projectDir) !== projectDir || !lstatSync(join(projectDir, ".git")).isDirectory() || lstatSync(copy).uid !== process.geteuid!()) {
    throw new IsolatedCopyError("This is not an isolated copy.");
  }
  const home = mkdtempSync(join(copy, ".home-"));
  const bin = join(home, "bin");
  for (const folder of [bin, join(home, "tmp")]) mkdirSync(folder, { mode: 0o700 });
  for (const [name, path] of tools) for (const alias of name === "bun" ? ["bun", "bunx"] : [name]) symlinkSync(path, join(bin, alias));
  return { home, bin };
}

export function macShell(projectDir: string, tools: readonly ToolCopy[]): string[] {
  const { home, bin } = sessionHome(projectDir, tools);
  writeFileSync(join(home, ".zshrc"), SHELL_RC, { flag: "wx", mode: 0o600 });
  return macSession({ read: tools.map(([, path]) => path), write: [projectDir] }, home, environment(bin), ["/bin/zsh", "-i"]);
}

export function macPi(projectDir: string, binding: RestrictedPlanBinding & { readonly piPackageDir: string }, tools: readonly ToolCopy[], skills: readonly string[]): string[] {
  const node = macNode();
  const [major = 0, minor = 0] = Bun.spawnSync([node, "--version"], { env: {} }).stdout.toString().replace(/^v/, "").split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new IsolatedCopyError("Pi needs Node 22.19 or newer. Update Node, then try again.");
  const { home, bin } = sessionHome(projectDir, [...tools, ["node", node]]);
  // What the owner allows while Pi runs arrives here; the host never writes to the project folder.
  const incoming = join(dirname(projectDir), "incoming");
  rmSync(incoming, { recursive: true, force: true });
  mkdirSync(incoming, { mode: 0o700 });
  const piPackage = realpathSync(binding.piPackageDir);
  // macOS cannot resolve a socket itself, only its folder.
  const socket = join(realpathSync(dirname(binding.modelSocket)), basename(binding.modelSocket));
  const spec = { package: piPackage, node, socket, incoming, skills, model: binding.model, api: binding.api ?? "openai-responses", limits: binding.limits ?? {} };
  return macSession({ read: [node, piPackage, incoming, ...skills, ...tools.map(([, path]) => path)], write: [projectDir], socket }, home, environment(bin),
    [`${macDeveloperBin()}/python3`, "-I", "-S", "-B", "-c", runtime, "mac-pi", JSON.stringify(spec)]);
}
