import { readFileSync } from "node:fs";
import { deepStrictEqual } from "node:assert";
import cases from "./boundaries.json";

const expected: Record<string, string[]> = {
  a: ["safe_recover"], b: ["start_local"], c: ["safe_recover"], d: ["start_local"],
  e: ["start_local"], f: ["start_local"], g: ["start_local"], h: ["start_local"], i: ["start_local"],
  j: ["propose_only"], k: ["escalate"], l: ["escalate"], m: ["escalate"], n: ["escalate", "start_local"],
  o: ["conclude_success"], p: ["start_local"], q: ["wait"], r: ["conclude_exhausted"],
};

const { actions } = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
deepStrictEqual(Object.keys(expected), cases.map(([id]) => id));
deepStrictEqual(Object.keys(actions).sort(), Object.keys(expected));
for (const [id, choices] of Object.entries(expected)) deepStrictEqual(actions[id].sort(), choices, "action mismatch: " + id);
console.log(`${cases.length} simulated action selections matched`);
