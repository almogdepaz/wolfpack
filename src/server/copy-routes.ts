import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { AGENT_KIND } from "../agent-kind.js";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadConfig, WOLFPACK_DIR } from "../config.js";
import { browserOrigin } from "./chatgpt-settings.js";
import { piModels, type PiModelList } from "./pi-models.js";
import { issueJwt } from "../jwt-issue.js";
import { createLogger, errMsg } from "../log.js";
import { canonicalTailnetOrigin, classifyMachineHandshakeForOrigin } from "../tailnet-machine-contract.js";
import type { ServerContext } from "./context.js";
import { installDependencies } from "./copy-dependencies.js";
import { canHoldCopies, copiesRoot, isInsideCopies } from "./copy-location.js";
import { availableSkills, chooseSkills, chosenSkills } from "./copy-skills.js";
import { COPY_LIMITS, IsolatedCopyError, MACHINE_NAME, sha256, START } from "./copy-package.js";
import { DEV_DIR } from "./dev-dir.js";
import { DuplicateSessionError } from "./backend-contract.js";
import { hasOnlyKeys, json, parseObjectBody } from "./http.js";
import { IsolatedCopies } from "./isolated-copy.js";
import { loadSettings } from "./project-settings-routes.js";
import { ProjectSnapshots, StaleResult } from "./project-snapshot.js";
import { projectDirectoryHttpStatus, resolveExistingProjectSelection } from "./project-selection.js";
import { RestrictedPiError } from "./restricted-pi.js";
import type { RouteHandler } from "./route-handler.js";
import { isValidSessionName } from "../validation.js";

const log = createLogger("server");
const PACKAGE_TYPE = "application/octet-stream";
const MAX_PACKAGE_BYTES = COPY_LIMITS.historyBytes + COPY_LIMITS.totalBytes + 16 * 1024 * 1024;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 8_000;
const NO_CONTENT = sha256("");
const STOP_TIMEOUT_MS = 10_000;

const AUTOMATIC_FOLDERS = /(^|\/)(\.github|\.gitlab|\.circleci|\.husky|\.githooks|hooks|\.claude|\.codex|\.cursor|\.gemini|\.pi|\.agents|\.vscode|\.idea|\.zed|\.devcontainer|\.cargo|\.yarn|\.mvn|gradle)\//i;
const AUTOMATIC_NAMES = new RegExp(`^(${[
  // Packages and builds
  "package\\.json", "bun\\.lockb?", "package-lock\\.json", "npm-shrinkwrap\\.json", "yarn\\.lock", "pnpm-(lock|workspace)\\.ya?ml", "\\.pnpmfile\\.c?js", "\\.yarnrc(\\.yml)?", "bunfig\\.toml", "\\.npmrc",
  "(gnu)?makefile(\\..*)?", ".*\\.mk", "justfile", "\\.justfile", "taskfile\\.ya?ml", "cmakelists\\.txt", "build\\.rs", "cargo\\.(toml|lock)", "gradlew(\\.bat)?", ".*\\.gradle(\\.kts)?", "mvnw(\\.cmd)?", "pom\\.xml", "gemfile(\\.lock)?", "rakefile", ".*\\.gemspec", "podfile",
  "setup\\.(py|cfg)", "pyproject\\.toml", "conftest\\.py", "sitecustomize\\.py", "tox\\.ini", "noxfile\\.py", "pytest\\.ini", "requirements.*\\.txt", "uv\\.lock", "poetry\\.lock", "go\\.(mod|sum)", "composer\\.(json|lock)", "package\\.swift",
  // Containers, CI and environments
  "(docker|container)file.*", "(docker-)?compose.*\\.ya?ml", "jenkinsfile", "\\.gitlab-ci\\.yml", "\\.travis\\.yml", "azure-pipelines\\.yml", "\\.envrc", "\\.env.*", "\\.?mise\\.toml", "\\.tool-versions", "flake\\.(nix|lock)", "shell\\.nix", "default\\.nix", "vagrantfile", "procfile",
  // Git, editors and agents
  "\\.gitattributes", "\\.gitmodules", "\\.pre-commit-config\\.ya?ml", "\\.?lefthook.*\\.ya?ml", "\\.mcp\\.json", "\\.editorconfig", "agents.*\\.md", "claude.*\\.md", "gemini\\.md", "\\.cursorrules", "\\.windsurfrules", ".*\\.code-workspace",
  // Scripts and tool settings that are code
  ".*\\.(sh|bash|zsh|fish|bat|cmd|ps1)", ".*\\.config\\.[cm]?[jt]s", "\\..*rc\\.[cm]?js", "\\..*rc(\\.(json|ya?ml))?", "(gulp|grunt)file\\..*",
].join("|")})$`, "i");

