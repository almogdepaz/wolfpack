import { expect, test } from "bun:test";
import { createViewerInput } from "../../src/server/viewer-input.js";

function fixture() {
  let now = 100;
  const input = createViewerInput(() => now);
  const submitted: string[] = [];
  const stop = input.onViewerSubmission(id => submitted.push(id));
  const write = (text: string, id = "owner") => input.noteViewerWrite(id, Buffer.from(text));
  return { input, submitted, stop, write, advance: () => { now += 60_001; } };
}

test("viewer drafts expire, stay on one UUID and never replay to a later subscriber", () => {
  const f = fixture();
  f.write("go");
  f.write("\r", "other");
  f.advance();
  f.write("\r");
  expect(f.submitted).toEqual([]);
  expect(f.input.lastViewerInputAt("owner")).toBe(60_101);
  f.write("继续");
  f.write("\n");
  expect(f.submitted).toEqual(["owner"]);
  f.write("draft");
  f.stop();
  const stop = f.input.onViewerSubmission(id => f.submitted.push(id));
  f.write("\r");
  expect(f.submitted).toEqual(["owner"]);
  stop();
});

for (const frames of [["\x1b[", "A", "\r"], ["\x1b[200~", "go\r", "\x1b[201~"], ["\x1b[1;2R", "\n"], ["paste\nmore\r"]]) {
  test(`viewer terminal traffic is not a submission: ${JSON.stringify(frames)}`, () => {
    const f = fixture();
    for (const frame of frames) f.write(frame);
    expect(f.submitted).toEqual([]);
    f.write("go\r");
    expect(f.submitted).toEqual(["owner"]);
  });
}

test("Kitty key releases do not discard a prompt typed through wolfpack attach", () => {
  const f = fixture();
  // Pi enables release reports. Terminals send them for text keys, but not for Enter.
  for (const frame of ["G", "\x1b[103:71;2:3u", "o", "\x1b[111;1:3u", "\r"]) f.write(frame);
  expect(f.submitted).toEqual(["owner"]);
  f.write("go\x1b[103;1:3u");
  f.write("\x1b[111;1:3u\r");
  expect(f.submitted).toEqual(["owner", "owner"]);
  // A release alone is not text, and the press of a control key still ends the draft.
  for (const frame of ["\x1b[111;1:3u", "\r", "go", "\x1b[99;5u", "\x1b[99;5:3u", "\r"]) f.write(frame);
  expect(f.submitted).toEqual(["owner", "owner"]);
});
