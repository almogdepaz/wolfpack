import { expect, test } from "bun:test";
import { notifyProgramStatusChanged, onProgramStatusChanged, nextSessionFactMark, notifySessionTable, onSessionTable } from "../../src/server/program-status-signal.js";
test("status and successful table signals carry root records, source identity and ordering marks", () => {
  const source = {}, root = { id: "", state: "idle" as const, updatedAtMs: 7 };
  const readMark = nextSessionFactMark();
  let statusMark = 0, tableMark = 0;
  const stopStatus = onProgramStatusChanged((id, record, origin, mark) => { expect(id).toBe("owner"); expect(record).toEqual(root); expect(origin).toBe(source); statusMark = mark; });
  const stopTable = onSessionTable((facts, mark, origin) => { expect(facts).toEqual([]); expect(origin).toBe(source); tableMark = mark; });
  try { notifyProgramStatusChanged("owner", root, source); notifySessionTable([], readMark, source); }
  finally { stopStatus(); stopTable(); }
  expect(statusMark).toBeGreaterThan(readMark); expect(tableMark).toBe(readMark);
});
