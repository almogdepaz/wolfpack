# Agent Skills

Wolfpack skills are executable agent instructions stored as ordinary repository
files under `skills/`. Audit each requested `SKILL.md` before installing it.
The repository, not a compiled executable, is the source of truth.

Bundled skill:

- `wolfpack-tailnet-control` - top-level session creation, child spawning
  (same harness by default), local/Tailscale control, and same-machine Plans.

## Control skill setup and upgrades

Interactive `wolfpack setup` detects Pi and Claude Code on `PATH`. The bundled
skill teaches an owner to create, resume, verify and complete Plans with the
Wolfpack CLI. A solo Plan needs neither the Tasks plugin nor personal agent
instructions. A skill guides an agent; it cannot guarantee the agent will use
it. Structured delegation needs Tasks, and automatic Plan binding requires
a version that exposes the continuation field.

- **Claude Code:** accept the default-no skill prompt to copy the bundle to
  `$CLAUDE_CONFIG_DIR/skills/wolfpack-tailnet-control` (default
  `~/.claude/skills/wolfpack-tailnet-control`). This does not install a plugin,
  enable a channel or require sudo. The Claude task integration is a separate
  choice, even if you skip the skill.
- **Pi:** the default destination is `~/.pi/agent/skills/wolfpack-tailnet-control`.
  `PI_CODING_AGENT_DIR` overrides the agent directory. The initial combined
  offer is described below. If Pi Tasks is already registered from npm, or
  setup offers its migration, the missing skill gets a separate offer.
- **Both:** non-interactive setup only gives guidance for skills. After an
  install or upgrade, start a fresh session (or use `/reload` in idle Pi).

Run `wolfpack doctor` to compare the files in these user directories with the
CLI bundle. The checks do not verify session activation or scan other skill
roots. Missing or outdated optional skills produce warnings, not failures.
Even `doctor --fix` never writes skills.

Rerun interactive `wolfpack setup` to upgrade an exact known older bundle.
Review the source first. The default is no. Accepting stages the full new
bundle, retains the previous directory under
`<agent-directory>/.wolfpack-skill-*/previous` outside skill discovery, and
prints its location. Upgrading does not reinstall Tasks. If interrupted during
replacement, check that backup before retrying. Restore only to an absent
destination after reviewing both copies.

Setup leaves current files alone. Linked, customized, incomplete, unreadable or
unknown bundles require manual review. This includes linked agent or skills
directories, additional files and hard-linked skill files. For a shared
checkout, review and update its source instead of replacing the link.

## Pi opt-in setup

On a fresh Pi installation, setup offers the control skill plus Pi Tasks
(default no). Accepting copies the bundled control skill into Pi before it
runs Pi's package manager with this command:

```bash
pi install npm:@sgtbeatdown/wolfpack-tasks
```

The package was published as `npm:@sgtbeatdown/pi-tasks` before it gained
Claude Code support. When Pi still has the old package, setup offers a
default-no migration that runs `pi remove npm:@sgtbeatdown/pi-tasks` and then
the install command above, and `wolfpack doctor` reports the old package as a
warning with the same commands. The migration moves the old entry's resource
filters in Pi's `settings.json` (for example a `skills` filter for a local skill
overlay) to the new entry, and renames `skills/wolfpack-pi-task-delegation`
paths to `skills/wolfpack-task-delegation`. It holds Pi's settings lock
(`settings.json.lock`) while it re-reads the file and changes only that entry, so
a concurrent Pi settings write is kept. If the lock stays held for about one
second, another process takes the lock over before the write, or it cannot write
the entry, setup prints the entry to restore by hand. It removes the lock only
while the lock is still its own.

Wolfpack does not install the full `wolfpack-bridge` app inside Pi just to obtain
the control skill.

The packages and resources have distinct ownership:

| Owner | Resource | Responsibility |
| --- | --- | --- |
| Wolfpack | `wolfpack-tailnet-control` | Creates and controls visible Wolfpack sessions through the canonical CLI. |
| Pi Tasks extension | `agent_task_*` | Delivers assignments and stores structured task status/results; it does not spawn sessions. |
| Pi Tasks skill | `wolfpack-task-delegation` | Teaches Pi how to combine the session-control skill with task dispatch, completion, and parent-owned cleanup. |

