import { afterEach, expect, setSystemTime, test as bunTest } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  ApprovalError, cancelPlanApprovals, consumePlanApproval, createPlanApproval, discoverPiPackageDir, peekPlanApproval,
} from "../../src/chatgpt/approval";
import { AccountError, type HostOptions } from "../../src/chatgpt/host";
import { ModelError } from "../../src/chatgpt/models";
import { operatorDirectory } from "../../src/cli/chatgpt";

// Approval creation is Linux-only. All provider, keyring and project data is synthetic.
const test = bunTest.skipIf(process.platform !== "linux");
const PLAN_SCOPES = ["openid", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"];
const roots: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture({ scopes = PLAN_SCOPES, models = ["fixture-model"] } = {}) {
  const root = realpathSync(mkdtempSync("/tmp/wp-approval-test-"));
  roots.push(root);
  const directory = join(root, "state", "chatgpt");
  const projectDir = join(root, "work", "project");
  const piPackageDir = join(root, "tools", "pi-package");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(piPackageDir, "dist", "bundle"), { recursive: true });
  writeFileSync(join(piPackageDir, "dist", "bundle", "cli.js"), "// synthetic\n");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "host.json"), JSON.stringify(`urn:uuid:${crypto.randomUUID()}`), { mode: 0o600 });
  const idToken = "synthetic-id-token";
  const calls = { secrets: 0, requests: [] as string[] };
  const options: HostOptions = {
    directory,
    secrets: {
      async get() {
        calls.secrets++;
        return JSON.stringify({ clientId: "test", subject: "test", accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
          idToken, expiresAt: Date.now() + 3600_000, scopes });
      },
      async set() { throw Error("unexpected keyring write"); },
    },
    async open() { throw Error("unexpected browser"); },
    async request(url) {
      calls.requests.push(url);
      if (url !== "https://api.openai.com/v1/models") throw Error("unexpected request");
      return Response.json({ models: models.map(slug => ({ slug, display_name: slug, visibility: "list" })) });
    },
  };
  const login = createHash("sha256").update(idToken).digest("base64url");
  const input = { profile: "lab", model: "fixture-model", projectDir, piPackageDir };
  return { root, directory, projectDir, piPackageDir, options, calls, login, input };
}

const pending = (directory: string) => readdirSync(directory).filter(name => name.startsWith("plan-approval-"));

