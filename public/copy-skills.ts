import { call, el, visible } from "./copies-shared";

export interface SkillChoice { name: string; description: string; usual: boolean }

let known: Promise<SkillChoice[]> | undefined;
/** The skills on this machine; asked once per page. */
export const listSkills = () => known ??= call<{ skills: SkillChoice[] }>("/copies/skills").then(reply => reply.skills);

/** A closed list with its count in the title: most of the time the usual choice is right. */
export function skillPicker(skills: readonly SkillChoice[], chosen: readonly string[] | undefined, changed: (names: string[]) => void): HTMLElement {
  const names = new Set(chosen ?? skills.filter(skill => skill.usual).map(skill => skill.name));
  const summary = el("summary");
  const title = () => { summary.textContent = `Skills for Pi: ${names.size ? [...names].slice(0, 3).join(", ") + (names.size > 3 ? ` and ${names.size - 3} more` : "") : "none"}`; };
  title();
  return el("details", { className: "skills" }, summary,
    el("p", { className: "soft", textContent: "Pi gets a read-only copy of each one you tick. A skill tells Pi how to work, so tick only skills you trust." }),
    ...skills.map(skill => {
      const box = el("input", { type: "checkbox", checked: names.has(skill.name) });
      box.addEventListener("change", () => {
        if (box.checked) names.add(skill.name); else names.delete(skill.name);
        title();
        changed([...names]);
      });
      return el("label", {}, box, el("span", {}, el("strong", { textContent: visible(skill.name) }), el("span", { className: "soft", textContent: ` ${visible(skill.description)}` })));
    }));
}