`npm:@sgtbeatdown/wolfpack-tasks` contains both the extension and its matching
delegation skill, so those two stay version-aligned. Every participating Pi
session needs Pi Tasks loaded and a reachable local Wolfpack task gateway. The
server-owned task store is machine-global, and trusted Tailnet peer routing uses
stable broker session IDs rather than a project-local filesystem store. See
the [control API schema](generated/control-api.schema.json) for the canonical task gateway contract.

Declining the combined offer changes nothing. If staging the skill fails, setup
does not run Pi's installer. If cleanup or restoration fails, review the
reported recovery directory before retrying. Non-interactive setup
installs nothing and directs Pi users to rerun `wolfpack setup` interactively. Package extensions and skills
can execute commands with the user's permissions, so review them before opting
in. Start a fresh agent context afterward, or run `/reload` in an existing Pi
session.

## Claude task integration setup

`wolfpack setup` checks for `claude` on `PATH`. Claude users receive one
default-no, opt-in offer for the Claude task integration; users without Claude
receive no offer. The integration lets Wolfpack task mail reach Claude sessions
through the `wolfpack-tasks` Claude Code plugin and its channel. Accepting runs
these steps in order and stops at the first failure:

1. Check that `claude --version` is at least 2.1.319 and that Claude uses the
   first-party provider (`CLAUDE_CODE_USE_BEDROCK` and `CLAUDE_CODE_USE_VERTEX`
   are unset).
2. Run `claude plugin marketplace add almogdepaz/wolfpack-tasks`, unless the
   marketplace is already known to Claude.
3. Run `claude plugin install wolfpack-tasks@wolfpack-tasks --scope user`,
   unless Claude's `plugins/installed_plugins.json` already lists a user-scope
   install. User scope makes the plugin available in every project of the
   current OS account. A local or project install does not count, because it is
   available only in its own project. After the command exits, setup reads the
   file again and fails if it still lists no user-scope install.
4. After an explicit confirmation, write the machine-wide managed-settings
   drop-in `wolfpack.json` with `sudo mkdir -p` and `sudo install -m 0644`, unless
   the file already has the expected content. The directory is
   `/Library/Application Support/ClaudeCode/managed-settings.d` on macOS and
   `/etc/claude-code/managed-settings.d` on Linux. The drop-in sets
   `channelsEnabled: true` and `allowedChannelPlugins` to the `wolfpack-tasks`
   plugin only. That allowlist replaces any lower-precedence allowlist, and the
   highest-precedence managed source that sets `allowedChannelPlugins` wins, so
   another managed source can block the channel.
5. Save `claudeTaskIntegration: true` in `~/.wolfpack/config.json`.

Wolfpack treats the integration as on only while the flag is set and the
drop-in is current. If the drop-in is later removed or changed, new Claude
sessions launch without the channel and Claude task-worker requests fail until
setup repairs it.

