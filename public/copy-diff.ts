/**
 * One section per file, by path. Git names both sides after the one that exists: `a/x a/x` for a deleted
 * file and `b/x b/x` for an added one. The last section of a cut diff is itself cut, so it is left out.
 */
export function diffSections(diff: string, truncated: boolean): (path: string) => string | undefined {
  const parts = diff.split(/^(?=diff --git )/m).filter(Boolean);
  const sections = new Map((truncated ? parts.slice(0, -1) : parts).map(section => [section.slice(0, section.indexOf("\n")), section]));
  return path => ["a b", "b b", "a a"].map(sides => {
    const [left, right] = sides.split(" ");
    return sections.get(`diff --git ${left}/${path} ${right}/${path}`);
  }).find(Boolean);
}
