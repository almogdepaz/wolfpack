import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256, type FileChange } from "../../src/server/copy-package";
import { folderIdentity, ProjectApply, type ApplySteps } from "../../src/server/project-apply";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const START: Record<string, string> = { "a.txt": "a old", "dir/b.txt": "b old", "gone/c.txt": "c old", "keep.txt": "keep" };
const RESULT: Record<string, string | undefined> = { "a.txt": "a new", "dir/b.txt": "b new", "gone/c.txt": undefined, "new/deep/d.txt": "d new" };
const CHANGES: FileChange[] = Object.entries(RESULT).map(([path, after]) => ({
  path, before: START[path] === undefined ? null : sha256(START[path]!), beforeMode: START[path] === undefined ? null : 0o644,
  ...(after !== undefined && { after: sha256(after), mode: 0o644, size: after.length }),
}));
const CONTENTS = Object.values(RESULT).map(after => after === undefined ? undefined : Buffer.from(after));
const DONE = Object.fromEntries(Object.entries({ ...START, ...RESULT }).filter((entry): entry is [string, string] => entry[1] !== undefined));

function fixture() {
  const root = mkdtempSync("/tmp/wp-apply-");
  roots.push(root);
  const project = join(root, "project");
  for (const [path, content] of Object.entries(START)) save(project, path, content);
  const directory = join(root, "applies/0001");
  mkdirSync(directory, { recursive: true });
  const identity = folderIdentity(project);
  const originals = () => tree(join(directory, "original"));
  return { root, project, directory, identity, originals, apply: (steps?: ApplySteps) => new ProjectApply(project, identity, directory, steps) };
}
function save(project: string, path: string, content: string) {
  mkdirSync(dirname(join(project, path)), { recursive: true });
  writeFileSync(join(project, path), content);
}
/** Every file, by path; Apply's own leftovers included. */
const tree = (project: string) => Object.fromEntries([...new Bun.Glob("**/*").scanSync({ cwd: project, dot: true })].sort().map(path => [path, readFileSync(join(project, path), "utf8")]));

/** Runs `event` just before file operation number `at`. `count` tells how many there were. */
function interrupted(at: number, event: () => void) {
  const state = { count: 0 };
  const wrap = <A extends unknown[]>(step: (...args: A) => void) => (...args: A) => { if (state.count++ === at) event(); step(...args); };
  return { state, steps: { rename: wrap(renameSync), link: wrap(linkSync), unlink: wrap(unlinkSync) } as ApplySteps };
}

test("applies changes, additions and deletions, keeps permissions and leaves nothing behind", () => {
  const f = fixture();
  chmodSync(join(f.project, "a.txt"), 0o664);
  f.apply().run("digest", CHANGES, CONTENTS);
  expect(tree(f.project)).toEqual(DONE);
  expect([statSync(join(f.project, "a.txt")).mode & 0o777, existsSync(join(f.project, "gone")), lstatSync(join(f.project, "a.txt")).nlink]).toEqual([0o664, false, 1]);
  expect([f.apply().record()?.state, f.apply().settle()]).toEqual(["applied", []]);
  expect(tree(f.project)).toEqual(DONE);
  // Every original is there to read, under its own name.
  expect(f.originals()).toEqual({ "a.txt": "a old", "dir/b.txt": "b old", "gone/c.txt": "c old" });
  // A folder the owner makes again later is theirs.
  mkdirSync(join(f.project, "gone"));
  f.apply().settle();
  expect(existsSync(join(f.project, "gone"))).toBe(true);
});

test("keeps the owner's exact permissions unless the executable flag itself changes", () => {
  for (const [start, mode, expected] of [[0o744, 0o755, 0o744], [0o654, 0o644, 0o654], [0o600, 0o644, 0o600], [0o600, 0o755, 0o700], [0o755, 0o644, 0o644]] as const) {
    const f = fixture();
    chmodSync(join(f.project, "a.txt"), start);
    const beforeMode = start & 0o100 ? 0o755 : 0o644;
    f.apply().run("digest", [{ path: "a.txt", before: sha256("a old"), beforeMode, after: sha256("new"), mode, size: 3 }], [Buffer.from("new")]);
    expect([start.toString(8), (statSync(join(f.project, "a.txt")).mode & 0o777).toString(8)]).toEqual([start.toString(8), expected.toString(8)]);
  }
});

