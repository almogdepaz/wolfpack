/** Git ends lines with a newline only. In a RegExp `^` also follows a carriage return and U+2028, which a file can contain. */
const split = (diff: string) => diff.split(/(?<=\n)(?=diff --git )/).filter(Boolean);

const SHORT: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r" };
/** A side's name as Git writes it: names with quotes or control characters go in quotes, other bytes as they are. */
const written = (name: string) => /["\\\x00-\x1f\x7f]/.test(name)
  ? `"${name.replace(/["\\\x00-\x1f\x7f]/g, character => SHORT[character] ?? `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`)}"` : name;

/**
 * One section per file, by path. Git names both sides after the one that exists: `a/x a/x` for a deleted
 * file and `b/x b/x` for an added one. The last section of a cut diff is itself cut, so it is left out.
 */
export function diffSections(diff: string, truncated: boolean): (path: string) => string | undefined {
  const parts = split(diff);
  const sections = new Map((truncated ? parts.slice(0, -1) : parts).map(section => [section.slice(0, section.indexOf("\n")), section]));
  return path => ["a b", "b b", "a a"].map(sides => {
    const [left, right] = sides.split(" ");
    return sections.get(`diff --git ${written(`${left}/${path}`)} ${written(`${right}/${path}`)}`);
  }).find(Boolean);
}

/** Whether a section has exactly the lines that its own `@@` headers announce; undefined without any. */
function hunksAddUp(section: string): boolean | undefined {
  const lines = section.split("\n");
  if (lines.pop() !== "") return false;
  let index = lines.findIndex(line => line.startsWith("@@"));
  if (index < 0) return undefined;
  while (index < lines.length) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[index++]!);
    if (!header) return false;
    let [old, now] = [Number(header[1] ?? 1), Number(header[2] ?? 1)];
    while (old > 0 || now > 0 || lines[index]?.startsWith("\\")) {
      const kind = lines[index++]?.[0];
      if (kind === " ") { old--; now--; } else if (kind === "-") old--; else if (kind === "+") now--; else if (kind !== "\\") return false;
      if (old < 0 || now < 0) return false;
    }
  }
  return true;
}

/**
 * The review is the safeguard, so nothing may be missing from it without a word: one section for every
 * changed file, none besides, and in each every line that Git counted. Otherwise Apply is not offered.
 */
export function wholeDiff(diff: string, changes: readonly { path: string; hidden?: boolean; sameContent?: boolean }[]): boolean {
  const section = diffSections(diff, false);
  return split(diff).length === changes.length && changes.every(({ path, hidden, sameContent }) => {
    const part = section(path);
    if (part === undefined) return false;
    // The page says so for content it cannot show.
    if (hidden) return true;
    return hunksAddUp(part) ?? sameContent === true;
  });
}
