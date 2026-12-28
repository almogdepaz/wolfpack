// One-shot operator approval for a single restricted Pi session on this host.
// Non-secret: it records which verified login, listed model and exact directories the operator approved,
// never a credential. The launching server still validates the full sandbox policy and passes
// `expectedLogin` to `withPlanAccess`, so a changed sign-in cannot be used with an old approval.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { writePrivateJsonFile } from "../persistence";
import { CHATGPT_APPROVAL_ID as ID } from "../session-create-contract";
import { PROFILE_NAME, withPlanAccess, type HostOptions } from "./host";
import { listPlanModels, MODEL_SLUG, ModelError, REASONING_EFFORTS, type ModelLimits } from "./models";

export interface PlanApproval {
  /** Lowercase `crypto.randomUUID()`; also names the approval file. */
  id: string;
  projectDir: string;
  piPackageDir: string;
  profile: string;
  model: string;
  /** Login fingerprint from `withPlanAccess`, never a token. */
  expectedLogin: string;
  /** `dev:ino` of the canonical directories when approved. */
  projectIdentity: string;
  packageIdentity: string;
  /** Epoch milliseconds. */
  createdAt: number;
  expiresAt: number;
  /** The catalog's window and reasoning levels for `model` when approved; sizes Pi and bounds the bridge. */
  limits: ModelLimits;
}

export type PlanApprovalInput = Pick<PlanApproval, "profile" | "model" | "projectDir" | "piPackageDir">;

/** Curated messages only; callers may show them to the local operator. */
export class ApprovalError extends Error {}

export const PLAN_APPROVAL_TTL_MS = 5 * 60_000;
/** Approvals from the future are refused, so a clock moved backwards cannot extend one. */
const CLOCK_SKEW_MS = 60_000;
const MAX_PATH_LENGTH = 1024;
const MAX_FILE_BYTES = 4096;
const PI_ENTRY = "/dist/bundle/cli.js";
/** Exactly one name per approval. Writer temp files and claimed files never match. */
const FILE = /^plan-approval-([0-9a-f-]{36})\.json$/;
const LOGIN = /^[A-Za-z0-9_-]{43}$/;
const IDENTITY = /^\d{1,20}:\d{1,20}$/;
const KEYS = ["id", "projectDir", "piPackageDir", "profile", "model", "expectedLogin", "projectIdentity", "packageIdentity",
  "createdAt", "expiresAt", "limits"].sort();

function validLimits(value: unknown): value is ModelLimits {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { contextWindow, reasoningLevels, defaultReasoning, ...rest } = value as Record<string, unknown>;
  const efforts: readonly unknown[] = REASONING_EFFORTS;
  const levels = reasoningLevels === undefined ? [] : reasoningLevels;
  return !Object.keys(rest).length
    && (contextWindow === undefined || (Number.isSafeInteger(contextWindow) && (contextWindow as number) >= 1024 && (contextWindow as number) <= 10_000_000))
    && Array.isArray(levels) && levels.length <= efforts.length && new Set(levels).size === levels.length && levels.every(level => efforts.includes(level))
    && (reasoningLevels === undefined || levels.length > 0)
    && (defaultReasoning === undefined || levels.includes(defaultReasoning));
}
const UNAVAILABLE = "No matching ChatGPT approval for this project. Run wolfpack chatgpt approve again.";
const UNSAFE_STORE = "The ChatGPT state directory must be a private directory owned by you, outside the project.";

const fileName = (id: string) => `plan-approval-${id}.json`;
const contains = (dir: string, path: string) => dir === path || path.startsWith(`${dir}/`);
const owner = () => BigInt(process.geteuid!());

function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length <= MAX_PATH_LENGTH && isAbsolute(path) && path !== "/"
    && !path.endsWith("/") && !/[\x00-\x1f\x7f]/.test(path);
}

/** Never follows a symlink: every path component must already be canonical. Reads nothing inside the directory. */
function identity(path: string, kind: "project" | "package"): string {
  let canonical: string;
  try {
    canonical = realpathSync(path);
  } catch {
    throw new ApprovalError(`The ${kind} directory is unavailable.`);
  }
  if (canonical !== path) throw new ApprovalError(`Use the canonical ${kind} directory without symlinks.`);
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || (kind === "project" && stat.uid !== owner())) {
    throw new ApprovalError(`The ${kind} directory must be a directory${kind === "project" ? " owned by you" : ""}.`);
  }
  if (kind === "package") {
    const entry = path + PI_ENTRY;
    let entryCanonical: string | undefined;
    try { entryCanonical = realpathSync(entry); } catch { /* reported below */ }
    if (entryCanonical !== entry || !lstatSync(entry).isFile()) throw new ApprovalError(`The Pi package must contain ${PI_ENTRY.slice(1)}.`);
  }
  return `${stat.dev}:${stat.ino}`;
}

