import { expect, test } from "bun:test";
import { projectDelegationSessions, type DelegationSessionLike } from "../../public/delegation-sessions";
import { attentionFamilyRoots } from "../../public/session-triage";

function session(name: string, parent?: string, id: string | null = name): DelegationSessionLike {
  return {
    name,
    identity: {
      ...(id ? { wolfpackSessionId: id } : {}),
      ...(parent ? { parentSession: { wolfpackSessionId: parent, wolfpackSessionName: parent } } : {}),
    },
  };
}

/** Session name to the family root's name, for every claimed session. */
function families(sessions: DelegationSessionLike[], promoted: Record<string, "need" | "review">): Record<string, string> {
  const roots = attentionFamilyRoots(projectDelegationSessions(sessions), candidate => promoted[candidate.name] ?? null);
  return Object.fromEntries([...roots].map(([row, root]) => [row.session.name, root.session.name]));
}

test("a promoted parent claims its whole subtree", () => {
  const sessions = [session("parent"), session("child", "parent"), session("grandchild", "child"), session("other")];
  expect(families(sessions, { parent: "need" })).toEqual({ parent: "parent", child: "parent", grandchild: "parent" });
});

test("a promoted child under a contextual parent leads only its own subtree", () => {
  const sessions = [session("parent"), session("child", "parent"), session("grandchild", "child"), session("sibling", "parent")];
  expect(families(sessions, { child: "review" })).toEqual({ child: "child", grandchild: "child" });
});

test("the topmost promoted ancestor leads, whatever each member needs", () => {
  const sessions = [session("parent"), session("child", "parent"), session("grandchild", "child")];
  expect(families(sessions, { parent: "review", grandchild: "need" })).toEqual({ parent: "parent", child: "parent", grandchild: "parent" });
});

test("an orphan leads its own subtree, and a parent UUID from elsewhere claims nothing", () => {
  const sessions = [session("orphan", "elsewhere"), session("child", "orphan"), session("elsewhere-name", undefined, "other-id")];
  expect(families(sessions, { orphan: "need", "elsewhere-name": "need" })).toEqual({ orphan: "orphan", child: "orphan", "elsewhere-name": "elsewhere-name" });
});

test("sessions on or below a parent cycle claim nothing beyond themselves", () => {
  const sessions = [session("a", "b"), session("b", "a"), session("below", "a"), session("quiet", "b")];
  expect(families(sessions, { a: "need", b: "review", below: "need" })).toEqual({ a: "a", b: "b", below: "below" });
});

test("a session without a UUID can be promoted but cannot be a parent", () => {
  const sessions = [session("anonymous", undefined, null), session("child", "anonymous")];
  expect(families(sessions, { anonymous: "need" })).toEqual({ anonymous: "anonymous" });
});