// The owner may save any touched file at any moment. Whatever they saved last must be what is there afterwards.
const styles: Record<string, (full: string, content: string) => void> = {
  "in place": (full, content) => writeFileSync(full, content),
  "by rename": (full, content) => { writeFileSync(`${full}~`, content); renameSync(`${full}~`, full); },
};
for (const [style, write] of Object.entries(styles)) {
  test(`an owner's save ${style} survives at every step, and Apply is still all or nothing`, () => {
    let cases = 0, applied = 0, refused = 0;
    for (const { path } of CHANGES) {
      // Also exactly the proposed content: that it matches does not make it Apply's.
      for (const content of ["OWNER", RESULT[path] ?? "OWNER 2"]) {
        for (let at = 0; ; at++) {
          const f = fixture();
          const hook = interrupted(at, () => { mkdirSync(dirname(join(f.project, path)), { recursive: true }); write(join(f.project, path), content); });
          let error = "";
          try { f.apply(hook.steps).run("digest", CHANGES, CONTENTS); } catch (thrown) { error = (thrown as Error).message; }
          if (hook.state.count <= at) break;
          cases++;
          const where = `${path} ${content} at step ${at}: ${error || "applied"}`;
          const found = tree(f.project);
          expect([where, found[path]]).toEqual([where, content]);
          const leftovers = Object.keys(found).filter(name => name.includes(".wolfpack-"));
          const others = Object.fromEntries(Object.entries(found).filter(([name]) => name !== path && !leftovers.includes(name)));
          const { [path]: _, ...expected } = error ? START : DONE;
          expect([where, others]).toEqual([where, expected]);
          if (error) refused++; else applied++;
          expect([where, leftovers]).toEqual([where, []]);
          if (error && !error.startsWith("Nothing was applied")) expect(error).toContain(`Please check: ${path} (has your latest edit)`);
          expect([where, f.apply().settle(), tree(f.project)]).toEqual([where, [], found]);
        }
      }
    }
    expect(cases).toBeGreaterThan(60);
    expect(applied).toBeGreaterThan(5);
    expect(refused).toBeGreaterThan(5);
  });
}

// Deleting, moving and locking: other files are never affected, the message matches the disk, and every original is saved.
const actions: Record<string, { path: string; act: (project: string) => void; undo?: (project: string) => void }> = {
  "deletes a file": { path: "a.txt", act: project => rmSync(join(project, "a.txt"), { force: true }) },
  "moves a folder away": { path: "dir/b.txt", act: project => renameSync(join(project, "dir"), join(project, "moved")) },
  "replaces a folder by a new one": { path: "dir/b.txt", act: project => { renameSync(join(project, "dir"), join(project, "moved")); mkdirSync(join(project, "dir")); } },
  "locks a folder": { path: "dir/b.txt", act: project => chmodSync(join(project, "dir"), 0), undo: project => chmodSync(join(project, "dir"), 0o755) },
};
for (const [name, { path, act, undo }] of Object.entries(actions)) {
  test(`the owner ${name} at every step while Apply fails`, () => {
    let cases = 0;
    for (let at = 0; ; at++) {
      const f = fixture();
      // The added file exists at the end, so Apply always fails there and has to undo everything.
      const hook = interrupted(at, () => act(f.project));
      const link = ((from: string, to: string) => { if (to.endsWith("d.txt")) throw Error("full disk"); hook.steps.link(from, to); }) as typeof linkSync;
      let error = "";
      try { f.apply({ ...hook.steps, link }).run("digest", CHANGES, CONTENTS); } catch (thrown) { error = (thrown as Error).message; }
      if (hook.state.count <= at) break;
      cases++;
      const where = `step ${at}: ${error}`;
      undo?.(f.project);
      const found = tree(f.project);
      const { [path]: original, ...others } = START;
      for (const [other, content] of Object.entries(others)) expect([where, other, found[other]]).toEqual([where, other, content]);
      expect([where, f.originals()[path]]).toEqual([where, original]);
      const values = Object.entries(found).filter(([file]) => file !== path && !(file in others));
      if (error.startsWith("Nothing was applied")) {
        // Then nothing of the result may be anywhere, also not in a folder that moved.
        expect([where, values.filter(([, content]) => content.endsWith("new"))]).toEqual([where, []]);
      } else expect([where, error]).toEqual([where, expect.stringContaining(path)]);
      expect([where, Object.keys(found).filter(file => file.includes(".wolfpack-") && !file.startsWith("moved/") && !undo)]).toEqual([where, []]);
      if (undo) {
        f.apply().settle();
        expect([where, tree(f.project)]).toEqual([where, START]);
      }
    }
    expect(cases).toBeGreaterThan(8);
  });
}