/** Returns false only when the directory does not exist; refuses anything not private to this user. */
function privateStore(directory: string): boolean {
  let stat;
  try {
    stat = lstatSync(directory, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new ApprovalError(UNSAFE_STORE);
  }
  if (!stat.isDirectory() || stat.uid !== owner() || (stat.mode & 0o077n) !== 0n) throw new ApprovalError(UNSAFE_STORE);
  return true;
}

function validRecord(value: unknown, id: string): value is PlanApproval {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const { createdAt, expiresAt } = record;
  return keys.length === KEYS.length && keys.every((key, index) => key === KEYS[index])
    && record.id === id && ID.test(id) && validPath(record.projectDir) && validPath(record.piPackageDir)
    && typeof record.profile === "string" && PROFILE_NAME.test(record.profile)
    && typeof record.model === "string" && MODEL_SLUG.test(record.model)
    && typeof record.expectedLogin === "string" && LOGIN.test(record.expectedLogin)
    && typeof record.projectIdentity === "string" && IDENTITY.test(record.projectIdentity)
    && typeof record.packageIdentity === "string" && IDENTITY.test(record.packageIdentity)
    && Number.isSafeInteger(createdAt) && Number.isSafeInteger(expiresAt)
    && (expiresAt as number) - (createdAt as number) === PLAN_APPROVAL_TTL_MS
    && validLimits(record.limits);
}

const live = (approval: PlanApproval, now = Date.now()) => approval.createdAt - CLOCK_SKEW_MS <= now && now < approval.expiresAt;

/** Reads one approval file without following a symlink. Any doubt about the file is a refusal. */
function readApproval(path: string, id: string): PlanApproval {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new ApprovalError(UNAVAILABLE);
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.uid !== owner() || (stat.mode & 0o077n) !== 0n || stat.nlink !== 1n || stat.size > BigInt(MAX_FILE_BYTES)) {
      throw new ApprovalError(UNAVAILABLE);
    }
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let size = 0;
    for (let read = 1; read > 0 && size <= MAX_FILE_BYTES; size += read) read = readSync(fd, buffer, size, buffer.length - size, null);
    if (size > MAX_FILE_BYTES) throw new ApprovalError(UNAVAILABLE);
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
    if (!validRecord(value, id)) throw new ApprovalError(UNAVAILABLE);
    return value;
  } catch (error) {
    if (error instanceof ApprovalError) throw error;
    throw new ApprovalError(UNAVAILABLE);
  } finally {
    closeSync(fd);
  }
}

function pendingIds(directory: string): string[] {
  return readdirSync(directory).flatMap(name => FILE.exec(name)?.[1] ?? []);
}

function checkIdentity(approval: PlanApproval) {
  if (identity(approval.projectDir, "project") !== approval.projectIdentity
    || identity(approval.piPackageDir, "package") !== approval.packageIdentity) {
    throw new ApprovalError("The project or Pi package directory changed after approval.");
  }
}

/** Pi's own installer puts a launcher in `<agent>/bin` that runs the release named in `install/current-version`. */
function managedPackage(entry: string): string | undefined {
  if (!entry.endsWith("/bin/pi")) return undefined;
  const install = join(dirname(dirname(entry)), "install");
  try {
    const version = readFileSync(join(install, "current-version"), "utf8").trim();
    if (!/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(version)) return undefined;
    const release = realpathSync(join(install, "releases", version, "node_modules/@earendil-works/pi-coding-agent"));
    return lstatSync(join(release, PI_ENTRY)).isFile() ? release : undefined;
  } catch { return undefined; }
}

/**
 * Default Pi package: the realpath of `pi` on PATH must be `<package>/dist/bundle/cli.js`, or
 * the launcher of Pi's own installer. Nothing is executed.
 * Other layouts need an explicit package directory.
 */
export function discoverPiPackageDir(which: (command: string) => string | null = Bun.which): string {
  const command = which("pi");
  let entry: string | undefined;
  try { entry = command ? realpathSync(command) : undefined; } catch { /* reported below */ }
  const managed = entry && managedPackage(entry);
  if (managed) return managed;
  if (!entry?.endsWith(PI_ENTRY)) {
    throw new ApprovalError(`Pi must be on the host PATH and resolve to ${PI_ENTRY.slice(1)}. For wrapper scripts, use --pi-package-dir in the CLI.`);
  }
  return entry.slice(0, -PI_ENTRY.length);
}

/**
 * Trusted local operator only. Verifies the saved plan grant and that `model` is listed, then saves one
 * approval for `projectDir` that expires after five minutes. Refuses while another approval is live; the
 * account lock serializes this against other approvals and account changes.
 */
