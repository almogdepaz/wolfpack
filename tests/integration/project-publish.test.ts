import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256, type FileChange } from "../../src/server/copy-package";
import { ProjectPublish } from "../../src/server/project-publish";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A project with one commit, and what Apply has written into it. */
function fixture() {
  const root = realpathSync(mkdtempSync("/tmp/wp-publish-"));
  roots.push(root);
  const project = join(root, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  const at = (path: string) => join(project, path);
  writeFileSync(join(root, ".gitconfig"), "[user]\nname = Owner\nemail = owner@example.invalid\n[init]\ndefaultBranch = main\n");
  const env = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: root };
  const run = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env });
  const git = (...args: string[]) => {
    const result = run(project, ...args);
    if (!result.success) throw Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git("init", "-q");
  for (const [path, content] of Object.entries({ "src/a.txt": "one\n", "src/gone.txt": "gone\n", "mine.txt": "mine\n", "run.sh": "#!/bin/sh\n" })) writeFileSync(at(path), content);
  git("add", "-A");
  git("commit", "-qm", "base");
  const changes: FileChange[] = [];
  const apply = (path: string, content: string | undefined, mode = 0o644) => {
    const before = existsSync(at(path)) ? sha256(readFileSync(at(path))) : null;
    changes.push({ path, before, beforeMode: before === null ? null : 0o644, ...(content !== undefined && { after: sha256(Buffer.from(content)), mode, size: content.length }) } as FileChange);
    if (content === undefined) rmSync(at(path));
    else { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), content); chmodSync(at(path), mode); }
  };
  const publish = (dirty: string[] = []) => new ProjectPublish(project, changes, dirty, { HOME: root, PATH: env.PATH });
  const commit = async (message = "Say two", dirty: string[] = []) => { const plan = await publish(dirty).commitPlan(); return publish(dirty).commit(plan.state, message); };
  return { root, project, at, run, git, apply, publish, commit, changes };
}

test("a commit has exactly the applied files; what else the owner has staged or edited stays as it is", async () => {
  const f = fixture();
  writeFileSync(f.at("mine.txt"), "staged by me\n");
  f.git("add", "mine.txt");
  writeFileSync(f.at("notes.txt"), "untracked\n");
  f.apply("src/a.txt", "two\n");
  f.apply("src/gone.txt", undefined);
  f.apply("src/new [1].txt", "new\n");
  f.apply("run.sh", "#!/bin/sh\n", 0o755);
  // Staged by the owner before, but now overtaken by what was applied.
  const plan = await f.publish().commitPlan();
  expect(plan).toMatchObject({ branch: "main", own: [], hooks: [],
    files: [{ path: "run.sh", kind: "changed" }, { path: "src/a.txt", kind: "changed" }, { path: "src/gone.txt", kind: "deleted" }, { path: "src/new [1].txt", kind: "added" }] });
  expect(plan.problem).toBeUndefined();
  const { commit } = await f.publish().commit(plan.state, "Say two\n\nBecause one is not enough.\n");
  expect(f.git("rev-parse", "HEAD")).toStartWith(commit);
  expect(f.git("log", "-1", "--format=%an <%ae>|%B")).toBe("Owner <owner@example.invalid>|Say two\n\nBecause one is not enough.");
  expect(f.git("show", "--format=", "--name-status", "HEAD").split("\n")).toEqual(["M\trun.sh", "M\tsrc/a.txt", "D\tsrc/gone.txt", "A\tsrc/new [1].txt"]);
  expect(f.git("ls-tree", "HEAD", "run.sh")).toStartWith("100755");
  expect(f.git("status", "--porcelain").split("\n")).toEqual(["M  mine.txt", "?? notes.txt"]);
  expect((await f.publish().commitPlan()).files).toEqual([]);
  // The next round holds only what is new.
  f.apply("src/a.txt", "three\n");
  expect((await f.publish().commitPlan()).files).toEqual([{ path: "src/a.txt", kind: "changed" }]);
});

test("nothing is committed that was not shown: edits after Apply, a newer plan or a moved branch are refused", async () => {
  const f = fixture();
  f.apply("src/a.txt", "two\n");
  const plan = await f.publish().commitPlan();
  const head = f.git("rev-parse", "HEAD");
  writeFileSync(f.at("src/a.txt"), "edited by me\n");
  expect((await f.publish().commitPlan()).problem).toContain("src/a.txt changed since it was applied");
  await expect(f.publish().commit(plan.state, "x")).rejects.toThrow("src/a.txt changed since it was applied");
  writeFileSync(f.at("src/a.txt"), "two\n");
  f.apply("src/b.txt", "b\n");
  await expect(f.publish().commit(plan.state, "x")).rejects.toThrow("changed since this list was shown");
  expect(f.git("rev-parse", "HEAD")).toBe(head);
  const next = await f.publish().commitPlan();
  f.git("commit", "-q", "--allow-empty", "-m", "meanwhile");
  await expect(f.publish().commit(next.state, "x")).rejects.toThrow("changed since this list was shown");
  for (const message of ["", "  \n ", "a\0b", "x".repeat(20_001)]) await expect(f.commit(message)).rejects.toThrow("commit message");
  expect(f.git("log", "--format=%s").split("\n")).toEqual(["meanwhile", "base"]);
});