test("a file added to a folder that is moved away meanwhile is reported, not called undone", () => {
  for (const again of [false, true]) {
    const f = fixture();
    const added: FileChange = { path: "dir/new.txt", before: null, beforeMode: null, after: sha256("n"), mode: 0o644, size: 1 };
    // Step 0 adds the file. Before step 1 the folder moves, and the next file changes.
    const hook = interrupted(1, () => { renameSync(join(f.project, "dir"), join(f.project, "moved")); if (again) mkdirSync(join(f.project, "dir")); save(f.project, "a.txt", "OWNER"); });
    expect(() => f.apply(hook.steps).run("digest", [added, CHANGES[0]!], [Buffer.from("n"), CONTENTS[0]])).toThrow("Apply stopped: a.txt changed just now. Everything else was put back. Please check: dir/new.txt (is not where it was)");
    expect(readFileSync(join(f.project, "a.txt"), "utf8")).toBe("OWNER");
  }
});

test("an edit made between a crash and the next start stays, and the owner is told", () => {
  const f = fixture();
  // Everything is in place, but the Apply is not final yet.
  const crash = new Error("crash");
  let links = 0;
  const steps = { rename: renameSync, unlink: () => { throw crash; }, link: (from: string, to: string) => { linkSync(from, to); if (++links === 3) throw crash; } } as ApplySteps;
  expect(() => f.apply(steps).run("digest", CHANGES, CONTENTS)).toThrow();
  const record = join(f.directory, "apply.json");
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), state: "applying", pending: CHANGES.map((_, index) => index) }));
  // Editors save by replacing the file.
  rmSync(join(f.project, "a.txt"), { force: true });
  save(f.project, "a.txt", "a new, edited");
  const checks = f.apply().settle();
  expect(checks).toContainEqual({ path: "a.txt", why: "yours" });
  expect(readFileSync(join(f.project, "a.txt"), "utf8")).toBe("a new, edited");
  expect(f.originals()["a.txt"]).toBe("a old");
  // Remembered, so the review page can still say it later.
  expect(f.apply().record()).toMatchObject({ state: "undone", checks: [{ path: "a.txt", why: "yours" }] });
  expect(f.apply().describe(checks)).toContain("a.txt (has your latest edit)");
});

