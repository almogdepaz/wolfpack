import { afterEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RestrictedGitGuard, type RestrictedGitNotice } from "../../src/server/restricted-git";
import { scanProject } from "../../src/server/restricted-pi";

const linux = test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/python3") || !existsSync("/usr/bin/git"));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync("/tmp/wp-rgit-");
  roots.push(root);
  const project = join(root, "project");
  const env = { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["/usr/bin/git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, env });
  mkdirSync(project);
  git(project, "init", "-q");
  git(project, "commit", "-q", "--allow-empty", "-m", "base");
  /** Real host Git in `cwd`: did it run the command planted in that repository's config? */
  function runsPlanted(cwd: string, config: string) {
    const marker = join(root, "ran"), hook = join(root, "hook.sh");
    writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(hook, 0o755);
    git(root, "config", "--file", config, "core.fsmonitor", hook);
    rmSync(marker, { force: true });
    git(cwd, "status");
    return existsSync(marker);
  }
  const live = new Set<string>();
  const notices: RestrictedGitNotice[] = [];
  const make = () => {
    const guard = new RestrictedGitGuard({ directory: join(root, "state"), live: async () => live, notify: notice => { notices.push(notice); } });
    guard.resume = () => {};
    return guard;
  };
  /** What a real launch admits. */
  async function baseline() {
    const { dev, ino } = statSync(project, { bigint: true });
    return { root: `${dev}:${ino}`, repositories: (await scanProject(project)).repositories };
  }
  return { root, project, baseline, git, runsPlanted, live, notices, make, records: () => existsSync(join(root, "state")) ? readdirSync(join(root, "state")) : [] };
}

linux("repositories a session creates, under any name, stop running commands in host Git; existing ones and worktrees are untouched", async () => {
  const f = fixture();
  const at = (...parts: string[]) => join(f.project, ...parts);
  mkdirSync(at("vendored"));
  f.git(at("vendored"), "init", "-q");
  const guard = f.make();
  await guard.launch(f.project, async admit => { await admit(await f.baseline()); f.live.add(f.project); });

  // What Pi could do meanwhile: a nested repository, a bare layout under a plain name, a gitfile to in-project metadata.
  mkdirSync(at("src/sub"), { recursive: true });
  f.git(at("src/sub"), "init", "-q");
  mkdirSync(at("assets/objects"), { recursive: true });
  mkdirSync(at("assets/refs"));
  mkdirSync(at("assets/tree"));
  writeFileSync(at("assets/HEAD"), "ref: refs/heads/main\n");
  writeFileSync(at("assets/config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${at("assets/tree")}\n`);
  mkdirSync(at("linked"));
  f.git(f.project, "init", "-q", "--separate-git-dir", at("metadata"), at("linked"));
  // The owner's own worktree: its metadata is under the masked root .git.
  f.git(f.project, "worktree", "add", "-q", at("worktree"));
  const planted: [string, string][] = [[at("src/sub"), at("src/sub/.git/config")], [at("assets"), at("assets/config")], [at("linked"), at("metadata/config")]];
  for (const [cwd, config] of planted) expect(f.runsPlanted(cwd, config)).toBe(true);

  await guard.check();
  for (const [cwd, config] of planted) expect(f.runsPlanted(cwd, config)).toBe(false);
  expect(existsSync(at("src/sub/.git/HEAD.wolfpack-disabled"))).toBe(true);
  expect(f.notices.map(notice => ({ ...notice, heads: [...notice.heads].sort() }))).toEqual([{ kind: "disabled", projectDir: f.project, total: 3,
    heads: ["assets/HEAD.wolfpack-disabled", "metadata/HEAD.wolfpack-disabled", "src/sub/.git/HEAD.wolfpack-disabled"] }]);
  expect(existsSync(at("vendored/.git/HEAD"))).toBe(true);
  expect(f.git(at("worktree"), "status").exitCode).toBe(0);
});

linux("after a server restart the guard still knows the session's baseline, and finishes only once the session is gone", async () => {
  const f = fixture();
  const at = (...parts: string[]) => join(f.project, ...parts);
  mkdirSync(at("vendored"));
  f.git(at("vendored"), "init", "-q");
  const first = f.make();
  await first.launch(f.project, async admit => { await admit(await f.baseline()); f.live.add(f.project); });
  mkdirSync(at("late"));
  f.git(at("late"), "init", "-q");

  const restarted = f.make();
  await restarted.check();
  await restarted.check();
  expect(existsSync(at("late/.git/HEAD"))).toBe(false);
  expect(existsSync(at("vendored/.git/HEAD"))).toBe(true);
  expect(f.records()).toHaveLength(1);

  f.live.clear();
  mkdirSync(at("last"));
  f.git(at("last"), "init", "-q");
  await restarted.check();
  expect(existsSync(at("last/.git/HEAD"))).toBe(false);
  // Two clean checks without a live session: nothing from the dying sandbox can still appear.
  await restarted.check();
  expect(f.records()).toHaveLength(1);
  await restarted.check();
  expect(f.records()).toEqual([]);
  // Only now may the owner restore: the notice names the files to restore.
  expect(f.notices.at(-1)).toEqual({ kind: "finished", projectDir: f.project, total: 2,
    heads: ["late/.git/HEAD.wolfpack-disabled", "last/.git/HEAD.wolfpack-disabled"] });
  // The owner restores or creates repositories freely afterwards.
  f.git(at("last"), "init", "-q");
  await restarted.check();
  expect(existsSync(at("last/.git/HEAD"))).toBe(true);
});

linux("a launch in progress is never mistaken for a finished session, and unknown broker state keeps the record", async () => {
  const f = fixture();
  const guard = f.make();
  await guard.launch(f.project, async admit => {
    await admit(await f.baseline());
    for (let i = 0; i < 3; i++) await guard.check();
    expect(f.records()).toHaveLength(1);
    f.live.add(f.project);
  });
  const blind = new RestrictedGitGuard({ directory: join(f.root, "state"), live: async () => undefined, notify() {} });
  for (let i = 0; i < 3; i++) await blind.check();
  expect(f.records()).toHaveLength(1);
});

linux("a project has one restricted session at a time; the next starts only after the last one's repositories are disabled", async () => {
  const f = fixture();
  const guard = f.make();
  const idle = async () => "launched";
  await guard.launch(f.project, async admit => {
    await expect(guard.launch(f.project, idle)).rejects.toThrow("already has a restricted session");
    await admit(await f.baseline());
    f.live.add(f.project);
  });
  await expect(guard.launch(f.project, idle)).rejects.toThrow("already has a restricted session");
  // Also after a restart, and never while the broker cannot say whether the session is alive.
  await expect(f.make().launch(f.project, idle)).rejects.toThrow("already has a restricted session");
  const blind = new RestrictedGitGuard({ directory: join(f.root, "state"), live: async () => undefined, notify() {} });
  await expect(blind.launch(f.project, idle)).rejects.toThrow("did not say");
  blind.stop();
  mkdirSync(join(f.project, "planted"));
  f.git(join(f.project, "planted"), "init", "-q");
  f.live.clear();
  await guard.launch(f.project, async admit => {
    const baseline = await f.baseline();
    expect(baseline.repositories).toEqual([]);
    await admit(baseline);
  });
  expect(f.notices.map(notice => notice.kind)).toEqual(["disabled", "finished"]);
});

linux("another checkout that takes the project's path is never touched", async () => {
  const f = fixture();
  const guard = f.make();
  await guard.launch(f.project, async admit => { await admit(await f.baseline()); });
  renameSync(f.project, join(f.root, "archived"));
  mkdirSync(join(f.project, "mine"), { recursive: true });
  f.git(join(f.project, "mine"), "init", "-q");
  // While a session is reported live, nothing is concluded; afterwards the owner is told once.
  f.live.add(f.project);
  await guard.check();
  expect([f.records().length, f.notices]).toEqual([1, []]);
  f.live.clear();
  await f.make().check();
  expect(existsSync(join(f.project, "mine/.git/HEAD"))).toBe(true);
  expect(f.notices.map(notice => notice.kind)).toEqual(["incomplete"]);
  expect(f.records()).toEqual([]);
});

linux("a folder that cannot be read is never counted as clean", async () => {
  const f = fixture();
  const guard = f.make();
  const hidden = join(f.project, "hidden");
  await guard.launch(f.project, async admit => { await admit(await f.baseline()); });
  mkdirSync(hidden);
  f.git(hidden, "init", "-q");
  chmodSync(hidden, 0);
  try {
    for (let i = 0; i < 4; i++) await guard.check();
    expect(f.records()).toHaveLength(1);
    expect(f.notices.map(notice => notice.kind)).toEqual(["incomplete"]);
  } finally { chmodSync(hidden, 0o755); }
  await guard.check();
  expect(existsSync(join(hidden, ".git/HEAD"))).toBe(false);
});

linux("project files that only resemble a repository keep their names, and a launch that never admits leaves no record", async () => {
  const f = fixture();
  const guard = f.make();
  await expect(guard.launch(f.project, async () => { throw Error("preflight refused"); })).rejects.toThrow("preflight refused");
  expect(f.records()).toEqual([]);
  await guard.launch(f.project, async admit => { await admit(await f.baseline()); f.live.add(f.project); });
  mkdirSync(join(f.project, "docs/objects"), { recursive: true });
  mkdirSync(join(f.project, "docs/refs"));
  writeFileSync(join(f.project, "docs/HEAD"), "heading\n");
  writeFileSync(join(f.project, "docs/commondir"), "documentation\n");
  mkdirSync(join(f.project, "sums"));
  writeFileSync(join(f.project, "sums/HEAD"), `${"0".repeat(40)}\n`);
  writeFileSync(join(f.project, "sums/commondir"), "documentation\n");
  mkdirSync(join(f.project, "chapters/HEAD"), { recursive: true });
  writeFileSync(join(f.project, "chapters/commondir"), "documentation\n");
  await guard.check();
  expect(readFileSync(join(f.project, "docs/HEAD"), "utf8")).toBe("heading\n");
  expect(existsSync(join(f.project, "sums/HEAD"))).toBe(true);
  // None of them keeps the project from being finished either.
  f.live.clear();
  await guard.check();
  await guard.check();
  expect([f.records(), f.notices]).toEqual([[], []]);
});

linux("a slow check of one project does not delay another project's launch", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<ReadonlySet<string>>();
  const other = join(f.root, "other");
  mkdirSync(other);
  let blocked = false;
  const guard = new RestrictedGitGuard({ directory: join(f.root, "state"), notify() {},
    live: () => { const wait = blocked; blocked = false; return wait ? gate.promise : Promise.resolve(new Set<string>()); } });
  guard.resume = () => {};
  await guard.launch(f.project, async admit => { await admit(await f.baseline()); });
  blocked = true;
  const stuck = guard.check();
  while (blocked) await Bun.sleep(1);
  expect(await Promise.race([guard.launch(other, async () => "launched"), Bun.sleep(2000).then(() => "delayed")])).toBe("launched");
  gate.resolve(new Set());
  await stuck;
  guard.stop();
});

linux("a launch the broker refused before running releases the project; an uncertain failure keeps it guarded", async () => {
  const f = fixture();
  const guard = f.make();
  const refused = Error("duplicate name");
  const launch = (error: Error) => guard.launch(f.project, async admit => { await admit(await f.baseline()); throw error; }, e => e === refused);
  await expect(launch(refused)).rejects.toThrow("duplicate name");
  expect(f.records()).toEqual([]);
  await expect(launch(Error("lost reply"))).rejects.toThrow("lost reply");
  // The lost create may still start Pi: neither checks, a retry nor a restart may conclude otherwise yet.
  for (let i = 0; i < 3; i++) await guard.check();
  await expect(launch(refused)).rejects.toThrow("still being checked");
  await expect(f.make().launch(f.project, async () => "launched")).rejects.toThrow("still being checked");
  expect(f.records()).toHaveLength(1);
  try {
    setSystemTime(Date.now() + 61_000);
    expect(await guard.launch(f.project, async () => "launched")).toBe("launched");
  } finally { setSystemTime(); }
});

linux("a moved project is still reported when the next launch finds another folder at its path", async () => {
  const f = fixture();
  const guard = f.make();
  await guard.launch(f.project, async admit => { await admit(await f.baseline()); });
  renameSync(f.project, join(f.root, "archived"));
  mkdirSync(f.project);
  await expect(guard.launch(f.project, async () => { throw Error("preflight refused"); })).rejects.toThrow("preflight refused");
  expect(f.notices.map(notice => notice.kind)).toEqual(["incomplete"]);
  expect(f.records()).toEqual([]);
});

linux("many look-alikes neither hide a repository nor block completion, and counts stay true past the listed names", async () => {
  const f = fixture();
  const guard = f.make();
  await guard.launch(f.project, async admit => { await admit(await f.baseline()); });
  for (let i = 0; i < 300; i++) {
    mkdirSync(join(f.project, `decoy${i}`));
    writeFileSync(join(f.project, `decoy${i}/HEAD`), "x");
    writeFileSync(join(f.project, `decoy${i}/commondir`), "x");
  }
  for (let i = 0; i < 120; i++) {
    const dir = join(f.project, `r${i}`);
    mkdirSync(join(dir, "objects"), { recursive: true });
    mkdirSync(join(dir, "refs"));
    writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  }
  for (let i = 0; i < 3; i++) await guard.check();
  expect(f.notices.map(({ kind, total, heads }) => [kind, total, heads.length])).toEqual([["disabled", 120, 100], ["finished", 120, 100]]);
  expect(f.records()).toEqual([]);
}, 60_000);

linux("a check already waiting when the broker refuses a launch cannot touch the released project", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<ReadonlySet<string>>();
  let asked = 0;
  const guard = new RestrictedGitGuard({ directory: join(f.root, "state"), notify: notice => { f.notices.push(notice); },
    live: () => ++asked === 2 ? gate.promise : Promise.resolve(new Set<string>()) });
  guard.resume = () => {};
  const refused = Error("duplicate name");
  let waiting: Promise<void> | undefined;
  await expect(guard.launch(f.project, async admit => {
    await admit(await f.baseline());
    waiting = guard.check();
    while (asked < 2) await Bun.sleep(1);
    throw refused;
  }, error => error === refused)).rejects.toThrow("duplicate name");
  mkdirSync(join(f.project, "mine"));
  f.git(join(f.project, "mine"), "init", "-q");
  gate.resolve(new Set());
  await waiting;
  expect(existsSync(join(f.project, "mine/.git/HEAD"))).toBe(true);
  expect([f.records(), f.notices]).toEqual([[], []]);
});
