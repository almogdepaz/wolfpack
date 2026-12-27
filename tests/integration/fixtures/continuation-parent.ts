import { appendFileSync, existsSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const prefix = process.argv[2]!;
const controlPath = `${prefix}.control`;
let mode = "ignore", reporting = false, echo = false;
const emit = (state: string) => process.stdout.write(`\x1b]7501;state=${state}\x07`);
function control() {
  if (!existsSync(controlPath)) return;
  const command = JSON.parse(readFileSync(controlPath, "utf8"));
  if (command.mode) mode = command.mode;
  if (typeof command.echo === "boolean") echo = command.echo;
  if (command.state && command.state !== "none") emit(command.state);
  if (command.exit) process.exit(0);
  if (command.report && !reporting) {
    reporting = true;
    writeFileSync(join(dirname(prefix), "review.json"), JSON.stringify({ approved: true }));
    void call(["report", command.report, "--item", "review", "--status", "completed"]).then(() => {
      writeFileSync(`${prefix}.reported`, "committed"); process.exit(0);
    }).catch(error => { appendFileSync(`${prefix}.errors`, String(error) + "\n"); emit("error"); });
  }
}
watch(dirname(prefix), (_kind, file) => { if (file === basename(controlPath)) control(); });
const cli = resolve(import.meta.dir, "../../../src/cli/index.ts");
async function call(args: string[]) {
  if (!["show", "get", "list"].includes(args[0]!) && !args.includes("--op-id")) args = [...args, "--op-id", crypto.randomUUID()];
  const deadline = Date.now() + 30_000;
  for (;;) {
    const child = Bun.spawn([process.execPath, cli, "continuation", ...args, "--json"], { stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    appendFileSync(`${prefix}.calls`, JSON.stringify({ args, output, error, exit }) + "\n");
    const result = output.trim() ? JSON.parse(output) : undefined;
    if (exit === 0) return result;
    if (Date.now() >= deadline || (result && !result.error?.retryable)) throw new Error(`CLI failed: ${output} ${error}`);
    await Bun.sleep(100);
  }
}
async function crashAt(point: string) {
  if (mode !== point) return;
  const ready = join(dirname(prefix), "server-ready"), previous = readFileSync(ready, "utf8");
  const cut = join(dirname(prefix), "server-cut");
  writeFileSync(`${cut}.tmp`, point); renameSync(`${cut}.tmp`, cut);
  while (readFileSync(ready, "utf8") === previous) await Bun.sleep(30);
  mode = "auto";
}
async function act() {
  const listed = await call(["show", "--owner"]);
  for (const view of listed.records) {
    const record = view.record;
    const dueOutcome = view.due.find((pointer: { reason: string }) => pointer.reason === "outcome_ready");
    const outcome = record.items.find((item: { id: string }) => item.id === dueOutcome?.nodeId);
    if (outcome) {
      await call(["consume", record.id, "--item", outcome.id, "--status", outcome.outcome.status,
        ...(outcome.outcome.digest ? ["--digest", outcome.outcome.digest] : [])]);
      return;
    }
    const dueAttempt = view.due.find((pointer: { reason: string }) => pointer.reason === "open_attempt");
    const started = record.steps.find((step: { id: string }) => step.id === dueAttempt?.nodeId);
    if (started) {
      await call(["finish", record.id, "--step", started.id, "--attempt", started.attempt.id, "--status", "succeeded"]);
      return;
    }
    const step = view.runnable[0];
    if (step) {
      const attempt = crypto.randomUUID();
      await call(["start", record.id, "--step", step, "--op-id", attempt]);
      await crashAt("before-effect");
      const path = join(dirname(prefix), step === "publish" ? "published" : "check-count");
      const count = existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;
      writeFileSync(path, String(count + 1));
      await crashAt("after-effect");
      if (mode !== "started") await call(["finish", record.id, "--step", step, "--attempt", attempt, "--status", mode === "fail-first" && count === 0 ? "failed" : "succeeded"]);
      return;
    }
  }
}
process.stdin.setRawMode(true);
process.stdin.resume();
let input = "", tail = Promise.resolve();
process.stdin.on("data", chunk => {
  if (echo) process.stdout.write(chunk);
  for (const char of chunk.toString("utf8")) {
    if (char === "\r" || char === "\n") {
      const line = input; input = "";
      if (!line) continue;
      appendFileSync(`${prefix}.notes`, JSON.stringify({ at: Date.now(), line }) + "\n");
      process.stdout.write("\r\nreceived\r\n");
      if (!line.includes("continuation") || mode === "ignore") continue;
      tail = tail.then(async () => {
        // Submission requires a broker stamp strictly after the input write.
        if (mode === "turn") await Bun.sleep(10);
        emit("working");
        if (mode === "turn") return; // The test ends this turn after observing submission.
        await act(); await Bun.sleep(300); emit("idle");
      }).catch(error => { appendFileSync(`${prefix}.errors`, String(error) + "\n"); emit("error"); });
    } else input += char;
  }
});
if (!existsSync(controlPath)) emit("working");
control();
writeFileSync(`${prefix}.ready`, process.env.WOLFPACK_SESSION_ID!);