test("a file that Apply added and the owner then saved is named, and the note keeps up over several recoveries", () => {
  const f = fixture();
  const record = join(f.directory, "apply.json");
  const crash = new Error("crash");
  let links = 0;
  const steps = { rename: renameSync, unlink: () => { throw crash; }, link: (from: string, to: string) => { linkSync(from, to); if (++links === 3) throw crash; } } as ApplySteps;
  expect(() => f.apply(steps).run("digest", CHANGES, CONTENTS)).toThrow();
  // The crash came after the last link, before anything was undone.
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), state: "applying", checks: undefined, pending: CHANGES.map((_, index) => index) }));
  const stage = f.project;
  mkdirSync(join(stage, "new/deep"), { recursive: true });
  rmSync(join(stage, "new/deep/d.txt"), { force: true });
  save(stage, "new/deep/d.txt", "d new, edited");
  chmodSync(join(stage, "dir"), 0o500);
  try {
    const first = f.apply().settle();
    expect(first).toContainEqual({ path: "new/deep/d.txt", why: "yours" });
    expect(first).toContainEqual({ path: "dir/b.txt", why: "unreachable" });
    // Not final yet, but already worth saying.
    expect(f.apply().record()).toMatchObject({ state: "applying" });
    expect(f.apply().record()!.checks).toHaveLength(2);
  } finally { chmodSync(join(stage, "dir"), 0o700); }
  expect(f.apply().settle()).toEqual([]);
  // What could be restored since is no longer listed; the rest is not forgotten.
  expect(f.apply().record()).toMatchObject({ state: "undone", checks: [{ path: "new/deep/d.txt", why: "yours" }] });
  expect(readFileSync(join(stage, "dir/b.txt"), "utf8")).toBe("b old");
  expect(readFileSync(join(stage, "new/deep/d.txt"), "utf8")).toBe("d new, edited");
});

test("killed at any step, the next start restores everything or finishes; killed again while undoing, too", () => {
  const script = (project: string, directory: string, action: string, at: number) => Bun.spawnSync([process.execPath, "-e", `
    import { linkSync, renameSync, unlinkSync } from "node:fs";
    import { ProjectApply } from ${JSON.stringify(join(import.meta.dir, "../../src/server/project-apply.ts"))};
    let n = 0;
    const step = run => (...args) => { if (n++ === ${at}) process.kill(process.pid, "SIGKILL"); run(...args); };
    const apply = new ProjectApply(${JSON.stringify(project)}, undefined, ${JSON.stringify(directory)}, { rename: step(renameSync), link: step(linkSync), unlink: step(unlinkSync) });
    ${action}`], { stderr: "ignore", stdout: "ignore" }).signalCode === "SIGKILL";
  const run = `apply.run("digest", ${JSON.stringify(CHANGES)}, ${JSON.stringify(CONTENTS.map(c => c?.toString()))}.map(c => c == null ? undefined : Buffer.from(c)));`;
  let undone = 0, finished = 0;
  for (let at = 0; ; at++) {
    const f = fixture();
    if (!script(f.project, f.directory, run, at)) break;
    const state = f.apply().record()!.state;
    // A second crash, during the undo itself.
    script(f.project, f.directory, "apply.settle();", at % 3);
    f.apply().settle();
    expect([at, f.apply().record()!.pending]).toEqual([at, []]);
    expect([at, tree(f.project)]).toEqual([at, state === "applied" ? DONE : START]);
    expect(existsSync(join(f.project, "new"))).toBe(state === "applied");
    if (state === "applied") finished++; else undone++;
  }
  expect(undone).toBeGreaterThan(5);
  expect(finished).toBeGreaterThan(1);
}, 60_000);

test("whatever the owner decides after a conflict stays, also Pi's own version", () => {
  const f = fixture();
  // After a.txt and dir/b.txt are in place, the owner edits the new a.txt and creates the file to be added.
  const hook = interrupted(5, () => { writeFileSync(join(f.project, "a.txt"), "a new, edited"); save(f.project, "new/deep/d.txt", "mine"); });
  expect(() => f.apply(hook.steps).run("digest", CHANGES, CONTENTS)).toThrow(`Apply stopped: new/deep/d.txt changed just now. Everything else was put back. Please check: a.txt (has your latest edit), new/deep/d.txt (has your latest edit). Your original files are saved in ${join(f.directory, "original")}.`);
  expect(tree(f.project)).toEqual({ ...START, "a.txt": "a new, edited", "new/deep/d.txt": "mine" });
  writeFileSync(join(f.project, "a.txt"), "a new");
  expect(f.apply().settle()).toEqual([]);
  expect(readFileSync(join(f.project, "a.txt"), "utf8")).toBe("a new");
  expect([f.apply().record()?.state, f.originals()["a.txt"]]).toEqual(["undone", "a old"]);
});