test("the owner's own earlier edits in an applied file are named, because they go along", async () => {
  const f = fixture();
  writeFileSync(f.at("src/a.txt"), "my own edit\n");
  f.apply("src/a.txt", "my own edit\nand Pi's\n");
  f.apply("run.sh", "#!/bin/sh\ntrue\n");
  expect((await f.publish(["src/a.txt", "mine.txt"]).commitPlan()).own).toEqual(["src/a.txt"]);
  // Not when the owner has committed that edit since.
  writeFileSync(f.at("src/a.txt"), "my own edit\n");
  f.git("commit", "-qm", "mine", "src/a.txt");
  writeFileSync(f.at("src/a.txt"), "my own edit\nand Pi's\n");
  expect((await f.publish(["src/a.txt"]).commitPlan()).own).toEqual([]);
});

test("no code of the project runs: hooks are skipped and named, filters are refused", async () => {
  const f = fixture();
  const ran = join(f.root, "ran");
  f.git("config", "core.hooksPath", ".githooks");
  mkdirSync(f.at(".githooks"));
  for (const hook of ["pre-commit", "commit-msg", "post-commit", "reference-transaction", "post-index-change", "pre-push"]) {
    writeFileSync(f.at(`.githooks/${hook}`), `#!/bin/sh\necho ${hook} >> ${ran}\n`);
    chmodSync(f.at(`.githooks/${hook}`), 0o755);
  }
  f.apply("src/a.txt", "two\n");
  expect((await f.publish().commitPlan()).hooks).toEqual(["pre-commit", "commit-msg", "post-commit"]);
  f.git("config", "core.fsmonitor", `sh -c 'echo fsmonitor >> ${ran}'`);
  await f.commit();
  expect(existsSync(ran)).toBe(false);
  // Pi can write .gitattributes; which command a filter runs may be a file in the project.
  f.git("config", "filter.gen.clean", "./clean.sh");
  writeFileSync(f.at("clean.sh"), `#!/bin/sh\necho filter >> ${ran}\ncat\n`);
  chmodSync(f.at("clean.sh"), 0o755);
  f.apply(".gitattributes", "src/a.txt filter=gen\n");
  f.apply("src/a.txt", "three\n");
  expect((await f.publish().commitPlan()).problem).toContain("Git filter");
  await expect(f.commit()).rejects.toThrow("Git filter");
  expect(existsSync(ran)).toBe(false);
});

test("in the middle of something else, or away from a branch, it leaves the project alone", async () => {
  const f = fixture();
  f.apply("src/a.txt", "two\n");
  const git = realpathSync(f.at(".git"));
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    writeFileSync(join(git, name), `${f.git("rev-parse", "HEAD")}\n`);
    expect((await f.publish().commitPlan()).problem).toContain("in the middle of");
    rmSync(join(git, name));
  }
  mkdirSync(join(git, "rebase-merge"));
  await expect(f.commit()).rejects.toThrow("in the middle of");
  rmSync(join(git, "rebase-merge"), { recursive: true });
  f.git("checkout", "-q", "--detach");
  expect((await f.publish().commitPlan()).problem).toContain("not on a branch");
  f.git("checkout", "-q", "main");
  // Signing is the owner's choice: a commit without it is not made instead.
  f.git("config", "commit.gpgSign", "true");
  f.git("config", "gpg.program", "/bin/false");
  const head = f.git("rev-parse", "HEAD");
  await expect(f.commit()).rejects.toThrow("sign");
  expect(f.git("rev-parse", "HEAD")).toBe(head);
});

