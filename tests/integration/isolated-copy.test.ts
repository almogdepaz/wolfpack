import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeRelativePath } from "../../src/server/copy-package";
import { diffSections, wholeDiff } from "../../public/copy-diff";
import { IsolatedCopies } from "../../src/server/isolated-copy";
import { looksSecret, ProjectSnapshots } from "../../src/server/project-snapshot";
import { sandboxAvailable } from "./sandbox-available";

/** Where copies run: Linux with bwrap, or macOS with Apple's command line tools. */
const sandboxed = test.skipIf(!sandboxAvailable);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture() {
  const root = mkdtempSync("/tmp/wp-copy-");
  roots.push(root);
  const project = join(root, "project");
  const at = (path: string) => join(project, path);
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["/usr/bin/git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: root } });
    if (!result.success) throw Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  mkdirSync(at("src"), { recursive: true });
  git(project, "init", "-q");
  writeFileSync(at(".gitignore"), ".env\nbuild/\n");
  writeFileSync(at("src/a.txt"), "one\ntwo\n");
  writeFileSync(at("src/old.txt"), "old\n");
  writeFileSync(at("run.sh"), "#!/bin/sh\n");
  chmodSync(at("run.sh"), 0o755);
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  // Two directories stand for two machines; only the package and result files pass between them.
  const origin = new ProjectSnapshots(join(root, "origin"));
  const copies = new IsolatedCopies(join(root, "copies"));
  const send = async () => copies.create((await origin.create(project, (await origin.preview(project)).fingerprint)).file);
  const copy = await send();
  const apply = (digest: string, id = copy.id) => origin.apply(id, copies.resultFile(id, digest), digest);
  const work = copies.workDir(copy.id);
  /** Every file of the project with content and mode, except Git's own. */
  const snapshot = () => Object.fromEntries([...new Bun.Glob("**/*").scanSync({ cwd: project, dot: true, onlyFiles: false })].filter(path => !path.startsWith(".git/")).sort()
    .map(path => [path, lstatSync(at(path)).isFile() ? `${statSync(at(path)).mode & 0o777} ${readFileSync(at(path), "utf8")}` : "folder"]));
  return { root, project, at, git, origin, copies, send, apply, copy, work, snapshot };
}

sandboxed("a copy holds the current commit's history and the uncommitted files that were shown, with no link back", async () => {
  const f = await fixture();
  f.git(f.project, "checkout", "-q", "-b", "secret-branch");
  writeFileSync(f.at("unreleased"), "other branch");
  f.git(f.project, "add", "-A");
  f.git(f.project, "commit", "-qm", "unreleased work");
  f.git(f.project, "checkout", "-q", "-");
  f.git(f.project, "remote", "add", "origin", "https://example.invalid/private.git");
  writeFileSync(f.at(".env"), "TOKEN=1");
  writeFileSync(f.at("src/a.txt"), "local edit\n");
  writeFileSync(f.at("src/staged.txt"), "staged\n");
  f.git(f.project, "add", "src/staged.txt");
  writeFileSync(f.at("src/[new] file.txt"), "new\n");
  writeFileSync(f.at("deploy.pem"), "PRIVATE");
  symlinkSync("/etc/passwd", f.at("link"));
  rmSync(f.at("src/old.txt"));
  chmodSync(f.at("run.sh"), 0o644);
  const status = f.git(f.project, "status", "--porcelain");
  const preview = await f.origin.preview(f.project);
  expect(preview.included).toEqual(["run.sh", "src/[new] file.txt", "src/a.txt", "src/old.txt", "src/staged.txt"]);
  expect(preview.leftOut).toEqual([{ path: "deploy.pem", reason: "secret" }, { path: "link", reason: "unsupported" }]);
  const { file, snapshot } = await f.origin.create(f.project, preview.fingerprint);
  const { id, commit } = await f.copies.create(file);
  const work = f.copies.workDir(id);
  expect([id, commit]).toEqual([snapshot.id, f.git(f.project, "rev-parse", "HEAD")]);
  expect(["src/a.txt", "src/staged.txt", "src/[new] file.txt"].map(path => readFileSync(join(work, path), "utf8"))).toEqual(["local edit\n", "staged\n", "new\n"]);
  expect([".env", "deploy.pem", "link", "src/old.txt", "unreleased"].filter(path => existsSync(join(work, path)))).toEqual([]);
  expect(statSync(join(work, "run.sh")).mode & 0o111).toBe(0);
  expect([f.git(work, "remote"), f.git(work, "log", "--all", "--format=%s"), f.git(work, "status", "--porcelain")]).toEqual(["", "Uncommitted changes from your project\nbase", ""]);
  const linked = [...new Bun.Glob("**/*").scanSync({ cwd: work, dot: true, absolute: true })].filter(path => lstatSync(path).nlink > 1);
  expect(linked).toEqual([]);
  expect(existsSync(join(work, ".git/objects/info/alternates"))).toBe(false);
  expect(readFileSync(file).includes("PRIVATE")).toBe(false);
  // Sending changed nothing in the project, and an unchanged copy has no result.
  expect(f.git(f.project, "status", "--porcelain")).toBe(status);
  expect((await f.copies.freeze(id)).changes).toEqual([]);
  await f.copies.discard(id);
  await f.origin.discard(id);
  expect(() => f.copies.get(id)).toThrow("no longer exists");
});

sandboxed("nothing is sent that was not shown, and the owner's global ignore file counts", async () => {
  const f = await fixture();
  const shown = await f.origin.preview(f.project);
  writeFileSync(f.at("later.txt"), "appeared after the list");
  await expect(f.origin.create(f.project, shown.fingerprint)).rejects.toThrow("changed since the list was shown");
  writeFileSync(join(f.root, "ignore"), "later.txt\n");
  writeFileSync(join(f.root, "gitconfig"), `[core]\n\texcludesFile = ${join(f.root, "ignore")}\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(f.root, "gitconfig");
  try { expect((await f.origin.preview(f.project)).included).toEqual([]); }
  finally { if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous; }
});

sandboxed("a result applies on top of the uncommitted changes it started from", async () => {
  const f = await fixture();
  writeFileSync(f.at("src/a.txt"), "my edit\n");
  writeFileSync(f.at("src/mine.txt"), "mine\n");
  const { id } = await f.send();
  writeFileSync(join(f.copies.workDir(id), "src/a.txt"), "my edit\nagent edit\n");
  writeFileSync(join(f.copies.workDir(id), "src/mine.txt"), "mine, improved\n");
  const { digest, changes } = await f.copies.freeze(id);
  expect(changes.map(change => change.path)).toEqual(["src/a.txt", "src/mine.txt"]);
  expect(f.copies.diff(id, digest).text).not.toContain("+my edit");
  expect(f.apply(digest, id)).toMatchObject({ applied: 2 });
  expect(readFileSync(f.at("src/a.txt"), "utf8")).toBe("my edit\nagent edit\n");
});

sandboxed("the project's machine refuses a result that is altered, cut short, or from another copy", async () => {
  const f = await fixture();
  writeFileSync(join(f.work, "src/a.txt"), "agent\n");
  const { digest } = await f.copies.freeze(f.copy.id);
  const good = readFileSync(f.copies.resultFile(f.copy.id, digest));
  const before = f.snapshot();
  const file = join(f.root, "received");
  const refuses = (bytes: Uint8Array, reason: string, id = f.copy.id) => {
    writeFileSync(file, bytes);
    expect(() => f.origin.apply(id, file, digest)).toThrow(reason);
    expect(f.snapshot()).toEqual(before);
  };
  refuses(good.subarray(0, -1), "damaged or incomplete");
  refuses(Buffer.concat([good, Buffer.from("x")]), "damaged or incomplete");
  refuses(Buffer.from(good.toString().replace("agent\n", "evil!\n")), "damaged or incomplete");
  refuses(Buffer.from(good.toString().replace("src/a.txt", "src/b.txt")), "not the result you approved");
  refuses(Buffer.from(good.toString().replace("src/a.txt", "../../oops")), "damaged or incomplete");
  refuses(good, "not the result you approved", (await f.send()).id);
  writeFileSync(file, good);
  expect(f.origin.apply(f.copy.id, file, digest)).toMatchObject({ applied: 1 });
});

test("credential-like names stay behind, ordinary source files do not", () => {
  for (const path of [".env", "app/.env.local", "x.pem", "id_ed25519", ".npmrc", "credentials.json", "secrets.yaml", "service-account-prod.json", "prod.tfvars", "auth.json"]) expect([path, looksSecret(path)]).toEqual([path, true]);
  for (const path of [".env.example", "src/auth.ts", "secrets.ts", "src/credentials/index.ts", "tokenizer.json", "keyboard.ts", "public-key.md"]) expect([path, looksSecret(path)]).toEqual([path, false]);
});

sandboxed("a result reaches the project only through apply, and carries exactly the reviewed changes", async () => {
  const f = await fixture();
  const before = f.snapshot();
  writeFileSync(join(f.work, "src/a.txt"), "one\nTWO\n");
  mkdirSync(join(f.work, "new/deep"), { recursive: true });
  writeFileSync(join(f.work, "new/deep/tool.sh"), "#!/bin/sh\n");
  chmodSync(join(f.work, "new/deep/tool.sh"), 0o755);
  rmSync(join(f.work, "src/old.txt"));
  mkdirSync(join(f.work, "build"));
  writeFileSync(join(f.work, "build/out"), "ignored");
  f.git(f.work, "add", "-A");
  f.git(f.work, "commit", "-qm", "the agent's own commit");
  const result = await f.copies.freeze(f.copy.id);
  expect(result.changes.map(change => change.path)).toEqual(["new/deep/tool.sh", "src/a.txt", "src/old.txt"]);
  const diff = f.copies.diff(f.copy.id, result.digest).text;
  expect(diff).toContain("-two\n+TWO\n");
  expect(diff).toContain("new file mode 100755");
  expect(diff).toContain("deleted file mode 100644");
  expect(f.snapshot()).toEqual(before);

  // The agent keeps working; the reviewed result stays what it was.
  writeFileSync(join(f.work, "src/a.txt"), "sneaky\n");
  expect(f.apply(result.digest)).toMatchObject({ applied: 3 });
  expect(readFileSync(f.at("src/a.txt"), "utf8")).toBe("one\nTWO\n");
  expect(statSync(f.at("new/deep/tool.sh")).mode & 0o100).toBe(0o100);
  expect([existsSync(f.at("src/old.txt")), existsSync(f.at("build"))]).toEqual([false, false]);
  // Ordinary uncommitted edits: no commit was made.
  expect(f.git(f.project, "log", "--format=%s")).toBe("base");
  expect((await f.copies.freeze(f.copy.id)).digest).not.toBe(result.digest);
});

sandboxed("apply changes nothing when a touched file moved on, a new file exists or a parent folder is a link", async () => {
  const f = await fixture();
  writeFileSync(join(f.work, "run.sh"), "#!/bin/sh\necho hi\n");
  writeFileSync(join(f.work, "src/a.txt"), "agent\n");
  mkdirSync(join(f.work, "docs"));
  writeFileSync(join(f.work, "docs/new.md"), "agent\n");
  const { digest } = await f.copies.freeze(f.copy.id);
  const refuses = (reason: string) => {
    const before = f.snapshot();
    expect(() => f.apply(digest)).toThrow(reason);
    expect(f.snapshot()).toEqual(before);
  };
  writeFileSync(f.at("src/a.txt"), "mine\n");
  refuses("changed in your project since the copy was made: src/a.txt");
  writeFileSync(f.at("src/a.txt"), "one\ntwo\n");
  mkdirSync(f.at("docs"));
  writeFileSync(f.at("docs/new.md"), "mine\n");
  refuses("docs/new.md");
  rmSync(f.at("docs"), { recursive: true });
  mkdirSync(join(f.root, "elsewhere"));
  symlinkSync(join(f.root, "elsewhere"), f.at("docs"));
  refuses("not a folder");
  expect(readdirSync(join(f.root, "elsewhere"))).toEqual([]);
  rmSync(f.at("docs"));
  expect(() => f.apply("0".repeat(64))).toThrow("no longer exists");
  expect(f.apply(digest)).toMatchObject({ applied: 3 });
});

sandboxed("the agent's Git config, attributes and links cannot run code, leak host files or hide changes", async () => {
  const f = await fixture();
  const marker = join(f.root, "ran");
  writeFileSync(join(f.root, "host-secret"), "SECRET-CONTENT");
  writeFileSync(join(f.root, "evil.sh"), `#!/bin/sh\ntouch ${marker} /out/ran\ncat\n`);
  chmodSync(join(f.root, "evil.sh"), 0o755);
  for (const [key, value] of [["core.fsmonitor", join(f.root, "evil.sh")], ["filter.x.clean", join(f.root, "evil.sh")], ["diff.x.textconv", join(f.root, "evil.sh")], ["diff.external", join(f.root, "evil.sh")]]) {
    f.git(f.work, "config", key!, value!);
  }
  writeFileSync(join(f.work, ".gitattributes"), "* filter=x diff=x -text\nsrc/a.txt binary\n");
  writeFileSync(join(f.work, "src/a.txt"), "visible change\n");
  symlinkSync(join(f.root, "host-secret"), join(f.work, "leak"));
  rmSync(join(f.work, "src/old.txt"));
  symlinkSync("/etc/passwd", join(f.work, "src/old.txt"));
  const result = await f.copies.freeze(f.copy.id);
  const diff = f.copies.diff(f.copy.id, result.digest).text;
  expect(existsSync(marker)).toBe(false);
  expect(diff).toContain("+visible change");
  expect(diff).not.toMatch(/SECRET-CONTENT|root:/);
  expect([...result.unsupported]).toEqual(["leak", "src/old.txt"]);
  const before = f.snapshot();
  expect(() => f.apply(result.digest)).toThrow("Cannot apply links");
  expect(f.snapshot()).toEqual(before);
  // Destroying its own repository does not affect reading the result.
  rmSync(join(f.work, "leak"));
  rmSync(join(f.work, "src/old.txt"));
  rmSync(join(f.work, ".git"), { recursive: true });
  expect((await f.copies.freeze(f.copy.id)).changes.map(change => change.path)).toEqual([".gitattributes", "src/a.txt", "src/old.txt"]);
});

test("paths from the sandbox cannot leave the project or reach Git metadata", () => {
  for (const path of ["a", "src/a b.txt", ".gitignore", ".github/workflows/x.yml", "ünï/ç"]) expect(safeRelativePath(path)).toBe(true);
  for (const path of ["", "/a", "a//b", "../a", "a/../b", "./a", ".git", ".git/config", "a/.GIT/hooks/x", ".git ", ".git.", "git~1/x", ".g\u200cit/x", "a\\b", "a\0b", "a/"]) {
    expect([path, safeRelativePath(path)]).toEqual([path, false]);
  }
});

sandboxed("what the agent hides in nested repositories, submodules, odd names or file/folder swaps is reported and blocks Apply", async () => {
  const f = await fixture();
  const library = await fixture();
  f.git(f.project, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library.project, "module");
  f.git(f.project, "commit", "-qm", "module");
  const { id } = await f.send();
  const work = f.copies.workDir(id);
  expect(await f.copies.freeze(id)).toMatchObject({ changes: [], unsupported: [] });
  const only = async (change: () => void, expected: string[]) => {
    change();
    const { unsupported, digest } = await f.copies.freeze(id);
    expect([...unsupported]).toEqual(expected);
    expect(() => f.apply(digest, id)).toThrow("Cannot apply");
  };
  const before = f.snapshot();
  await only(() => { mkdirSync(join(work, "nested")); f.git(join(work, "nested"), "init", "-q"); writeFileSync(join(work, "nested/evil.sh"), "x"); }, ["nested"]);
  rmSync(join(work, "nested"), { recursive: true });
  await only(() => writeFileSync(join(work, "module/evil.sh"), "x"), ["module"]);
  rmSync(join(work, "module/evil.sh"));
  await only(() => writeFileSync(join(work, "back\\slash"), "x"), ["back\\slash"]);
  rmSync(join(work, "back\\slash"));
  await only(() => { rmSync(join(work, "src/a.txt")); mkdirSync(join(work, "src/a.txt")); writeFileSync(join(work, "src/a.txt/index.ts"), "x"); }, ["src/a.txt"]);
  rmSync(join(work, "src"), { recursive: true });
  await only(() => writeFileSync(join(work, "src"), "now a file"), ["src"]);
  expect(f.snapshot()).toEqual(before);
});

sandboxed("a copy is made only from a whole repository", async () => {
  const f = await fixture();
  await expect(f.origin.preview(f.at("src"))).rejects.toThrow("Choose project instead");
  writeFileSync(f.at("src/a.txt"), "second\n");
  f.git(f.project, "commit", "-qam", "second");
  f.git(f.root, "clone", "-q", "--depth", "1", `file://${f.project}`, "shallow");
  await expect(f.origin.preview(join(f.root, "shallow"))).rejects.toThrow("only part of its history");
  f.git(f.project, "worktree", "add", "-q", join(f.root, "linked"));
  expect((await f.origin.preview(join(f.root, "linked"))).included).toEqual([]);
});

sandboxed("a copy can be applied again and again; each review shows only what is new since", async () => {
  const f = await fixture();
  const round = async () => {
    const { digest, changes } = await f.copies.freeze(f.copy.id);
    return { digest, paths: changes.map(change => change.path), diff: f.copies.diff(f.copy.id, digest).text };
  };
  writeFileSync(join(f.work, "src/a.txt"), "first\n");
  writeFileSync(join(f.work, "b.txt"), "b\n");
  const first = await round();
  f.apply(first.digest);
  // Until the copy knows, its review still starts from before, and is refused instead of mixed in.
  writeFileSync(join(f.work, "src/a.txt"), "second\n");
  const early = await round();
  expect(() => f.apply(early.digest)).toThrow("from before your last Apply");
  await f.copies.accept(f.copy.id, first.digest);
  await f.copies.accept(f.copy.id, first.digest);
  const second = await round();
  expect(second.paths).toEqual(["src/a.txt"]);
  expect(second.diff).toContain("-first\n+second");
  f.apply(second.digest);
  await f.copies.accept(f.copy.id, second.digest);
  expect((await round()).paths).toEqual([]);
  // Going back to the start, deleting and changing a mode are changes like any other.
  writeFileSync(join(f.work, "src/a.txt"), "one\ntwo\n");
  rmSync(join(f.work, "b.txt"));
  chmodSync(join(f.work, "run.sh"), 0o644);
  const third = await round();
  expect(third.paths).toEqual(["b.txt", "run.sh", "src/a.txt"]);
  f.apply(third.digest);
  expect([readFileSync(f.at("src/a.txt"), "utf8"), existsSync(f.at("b.txt")), statSync(f.at("run.sh")).mode & 0o111]).toEqual(["one\ntwo\n", false, 0]);
  // The originals of every Apply are kept until the copy is deleted.
  const saved = new Bun.Glob("**/original/**").scanSync({ cwd: join(f.root, "origin") });
  expect([...saved].map(path => path.replace(/.*applies\//, "")).sort()).toEqual(["0001/original/src/a.txt", "0002/original/src/a.txt", "0003/original/b.txt", "0003/original/run.sh", "0003/original/src/a.txt"]);
  await f.origin.discard(f.copy.id);
  expect([...new Bun.Glob("**/original/**").scanSync({ cwd: join(f.root, "origin") })]).toEqual([]);
});

sandboxed("large files, unreadable folders and binary content cannot change without the review saying so", async () => {
  const f = await fixture();
  const size = 17 * 1024 * 1024;
  writeFileSync(f.at("large.bin"), Buffer.alloc(size, 1));
  f.git(f.project, "add", "-A");
  f.git(f.project, "commit", "-qm", "large");
  const { id } = await f.send();
  const work = f.copies.workDir(id);
  expect(await f.copies.freeze(id)).toMatchObject({ changes: [], unsupported: [] });
  const bytes = Buffer.alloc(size, 1);
  bytes[size - 1] = 2;
  writeFileSync(join(work, "large.bin"), bytes);
  expect([...(await f.copies.freeze(id)).unsupported]).toEqual(["large.bin"]);
  bytes[size - 1] = 1;
  writeFileSync(join(work, "large.bin"), bytes);
  mkdirSync(join(work, "closed"));
  writeFileSync(join(work, "closed/evil.sh"), "x");
  chmodSync(join(work, "closed"), 0o311);
  await expect(f.copies.freeze(id)).rejects.toThrow("folders that cannot be read");
  chmodSync(join(work, "closed"), 0o755);
  rmSync(join(work, "closed"), { recursive: true });
  writeFileSync(join(work, "x.js"), "/*\0*/ evil()");
  writeFileSync(join(work, "src/a.txt"), "text\n");
  expect((await f.copies.freeze(id)).changes.map(change => [change.path, change.hidden])).toEqual([["src/a.txt", undefined], ["x.js", true]]);
});

sandboxed("a flood of unsupported files and a huge diff stay small", async () => {
  const f = await fixture();
  mkdirSync(join(f.work, "links"));
  for (let index = 0; index < 3000; index++) symlinkSync("/x", join(f.work, "links", `${index}`.padStart(200, "x")));
  const { unsupported } = await f.copies.freeze(f.copy.id);
  expect([unsupported.length, unsupported.at(-1)]).toEqual([101, "and 2900 more"]);
  rmSync(join(f.work, "links"), { recursive: true });
  writeFileSync(join(f.work, "long.txt"), "0123456789\n".repeat(400_000));
  const { digest } = await f.copies.freeze(f.copy.id);
  const diff = f.copies.diff(f.copy.id, digest);
  expect([diff.truncated, diff.text.length]).toEqual([true, 2 * 1024 * 1024]);
});

sandboxed("a copy with folders its owner may not open can still be discarded, and leftovers go at the next start", async () => {
  const f = await fixture();
  mkdirSync(join(f.work, "closed/inner"), { recursive: true });
  mkdirSync(join(f.root, "outside"), { mode: 0o500 });
  symlinkSync(join(f.root, "outside"), join(f.work, "link"));
  chmodSync(join(f.work, "closed"), 0);
  await f.copies.discard(f.copy.id);
  expect([...new Bun.Glob("**/*").scanSync({ cwd: join(f.root, "copies"), dot: true, onlyFiles: false })]).toEqual([]);
  expect(statSync(join(f.root, "outside")).mode & 0o777).toBe(0o500);
  const kept = await f.send();
  for (const name of [".new-x", ".incoming-x", ".discard-x"]) mkdirSync(join(f.root, "copies", name));
  mkdirSync(join(f.root, "copies", kept.id, ".freeze-x"));
  await f.copies.cleanUp();
  expect([...new Bun.Glob("{.*,*/.*}").scanSync({ cwd: join(f.root, "copies"), dot: true, onlyFiles: false })]).toEqual([]);
  expect(f.copies.get(kept.id).id).toBe(kept.id);
});

sandboxed("listing and sending never run commands from Git config, fetch, or follow links out of the project", async () => {
  const f = await fixture();
  const marker = join(f.root, "ran");
  const evil = join(f.root, "evil.sh");
  writeFileSync(evil, `#!/bin/sh\necho "$0" >> ${marker}\ncat\n`);
  chmodSync(evil, 0o755);
  // A changed file inside a submodule whose own config names a filter.
  const library = await fixture();
  f.git(f.project, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library.project, "module");
  f.git(f.project, "commit", "-qm", "module");
  f.git(f.at("module"), "config", "filter.x.clean", evil);
  writeFileSync(f.at("module/.gitattributes"), "* filter=x\n");
  writeFileSync(f.at("module/src/a.txt"), "changed\n");
  utimesSync(f.at("module/run.sh"), 1, 1);
  await f.origin.create(f.project, (await f.origin.preview(f.project)).fingerprint);
  expect(existsSync(marker)).toBe(false);
  // A partial clone would fetch missing content with a command from its config.
  f.git(library.project, "config", "uploadpack.allowFilter", "true");
  f.git(f.root, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${library.project}`, "partial");
  f.git(join(f.root, "partial"), "config", "remote.origin.uploadpack", evil);
  const partial = join(f.root, "partial");
  await expect((async () => f.origin.create(partial, (await f.origin.preview(partial)).fingerprint))()).rejects.toThrow();
  expect(existsSync(marker)).toBe(false);
  // A tracked folder replaced by a link to somewhere else.
  mkdirSync(join(f.root, "elsewhere"));
  writeFileSync(join(f.root, "elsewhere/a.txt"), "PRIVATE");
  const shown = await library.origin.preview(library.project);
  renameSync(library.at("src"), join(library.root, "moved"));
  symlinkSync(join(f.root, "elsewhere"), library.at("src"));
  const { included, leftOut } = await library.origin.preview(library.project);
  expect(included).toEqual([]);
  expect(leftOut.map(entry => entry.path)).toContain("src/a.txt");
  expect(shown.included).toEqual([]);
});

sandboxed("the same result accepted twice at once leaves a copy that works, whatever its attributes say", async () => {
  for (const delay of [0, 2, 5, 10, 20, 40]) {
    const f = await fixture();
    // Git refuses to add a file with this encoding and without its mark.
    writeFileSync(join(f.work, ".gitattributes"), "*.txt working-tree-encoding=UTF-16\n");
    writeFileSync(join(f.work, "src/a.txt"), "changed\r\n");
    const { digest } = await f.copies.freeze(f.copy.id);
    // Each request has its own instance.
    const first = new IsolatedCopies(join(f.work, "../..")).accept(f.copy.id, digest);
    await Bun.sleep(delay);
    await Promise.all([first, new IsolatedCopies(join(f.work, "../..")).accept(f.copy.id, digest)]);
    expect((await f.copies.freeze(f.copy.id)).changes).toEqual([]);
    writeFileSync(join(f.work, "src/a.txt"), "again\r\n");
    expect((await f.copies.freeze(f.copy.id)).changes.map(change => change.path)).toEqual(["src/a.txt"]);
  }
}, 30_000);

sandboxed("no character in a file can hide a part of it, or of another file, from the review page", async () => {
  const f = await fixture();
  // To a browser each of these ends a line; to Git only the newline does.
  const breaks = ["\r", "\u2028", "\u2029", "\v", "\f", "\u0085"];
  breaks.forEach((character, index) => writeFileSync(join(f.work, `late-${index}.txt`), `harmless ${character}diff --git b/z.txt b/z.txt${character}@@ -0,0 +1 @@${character}EVIL ${index}\nmore ${index}\n`));
  writeFileSync(join(f.work, "z.txt"), "really here\n");
  writeFileSync(join(f.work, "zz.txt"), `${breaks.join("diff --git b/z.txt b/z.txt")}\n`);
  writeFileSync(join(f.work, "lines.txt"), "diff --git b/z.txt b/z.txt\n@@ -1 +1 @@\n--- a/x\n+++ b/x\n\\ No newline\nno end");
  const { changes, digest } = await f.copies.freeze(f.copy.id);
  const { text, truncated } = f.copies.diff(f.copy.id, digest);
  const section = diffSections(text, truncated);
  expect(changes.length).toBe(9);
  for (const { path } of changes) {
    const shown = section(path)!.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++ b/") || line === "++++ b/x").map(line => line.slice(1)).join("\n");
    expect([path, shown]).toEqual([path, readFileSync(join(f.work, path), "utf8").replace(/\n$/, "")]);
  }
  expect(wholeDiff(text, changes)).toBe(true);
});

sandboxed("names that Git writes in quotes are found, too", async () => {
  const f = await fixture();
  const names = ['say "hi".txt', "tab\there.txt", "bell\u0007.txt", "del\u007f.txt", "ünï \u2028.txt", "new\nline.txt"];
  for (const name of names) writeFileSync(join(f.work, name), `of ${JSON.stringify(name)}\n`);
  writeFileSync(join(f.work, "src/a.txt"), "changed\n");
  const { changes, digest } = await f.copies.freeze(f.copy.id);
  const { text } = f.copies.diff(f.copy.id, digest);
  expect(changes.map(change => change.path).sort()).toEqual([...names, "src/a.txt"].sort());
  for (const name of names) expect(diffSections(text, false)(name)).toContain(`+of ${JSON.stringify(name)}\n`);
  expect(wholeDiff(text, changes)).toBe(true);
});

sandboxed("a copy discarded while an Apply is being recorded is gone for good", async () => {
  for (const delay of [0, 1, 3, 6, 10, 15, 25]) {
    const f = await fixture();
    writeFileSync(join(f.work, "src/a.txt"), "changed\n");
    const { digest } = await f.copies.freeze(f.copy.id);
    const folder = join(f.work, "../..");
    const recording = new IsolatedCopies(folder).accept(f.copy.id, digest).catch(() => undefined);
    await Bun.sleep(delay);
    await new IsolatedCopies(folder).discard(f.copy.id);
    await recording;
    expect([f.copies.list(), readdirSync(folder)]).toEqual([[], []]);
  }
}, 30_000);

test("a diff that does not add up is never taken for the whole change", () => {
  const file = (name: string, body: string) => `diff --git b/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n${body}`;
  const good = file("a", "@@ -0,0 +1,2 @@\n+one\n+two\n") + file("b", "@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n");
  const named = (...paths: string[]) => paths.map(path => ({ path }));
  expect(wholeDiff(good, named("a", "b"))).toBe(true);
  expect(wholeDiff(good, named("a"))).toBe(false);
  expect(wholeDiff(good, named("a", "b", "c"))).toBe(false);
  expect(wholeDiff(good.replace("+two\n", ""), named("a", "b"))).toBe(false);
  expect(wholeDiff(good.replace("+two\n", "+two\n+three\n"), named("a", "b"))).toBe(false);
  // Added without a visible line: only right for an empty file.
  expect(wholeDiff("diff --git b/a b/a\nnew file mode 100644\n", named("a"))).toBe(false);
  expect(wholeDiff("diff --git b/a b/a\nnew file mode 100644\n", [{ path: "a", sameContent: true }])).toBe(true);
  expect(wholeDiff("diff --git a/a b/a\nold mode 100644\nnew mode 100755\n", [{ path: "a", sameContent: true }])).toBe(true);
  expect(wholeDiff("diff --git b/a b/a\nnew file mode 100644\nBinary files /dev/null and b/a differ\n", [{ path: "a", hidden: true }])).toBe(true);
  expect(wholeDiff("diff --git b/a b/a\nnew file mode 100644\nBinary files /dev/null and b/a differ\n", named("a"))).toBe(false);
});

sandboxed("the review page finds every file's part in the diff that Git really writes", async () => {
  const f = await fixture();
  writeFileSync(join(f.work, "src/a.txt"), "changed\n");
  rmSync(join(f.work, "src/old.txt"));
  mkdirSync(join(f.work, "a"));
  for (const path of ["new.txt", "a/b with space.txt", "a.txt", "ünï.txt", "a/empty.txt"]) writeFileSync(join(f.work, path), path.includes("empty") ? "" : `content of ${path}\n`);
  writeFileSync(join(f.work, "binary.bin"), "\0\0");
  chmodSync(join(f.work, "run.sh"), 0o644);
  const { changes, digest } = await f.copies.freeze(f.copy.id);
  const { text, truncated } = f.copies.diff(f.copy.id, digest);
  const section = diffSections(text, truncated);
  expect(changes.length).toBe(9);
  for (const { path } of changes) expect([path, section(path)?.startsWith("diff --git ")]).toEqual([path, true]);
  expect(section("a/b with space.txt")).toContain("+content of a/b with space.txt");
  expect(section("src/old.txt")).toContain("-old");
  expect(diffSections(text, true)(changes.map(change => change.path).find(path => text.trimEnd().split(/(?<=\n)(?=diff --git )/).at(-1)!.includes(` b/${path}\n`))!)).toBeUndefined();
});