On a failure, setup prints the failed command and a retry hint, and leaves the
flag off. Wolfpack writes only `wolfpack.json` and never edits other managed
settings. Re-running setup while the integration is on offers to disable it; if
you keep it, setup verifies every step again and repairs only what is missing.
Disabling clears the flag and prints, but does not run, the commands that remove
the drop-in (`sudo rm`) and the plugin (`claude plugin uninstall --scope user`).
Non-interactive setup changes nothing and directs Claude users to rerun
`wolfpack setup` interactively. While the flag is on, it also warns, and prints
the install command, when the plugin has no user-scope install. While the flag is on, Wolfpack launches the stock
`claude` command with `--channels plugin:wolfpack-tasks@wolfpack-tasks`; see
[Claude task workers](session-control.md#claude-task-workers).

`wolfpack doctor` shows one line while the flag is off. While it is on, doctor
runs only `claude --version` and reads files; `--fix` never runs these
commands. It fails an old Claude version, a third-party provider, a missing
user-scope plugin, and a missing or wrong drop-in. It warns when
`managed-settings.json` or another drop-in sets `channelsEnabled: false` or an
`allowedChannelPlugins` list without the plugin, and names that file. Doctor
does not inspect MDM or server-managed settings. It also reads the plugin's
status files in `~/.wolfpack/wolfpack-tasks/claude/` and warns, with the session
and the reason, about each live Claude session whose wake stalled after its
status checks ran out, that has a current nudge error, or that uses fallback
wake instead of the channel. A nudge error stops counting once the session
calls its inbox after that nudge (or, for a failed status check, after the
pointer it retried). A thrown paste or submit records no nudge time, so while a
pointer waits for an inbox call, doctor warns that the recorded nudge error
may belong to that pointer. It warns about status files it cannot read. A channel
session counts as delivered only after a pointer or inbox call; before that,
doctor reports it as "channel configured, unverified".

## Clone or update the auditable source

Use a dedicated clone. Updating is fast-forward-only so this workflow does not
silently create a merge:

```bash
REPO="$HOME/src/wolfpack"
if [ -d "$REPO/.git" ]; then
  git -C "$REPO" pull --ff-only
else
  git clone https://github.com/almogdepaz/wolfpack "$REPO"
fi
```

Before installing the control skill, review its complete instruction file:

```bash
less "$REPO/skills/wolfpack-tailnet-control/SKILL.md"
```

Skills can direct an agent to run commands. Do not skip this audit merely
because the source came from the Wolfpack repository.

## Manual installation

For Codex, Gemini, Cursor or another Agent Skills-capable harness, manually add
`wolfpack-tailnet-control` to its global skill root. This is also an alternative
to setup for Pi and Claude Code.

Known global roots relevant to Wolfpack are:

- Pi global: `~/.pi/agent/skills/`
- shared Agent Skills root supported by Pi: `~/.agents/skills/`
- Claude global: `~/.claude/skills/`
- another Agent Skills-capable harness: use the global skill root documented by that harness

For shared skill directories, prefer symlinking each desired Wolfpack skill so
a later reviewed `git pull --ff-only` updates the installed source. Choose the
root for the harness that needs session control; this example uses Pi global:

```bash
REPO="$HOME/src/wolfpack"
SOURCE="$REPO/skills/wolfpack-tailnet-control"
DEST_ROOT="$HOME/.pi/agent/skills"
DEST="$DEST_ROOT/wolfpack-tailnet-control"

[ -d "$SOURCE" ] || {
  printf 'skill source not found: %s\n' "$SOURCE" >&2
  exit 1
}
mkdir -p "$DEST_ROOT"
[ ! -e "$DEST" ] && [ ! -L "$DEST" ] || {
  printf 'refusing to replace existing skill: %s\n' "$DEST" >&2
  exit 1
}
ln -s "$SOURCE" "$DEST"
```

To target the shared Pi-compatible root or Claude global root, set `DEST_ROOT`
to `$HOME/.agents/skills` or `$HOME/.claude/skills` before running the same
existence checks. For another harness, set it to that harness's documented root.
Never force the link or overwrite an existing destination.

Copying is an alternative for agents or environments that cannot follow
symlinks. It uses the same fail-closed destination check:

```bash
REPO="$HOME/src/wolfpack"
SOURCE="$REPO/skills/wolfpack-tailnet-control"
DEST_ROOT="$HOME/.pi/agent/skills"
DEST="$DEST_ROOT/wolfpack-tailnet-control"

[ -d "$SOURCE" ] || {
  printf 'skill source not found: %s\n' "$SOURCE" >&2
  exit 1
}
mkdir -p "$DEST_ROOT"
[ ! -e "$DEST" ] && [ ! -L "$DEST" ] || {
  printf 'refusing to replace existing skill: %s\n' "$DEST" >&2
  exit 1
}
cp -R "$SOURCE" "$DEST"
```

A copied skill must be refreshed manually after reviewing repository updates.
In either case, start a fresh agent context so skill descriptions are rescanned.

## Invoke the control skill

For a top-level project session:

```bash
wolfpack session create <project> --harness pi --plan .plans/000-task.md --json
```

For a child of the current agent (same harness by default; add `--harness claude` or another supported agent harness to override):

```bash
wolfpack agent spawn <project> --name 200-implementation --plan .plans/000-task.md --notify-parent --json
```

Use `--name` to pick a short issue/role slug, `--plan` for plan work, and
`--prompt-file` for long bespoke instructions; avoid pasting full plans or repository policy into the launch command. The
control skill documents the tailnet/global auth boundary and references
canonical session-control and identity docs instead of duplicating those
contracts.

## Opt-in autonomy

Choose **Settings → Agents → Autonomous follow-through** to set the default for new sessions on this machine. A fresh interactive `wolfpack setup` also offers it (default **no**). Rerunning setup preserves existing agent settings. The choice is stored on the server, not in your browser or personal instructions. Each machine has its own default.

To override the selected machine for one session, check or uncheck **Autonomous** under **session name**. In the CLI, use `--autonomous` or `--no-autonomous`. For example:

```bash
wolfpack session create project-name --harness codex --autonomous --prompt "Fix the flaky test and verify the fix"
```

The selected host sends one short activation instruction in the same first user message as your prompt, prompt file or Plan request. With no objective, this still starts a model turn and asks the agent to wait. The default is off until enabled. Changing it does not affect running sessions or require a restart. Only the stock `pi`, `claude` and `codex` commands support it. Task workers and child sessions do not inherit it. Older servers may reject the request; Wolfpack does not silently retry it without the flag.

The agent should reuse `wolfpack-autonomy` if already loaded, load it through its harness if discoverable, or run `wolfpack autonomy` on that host and follow the printed skill. No system prompt replacement, global installation, Tasks plugin or `AGENTS.md` entry is required. As with any prompt, the harness and model determine whether the agent follows the instruction. A missing skill and unavailable CLI are a blocker, not evidence that autonomy is active.

To make the skill discoverable, optionally run **one** interactive setup command for your harness:

```bash
wolfpack setup --autonomy-skill pi
wolfpack setup --autonomy-skill claude
wolfpack setup --autonomy-skill codex
```

These commands offer only the selected skill (default no), without changing service or Tasks configuration. The destination is `skills/wolfpack-autonomy/SKILL.md` under the Pi agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`), Claude configuration directory (`CLAUDE_CONFIG_DIR` or `~/.claude`), or the shared Codex discovery root (`~/.agents`). Other harnesses may also discover skills in that shared root. Setup leaves linked or customized copies alone.

Installation does not activate the mode. In an existing session, ask the agent: “Use wolfpack-autonomy for this assignment. If unavailable, run `wolfpack autonomy` and follow its output.” Running the command in a separate shell just prints the skill; it cannot alter another process's context.

Opt-in changes follow-through, not permissions, budgets or human approvals. It does not itself create a Plan. A wake for an autonomous Plan reminds the owner how to recover missing instructions after compaction. The reminder is not user input and does not opt other Plans into autonomy.

## Continuing in the terminal

**Agent stalled** means Wolfpack recorded no progress after a wake. **Plan blocked** identifies failed work. Neither reminder is a request for approval. To continue, use the owning session through the Wolfpack terminal or `wolfpack attach`. Submit a short message such as “go” followed by Enter. **Skip step** is not a dismissal: it skips the step and its dependent steps.

For one unambiguous active Plan with a live agent, Wolfpack can retire that inactivity reminder for the current attempt or a ready, approved, never-started safe step. It records the viewer submission, not the text. Typing alone, navigation, programmatic sends and automated wakes do not count. Editing with Backspace, pressing Escape or scrolling before Enter can leave the reminder open. Check whether the agent received your message before sending another one.

The dashboard updates on its next refresh. This does not approve, start, finish, skip or retry work. Human decisions and approach limits remain in force. If the agent remains idle for another ten minutes, a new inactivity reminder can appear.

For a failed step, a fresh submission can acknowledge the reminder on the only active Plan even if another Plan is paused. This does not release the failed step for retry. When the target is ambiguous, use **Continue in terminal** on the specific reminder instead. Acknowledgement only clears attention for that reminder; it does not resolve approvals, transfer ownership or reset wake attempts.

## Autonomous plans

A finite request ends at its deliverable. For an ongoing outcome, the coordinator
owns the original objective even after a worker finishes. Register authorized
follow-ups before yielding, or leave a reliable wait or a specific decision.
An automated wake is not user input. The assignment and its explicit constraints
remain authoritative; ordinary reasoning and testing are not new approval gates.

Use `wolfpack continuation create --help` for the optional `autonomy` object.
Create once, before adding steps. Use one stable UUID for the objective and
record ID. Reuse that record through handoffs and subsequent phases. An
acceptance gate measures an outcome; a step's `gate` still controls approval.
An owner cannot configure limits. A human creating the plan may set
`autonomy.defaultLimit` and individual `gates[].limit` (1–10 including
extensions). They override the server's `WOLFPACK_APPROACH_LIMIT` (default 5).
A changed default does not replenish existing plans.

1. Record a distinct hypothesis, difference, test and evidence with `approach`.
   Use `add` with both `gateId` and `approachId` for steps and items. Verify
   worker artifacts and consume exact outcomes as usual.
2. Use `recover` only after diagnosis and only when safe (three per approach
   or a stricter local limit). Never replay an uncertain external effect.
   Use `assess` for a verified pass, a disproved approach or a technical dead
   end (`blocked`, not charged). A new hypothesis is not another technical retry.
3. On exhaustion, a human can extend by a specific increment, redirect and
   retire the gate, accept a documented limitation or stop the gate. Only a
   measured pass satisfies dependents. Continue independent work. Stop early
   when no useful alternatives remain. Use `complete` with `success` or
   `exhausted` and evidence; see each verb's help. Use fresh operation IDs,
   retain them on exact retries, and reread on revision conflict.
4. Keep permission and budget history in the same record. The server cannot
   detect paraphrased duplicate objectives or prove the truth of evidence.
   Ordinary API authentication and honest caller declarations apply: an
   agent must retain its session identity. This does not isolate a malicious
   local process with the human's credentials. Do not use it as a spending
   authorization mechanism.

**Suspension:** configure the server with `WOLFPACK_AUTONOMOUS_STARTS=0` to
stop new autonomous starts while preserving settlement, evidence and decisions.
Pause affected records as needed. Existing bounded plans keep their behavior.
Do not downgrade a store containing v2 records: v1-only readers quarantine them.
Before any migration, preserve a private store backup. If an old reader ran,
stop writes, retain both stores and reconcile quarantined files against the
backup by exact ID and revision with a v2-capable reader. Verify the owner,
history, counters and outstanding decisions before resuming. Never recreate an
objective to work around a quarantined ledger.

### Opt-in behavioral audit

No collector runs by default. Only for authorized, enrolled assignments, the
coordinator maintains a private JSON Lines file outside the checkout (mode
0600, at most 1 MiB). At each eligible phase boundary, including implicit
stops, record the verified result and actual next action, not a promise. Use
opaque local IDs and epoch milliseconds; never include raw transcripts,
credentials or artifact contents. Keep a private mapping for independent
verification. For example:

```json
{"id":"e1","project":"p1","policy":"v1","mode":"autonomous","objective":"o1","gate":"g1","approach":"a1","at":1800000000000,"action":"start","outcome":"verified","recommended":true,"evidence":"r1","tokens":305}
{"review":"e1","classification":"justified"}
```

Run `bun scripts/autonomy-audit.ts <file>` from the source checkout on
resume, at each boundary and weekly during active use. Check overdue reviews
on the next authorized session; no timer or paid service is required. Review
the first ten per cohort, every policy change, escalation, restart, suspected
incident, exhaustion and regression, and sample successes. Assign a separate
read-only reviewer to verify the evidence and classify each due event as
`justified`, `avoidable`, `technical` or `insufficient`. The coordinator
appends the verified review row. Use the closed event vocabulary in the script.
Never infer idle time from gaps; `idleSeconds` requires affirmative evidence.
Missing token data makes cost per result unknown. Rotate after 30 days or at
the size limit; retain unresolved incidents and due cases separately until
resolved. Keep only de-identified rollups and regression cases thereafter.

An incident yields exit 2 and lists affected boundary IDs under `suspend`.
**Immediately suspend that path**; the read-only report does not pause a live
server. Preserve the evidence, fix and regression-test before authorized
resumption. At each review report cohort sizes, misses, owner and next check.
Compare avoidable pauses per eligible boundary and actual starts per
recommendation with a comparably labeled baseline. Target half as many pauses
without reducing verified results or increasing waste. Do not infer progress
from incomplete reviews, dissimilar cohorts or simulated examples. Convert
confirmed misses to redacted regressions, adjust one cause at a time, rerun
held-out cases and compare the next cohort. Retain, revise or roll back the
change on that evidence. Never change permissions or limits in response to
a score.

## Distribution boundary

The npm package includes `skills/` for inspection, but it is the Wolfpack
application package and Wolfpack does not install it inside Pi. The released CLI
bundles the control skill for Pi and Claude Code and requires explicit opt-in.
Platform binaries do not expose skills as files. Setup edits Pi settings only to
move the old Pi Tasks entry's resource filters during the migration above. The cloned repository remains the auditable
source of truth for manual installation.