test("approval records a verified listed model, login fingerprint and path identities without credentials", async () => {
  const { directory, projectDir, piPackageDir, options, calls, login, input } = fixture();
  const now = Date.now();
  const approval = await createPlanApproval(input, options);
  expect(approval.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(approval).toMatchObject({ projectDir, piPackageDir, profile: "lab", model: "fixture-model", expectedLogin: login });
  expect(approval.expiresAt - approval.createdAt).toBe(5 * 60_000);
  expect(approval.createdAt).toBeGreaterThanOrEqual(now);
  const project = statSync(projectDir, { bigint: true });
  expect(approval.projectIdentity).toBe(`${project.dev}:${project.ino}`);
  expect(calls.requests).toEqual(["https://api.openai.com/v1/models"]);

  const files = pending(directory);
  expect(files).toEqual([`plan-approval-${approval.id}.json`]);
  const file = join(directory, files[0]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const saved = readFileSync(file, "utf8");
  for (const secret of ["synthetic-access", "synthetic-refresh", "synthetic-id-token"]) expect(saved).not.toContain(secret);
  expect(await peekPlanApproval(directory, projectDir)).toEqual(approval);
});

test("approval refuses unlisted models, plan-disabled grants and unsafe input before writing anything", async () => {
  const unlisted = fixture({ models: ["other"] });
  await expect(createPlanApproval(unlisted.input, unlisted.options)).rejects.toBeInstanceOf(ModelError);
  expect(pending(unlisted.directory)).toEqual([]);

  const disabled = fixture({ scopes: ["openid"] });
  await expect(createPlanApproval(disabled.input, disabled.options)).rejects.toBeInstanceOf(AccountError);
  expect(pending(disabled.directory)).toEqual([]);

  const { root, input, options, calls, directory } = fixture();
  const link = join(root, "link");
  symlinkSync(input.projectDir, link);
  const fake = join(root, "fake-package");
  mkdirSync(join(fake, "dist", "bundle"), { recursive: true });
  symlinkSync(join(input.piPackageDir, "dist", "bundle", "cli.js"), join(fake, "dist", "bundle", "cli.js"));
  const inside = join(input.projectDir, "pkg");
  mkdirSync(join(inside, "dist", "bundle"), { recursive: true });
  writeFileSync(join(inside, "dist", "bundle", "cli.js"), "");
  for (const bad of [
    { ...input, profile: "../x" }, { ...input, model: "bad model" }, { ...input, projectDir: "relative/project" },
    { ...input, projectDir: link }, { ...input, projectDir: `${input.projectDir}/` }, { ...input, projectDir: `${input.projectDir}\n` },
    { ...input, projectDir: `/${"a".repeat(5000)}` }, { ...input, piPackageDir: input.projectDir }, { ...input, piPackageDir: fake },
    { ...input, piPackageDir: inside }, { ...input, projectDir: join(root, "missing") }, { ...input, projectDir: directory },
  ]) {
    await expect(createPlanApproval(bad, options)).rejects.toThrow();
  }
  expect(calls.secrets).toBe(0);
  expect(pending(directory)).toEqual([]);
});

test("approval store must be a private host directory outside the project", async () => {
  const shared = fixture();
  chmodSync(shared.directory, 0o750);
  await expect(createPlanApproval(shared.input, shared.options)).rejects.toBeInstanceOf(ApprovalError);
  expect(shared.calls.secrets).toBe(0);

  const nested = fixture();
  const store = join(nested.projectDir, ".state");
  mkdirSync(store, { mode: 0o700 });
  await expect(createPlanApproval(nested.input, { ...nested.options, directory: store })).rejects.toBeInstanceOf(ApprovalError);

  const linked = fixture();
  const real = linked.directory;
  const alias = join(linked.root, "alias");
  symlinkSync(real, alias);
  await expect(createPlanApproval(linked.input, { ...linked.options, directory: alias })).rejects.toBeInstanceOf(ApprovalError);

  const created = await createPlanApproval(nested.input, nested.options);
  chmodSync(nested.directory, 0o755);
  expect(await peekPlanApproval(nested.directory, nested.projectDir)).toBeUndefined();
  await expect(consumePlanApproval(nested.directory, nested.projectDir, created.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(() => cancelPlanApprovals(nested.directory)).toThrow(ApprovalError);
  chmodSync(nested.directory, 0o700);
  expect(await peekPlanApproval(nested.directory, nested.projectDir)).toEqual(created);
});

test("one live approval at a time; cancel removes only pending approvals", async () => {
  const { directory, projectDir, options, input } = fixture();
  const first = await createPlanApproval(input, options);
  await expect(createPlanApproval(input, options)).rejects.toThrow("already pending");
  expect(await peekPlanApproval(directory, projectDir)).toEqual(first);
  expect(cancelPlanApprovals(directory)).toBe(1);
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();
  expect(cancelPlanApprovals(directory)).toBe(0);
  const second = await createPlanApproval(input, options);
  expect(second.id).not.toBe(first.id);
  await expect(consumePlanApproval(directory, projectDir, first.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(await peekPlanApproval(directory, projectDir)).toEqual(second);
  expect(cancelPlanApprovals(join(directory, "missing"))).toBe(0);
});

test("an expired approval is never returned or consumed and does not block a new one", async () => {
  const { directory, projectDir, options, input } = fixture();
  const start = Date.now();
  const expired = await createPlanApproval(input, options);
  setSystemTime(new Date(start + 5 * 60_000 + 1));
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();
  await expect(consumePlanApproval(directory, projectDir, expired.id)).rejects.toBeInstanceOf(ApprovalError);
  const next = await createPlanApproval(input, options);
  expect(pending(directory)).toEqual([`plan-approval-${next.id}.json`]);
  setSystemTime(new Date(start - 10 * 60_000));
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();
});

test("consume is single use, project-bound and cannot claim a replacement with a stale ID", async () => {
  const { directory, projectDir, options, input, root } = fixture();
  const approval = await createPlanApproval(input, options);
  const other = join(root, "work", "other");
  mkdirSync(other);
  await expect(consumePlanApproval(directory, other, approval.id)).rejects.toBeInstanceOf(ApprovalError);
  await expect(consumePlanApproval(directory, projectDir, "not-an-id")).rejects.toBeInstanceOf(ApprovalError);
  await expect(consumePlanApproval(directory, projectDir, approval.id.toUpperCase())).rejects.toBeInstanceOf(ApprovalError);
  expect(await peekPlanApproval(directory, projectDir)).toEqual(approval);

  const results = await Promise.allSettled(Array.from({ length: 8 }, () => consumePlanApproval(directory, projectDir, approval.id)));
  expect(results.filter(r => r.status === "fulfilled")).toEqual([{ status: "fulfilled", value: approval }]);
  expect(pending(directory)).toEqual([]);
  await expect(consumePlanApproval(directory, projectDir, approval.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();

  const replacement = await createPlanApproval(input, options);
  await expect(consumePlanApproval(directory, projectDir, approval.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(await consumePlanApproval(directory, projectDir, replacement.id)).toEqual(replacement);
});

test("concurrent consumers in separate processes get exactly one approval", async () => {
  const { directory, projectDir, options, input } = fixture();
  const approval = await createPlanApproval(input, options);
  const module = join(import.meta.dir, "..", "..", "src", "chatgpt", "approval.ts");
  const script = `const { consumePlanApproval } = await import(${JSON.stringify(module)});
    await Bun.sleep(${JSON.stringify(Date.now() + 300)} - Date.now());
    try { await consumePlanApproval(${JSON.stringify(directory)}, ${JSON.stringify(projectDir)}, ${JSON.stringify(approval.id)}); console.log("won"); }
    catch { console.log("lost"); }`;
  const children = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" }));
  const outputs = await Promise.all(children.map(child => new Response(child.stdout).text()));
  expect(outputs.map(out => out.trim()).sort()).toEqual(["lost", "lost", "lost", "lost", "lost", "won"]);
  expect(readdirSync(directory).filter(name => name.startsWith("plan-approval-"))).toEqual([]);
});

test("consume revalidates canonical project and package identity and burns a mismatched approval", async () => {
  const replaced = fixture();
  const first = await createPlanApproval(replaced.input, replaced.options);
  renameSync(replaced.projectDir, `${replaced.projectDir}-old`);
  mkdirSync(replaced.projectDir);
  await expect(consumePlanApproval(replaced.directory, replaced.projectDir, first.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(pending(replaced.directory)).toEqual([]);

  const pkg = fixture();
  const second = await createPlanApproval(pkg.input, pkg.options);
  rmSync(join(pkg.piPackageDir, "dist", "bundle", "cli.js"));
  await expect(consumePlanApproval(pkg.directory, pkg.projectDir, second.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(pending(pkg.directory)).toEqual([]);
});

test("tampered, linked or extra-field approval files are refused", async () => {
  const { directory, projectDir, options, input, root } = fixture();
  const approval = await createPlanApproval(input, options);
  const file = join(directory, `plan-approval-${approval.id}.json`);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, extra: true }), { mode: 0o600 });
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();
  writeFileSync(file, JSON.stringify({ ...saved, expiresAt: saved.expiresAt + 60_000 }), { mode: 0o600 });
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  chmodSync(file, 0o644);
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();
  chmodSync(file, 0o600);
  expect(await peekPlanApproval(directory, projectDir)).toEqual(approval);

  const outside = join(root, "planted.json");
  renameSync(file, outside);
  symlinkSync(outside, file);
  expect(await peekPlanApproval(directory, projectDir)).toBeUndefined();
  await expect(consumePlanApproval(directory, projectDir, approval.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(readFileSync(outside, "utf8")).toBe(JSON.stringify(saved));
});

test("peek is passive: no keyring, request, directory creation or file change", async () => {
  const { directory, projectDir, options, input, calls, root } = fixture();
  const approval = await createPlanApproval(input, options);
  const before = { secrets: calls.secrets, requests: calls.requests.length, files: readdirSync(directory).sort() };
  expect(await peekPlanApproval(directory, projectDir)).toEqual(approval);
  expect(await peekPlanApproval(directory, join(root, "work"))).toBeUndefined();
  expect({ secrets: calls.secrets, requests: calls.requests.length, files: readdirSync(directory).sort() }).toEqual(before);
  const missing = join(root, "missing", "chatgpt");
  expect(await peekPlanApproval(missing, projectDir)).toBeUndefined();
  await expect(consumePlanApproval(missing, projectDir, approval.id)).rejects.toBeInstanceOf(ApprovalError);
  expect(() => statSync(join(root, "missing"))).toThrow();
});

test("default Pi package is the realpath of the pi command ending in dist/bundle/cli.js, never executed", () => {
  const { root, piPackageDir } = fixture();
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(join(piPackageDir, "dist", "bundle", "cli.js"), join(bin, "pi"));
  expect(discoverPiPackageDir(() => join(bin, "pi"))).toBe(piPackageDir);
  writeFileSync(join(bin, "other"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect(() => discoverPiPackageDir(() => join(bin, "other"))).toThrow(ApprovalError);
  expect(() => discoverPiPackageDir(() => null)).toThrow(ApprovalError);
});

test("operator directory input must already be canonical; a symlink is refused, not silently followed", () => {
  const { root, projectDir } = fixture();
  const link = join(root, "link");
  symlinkSync(projectDir, link);
  expect(operatorDirectory(projectDir, "project")).toBe(projectDir);
  expect(operatorDirectory(`${projectDir}/`, "project")).toBe(projectDir);
  expect(() => operatorDirectory(link, "project")).toThrow(ApprovalError);
  // The kernel resolves `link/..` to the symlink target's parent; a lexical resolver would pick projectDir.
  mkdirSync(join(root, "work", "work", "project"), { recursive: true });
  expect(() => operatorDirectory(`${link}/../work/project`, "project")).toThrow("contains a symlink");
  expect(() => operatorDirectory(join(root, "missing"), "project")).toThrow(ApprovalError);
});
