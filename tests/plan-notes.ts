import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Fixed Plan text by ID, read from the page template that the browser uses. */
export function planNotes(): Map<string, string> {
  const html = readFileSync(join(import.meta.dirname, "../public/index.html"), "utf8");
  const template = /<template id="plan-notes">([\s\S]*?)<\/template>/.exec(html);
  if (!template) throw new Error("missing #plan-notes");
  return new Map([...template[1]!.matchAll(/<p id="([^"]+)"[^>]*>([^<]*)<\/p>/g)].map(match => [match[1]!, match[2]!]));
}