export async function createPlanApproval(input: PlanApprovalInput, options: HostOptions): Promise<PlanApproval> {
  const { profile, model, projectDir, piPackageDir } = input;
  if (process.platform !== "linux") throw new ApprovalError("Restricted Pi approvals require Linux.");
  if (!PROFILE_NAME.test(profile) || !MODEL_SLUG.test(model) || !validPath(projectDir) || !validPath(piPackageDir)) {
    throw new ApprovalError("Invalid ChatGPT approval request.");
  }
  if (contains(projectDir, piPackageDir) || contains(piPackageDir, projectDir)) {
    throw new ApprovalError("The project and Pi package directories must not contain each other.");
  }
  const projectIdentity = identity(projectDir, "project");
  const packageIdentity = identity(piPackageDir, "package");
  const { directory } = options;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!privateStore(directory)) throw new ApprovalError(UNSAFE_STORE);
  const store = realpathSync(directory);
  if ([projectDir, piPackageDir].some(dir => contains(dir, store) || contains(store, dir))) throw new ApprovalError(UNSAFE_STORE);

  return withPlanAccess(profile, options, async (token, expectedLogin) => {
    const entry = (await listPlanModels(token, options)).find(listed => listed.slug === model);
    if (!entry) throw new ModelError("Model not listed for this ChatGPT account.");
    const { contextWindow, reasoningLevels, defaultReasoning } = entry;
    const limits: ModelLimits = { ...(contextWindow && { contextWindow }), ...(reasoningLevels && { reasoningLevels }),
      ...(defaultReasoning && { defaultReasoning }) };
    options.signal?.throwIfAborted();
    privateStore(directory);
    const now = Date.now();
    for (const id of pendingIds(directory)) {
      const path = join(directory, fileName(id));
      let existing: PlanApproval | undefined;
      try { existing = readApproval(path, id); } catch { /* an unreadable approval can never be used; replace it */ }
      if (existing && live(existing, now)) {
        throw new ApprovalError("A ChatGPT approval is already pending. Use it, run wolfpack chatgpt cancel or wait five minutes.");
      }
      rmSync(path, { force: true });
    }
    const approval: PlanApproval = {
      id: crypto.randomUUID(), projectDir, piPackageDir, profile, model, expectedLogin,
      projectIdentity, packageIdentity, createdAt: now, expiresAt: now + PLAN_APPROVAL_TTL_MS, limits,
    };
    checkIdentity(approval);
    writePrivateJsonFile(join(directory, fileName(approval.id)), approval);
    return approval;
  }, { exclusive: true });
}

/**
 * Passive picker hint: the live approval for exactly this project, or undefined. Never creates, changes or
 * removes a file and never touches the keyring or network. `consumePlanApproval` is still authoritative.
 */
export async function peekPlanApproval(directory: string, projectDir: string): Promise<PlanApproval | undefined> {
  try {
    if (!validPath(projectDir) || !privateStore(directory)) return undefined;
    const found = pendingIds(directory).flatMap(id => {
      try { return [readApproval(join(directory, fileName(id)), id)]; } catch { return []; }
    }).filter(approval => live(approval));
    // At most one approval is live by construction; anything else is ambiguous.
    if (found.length !== 1 || found[0].projectDir !== projectDir) return undefined;
    checkIdentity(found[0]);
    return found[0];
  } catch {
    return undefined;
  }
}

/**
 * Claims approval `id` for `projectDir` exactly once. The atomic rename of the id-named file decides the
 * single winner, so a stale id can never claim a replacement. An approval for another project is left in
 * place; once claimed, any failed check destroys it. Callers must still verify the login with
 * `withPlanAccess(..., { expectedLogin })` and the full sandbox policy.
 */
export async function consumePlanApproval(directory: string, projectDir: string, id: string): Promise<PlanApproval> {
  if (typeof id !== "string" || !ID.test(id) || !validPath(projectDir) || !privateStore(directory)) throw new ApprovalError(UNAVAILABLE);
  const path = join(directory, fileName(id));
  if (readApproval(path, id).projectDir !== projectDir) throw new ApprovalError(UNAVAILABLE);
  const claimed = `${path}.claimed`;
  try {
    renameSync(path, claimed);
  } catch {
    throw new ApprovalError(UNAVAILABLE);
  }
  try {
    const approval = readApproval(claimed, id);
    if (approval.projectDir !== projectDir || !live(approval)) throw new ApprovalError(UNAVAILABLE);
    checkIdentity(approval);
    return approval;
  } finally {
    rmSync(claimed, { force: true });
  }
}

/** Removes pending approvals only. A session already launched from an approval is not affected. */
export function cancelPlanApprovals(directory: string, onlyId?: string): number {
  if (!privateStore(directory)) return 0;
  let removed = 0;
  for (const id of pendingIds(directory)) {
    if (onlyId !== undefined && id !== onlyId) continue;
    try {
      rmSync(join(directory, fileName(id)));
      removed++;
    } catch (error) {
      // A concurrent consumer or cancel already took it.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return removed;
}