test("a folder replaced by a file or link during Apply is not followed, and the rest is undone", () => {
  for (const replace of [(dir: string) => writeFileSync(dir, "file"), (dir: string, outside: string) => symlinkSync(outside, dir)]) {
    const f = fixture();
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "b.txt"), "b old");
    const hook = interrupted(4, () => { throw Error("full disk"); });
    // The folder goes away after its file was applied, and before the failure that makes Apply undo everything.
    const rename = hook.steps.rename;
    let moved = false;
    hook.steps = { ...hook.steps, rename: ((from: string, to: string) => { if (hook.state.count === 4 && !moved) { moved = true; renameSync(join(f.project, "dir"), join(f.root, "moved")); replace(join(f.project, "dir"), outside); } rename(from, to); }) as never };
    expect(() => f.apply(hook.steps).run("digest", CHANGES, CONTENTS)).toThrow("dir/b.txt (could not be reached; Wolfpack tries again when it restarts)");
    expect(tree(outside)).toEqual({ "b.txt": "b old" });
    const found = tree(f.project);
    expect([found["a.txt"], found["gone/c.txt"], found["new/deep/d.txt"] ?? "absent"]).toEqual(["a old", "c old", "absent"]);
  }
});

test("a write failure changes nothing, and a late write through an open file is kept", () => {
  const f = fixture();
  chmodSync(join(f.project, "dir"), 0o500);
  expect(() => f.apply().run("digest", CHANGES, CONTENTS)).toThrow("Nothing was applied: writing to the project failed");
  chmodSync(join(f.project, "dir"), 0o755);
  expect([tree(f.project), f.apply().record()?.state]).toEqual([START, "undone"]);
  rmSync(f.directory, { recursive: true });
  mkdirSync(f.directory);
  const fd = openSync(join(f.project, "a.txt"), "r+");
  const hook = interrupted(3, () => { writeSync(fd, "A OLD", 0); });
  f.apply(hook.steps).run("digest", CHANGES, CONTENTS);
  expect(tree(f.project)).toEqual(DONE);
  expect(Object.values(tree(join(f.directory, "later")))).toEqual(["A OLD"]);
});

test("an interrupted Apply waits for a project folder that is missing or replaced", () => {
  const f = fixture();
  let count = 0;
  const step = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => { if (count++ >= 3) throw Error("stopped"); run(...args); };
  expect(() => f.apply({ rename: step(renameSync), link: step(linkSync), unlink: step(unlinkSync) } as ApplySteps).run("digest", CHANGES, CONTENTS)).toThrow("could not be reached");
  renameSync(f.project, `${f.project}-unmounted`);
  expect(() => f.apply().settle()).toThrow("missing or was replaced");
  mkdirSync(f.project);
  expect(() => f.apply().settle()).toThrow("missing or was replaced");
  rmSync(f.project, { recursive: true });
  renameSync(`${f.project}-unmounted`, f.project);
  expect(f.apply().settle()).toEqual([]);
  expect(tree(f.project)).toEqual(START);
  // Neither does a new Apply land in another folder, or make one.
  renameSync(f.project, `${f.project}-moved`);
  const other = new ProjectApply(f.project, f.identity, join(f.root, "applies/0002"));
  expect(() => other.run("digest", CHANGES.slice(3), CONTENTS.slice(3))).toThrow("missing or was replaced");
  expect(existsSync(f.project)).toBe(false);
  mkdirSync(f.project);
  expect(() => other.run("digest", CHANGES.slice(3), CONTENTS.slice(3))).toThrow("missing or was replaced");
  expect(tree(f.project)).toEqual({});
});
