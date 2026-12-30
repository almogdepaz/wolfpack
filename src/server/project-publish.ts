/**
 * Commit and push of what an owner has applied from an isolated copy, each on its own approval. It runs in the owner's
 * project with the owner's Git identity and logins, but never runs the project's code: what was applied can include
 * hooks, and one press would then let it out of its sandbox. Whatever needs more than that is left to a terminal.
 */
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, constants, accessSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isInsideCopies } from "./copy-location.js";
import { IsolatedCopyError, requireRealParents, sha256, type FileChange } from "./copy-package.js";

const TIMEOUT_MS = 60_000;
const PUSH_TIMEOUT_MS = 5 * 60_000;
const SHOWN_COMMITS = 50;
const MAX_MESSAGE = 20_000;
/** Paths in one command line. */
const BATCH = 200;
const COMMIT_HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
const BUSY = { MERGE_HEAD: "merge", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert", "rebase-merge": "rebase", "rebase-apply": "rebase", "sequencer": "cherry-pick" };
const TERMINAL = "Use Git in a terminal for this one.";

export interface CommitPlan {
  /** What `commit` needs, so nothing is committed that was not shown. */
  readonly state: string;
  readonly branch?: string;
  readonly files: readonly { readonly path: string; readonly kind: "added" | "changed" | "deleted" }[];
  /** Files that also have edits the owner had not committed when the copy was made. */
  readonly own: readonly string[];
  /** Checks of the project that will not run. */
  readonly hooks: readonly string[];
  /** Why it cannot be committed from here. */
  readonly problem?: string;
}
export interface PushPlan {
  readonly state: string;
  readonly to?: string;
  readonly urls: readonly string[];
  /** The remote does not have this branch yet, as far as this machine knows. */
  readonly isNew: boolean;
  readonly commits: readonly { readonly id: string; readonly subject: string }[];
  readonly more: number;
  readonly hooks: readonly string[];
  readonly problem?: string;
}

class Refused extends Error {}
const refuse = (reason: string): never => { throw new Refused(reason); };
/** Addresses in Git's messages and settings can hold a password. */
const withoutLogin = (text: string) => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1");
const names = (paths: readonly string[]) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`;
const list = (text: string) => text.split("\0").filter(Boolean);

interface Result { readonly code: number; readonly out: string; readonly error: string }

export class ProjectPublish {
  /** `changes`: everything applied from one copy, oldest first. `dirty`: what was uncommitted when the copy was made, if that is known. */
  constructor(private readonly projectDir: string, private readonly changes: readonly FileChange[], private readonly dirty: readonly string[] | undefined, private readonly env: Record<string, string> = {}) {
    if (!isAbsolute(projectDir) || isInsideCopies(projectDir)) throw new IsolatedCopyError("This is not a project of yours.");
  }

  async commitPlan(): Promise<CommitPlan> { return (await this.inspect()).plan; }

  /** `head` belongs to this plan: a commit made since must not end up under ours unseen. */
  private async inspect(): Promise<{ plan: CommitPlan; head: string }> {
    const hooks: string[] = [];
    let files: CommitPlan["files"] = [], own: string[] = [], branch: string | undefined, head = "";
    try {
      ({ branch, head } = await this.position());
      const found = await this.uncommitted();
      files = found.map(({ path, kind }) => ({ path, kind }));
      hooks.push(...await this.activeHooks(COMMIT_HOOKS));
      own = found.filter(entry => entry.own).map(({ path }) => path);
      const edited = found.filter(entry => !entry.asApplied).map(({ path }) => path);
      if (edited.length) refuse(`${names(edited)} changed since it was applied. ${TERMINAL}`);
      const filtered = await this.filtered(files.filter(({ kind }) => kind !== "deleted").map(({ path }) => path));
      if (filtered.length) refuse(`${names(filtered)} uses a Git filter, which can run a program of the project. ${TERMINAL}`);
      return { plan: { state: this.fingerprint(["commit", head, branch, found.map(({ path, after, mode }) => [path, after, mode])]), branch, files, own, hooks }, head };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return { plan: { state: "", ...(branch && { branch }), files, own, hooks, problem: error.message }, head };
    }
  }

  async commit(state: string, message: string): Promise<{ commit: string; branch: string }> {
    const text = message.replace(/\r\n?/g, "\n").trim();
    if (!text || text.includes("\0") || text.length > MAX_MESSAGE) throw new IsolatedCopyError("Write a commit message first.");
    const { plan, head } = await this.inspect();
    if (plan.problem) throw new IsolatedCopyError(plan.problem);
    if (!plan.files.length) throw new IsolatedCopyError("There is nothing to commit.");
    if (plan.state !== state) throw new IsolatedCopyError("The project changed since this list was shown. Look at it again.");
    const paths = plan.files.map(({ path }) => path);
    const temp = mkdtempSync(join(tmpdir(), "wp-commit-"));
    try {
      // An index of its own, so the owner's staged files are neither committed nor lost.
      const index = { GIT_INDEX_FILE: join(temp, "index") };
      await this.must(["read-tree", head], "Could not prepare the commit.", index);
      for (const batch of this.batches(paths)) await this.must(["add", "-A", "-f", "--", ...batch], "Could not prepare the commit.", index);
      const tree = (await this.must(["write-tree"], "Could not prepare the commit.", index)).trim();
      // Read after Git has: an edit in between is in neither or refused.
      if ((await this.uncommitted()).some(entry => !entry.asApplied)) throw new IsolatedCopyError("A file changed just now. Nothing was committed; look at it again.");
      const committed = list(await this.must(["diff-tree", "-r", "-z", "--name-only", "--no-renames", head, tree], "Could not check the commit."));
      if (committed.some(path => !paths.includes(path)) || !committed.length) throw new IsolatedCopyError("The commit would not be what was shown. Nothing was committed.");
      const sign = (await this.git(["config", "--type=bool", "--get", "commit.gpgSign"])).out.trim() === "true";
      const made = await this.git(["commit-tree", tree, "-p", head, ...(sign ? ["-S"] : []), "-F", "-"], {}, `${text}\n`);
      if (made.code !== 0) {
        throw new IsolatedCopyError(sign ? `Git could not sign the commit. Nothing was committed. ${TERMINAL}`
          : /user\.name|user\.email|identity|ident name/i.test(made.error) ? "Git does not know your name and email on this machine. Set user.name and user.email, then try again." : "Git could not make the commit.", { cause: withoutLogin(made.error).slice(0, 500) });
      }
      const commit = made.out.trim();
      const moved = await this.git(["update-ref", "-m", `commit: ${text.split("\n")[0]}`, `refs/heads/${plan.branch}`, commit, head]);
      if (moved.code !== 0) throw new IsolatedCopyError("The branch changed just now. Nothing was committed; look at it again.", { cause: moved.error.slice(0, 500) });
      // Only the owner's view of these files; the commit is made, whatever happens here.
      for (const batch of this.batches(paths)) await this.git(["reset", "-q", "--", ...batch]);
      return { commit: commit.slice(0, 12), branch: plan.branch! };
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }

  async pushPlan(): Promise<PushPlan> { return (await this.inspectPush()).plan; }

  private async inspectPush(): Promise<{ plan: PushPlan; head: string; remote: string; ref: string }> {
    let to: string | undefined, urls: string[] = [];
    const empty = { isNew: false, commits: [], more: 0, hooks: [] as string[] };
    try {
      const { head, remote, ref, urls: found, known } = await this.destination(value => { to = value.to; urls = value.urls; });
      const range = known ? [`${known}..${head}`] : [head, "--not", `--remotes=${remote}`];
      const commits = list(await this.must(["log", "-z", "--format=%h%x09%s", `--max-count=${SHOWN_COMMITS}`, ...range, "--"], "Could not list the commits."))
        .map(line => { const at = line.indexOf("\t"); return { id: line.slice(0, at), subject: line.slice(at + 1) }; });
      const count = Number(await this.must(["rev-list", "--count", ...range, "--"], "Could not count the commits."));
      return { head, remote, ref, plan: { state: this.fingerprint(["push", head, remote, ref, found, known]), to, urls, isNew: !known, commits, more: count - commits.length, hooks: await this.activeHooks(["pre-push"]) } };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return { head: "", remote: "", ref: "", plan: { ...empty, state: "", ...(to && { to }), urls, problem: error.message } };
    }
  }

  async push(state: string): Promise<{ to: string; pushed: number }> {
    const { plan, head, remote, ref } = await this.inspectPush();
    if (plan.problem) throw new IsolatedCopyError(plan.problem);
    if (plan.state !== state) throw new IsolatedCopyError("The project changed since this list was shown. Look at it again.");
    const pushed = plan.commits.length + plan.more;
    if (!pushed && !plan.isNew) throw new IsolatedCopyError("There is nothing to push.");
    // Nobody can answer a question of ssh either; an ssh command of the owner's own stays as it is.
    const own = process.env.GIT_SSH_COMMAND ?? (await this.git(["config", "--get", "core.sshCommand"])).out.trim();
    const ssh: Record<string, string> = { GIT_SSH_COMMAND: own || "ssh -o BatchMode=yes" };
    // This exact commit, to this exact branch. Without a plus sign Git refuses to replace anything there.
    const { code, error, out } = await this.git(["-c", "push.followTags=false", "push", "--porcelain", "--no-verify", "--recurse-submodules=no", "--", remote, `${head}:${ref}`], ssh, undefined, PUSH_TIMEOUT_MS);
    if (code === 0) return { to: plan.to!, pushed };
    const said = withoutLogin(`${out}\n${error}`);
    const cause = said.replace(/\s+/g, " ").slice(-500);
    if (/non-fast-forward|fetch first/i.test(said)) throw new IsolatedCopyError(`${plan.to} has commits that you do not have. Get them in a terminal (git pull), then push again.`, { cause });
    if (/could not read (Username|Password)|Authentication failed|Permission denied|publickey|terminal prompts disabled|Host key/i.test(said)) {
      throw new IsolatedCopyError(`Git could not push: Wolfpack's service cannot sign in to ${plan.urls[0]}. Your commit is safe. Push in a terminal.`, { cause });
    }
    // The first words of the server itself, for example about a protected branch.
    const remoteSaid = said.split("\n").flatMap(line => /^remote:\s*(error:\s*)?(\S.*)$/.exec(line)?.[2] ?? []).find(line => /[a-z]/i.test(line));
    throw new IsolatedCopyError(`Git could not push. Your commit is safe.${remoteSaid ? ` The server said: ${remoteSaid.slice(0, 200)}` : ` ${TERMINAL}`}`, { cause });
  }

  /** The branch and its commit, unless the owner is in the middle of something. */
  private async position(): Promise<{ branch: string; head: string }> {
    const paths = (await this.must(["rev-parse", ...Object.keys(BUSY).flatMap(name => ["--git-path", name])], "Could not read the project's Git repository.")).split("\n");
    const busy = Object.values(BUSY).find((_, index) => existsSync(join(isAbsolute(paths[index]!) ? "/" : this.projectDir, paths[index]!)));
    if (busy) refuse(`The project is in the middle of a ${busy}. Finish it first.`);
    const branch = (await this.git(["symbolic-ref", "-q", "--short", "HEAD"])).out.trim();
    if (!branch) refuse(`The project is not on a branch. ${TERMINAL}`);
    return { branch, head: (await this.must(["rev-parse", "--verify", "HEAD^{commit}"], "The project has no commit yet.")).trim() };
  }

  /** Applied files whose content is not in HEAD yet, each at its last applied state. */
  private async uncommitted() {
    const latest = new Map<string, { after?: string; mode?: number; seen: Set<string | null> }>();
    for (const { path, before, after, mode } of this.changes) {
      const seen = latest.get(path)?.seen ?? new Set();
      seen.add(before).add(after ?? null);
      latest.set(path, { after, mode, seen });
    }
    const paths = [...latest.keys()].sort();
    const inHead = new Set<string>();
    for (const batch of this.batches(paths)) for (const line of list(await this.must(["ls-tree", "-z", "HEAD", "--", ...batch], "Could not read the last commit."))) {
      inHead.add(line.slice(line.indexOf("\t") + 1));
    }
    // With the project's own line endings, so a file that only Git stores differently is not a change.
    const dirty = new Set<string>();
    for (const batch of this.batches(paths)) for (const path of list(await this.must(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored=no", "--", ...batch], "Could not compare the applied files."))) dirty.add(path.slice(3));
    const found: { path: string; kind: "added" | "changed" | "deleted"; after?: string; mode?: number; asApplied: boolean; own: boolean }[] = [];
    for (const path of paths) {
      const { after, mode, seen } = latest.get(path)!;
      const committed = inHead.has(path);
      const now = this.fileNow(path);
      const asApplied = now === undefined ? after === undefined : now.hash === after && now.executable === (mode === 0o755);
      if (!dirty.has(path) && (asApplied || committed === !!now)) continue;
      // Not when the owner has committed that edit since: then HEAD has a content that Apply had started from.
      const own = this.dirty?.includes(path) !== false && !seen.has(await this.headHash(path, committed));
      found.push({ path, kind: after === undefined ? "deleted" : committed ? "changed" : "added", after, mode, asApplied, own });
    }
    return found;
  }

  private async headHash(path: string, exists: boolean): Promise<string | null> {
    if (!exists) return null;
    const proc = this.spawn(["cat-file", "blob", `HEAD:${path}`], {}, undefined, TIMEOUT_MS);
    return sha256(Buffer.from(await new Response(proc.stdout).arrayBuffer()));
  }

  private fileNow(path: string): { hash: string; executable: boolean } | undefined {
    try { requireRealParents(this.projectDir, path); } catch { return { hash: "", executable: false }; }
    const full = join(this.projectDir, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) return undefined;
    return stat.isFile() ? { hash: sha256(readFileSync(full)), executable: (stat.mode & 0o100) !== 0 } : { hash: "", executable: false };
  }

  private async filtered(paths: readonly string[]): Promise<string[]> {
    const found: string[] = [];
    for (const batch of this.batches(paths)) {
      const values = (await this.must(["check-attr", "-z", "filter", "--", ...batch], "Could not read the project's Git attributes.")).split("\0");
      for (let index = 0; index + 2 < values.length; index += 3) if (!["unspecified", "unset"].includes(values[index + 2]!)) found.push(values[index]!);
    }
    return found;
  }

  /** The project's own checks that Git would have run. */
  private async activeHooks(kinds: readonly string[]): Promise<string[]> {
    // Without our override, which is what makes them not run.
    const folder = (await this.git(["rev-parse", "--git-path", "hooks"], {}, undefined, TIMEOUT_MS, false)).out.trim();
    if (!folder) return [];
    const full = isAbsolute(folder) ? folder : join(this.projectDir, folder);
    return kinds.filter(kind => { try { accessSync(join(full, kind), constants.X_OK); return statSync(join(full, kind)).isFile(); } catch { return false; } });
  }

  private async destination(found: (value: { to: string; urls: string[] }) => void) {
    const { branch, head } = await this.position();
    const setting = async (...args: string[]) => (await this.git(["config", ...args])).out.trim();
    const upstream = await setting("--get", `branch.${branch}.remote`);
    const remotes = (await this.git(["remote"])).out.split("\n").filter(Boolean);
    const remote = await setting("--get", `branch.${branch}.pushRemote`) || await setting("--get", "remote.pushDefault") || upstream || (remotes.length === 1 ? remotes[0]! : remotes.includes("origin") ? "origin" : "");
    if (!remote || !remotes.includes(remote)) refuse(remotes.length ? `Git does not know which remote this branch goes to. ${TERMINAL}` : "This project has no remote to push to.");
    const ref = `refs/heads/${branch}`;
    const urls = (await this.must(["remote", "get-url", "--push", "--all", remote], "Could not read the remote's address.")).split("\n").filter(Boolean).map(withoutLogin);
    const to = `${remote}/${branch}`;
    found({ to, urls });
    // Where Git itself would stop and ask, or do more than this page shows.
    if (upstream === remote && await setting("--get", `branch.${branch}.merge`) !== ref) refuse(`This branch belongs to one with a different name on ${remote}. ${TERMINAL}`);
    if (await setting("--type=bool", "--get", `remote.${remote}.mirror`) === "true") refuse(`${remote} is a mirror: a push would replace all of it. ${TERMINAL}`);
    // Its files travel with a hook, which does not run here.
    if ((await this.git(["grep", "-q", "filter=lfs", "HEAD", "--", ":(glob)**/.gitattributes"], { GIT_LITERAL_PATHSPECS: "0" })).code === 0) refuse(`This project uses Git LFS. ${TERMINAL}`);
    const known = (await this.git(["rev-parse", "-q", "--verify", `refs/remotes/${remote}/${branch}`])).out.trim();
    return { head, remote, ref, urls, to, known };
  }

  private fingerprint(value: unknown): string { return sha256(JSON.stringify([this.projectDir, value])); }

  private batches(paths: readonly string[]): string[][] {
    return Array.from({ length: Math.ceil(paths.length / BATCH) }, (_, index) => paths.slice(index * BATCH, (index + 1) * BATCH));
  }

  private async must(args: string[], failure: string, env: Record<string, string> = {}): Promise<string> {
    const { code, out, error } = await this.git(args, env);
    if (code !== 0) throw new IsolatedCopyError(failure, { cause: withoutLogin(error).slice(0, 500) });
    return out;
  }

  private filters: Promise<string[]> | undefined;
  /** Settings that turn off every filter program, also for files this commit does not touch. */
  private noFilters(): Promise<string[]> {
    return this.filters ??= (async () => {
      const proc = this.spawn(["config", "--includes", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], {}, undefined, TIMEOUT_MS);
      const keys = [...new Set(list(await new Response(proc.stdout).text()))];
      return keys.flatMap(key => ["-c", `${key}=${key.endsWith(".required") ? "false" : ""}`]);
    })();
  }

  private async git(args: string[], env: Record<string, string> = {}, input?: string, timeout = TIMEOUT_MS, override = true): Promise<Result> {
    const proc = this.spawn([...await this.noFilters(), ...args], env, input, timeout, override);
    const [code, out, error] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, out, error };
  }

  private spawn(args: string[], env: Record<string, string>, input: string | undefined, timeout: number, override = true) {
    const inherited = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("GIT_")));
    return Bun.spawn(["git", "--no-pager", "--no-optional-locks", ...(override ? ["-c", "core.hooksPath=/dev/null"] : []), "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.quotePath=false", "-C", this.projectDir, ...args], {
      cwd: "/", stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL",
      // Nobody can answer a question here, so Git must fail instead of asking.
      env: { HOME: homedir(), ...inherited, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", GIT_EDITOR: "false", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C", ...this.env, ...env },
    });
  }
}
