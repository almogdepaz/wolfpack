import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const app = readFileSync(join(import.meta.dir, "../../public/app.ts"), "utf8");
const html = readFileSync(join(import.meta.dir, "../../public/index.html"), "utf8");
const actionController = readFileSync(join(import.meta.dir, "../../public/app-action-controller.ts"), "utf8");

describe("dynamic DOM security", () => {
  test("does not construct executable inline handlers", () => {
    expect(`${app}
${actionController}`).not.toMatch(/on(?:click|change)=["\']/i);
    expect(actionController).toContain('target.closest<HTMLElement>("[data-action]")');
  });

  test("wires the extracted delegated action controller into production", () => {
    expect(app).toContain("bindDelegatedAppActions(document, {");
    expect(actionController).toContain('action === "create-agent-session"');
  });

  test("keeps untrusted values in data/text contexts rather than JavaScript strings", () => {
    expect(app).toContain('data-action="open-session" data-session="${escAttr(s.name)}"');
    expect(html).toContain('data-action="agent-remove" data-command="{command}"');
  });

  test("page templates escape every value, take no handler, and put only fixed choices outside quotes", () => {
    // One pass over the template, so text inside a value is never expanded again.
    expect(app).toContain('.innerHTML.replace(/\\{(\\w+)\\}/g, (_match, key: string) => escAttr(values[key]))');
    const filled = [...html.matchAll(/<template id="[^"]+">([\s\S]*?)<\/template>/g)].map(match => match[1]!).filter(body => /\{\w+\}/.test(body));
    expect(filled.length).toBeGreaterThan(0);
    for (const body of filled) {
      expect(body).not.toMatch(/\son\w+=/i);
      // Outside quotes, only fixed attribute choices are allowed, never session or command text.
      for (const [, tag] of body.replace(/"[^"]*"/g, '""').matchAll(/<([^>]*)>/g)) {
        for (const [, key] of tag!.matchAll(/\{(\w+)\}/g)) expect(["state", "first", "last", "key"]).toContain(key!);
      }
    }
    const pickers = [...app.matchAll(/fillTemplate\("picker-card", \{\s*action: "[\w-]+", key: "\w+",/g)];
    expect(pickers).toHaveLength(app.split('fillTemplate("picker-card"').length - 1);
    const choices = [...app.matchAll(/\b(?:state|first|last): \w[\w. <]*\? ("[^"]*" : "[^"]*")/g)].map(match => match[1]!);
    expect(choices.length).toBeGreaterThanOrEqual(5);
    for (const choice of choices) expect(choice).toMatch(/^"[\w-]*" : "[\w-]*"$/);
  });
});