test("push sends the listed commits to the branch that was shown, and never forces", async () => {
  const f = fixture();
  const remote = join(f.root, "remote.git");
  f.run(f.root, "init", "-q", "--bare", remote);
  expect((await f.publish().pushPlan()).problem).toContain("no remote");
  f.git("remote", "add", "origin", remote);
  expect(await f.publish().pushPlan()).toMatchObject({ to: "origin/main", isNew: true, commits: [{ subject: "base" }], more: 0 });
  f.git("push", "-q", "-u", "origin", "main");
  f.git("commit", "-q", "--allow-empty", "-m", "my own earlier one");
  f.apply("src/a.txt", "two\n");
  await f.commit();
  const plan = await f.publish().pushPlan();
  expect(plan).toMatchObject({ to: "origin/main", isNew: false, hooks: [], commits: [{ subject: "Say two" }, { subject: "my own earlier one" }] });
  const shown = f.git("rev-parse", "HEAD");
  f.git("commit", "-q", "--allow-empty", "-m", "not shown");
  await expect(f.publish().push(plan.state)).rejects.toThrow("changed since this list was shown");
  f.git("reset", "-q", "--soft", shown);
  expect(await f.publish().push(plan.state)).toEqual({ to: "origin/main", pushed: 2 });
  expect(f.run(remote, "rev-parse", "main").stdout.toString().trim()).toBe(shown);
  expect((await f.publish().pushPlan()).commits).toEqual([]);
  // Someone else pushed meanwhile.
  const other = join(f.root, "other");
  f.run(f.root, "clone", "-q", remote, other);
  f.run(other, "commit", "-q", "--allow-empty", "-m", "theirs");
  f.run(other, "push", "-q");
  f.git("commit", "-q", "--allow-empty", "-m", "ours");
  await expect(f.publish().push((await f.publish().pushPlan()).state)).rejects.toThrow("has commits that you do not have");
  expect(f.run(remote, "log", "-1", "--format=%s", "main").stdout.toString().trim()).toBe("theirs");
});

test("push names skipped checks, hides credentials, and refuses what it cannot do like the owner's Git", async () => {
  const f = fixture();
  const remote = join(f.root, "remote.git");
  f.run(f.root, "init", "-q", "--bare", remote);
  const ran = join(f.root, "ran");
  writeFileSync(f.at(".git/hooks/pre-push"), `#!/bin/sh\necho x > ${ran}\n`);
  chmodSync(f.at(".git/hooks/pre-push"), 0o755);
  f.git("remote", "add", "origin", remote);
  const plan = await f.publish().pushPlan();
  expect(plan.hooks).toEqual(["pre-push"]);
  await f.publish().push(plan.state);
  expect(existsSync(ran)).toBe(false);
  f.git("commit", "-q", "--allow-empty", "-m", "next");
  f.git("remote", "set-url", "origin", "https://user:SECRET@127.0.0.1:1/x.git");
  const hidden = await f.publish().pushPlan();
  expect(hidden.urls).toEqual(["https://127.0.0.1:1/x.git"]);
  const failure = await f.publish().push(hidden.state).then(() => "", (error: Error) => `${error.message} ${error.cause}`);
  expect(failure).toContain("could not push");
  expect(failure).not.toContain("SECRET");
  f.git("remote", "set-url", "origin", remote);
  f.git("branch", "-q", "other");
  f.git("push", "-q", "--no-verify", "origin", "other");
  f.git("branch", "-q", "--set-upstream-to=origin/other", "main");
  expect((await f.publish().pushPlan()).problem).toContain("different name");
  f.git("branch", "-q", "--unset-upstream", "main");
  f.git("config", "remote.origin.mirror", "true");
  expect((await f.publish().pushPlan()).problem).toContain("mirror");
  f.git("config", "--unset", "remote.origin.mirror");
  writeFileSync(f.at(".gitattributes"), "*.bin filter=lfs\n");
  f.git("add", ".gitattributes");
  f.git("commit", "-qm", "lfs");
  expect((await f.publish().pushPlan()).problem).toContain("LFS");
});

test("line endings that Git converts are not taken for a later edit", async () => {
  const f = fixture();
  f.git("config", "core.autocrlf", "true");
  f.apply("src/a.txt", "two\r\nlines\r\n");
  await f.commit();
  expect(f.git("cat-file", "blob", "HEAD:src/a.txt")).toBe("two\nlines");
  expect(await f.publish().commitPlan()).toMatchObject({ files: [] });
});

test("the owner's own ssh command is used", async () => {
  const f = fixture();
  const ran = join(f.root, "ssh");
  writeFileSync(join(f.root, "my-ssh"), `#!/bin/sh\necho "$@" > ${ran}\nexit 1\n`);
  chmodSync(join(f.root, "my-ssh"), 0o755);
  f.git("config", "core.sshCommand", join(f.root, "my-ssh"));
  f.git("remote", "add", "origin", "git@example.invalid:x.git");
  await expect(f.publish().push((await f.publish().pushPlan()).state)).rejects.toThrow("could not push");
  expect(readFileSync(ran, "utf8")).toContain("git@example.invalid");
});

test("a project folder that was replaced is not touched", async () => {
  const f = fixture();
  f.apply("src/a.txt", "two\n");
  const plan = await f.publish().commitPlan();
  renameSync(f.project, `${f.project}-moved`);
  await expect(f.publish().commit(plan.state, "x")).rejects.toThrow();
  expect(existsSync(f.project)).toBe(false);
});