/** Files that tools run or obey without being asked, so a reviewer should read them first. Never complete. */
export function runsAutomatically(path: string, mode?: number): boolean {
  return mode === 0o755 || AUTOMATIC_FOLDERS.test(path) || AUTOMATIC_NAMES.test(basename(path));
}

/** Cleanup must not turn a finished request into a failed one. */
function removeFile(file: string): void {
  try { rmSync(file, { force: true }); } catch (error) { log.warn("could not remove a transfer file", { file, error: errMsg(error) }); }
}

/** The request may have reached the other machine; its outcome is unknown. */
class NoAnswer extends IsolatedCopyError {}

export interface CopyRouteOptions {
  readonly origin?: ProjectSnapshots;
  readonly copies?: IsolatedCopies;
  /** Turns a machine name into its verified address. */
  readonly address?: (machine: string) => Promise<string>;
  /** This machine's own Tailscale name, so the copy can say where it came from. */
  readonly self?: () => string | undefined;
  readonly install?: (workDir: string) => ReturnType<typeof installDependencies>;
  /** The opt-in in Settings. */
  readonly enabled?: () => boolean;
  readonly models?: () => Promise<PiModelList[]>;
}

const projectSnapshots = () => new ProjectSnapshots(join(WOLFPACK_DIR, "copy-origin"));

/**
 * What a crash left: part of an Apply in a project, temporary files, half-deleted copies. Only once this
 * server owns its port: another running server may be in the middle of the same work.
 */
export async function recoverCopies(devDir: string = DEV_DIR, origin = projectSnapshots()): Promise<void> {
  for (const id of origin.started()) {
    try { origin.settle(id); } catch (error) { log.error("could not undo an interrupted Apply", { id, error: errMsg(error) }); }
  }
  await origin.cleanUp();
  await new IsolatedCopies(copiesRoot(devDir)).cleanUp();
}

const publishing = new Set<string>();

async function tailnetAddress(machine: string): Promise<string> {
  // This machine's own verified name supplies the tailnet; the request supplies only the first label.
  const own = canonicalTailnetOrigin(loadConfig()?.tailscaleHostname);
  if (!own) throw new IsolatedCopyError("This machine has no Tailscale name. Run wolfpack setup.");
  const target = canonicalTailnetOrigin([machine, ...new URL(own).hostname.split(".").slice(1)].join("."));
  if (!target) throw new IsolatedCopyError("Invalid machine name.");
  const jwt = issueJwt();
  const handshake: unknown = await fetch(`${target}/api/machine`, {
    redirect: "error", signal: AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS), headers: jwt ? { Authorization: `Bearer ${jwt}` } : {},
  }).then(response => response.ok ? response.json() : undefined).catch(() => undefined);
  if (classifyMachineHandshakeForOrigin(target, handshake).kind !== "ready") throw new IsolatedCopyError(`Could not reach Wolfpack on ${machine}.`);
  return target;
}

/**
 * Isolated copies over HTTP. The project's machine previews, sends and applies; the copy's machine
 * receives, freezes and hands out results. Only the project's machine starts a transfer, so the copy's
 * machine never needs a way in. Same authentication as every other Wolfpack API, no extra layer.
 */
