import { describe, expect, test } from "bun:test";
import { ParentInbox } from "../../src/server/parent-inbox.ts";

const inbox = new ParentInbox();

describe("parent inbox", () => {
  test("sequences are per parent and timestamps and sender survive listing", () => {
    inbox.clear("one"); inbox.clear("two");
    const first = inbox.append("one", { message: "ready", from: "child" });
    expect(first.seq).toBe(1);
    expect(Number.isNaN(Date.parse(first.at))).toBe(false);
    expect(inbox.append("one", { message: "blocked" }).seq).toBe(2);
    expect(inbox.append("two", { message: "other" }).seq).toBe(1);
    expect(inbox.list("one", 1)).toEqual([{ seq: 2, at: expect.any(String), message: "blocked" }]);
    expect(inbox.list("one")[0]).toEqual({ ...first, message: "ready", from: "child" });
    expect(inbox.list("missing")).toEqual([]);
  });

  test("keeps the newest 100 without resetting sequence, and clear drops the inbox", () => {
    inbox.clear("bounded");
    for (let i = 1; i <= 105; i++) inbox.append("bounded", { message: String(i) });
    const entries = inbox.list("bounded");
    expect(entries).toHaveLength(100);
    expect(entries[0]?.seq).toBe(6);
    expect(entries[99]?.seq).toBe(105);
    expect(inbox.list("bounded", 104)).toEqual([entries[99]!]);
    inbox.clear("bounded");
    expect(inbox.list("bounded")).toEqual([]);
    expect(inbox.append("bounded", { message: "new" }).seq).toBe(1);
  });

  test("listing cannot mutate stored entries", () => {
    inbox.clear("copies");
    inbox.append("copies", { message: "original" });
    const entries = inbox.list("copies");
    Object.assign(entries[0]!, { message: "changed" });
    entries.pop();
    expect(inbox.list("copies")[0]?.message).toBe("original");
  });
});
