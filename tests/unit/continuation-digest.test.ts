import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digestContinuationArtifact, readContinuationReport } from "../../src/continuation/digest.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "continuation-digest-"));
  roots.push(root);
  const project = join(root, "project");
  mkdirSync(project);
  return { root, project };
}

test("digest hashes actual bytes in either authorized project", () => {
  const { root, project } = fixture();
  const child = join(root, "child");
  mkdirSync(child);
  const path = join(child, "result.json");
  const bytes = Buffer.from([0, 255, 1, 10]);
  writeFileSync(path, bytes);
  expect(digestContinuationArtifact(path, [project, child])).toBe(createHash("sha256").update(bytes).digest("hex"));
});

test("digest rejects relative, outside, directory, final symlink and ancestor escape paths", () => {
  const { root, project } = fixture();
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "result"), "outside");
  symlinkSync(join(outside, "result"), join(project, "link"));
  symlinkSync(outside, join(project, "escape"));
  for (const path of ["result", join(outside, "result"), project, join(project, "link"), join(project, "escape/result")]) {
    expect(() => digestContinuationArtifact(path, [project])).toThrow();
  }
});

test("View report rejects binary and oversized bytes even when their digest matches", () => {
  const { project } = fixture();
  const path = join(project, "report");
  const limit = 256 * 1024;
  for (const bytes of [Buffer.from([0xff]), Buffer.from("hello\0"), Buffer.from("escape\x1b"), Buffer.alloc(limit + 1, 65)]) {
    writeFileSync(path, bytes);
    const digest = digestContinuationArtifact(path, [project]);
    expect(() => readContinuationReport(path, [project], digest)).toThrow();
  }
  const bytes = Buffer.alloc(limit, 65);
  writeFileSync(path, bytes);
  const digest = digestContinuationArtifact(path, [project]);
  expect(readContinuationReport(path, [project], digest)).toEqual(bytes);
  expect(() => readContinuationReport(path, [], digest)).toThrow();
  expect(() => readContinuationReport(path, [project], "0".repeat(64))).toThrow();
});

test("digest rejects an artifact over 16 MiB", () => {
  const { project } = fixture();
  const path = join(project, "large");
  writeFileSync(path, Buffer.alloc(16 * 1024 * 1024 + 1));
  expect(() => digestContinuationArtifact(path, [project])).toThrow();
});