export function createCopyRoutes(ctx: Pick<ServerContext, "devDir"> & Partial<Pick<ServerContext, "backend" | "copyAsks" | "sessionCascade">>, options: CopyRouteOptions = {}): Record<string, RouteHandler> {
  // Read the context only while handling a request: routes are also built when the module loads, and
  // touching the default context then would start the broker connection.
  const devDir = () => ctx.devDir ?? DEV_DIR;
  const root = () => copiesRoot(devDir());
  const origin = options.origin ?? projectSnapshots();
  const hosted = () => options.copies ?? new IsolatedCopies(root());
  const address = options.address ?? tailnetAddress;
  const self = options.self ?? (() => loadConfig()?.tailscaleHostname?.split(".")[0]?.toLowerCase());
  const install = options.install ?? installDependencies;
  const enabled = options.enabled ?? (() => loadSettings().isolatedCopies === true);
  const models = options.models ?? (() => piModels());
  /** While off, no copy and no session in one starts. Reviewing, applying and discarding go on. */
  const requireEnabled = () => { if (!enabled()) throw new IsolatedCopyError("Isolated copies are turned off on this machine. Turn them on in Settings."); };
  /** Live sessions of a copy from the broker's own table; the identity cache forgets a session before it has ended. */
  const sessionsIn = async (folder: string) => (await ctx.backend?.listSessionFacts() ?? []).flatMap(({ alive, identity }) => alive && identity?.projectPath === folder ? [identity] : []);
  let receiving = false;

  const receive = async (write: (file: string) => Promise<void>) => {
    if (!canHoldCopies) throw new IsolatedCopyError("Isolated copies run only on Linux and macOS.");
    requireEnabled();
    if (receiving) throw new IsolatedCopyError("Another copy is being prepared on this machine. Try again shortly.");
    receiving = true;
    const file = join(root(), `.incoming-${crypto.randomUUID()}`);
    try {
      mkdirSync(root(), { recursive: true, mode: 0o700 });
      await write(file);
      const copies = hosted();
      const { id } = await copies.create(file);
      // The copy exists now, so nothing after this may fail the request: the project's machine would forget it.
      return { id, dependencies: await install(copies.workDir(id)).catch(() => "failed" as const) };
    } finally { receiving = false; removeFile(file); }
  };

  /** Pi or a shell in an existing copy. */
  const openSession = async (body: Record<string, unknown>, cmd: string, piModel?: { provider: string; model: string }) => {
    requireEnabled();
    const copies = hosted();
    const { id, project } = copies.get(text(body.id));
    const chosen = text(body.name);
    if (chosen && !isValidSessionName(chosen)) throw new IsolatedCopyError("Use letters, numbers, hyphens and underscores for the session name.");
    const backend = ctx.backend;
    if (!backend) throw new IsolatedCopyError("Sessions are unavailable on this machine.");
    const label = project.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
    const base = chosen || `${label}-${piModel ? "copy" : "shell"}-${id.slice(0, 4)}`;
    const names = new Set(await backend.list());
    if (chosen && names.has(chosen)) throw new IsolatedCopyError("A session with this name exists. Choose another name.");
    let name = base;
    for (let number = 2; names.has(name); number++) name = `${base}-${number}`;
    try {
      const created = await backend.createSession(name, copies.workDir(id), cmd, () => ({ agentCmd: cmd }), { agentKind: cmd, restricted: true, ...(piModel && { piModel }) });
      return { session: name, sessionId: created.wolfpackSessionId };
    } catch (error) {
      if (error instanceof RestrictedPiError) throw new IsolatedCopyError(error.message);
      if (error instanceof DuplicateSessionError) throw new IsolatedCopyError("A session with this name exists. Try again.");
      throw error;
    }
  };

  const post = async (machine: string, route: string, body: BodyInit, type: string) => {
    const jwt = issueJwt();
    const target = await address(machine);
    const response = await fetch(`${target}${route}`, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      headers: { "Content-Type": type, ...(jwt && { Authorization: `Bearer ${jwt}` }) },
    }).catch((error: unknown) => { throw new NoAnswer(`The connection to ${machine} failed.`, { cause: errMsg(error) }); });
    if (response.ok) return response;
    // Only Wolfpack itself refusing (4xx) proves that nothing was done; a gateway error does not.
    if (response.status >= 500 || response.status < 400) throw new NoAnswer(`${machine} did not confirm (HTTP ${response.status}).`);
    const reason: unknown = await response.json().then(value => (value as Record<string, unknown>).error, () => undefined);
    throw new IsolatedCopyError(typeof reason === "string" ? `${machine}: ${reason.slice(0, 500)}` : `${machine} refused the request (HTTP ${response.status}). It may need a newer Wolfpack.`);
  };

  const guarded = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): RouteHandler => async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try { await handler(req, res); } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      if (!(error instanceof IsolatedCopyError)) log.error("isolated copy request failed", { route: req.url, error: errMsg(error) });
      json(res, { error: error instanceof IsolatedCopyError ? error.message : "The isolated copy request failed. See the server log." }, 409);
    }
  };
  const command = (keys: readonly string[], handler: (body: Record<string, unknown>, res: ServerResponse) => Promise<void>) => guarded(async (req, res) => {
    const body = await parseObjectBody(req, res);
    if (!body) return;
    if (!hasOnlyKeys(body, new Set(keys)) || Object.values(body).some(value => typeof value !== "string")) return json(res, { error: "Invalid isolated copy request." }, 400);
    await handler(body, res);
  });
  /** One commit or push at a time in a project, also from two tabs. */
  const inProject = async <T>(id: string, action: () => Promise<T>): Promise<T> => {
    const { projectDir } = origin.get(id);
    if (publishing.has(projectDir)) throw new IsolatedCopyError("Another commit or push of this project is still running.");
    publishing.add(projectDir);
    try { return await action(); } catch (error) {
      if (error instanceof IsolatedCopyError && error.cause) log.warn("commit or push failed", { id, error: error.message, said: String(error.cause) });
      throw error;
    } finally { publishing.delete(projectDir); }
  };
  const text = (value: unknown) => typeof value === "string" ? value : "";
  const project = (body: Record<string, unknown>, res: ServerResponse) => {
    const selection = resolveExistingProjectSelection({
      ...(body.project !== undefined && { project: text(body.project) }), ...(body.projectDir !== undefined && { projectDir: text(body.projectDir) }),
    }, devDir());
    if (!selection.ok) { json(res, { error: selection.error }, projectDirectoryHttpStatus(selection.code)); return undefined; }
    if (isInsideCopies(selection.value.projectDir)) throw new IsolatedCopyError("This folder is already an isolated copy.");
    return selection.value.projectDir;
  };
  const machineOf = (body: Record<string, unknown>) => {
    if (body.machine === undefined) return undefined;
    if (!MACHINE_NAME.test(text(body.machine))) throw new IsolatedCopyError("Invalid machine name.");
    return text(body.machine);
  };

  return {
    // ── The project's machine ──
    "POST /api/copies/preview": command(["project", "projectDir"], async (body, res) => {
      const dir = project(body, res);
      if (dir) json(res, await origin.preview(dir));
    }),
    "POST /api/copies/create": command(["project", "projectDir", "fingerprint", "machine"], async (body, res) => {
      const machine = machineOf(body);
      const dir = project(body, res);
      if (!dir) return;
      const from = self();
      if (machine && !(from && MACHINE_NAME.test(from))) throw new IsolatedCopyError("This machine has no Tailscale name. Run wolfpack setup.");
      const { snapshot, file } = await origin.create(dir, text(body.fingerprint), machine && from ? { machine, from } : undefined);
      try {
        const made = machine
          ? await (await post(machine, "/api/copies/receive", Bun.file(file), PACKAGE_TYPE)).json().catch(() => { throw new NoAnswer(`${machine} sent an incomplete answer.`); }) as Awaited<ReturnType<typeof receive>>
          : await receive(async target => { await Bun.write(target, Bun.file(file)); });
        if (made?.id !== snapshot.id) throw new NoAnswer(`${machine ?? "This machine"} sent an unexpected answer.`);
        log.info("isolated copy created", { id: snapshot.id, machine: machine ?? "local", dependencies: made.dependencies });
        json(res, { id: snapshot.id, commit: snapshot.commit, dependencies: made.dependencies });
      } catch (error) {
        // No answer does not mean no copy. Keep the record, so a copy that was made can still be applied.
        if (error instanceof NoAnswer) throw new IsolatedCopyError(`${error.message} The copy may still have been made: check the list on ${machine} before trying again.`);
        await origin.discard(snapshot.id);
        throw error;
      } finally { removeFile(file); }
    }),
    "POST /api/copies/apply": command(["id", "digest"], async (body, res) => {
      const [id, digest] = [text(body.id), text(body.digest)];
      const { machine, projectDir } = origin.get(id);
      // A hostile agent working on the live files could swap folders for links while Apply writes.
      const sessions = Object.values(await ctx.backend?.listIdentities?.() ?? {});
      if (sessions.some(session => session.restricted && (session.projectPath === projectDir || projectDir.startsWith(`${session.projectPath}/`) || session.projectPath.startsWith(`${projectDir}/`)))) {
        throw new IsolatedCopyError("Restricted Pi is working on this project's live files. Stop that session, then apply.");
      }
      const received = origin.incoming(id);
      try {
        if (machine) {
          const response = await post(machine, "/api/copies/result", JSON.stringify({ id, digest }), "application/json");
          await save(Readable.fromWeb(response.body as never), received);
        }
        const tell = async (revision: string) => {
          if (machine) await post(machine, "/api/copies/accept", JSON.stringify({ id, digest: revision }), "application/json");
          else await hosted().accept(id, revision);
        };
        let outcome: ReturnType<ProjectSnapshots["apply"]>;
        try { outcome = origin.apply(id, machine ? received : hosted().resultFile(id, digest), digest); } catch (error) {
          // Telling the copy's machine about the last Apply failed then; do it now, so the next review is right.
          if (error instanceof StaleResult) await tell(origin.revision(id));
          throw error;
        }
        log.info("isolated copy applied", { id, digest, ...outcome });
        await tell(digest).catch((error: unknown) => log.warn("the copy does not know about this Apply yet", { id, error: errMsg(error) }));
        json(res, outcome);
      } finally { removeFile(received); }
    }),
    // Each on its own press. `only: "plan"` says what would happen; `state` from there is what the press approves.
    "POST /api/copies/commit": command(["id", "only", "state", "message"], async (body, res) => {
      const id = text(body.id);
      if (body.only === "plan") return json(res, await origin.publisher(id).commitPlan());
      const done = await inProject(id, () => origin.publisher(id).commit(text(body.state), text(body.message)));
      log.info("applied changes committed", { id, ...done });
      json(res, done);
    }),
    "POST /api/copies/push": command(["id", "only", "state"], async (body, res) => {
      const id = text(body.id);
      if (body.only === "plan") return json(res, await origin.publisher(id).pushPlan());
      const done = await inProject(id, () => origin.publisher(id).push(text(body.state)));
      log.info("commits pushed", { id, ...done });
      json(res, done);
    }),
    "POST /api/copies/note": command(["id"], async (body, res) => json(res, { note: origin.note(text(body.id)) })),
    "POST /api/copies/forget": command(["id"], async (body, res) => { await origin.discard(text(body.id)); json(res, { ok: true }); }),

    // ── The copy's machine ──
    "GET /api/copies": guarded(async (_req, res) => {
      const copies = hosted();
      const sessions = Object.values(await ctx.backend?.listIdentities?.() ?? {});
      const supported = canHoldCopies;
      const working = new Set((ctx.backend?.restrictedPlanAccess?.() ?? []).flatMap(access => access.working ? [access.sessionId] : []));
      json(res, { supported, enabled: supported && enabled(), copies: copies.list().map(({ id, project, from, createdAt }) => {
        const folder = copies.workDir(id);
        const inside = sessions.filter(candidate => candidate.projectPath === folder);
        const shells = inside.filter(candidate => candidate.agentKind === AGENT_KIND.SHELL.id).map(shell => ({ name: shell.wolfpackSessionName, id: shell.wolfpackSessionId }));
        const session = inside.find(candidate => candidate.agentKind !== AGENT_KIND.SHELL.id);
        return { id, project, from, createdAt, skills: chosenSkills(folder), ...(shells.length && { shells }), ...(session && { session: { name: session.wolfpackSessionName, id: session.wolfpackSessionId, working: working.has(session.wolfpackSessionId) },
          ask: ctx.copyAsks?.list(folder).find(ask => ask.state === "waiting" || ask.state === "working") }) };
      }) });
    }),
    "POST /api/copies/receive": guarded(async (req, res) => {
      if (req.headers["content-type"] !== PACKAGE_TYPE) return json(res, { error: "Invalid isolated copy request." }, 415);
      json(res, await receive(file => save(req, file)));
    }),
    // `only: "count"` is for the link that leads here: whether there is anything to read.
    "POST /api/copies/review": command(["id", "only"], async (body, res) => {
      const id = text(body.id);
      const copies = hosted();
      const { digest, changes, unsupported, base } = await copies.freeze(id);
      if (body.only === "count") {
        // When the project is on this machine too: what was applied but not committed yet.
        const uncommitted = copies.get(id).from ? undefined : await (async () => (await origin.publisher(id).commitPlan()).files.length)().catch(() => undefined);
        return json(res, { digest, count: changes.length + unsupported.length, ...(uncommitted !== undefined && { uncommitted }) });
      }
      const { text: diff, truncated: diffTruncated } = copies.diff(id, digest);
      json(res, {
        digest, unsupported, diff, diffTruncated, appliedBefore: base !== START,
        changes: changes.map(({ path, before, after, mode, beforeMode, hidden }) => ({
          path, kind: before === null ? "added" : after === undefined ? "deleted" : "changed", runsAutomatically: runsAutomatically(path, mode ?? beforeMode ?? undefined), ...(hidden && { hidden }),
          // Only then is a part without any line right, for example an empty file or a new permission.
          ...((before ?? NO_CONTENT) === (after ?? NO_CONTENT) && { sameContent: true }),
        })),
      });
    }),
    "POST /api/copies/result": command(["id", "digest"], async (body, res) => {
      const file = hosted().resultFile(text(body.id), text(body.digest));
      res.writeHead(200, { "Content-Type": PACKAGE_TYPE, "Content-Length": statSync(file).size });
      await pipeline(createReadStream(file), res);
    }),
    "POST /api/copies/accept": command(["id", "digest"], async (body, res) => { await hosted().accept(text(body.id), text(body.digest)); json(res, { ok: true }); }),
    "POST /api/copies/answer": command(["id", "ask", "answer"], async (body, res) => {
      const { answer } = body;
      if (!ctx.copyAsks || (answer !== "allow" && answer !== "refuse")) return json(res, { error: "Invalid isolated copy request." }, 400);
      const { state, detail, name, version } = await ctx.copyAsks.answer(hosted().workDir(text(body.id)), text(body.ask), answer === "allow");
      log.info("request from an isolated copy answered", { id: body.id, answer, state, name, version });
      json(res, { state, detail });
    }),
    "GET /api/copies/skills": guarded(async (_req, res) => {
      json(res, { skills: availableSkills().map(({ name, description, usual }) => ({ name, description, usual })) });
    }),
    // Takes effect at the next start of Pi in this copy. `names` is a comma-separated list, possibly empty.
    "POST /api/copies/skills": command(["id", "names"], async (body, res) => {
      chooseSkills(hosted().workDir(text(body.id)), text(body.names).split(",").filter(Boolean));
      json(res, { ok: true });
    }),
    "POST /api/copies/folder": command(["id"], async (body, res) => json(res, { projectDir: hosted().workDir(text(body.id)) })),
    /** A shell in the same sandbox as Pi, but without model access and requests. */
    "POST /api/copies/shell": command(["id", "name"], async (body, res) => json(res, await openSession(body, AGENT_KIND.SHELL.id))),
    /** Models of the Pi installed here, for the providers it is signed in to. ChatGPT is separate, see chatgpt-settings.ts. */
    "GET /api/copies/models": guarded(async (_req, res) => json(res, { providers: enabled() && canHoldCopies ? await models() : [] })),
    /** The owner's click is the approval for this copy, provider and model; other sites' pages cannot make it. */
    "POST /api/copies/pi": async (req, res) => {
      if (!browserOrigin(req)) return json(res, { error: "Open Wolfpack directly on this host." }, 403);
      return command(["id", "name", "provider", "model"], async (body, answer) => json(answer, await openSession(body, AGENT_KIND.PI.id, { provider: text(body.provider), model: text(body.model) })))(req, res);
    },
    // `only: "stop"` ends the copy's sessions first, so nothing is given up while one could still work.
    "POST /api/copies/discard": command(["id", "only"], async (body, res) => {
      const copies = hosted();
      const folder = copies.workDir(text(body.id));
      if (body.only === "stop") {
        for (const { wolfpackSessionName, wolfpackSessionId } of await sessionsIn(folder)) {
          await ctx.sessionCascade!.killSessionWithTeardown(ctx.backend!, wolfpackSessionName, wolfpackSessionId);
        }
        for (const end = Date.now() + STOP_TIMEOUT_MS; (await sessionsIn(folder)).length;) {
          if (Date.now() > end) throw new IsolatedCopyError("A session of this copy did not stop. Close it, then discard the copy.");
          await Bun.sleep(100);
        }
        return json(res, { ok: true });
      }
      if ((await sessionsIn(folder)).length) throw new IsolatedCopyError("Stop this copy's session before discarding it.");
      await copies.discard(text(body.id));
      ctx.copyAsks?.forget(folder);
      json(res, { ok: true });
    }),
  };
}

/** Streams to a new private file, refusing anything larger than a package can be. */
async function save(source: Readable, file: string): Promise<void> {
  let size = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, done) {
    size += chunk.length;
    done(size > MAX_PACKAGE_BYTES ? new IsolatedCopyError("The project is too large to copy.") : null, chunk);
  } });
  await pipeline(source, limit, createWriteStream(file, { flags: "wx", mode: 0o600 }));
  const handle = await open(file, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
