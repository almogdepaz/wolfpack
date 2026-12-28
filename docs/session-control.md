# Session Control CLI/API

Wolfpack exposes a scriptable session surface for agents and operators. The server remains authoritative for auth, project selection and path validation, session naming, stable broker identity, and PTY operations. Commands use Wolfpack's ordinary global API auth policy and add no inter-session authorization layer.

## Target a configured Tailnet machine

```bash
wolfpack --machine <short-name-or-fqdn> <control-command> ...
```

The global selector supports `list`/`ls`, `session create`, deprecated `session open`, `agent spawn`, `agent inbox`, `session status`, `session organization`, `session inbox`, `session read`, `session send`, `session wait`, `session prompt`, `kill`, `events`, `file`, and `exec`. Other commands reject it.

A short name is expanded using the exact Tailnet suffix from configured `tailscaleHostname`. A full name must be a canonical HTTPS Tailnet hostname in that suffix; URLs, ports, paths, foreign suffixes, malformed or duplicate selectors, and missing configuration fail closed without a localhost fallback. Before any control request, the CLI sends an exact, bounded `GET /api/machine` probe with redirects disabled, a bounded timeout, and the normal Wolfpack JWT `Authorization` header when configured. The structured handshake must report the selected canonical origin and session-control capability.

Subsequent requests go directly to that verified HTTPS origin. Remote JSON successes retain server fields (except the task endpoint projection described below) and add the verified identity as `"machine": { "tailnetNodeId": string, "installationId": string, "displayName": string, "origin": string }`; server-owned `sessionId` values are unchanged. Without `--machine`, request routing and JSON output remain local and unchanged.

`agent spawn` still uses `POST /api/session-open` and resolves its parent on the selected machine. It does not create cross-machine lineage: a parent absent from the selected machine fails through the existing structured response.

## Session organization

```bash
wolfpack session organization <session-or-id> --json
wolfpack session organization <session-or-id> --group ops --add-tag urgent
wolfpack session organization <session-or-id> --clear-group --remove-tag waiting --revision 3
```

Organization is host-owned classification: multiple stored tags and one optional flat group label. It does not change parents, runtime state, names or machine ownership, and adds no filters. The CLI resolves a live selector once, then pins all organization requests to its UUID. Normal `--machine` routing applies.

The dashboard, sidebar and mobile drawer show collapsible named groups within each machine, followed by ordinary headerless rows for sessions with no group. Free rows have no separate collapse; existing machine collapse governs them, and obsolete null-group collapse preferences cannot hide them. Named groups display as **Group “label”**, distinct from built-in states and actions without changing stored labels. Labels sort deterministically; urgency and manual sibling order remain intact within each group. The highest present ancestor's group governs its whole tree, resolved from the full machine inventory even during search/status filtering. An orphaned tree uses its highest surviving ancestor's group. Needs-you attention remains visible independently of group collapse.

Use a session's ellipsis **Move to group** action to select an existing group, **New group…**, or **Remove from group** in the picker. Removal clears membership even when no free rows are currently shown. A child-invoked move identifies the whole tree it will move. Desktop mouse dragging onto another group is an optional shortcut using the same guarded operation; touch and keyboard always have the menu path. Moving a tree writes only its authoritative root with one UUID/revision compare-and-swap; child annotations are not rewritten. Collapse preferences are local, not replicated. If an external update moves the focused session into a collapsed group, focus returns to that group's toggle in the same chooser; a local move expands its destination and returns to the session action. Groups exist only while sessions carry their labels; there is no empty-group registry or cross-machine move.

The UI neither displays nor edits tags. Existing stored tags and API/CLI tag support are unchanged; UI group writes omit tags, including after explicit conflict review. Unknown or unsupported metadata retains a static diagnostic, is distinct from known-free membership, and cannot be edited.

`GET /api/session-control/organization?sessionId=<uuid>` returns `{ sessionId, organization: { group, tags, revision } }`. `POST` to the same path accepts `{ sessionId, expectedRevision, group?, tags? }` with at least one changed field. `group: null` clears the group; `tags: []` clears all tags. UI/CLI use this shared service; a stale revision returns `409 ORGANIZATION_CONFLICT`. Convenience CLI edits read the revision first; `--revision` supplies an explicit automation precondition. There is no automatic retry of an uncertain save.

Labels are NFC-normalized and trimmed, preserve display case, reject control/format/surrogate characters, and allow 1–64 Unicode code points / 256 UTF-8 bytes each. At most 16 supplied tags are accepted and deduplicated using locale-independent lowercase, retaining first spelling/order. Bodies are bounded to 8192 bytes. Unknown fields are rejected. Canonical no-ops retain the revision; clears retain a revision tombstone.

Records persist privately under `$WOLFPACK_DIR/session-organization/<uuid>.json` (default Wolfpack directory). One server process owns writes; this is not a cross-process transaction. No inventory reconciliation or automatic garbage collection deletes annotations, and a new UUID reusing a name never inherits them.

Dashboard/control projections include the same additive `organization` value. Corrupt/unreadable storage instead yields `{ status: "unavailable" }` without changing terminal liveness. Missing projection on older hosts means unsupported, not empty labels. Direct storage failure is `503 ORGANIZATION_UNAVAILABLE`; backend unavailability remains distinct. CLI failures distinguish unsupported hosts, invalid labels, conflicts and uncertain writes. Read and review before retrying a failed save.

## Create a top-level session

```bash
wolfpack session create <project> [--harness <agent>] [--autonomous|--no-autonomous] [--prompt|--prompt-file|--plan <value>] [--json]
wolfpack session create --project-dir <path> [--harness <agent>] [--autonomous|--no-autonomous] [--prompt|--prompt-file|--plan <value>] [--json]
```

- performs one `POST /api/session-create` request.
- `--autonomous` requests [the autonomy skill](agent-skills.md#opt-in-autonomy) for a top-level Pi, Claude Code or Codex session only. The selected host prefixes a short instruction to the initial user message. Without an objective it still starts a turn. It grants no permissions. Use `--no-autonomous` to opt out once. Both creation APIs accept a boolean `autonomous` override. Omit it to use the selected host's **Settings → Agents → Autonomous follow-through** preference (`settings.autonomousDefault` from `/api/settings`, initially false). Child sessions, task workers and other commands never inherit it and do not accept overrides.
- accepts exactly one project selector: an exact direct-child name under `WOLFPACK_DEV_DIR`, or `--project-dir` for an existing directory anywhere on the server host.
- resolves a relative CLI `--project-dir` against the CLI process working directory before sending it. The HTTP API accepts absolute paths only.
- rejects missing paths, files, final-component symlinks, overlong paths, and ambiguous requests containing both selectors. The server canonicalizes accepted paths before launch.
- selects the configured default command when `--harness` is omitted.
- accepts `shell`, `pi`, `claude`, `codex`, `gemini`, or `cursor` as explicit harnesses.
- allocates `<project>`, then `<project>-2`, `<project>-3`, and so on with bounded collision retries.
- passes one explicit prompt as an opaque argv value when the harness starts; no terminal-readiness send race is involved.
- `--prompt-file <file>` reads instruction text from disk to avoid shell heredoc/quoting failures.
- `--plan <file>` sends the path to the server that runs the child. That server resolves a relative path against the selected project directory (absolute paths are unchanged), verifies it is a readable file there, and launches with a compact "read and implement this plan" prompt naming the resolved path, without copying plan contents. The prompt tells the child to follow the plan's commit/push boundary and, when the plan states none, not to commit, push, merge, or deploy. A missing, unreadable, or non-file path fails with `PLAN_FILE_UNREADABLE` and the resolved path (`planPath` in `--json` output).
- rejects prompts when the effective command is a plain shell.
- json success: `{ "ok": true, "session": string, "sessionId": string, "project": string, "harness": string }`.

## Resolve an existing task endpoint

Any live Pi or Claude Code session with a registered endpoint can send tasks
to and receive tasks from any other such session.
It need not be a child or a dedicated task worker. In either harness, use
`agent_task_resolve({ session: "<name-or-UUID>" })` with optional `machine`
for a Tailnet peer. This reads `wolfpack session status <name-or-UUID> --json`
and returns the pinned `sessionId` and locally routable `taskEndpoint`.
Pass that endpoint unchanged as `agent_task_send.to`; sending does not look up
the name again. Self-send is rejected. The session that originates a task must
verify its outcome and call `agent_task_ack` before teardown. Sending a task
does not give the sender control over the target session's lifetime.

## Connect ChatGPT in Settings (experimental, Linux host)

Use this from another computer without opening a terminal on the Linux host. Open **that host’s own Wolfpack HTTPS URL** on your private Tailnet, not an unrelated machine’s dashboard. Check the hostname in **Settings → ChatGPT**. The server needs the [restricted Pi prerequisites](#operator-setup); on Linux, credentials are stored in owner-only files (see [credential storage](#local-chatgpt-account-setup-experimental-macos-and-linux)), so no unlocked keyring or display is needed. Enable `pi` in Agents and use a disposable project under the configured projects directory to start.

1. Choose a profile name (default `personal`), then **Continue with ChatGPT**. Use a different name for each account or workspace. Complete sign-in in the new tab. If a popup was blocked, use **Open ChatGPT**.
2. OpenAI redirects to `http://127.0.0.1:<port>/auth/callback`. This points at **the device running your browser**, so a connection error is expected remotely. Copy that tab’s entire address, including the query string. Within three minutes, paste it into **Return address** in the original Settings tab and choose **Finish sign-in**. Never send it to a chat, terminal, log or another person. Only use the tab and sign-in you initiated. Close the callback tab and clear your clipboard. If the address is unavailable or the tab reached an unexpected application, cancel and use [local sign-in](#local-chatgpt-account-setup-experimental-macos-and-linux) instead.
   **Finishing replaces the saved login for that profile.** Running sessions using it lose model access on the next request, and existing approvals for it can no longer launch. Finish other work first. The pinned login never silently switches to a replacement.
3. To start a session, open the project picker, choose a project, then **Isolated copy** (turn it on first in **Settings → Isolated copies**). [Isolated copies](#isolated-copies-experimental-linux-host) describes the rest. **Start Pi in a copy** approves one launch with the listed model and starts it immediately. Start only if you agree to share project data and use your plan. The page uses the profile last connected in Settings (default `personal`).
4. **Disconnect** signs the profile out on this host and attempts to revoke its renewable grant. It does not kill a terminal. If revocation is unconfirmed, disconnect Wolfpack in [ChatGPT settings](https://chatgpt.com/settings/usage).

The manual return is Wolfpack’s experimental handoff, not an OpenAI device-code flow. The host verifies state, PKCE, nonce, client and identity before saving credentials. A loopback GET by itself cannot complete Settings sign-in. The sign-in key in the page only finishes that one attempt. Status, model listing, launch and disconnect require a same-origin browser request, which keeps other websites out but is **not an access-control boundary**: any authorized client of this host, and any process running as your user, can use the saved login. The browser and installed page extensions are trusted, as are same-user host processes. Only use trusted devices.

## Local ChatGPT account setup (experimental, macOS and Linux)

Use a separate local sign-in to list models and optionally send a single test prompt. On Linux you can also [approve one restricted Pi session](#approve-one-session-with-chatgpt). Signing in alone never enables Pi. There is no API billing fallback. If your installed CLI lacks these commands, use `bun src/cli/index.ts` from a prepared checkout. The server must also support approved launches.

From a prepared source checkout with generated assets, run the offline checks first. They use synthetic tokens, a real HTTP loopback callback and simulated provider endpoints. The first command uses an in-memory credential store. The second, optional check creates and deletes a randomly named **test** item in the OS keyring and may prompt for permission. Neither requires signing in.

```sh
bun test tests/unit/chatgpt-authorization.test.ts tests/unit/chatgpt-models.test.ts tests/integration/chatgpt-host.test.ts
WOLFPACK_TEST_NATIVE_KEYRING=1 bun test tests/integration/chatgpt-host.test.ts
```

For **CLI** sign-in, use a trusted local terminal on the same desktop as your browser, not a Wolfpack session or SSH. On Linux this also requires `/usr/bin/xdg-open`. Use one unique profile per account or workspace: start with a lowercase letter and use up to 32 lowercase letters, digits, underscores or hyphens. Use the same profile when signing in again.

```sh
wolfpack chatgpt login personal
wolfpack chatgpt status personal
wolfpack chatgpt models personal
```

`login` opens **Continue with ChatGPT** for a separate Wolfpack grant. Complete it within three minutes. No native Pi or Codex sign-in is imported. If the account is verified but plan use is disabled, signing in again explicitly requests consent for the same registration. `status` reports local state, not provider entitlement. `models` fetches the selected account’s visible model slugs and names without running inference. Model operations can renew a near-expiry grant. If renewal is uncertain, disconnect the app in ChatGPT settings before signing in again. Even a successful revocation of the previous token cannot prove an unknown replacement was revoked.

**Optional, consumes plan usage:** replace `MODEL_SLUG` with a listed slug. Only run this if you want to send `Reply with exactly OK.` to that model:

```sh
bun src/cli/index.ts chatgpt probe personal MODEL_SLUG --confirm-plan-usage
```

The probe rechecks the catalog and sends at most one streamed Responses request with `store: false` and no tools. Success requires the expected text and a completion event. It does not prove billing attribution; check [ChatGPT usage](https://chatgpt.com/settings/usage). Cancellation or a failed stream can still consume usage. No automatic retries.

When finished, `bun src/cli/index.ts chatgpt logout personal` clears tokens locally and attempts remote revocation when a refresh token exists. If unconfirmed, disconnect the app in [ChatGPT settings](https://chatgpt.com/settings/usage). Sign out before uninstalling Wolfpack or removing its state directory.

Upgrading on Linux: earlier versions kept the login in the Secret Service keyring, which this version no longer reads. If you signed in with an earlier version, sign out with that version first, or disconnect Wolfpack in [ChatGPT settings](https://chatgpt.com/settings), so the old grant is revoked; then sign in again.

On macOS the login Keychain holds tokens. On Linux they are stored in owner-only (`0600`) files under `$WOLFPACK_DIR/chatgpt/credentials/` (directory `0700`, names hashed), as OpenAI documents for locally hosted tools. A headless Linux host has no unlocked keyring and no display for its unlock prompt. Any process running as your user can read these files, as it could read an unlocked keyring, and so can backups or copies of the disk: exclude that directory from backups you do not trust. Wolfpack refuses a credential file or directory that others can read, or a symlink. Either store retains the verified account/client mapping after sign-out. The opaque host identifier lives in `$WOLFPACK_DIR/chatgpt/host.json` (default `~/.wolfpack/chatgpt/host.json`); do not copy it to other hosts. Operations are serialized. An older Wolfpack version used a lock **directory**, `chatgpt/account.lock/`, which this version never takes over. If a crash of an older version left one, verify that no account operation is running, then remove that empty directory with `rmdir`. Do not run an older version against the same state directory at the same time: it does not see the new lock. The host and same-user processes are trusted; the local-terminal check is not an access-control boundary.

Account operations take a short kernel lock (`flock`) on `$WOLFPACK_DIR/chatgpt/account.flock` while they read, renew or change a sign-in. Each time Settings opens, it shows which sandboxed sessions have model access, each with its model and profile, whichever profile the page shows. **Stop model access** ends that access at once and leaves the terminal open; **Manage usage** opens ChatGPT's usage page. A model turn does not hold it, so status and **Disconnect** work during a turn. **Disconnect** in Settings ends model access for that profile in this server at once, including a turn in progress; the terminal stays open until you stop it. `wolfpack chatgpt logout` from a terminal takes effect at the session's next model request. After a sign-out, a disabled plan or a replaced login, the session's model access retires: Pi is told it ended, and a new session can start. Stop the old session before starting another in the same project. A Settings page acts on the profile it shows. A profile is the unit of consent: if someone signs in to that profile again from another tab, actions from an older page use the new sign-in. The kernel releases the lock when the process holding it exits or is killed, so a crash needs no cleanup. If renewal was interrupted, status reports that renewal is uncertain, and you sign in again.

## Restricted Pi on Linux (experimental)

Use this when Pi should edit the files open in your IDE without inheriting your home, login shell, credentials or host network. **The checkout is live, not a copy** (for that, see [Isolated copies](#isolated-copies-experimental-linux-host)). Pi can read, overwrite or delete its contents, including uncommitted work. Start with a dedicated, backed-up project. Normal sessions still run on the host with your permissions.

```bash
wolfpack session create --project-dir /home/me/dev/example --harness pi --restricted --json
wolfpack session status <returned-session-id> --json
```

The browser does not offer this mode; its new session page has isolated copies instead. The CLI also accepts a project name. `restricted: true` on status/list identifies the broker launch, not a claim made by terminal output. Creation means the broker spawned the command, not that Pi or inference is ready. Check the terminal. Closing the browser does not stop work; quit Pi or use `wolfpack kill <session-id>`. There is no shell after Pi exits.

### Approve one session with ChatGPT

Follow these CLI steps in a trusted local Linux terminal on the server host. The CLI and server need the same Wolfpack state directory. Meet the [runtime and checkout requirements](#operator-setup) below. This path does **not** require a separate model service, socket or `WOLFPACK_RESTRICTED_PI_CONFIG` file.

1. [Sign in and list models](#local-chatgpt-account-setup-experimental-macos-and-linux). Pick a listed slug. Start with a disposable project that contains no secrets.
2. **Only if you agree to send project data and use ChatGPT plan quota**, run the following. It checks your model list, not inference. The CLI finds the package from `pi` on `PATH` without running it. For a wrapper, add `--pi-package-dir /absolute/path/to/pi-coding-agent` and use a trusted, self-contained installation.

   ```sh
   wolfpack chatgpt approve personal MODEL_SLUG --project-dir /home/me/dev/example --confirm-plan-usage
   ```

3. Within five minutes, run the `wolfpack session create ... --harness pi --restricted --chatgpt-approval <id>` command printed by `approve`. An isolated copy does not use a CLI approval: its Start creates its own, and refuses while a CLI approval is pending. Then open the session and enter your prompt. Plain `--restricted` still uses only the separately configured socket. A failed launch never switches providers or runs on the host.
4. Use `wolfpack chatgpt cancel` to remove a pending approval. It cannot interrupt an `approve` command still checking the catalog or a launch already consuming approval. To stop an active session, quit Pi or run `wolfpack kill <session-id>`. Closing a browser tab does not stop work.

**Any client with access to this Wolfpack server can use the pending approval.** The ID selects it; it is not a password. The server checks the approved project and Pi package directories, model and login. It pins directory identities, not file contents. Keep the package under your control. One approval can be pending at a time. A launch attempt can consume approval even if startup fails. Check the session list before approving again. The private approval file under `$WOLFPACK_DIR/chatgpt/` contains paths, directory identities, the model, profile, login fingerprint and expiry, not tokens.

The server binds a private Responses socket to the broker session ID. Each session can have one request active at a time. Model access lasts until the session stops or is killed, with at most 200 requests per session, including tool turns, in any 15 minutes as a guard against runaway loops. This is **not a spending cap**; your ChatGPT plan's own limits apply. Each request must fit the full conversation in 4 MiB and 16,384 input items. These bound host parsing; they are not token limits, and for a 272k-token model Pi usually compacts first. Past either limit the bridge returns HTTP 413, which Pi treats as a full context and tries to compact. If compaction cannot help, use `/new`. A fast tool loop can reach the 200-requests guard first. When the bridge refuses a request, Pi shows why and what to do: model access ended (start a new session), another request still running, the request guard (with the wait), an unsupported request, or a full history. An unsupported request names the check that failed, such as an unknown field a newer Pi version sends. Only the reason code and that check go to the host log, with at most the name of an unknown field, never its value, at most once per reason per minute with a count of the others. After a server restart, the session's next request gets HTTP 503 saying model access has ended. A quiet model turn stays open through keepalive comments. The turn limit is 10 minutes. After a server restart, model access ends. Start a new session; the conversation does not carry over. The bridge supports text and local Pi functions, not arbitrary provider settings or mid-conversation changes to tools and instructions. The model can receive checkout data. Check [ChatGPT usage](https://chatgpt.com/settings/usage) after trying it.

Losing the broker control connection or restarting the server ends model access, even if the terminal survives. Reconnecting a viewer does not. When access expires, stop the session and approve a fresh one. If the process holding the account lock stops, the kernel releases the lock. Never use the same checkout with trusted host automation that runs changed files.

### Try it offline from a source checkout

With the Linux prerequisites below, generated assets and a locally built debug or release broker, point the opt-in test at a trusted Pi 1.10.0 **package directory** (the directory containing `dist/bundle/cli.js`, not your Pi settings):

```bash
WOLFPACK_TEST_PI_PACKAGE_DIR=/absolute/path/to/pi-coding-agent \
  bun test tests/integration/restricted-pi.test.ts
```

The two opt-in trials run real Pi with a private broker and disposable checkout. Each exercises a file write and another turn after a fresh viewer connects. One uses the operator-provided Chat Completions protocol. The other runs the Responses bridge against a synthetic account, in-memory keyring and scripted provider. It also checks Escape cancellation and stopping an active turn when the session is killed. Without the variable, both installed-Pi trials are skipped.

The Responses test uses the same single-use approval and launch path with a synthetic catalog. It does not establish live entitlement, billing, browser sign-in or macOS behavior.

### Operator setup

1. Use a Linux host with working unprivileged Bubblewrap namespaces (`/usr/bin/bwrap` with `--disable-userns`), merged `/usr` including `/usr/lib64` and `/usr/share/terminfo`, `/usr/bin/python3` 3.11+ and `/usr/bin/node` 22.19+. Use a trusted, self-contained Pi package with `dist/bundle/cli.js` and the offline/discovery flags supported by Pi 1.10.0. No personal Pi directory is needed.
2. For ChatGPT, use [one-session approval](#approve-one-session-with-chatgpt) instead of steps 2–3. For a separate model service, provide a **dedicated inference-only Unix stream socket** that accepts HTTP streaming `POST /v1/chat/completions` for the selected model. Wolfpack does not install a model server or forward to a host TCP port. The workload gets **the entire socket**, not just that route. The service must enforce model, request, usage and access limits itself, keep any upstream secrets private, and expose no admin, filesystem, tool, descriptor-passing or general proxy capabilities. Pi sends a placeholder key, not authentication. Never use a general model-management, Docker, SSH or Wolfpack socket. Project data can reach this service and consume quota.
3. Set `WOLFPACK_RESTRICTED_PI_CONFIG` in the **server** environment to an absolute path outside the checkout, e.g. `/home/me/.config/wolfpack/restricted-pi.json`. Use a private regular file (mode `0600`) with exactly these fields. Paths must be canonical, not symlinks. The server user must own the project, file, socket and the latter two's parent directories; use private directories (`0700`). Keep the package, configuration, project and socket separate and their paths under trusted control.

```json
{
  "projectDir": "/home/me/dev/example",
  "piPackageDir": "/home/me/tools/pi-coding-agent",
  "modelSocket": "/home/me/.local/run/inference/chat.sock",
  "model": "local-code"
}
```

Both modes allow just the selected project. Do not select a home, development root, agent state or system tree. Use a checkout without nested mounts. Before each launch, Wolfpack checks every file in the project (except the root `.git`) and covers what could reach outside it instead of refusing the project:

- Sockets, pipes and device files are hidden behind an empty `/dev/null` placeholder, so Pi cannot connect to the program behind them.
- A file hard-linked to a file outside the project (for example `node_modules` from a pnpm or bun package store) is read-only inside the sandbox: the outermost `node_modules` folder that contains it, otherwise the file itself. Hard links kept inside the project, like Cargo output, stay writable. More than 256 separate read-only covers are refused; reinstall those files as copies.
- Each read-only cover records the folder or file it checked during the walk. Before Pi starts, the sandbox refuses a cover reached through a symlink, a cover with another identity or type, and any mount it did not request, so a path swapped between the check and the mount cannot expose a host file.
- Covers apply at launch. A socket a host tool creates in the project later is not covered, and installing or reinstalling packages on the host can replace covered files and lift their covers for the running session: don't start dev servers or install packages in the project on the host while a restricted session is running.
- The check must finish within 30 seconds; a larger project is refused with that reason.

The sandbox mounts `/usr/bin`, `/usr/lib`, `/usr/lib64` and `/usr/share/terminfo` read-only, plus `/etc/alternatives` (the `awk`, `cc`, `c++` and `vi` links), `/usr/libexec` (compiler stages) and `/usr/include` (C headers) when they exist. If common commands such as `cc`, `make`, `git` or `bun` are still missing, Pi's system prompt lists them and says there is no network for installs. Restricted Pi can use `bun` from the server's `PATH`, and `rg` and `fd` when Pi has downloaded them to its own `bin` folder (`~/.pi/agent/bin`, or `$PI_CODING_AGENT_DIR/bin`). Wolfpack copies each one you own, and that no one else can write, into a private store under `$WOLFPACK_DIR/restricted-tools` and mounts the copy read-only on Pi's `PATH`. The rest of `~/.pi` stays hidden.

Restricted Pi loads no extensions, context files, prompt templates or discovered skills. To give it skills, list their folders in `$WOLFPACK_DIR/restricted-pi-skills.json` (default `~/.wolfpack/restricted-pi-skills.json`):

```json
{ "skills": ["/home/me/skills/systematic-debugging", "/home/me/skills/test-driven-development"] }
```

Each listed folder must contain `SKILL.md`. At launch, Wolfpack copies its regular files (not symlinks or `.git`) into a private, read-only store under `$WOLFPACK_DIR/restricted-skills` and mounts the copy at `/opt/skills/<folder name>`; Pi loads exactly those. Their text is sent to ChatGPT like any prompt. Prefer skills that need only Pi's file tools and `bash`: the sandbox has no network, Git history, MCP, browser or Wolfpack control, so skills built around those will not work. Without the file, no skills load. A broken list refuses the launch with the reason.

Keep secrets (including `.env`), service sockets and sensitive links out **throughout** the session. Disable trusted host automation that could run changed files. The project must be the root folder of a valid Git repository whose metadata Pi cannot write: a root `.git` directory, which Wolfpack masks read-only, or a `.git` file that points outside the project, such as a worktree. Wolfpack refuses other layouts before launch: no `.git`, a `.git` without a valid `HEAD`, `objects` and `refs` (host Git would then read the writable folder as a bare repository), linked or unreadable metadata, metadata inside the project, and a repository config that uses `include` or `includeIf`. Select the repository's root folder or a dedicated checkout; run `git init` only in a dedicated checkout. This protects the repository's own metadata, not everything Git runs: settings such as `core.hooksPath` (for example Husky) or filters still run project files that Pi can edit.

**Git repositories inside the project.** Git runs commands named in a repository's config, even for `git status`, and it recognizes a repository by its contents, not its name. Pi can write anywhere in the project, so it could plant one in a subfolder:

- For repositories that already exist in subfolders, the Git metadata (`.git`) is read-only in the sandbox; their working files stay writable. More than 256 are refused.
- While a session runs, about every five seconds (less often in very large projects), and after it ends, the server disables every other repository stored in the project by renaming its `HEAD` to `HEAD.wolfpack-disabled`. Git then ignores it. Enrolled devices get a notification, and the server log lists the files. This continues after a server restart.
- To restore one, wait for the notification that the project is fully checked, about ten seconds after the session ends. Restoring earlier is undone by the next check. Find them with `find . -name 'HEAD.wolfpack-disabled*'`, review `config` and `hooks` next to the file, then rename it to `HEAD`. If a folder has several such files, use the exact name from the server log, which lists up to 100 per check.
- If some folders cannot be read, or the project was moved before the final check, a notification asks you to check it yourself. The server keeps retrying unreadable folders.
- This also disables repositories **you** create or clone inside the project during a session. Worktrees of the project's own repository are not affected.
- A project can have one restricted session at a time. A new one starts after the previous one's final checks, which usually takes under a second.
- A repository can be active for a few seconds before it is disabled. **Do not run Git or other agents in subfolders of the project while a restricted session runs.**

The sandbox limits what Pi does while it runs. It does not make the resulting files safe to run. Review changes before running, building, testing, committing or opening the project in a trusted automation context.

Launch rechecks policy, sandbox setup and socket connectivity. `RESTRICTED_PI_UNAVAILABLE` means check the prerequisites, file permissions, checkout and listener on the selected server. A changed mount or incompatible Pi may also cause immediate terminal exit. The picker and CLI never retry as a host session. Updating the config affects future launches; stop existing sessions separately.

### Scope

This is interactive, top-level Pi only: no launch prompt, plan file, model override, task worker, child delegation or in-sandbox sign-in. A restricted session also cannot own, join or act on a Plan (`wolfpack continuation`): requests that name one fail with `CONTINUATION_RESTRICTED_SESSION`. Files inside an isolated copy cannot be used as Plan results or as a `--plan` file. Only an explicit `chatgptApproval` ID can select ChatGPT. The two create APIs require `restricted: true` with explicit `harness: "pi"` (`/api/session-create`) or `cmd: "pi"` (`/api/create`). The browser pins attach and reconnect to the returned session ID. Tools run inside the same namespaces, with `/project` writable, temporary home and `/tmp`, read-only system tools and Pi, and private loopback bridged to the socket. Project manifest status is ignored for restricted sessions. Tools requiring network, Git metadata or unmounted host files may not work.

This is not a VM, a resource quota, protection from hostile host-side changes, or a change to Wolfpack access control. A person with Wolfpack access can still create unrestricted sessions. No filesystem rollback, inference cancellation guarantee or protection against a compromised host, kernel, runtime or inference service is provided.

## Isolated copies (experimental, Linux host)

Use this when Pi should work without touching your project at all. Pi gets a private copy; your project changes only when you apply the result. **Off by default:** turn on **Settings → Isolated copies** on the Linux machine that will run them. Then pick a project on the new session page and choose **Isolated copy**. Your project, machine and session name come along. That page is only about the copy you are starting. **`/copies.html`** (**All copies**) lists the existing ones, to review, continue or discard. Turning the setting off keeps existing copies: you can still review, apply and discard them, but nothing new starts.

**Start with** lists what can run in the copy:

- **Pi with a ChatGPT plan model**, after [connecting ChatGPT](#connect-chatgpt-in-settings-experimental-linux-host).
- **Pi with a Claude model**, if `pi` on this machine is signed in to Anthropic (`/login`). Wolfpack asks your installed Pi to make each request on the host; the login never enters the sandbox. **With a Claude account sign-in, Anthropic bills this per token as extra usage, not from your plan.** An API key is billed as usual. Images are not sent.
- **A shell**, without any agent or model. **New shell** also opens one beside Pi in an existing copy. It has the same limits as Pi and cannot ask for packages or pages.

You can work in as many copies at once as you like, with one Pi per copy. Each session has its own request guard, so several together can use a plan or an account faster. The link in the header says how many are waiting for you, and **Settings → ChatGPT** can stop the model access of each one.

1. **Start.** Check what will be copied. The page lists the uncommitted files it will include and those it leaves out (names that look like secrets, links, files over 16 MB). Ignored files are never included. Tick the skills Pi should have. **Committed history is copied as it is**, with any secret that is in it.
2. **Work.** Pi can commit in the copy, but it has no remote, network or credentials. Locked packages are installed first (Bun, npm, pnpm and Yarn lockfiles), with scripts off.
3. **Review.** A bar above the terminal and a link in the header lead to the review. After a longer turn you get one notification. Files that can run by themselves come first; that marking is a hint, not a complete list. If the page cannot show every changed line, it says so and does not offer Apply.
4. **Apply.** Writes exactly the reviewed result as uncommitted edits: every file or none. It refuses if a touched file changed meanwhile. Nothing is committed or pushed, and no hooks run. You can go on and apply again; the next review shows only what is new.
5. **Discard** stops Pi and any shell of the copy, then deletes it and the saved originals. It asks first.

**When Pi needs something from outside**, it asks and waits. You see the request with its reason, and **Allow** or **Refuse**. Nothing is sent before you allow it.

| Request | What Wolfpack does |
| --- | --- |
| Package | Installs that one package from the project's own package files, not from Pi's edits. Exact version, scripts off, at least 3 days old. |
| Web page | Fetches that one public `https` address without cookies. Other sites and private networks are refused. **The address can carry data out, so read all of it.** |
| Skill | Gives Pi a read-only copy of a skill that Pi uses on this machine. |

### What it protects, and what it does not

- Your project, home, other projects, credentials and network are out of Pi's reach while it works. What Pi reads is sent to ChatGPT.
- **After Apply the files are real** and can run on your machine. The review is the safeguard.
- The original of every changed file is saved under `$WOLFPACK_DIR/copy-origin/<copy>/applies/<n>/original/` until you discard the copy. If Apply is interrupted while you also move, lock or edit files, it can end partly undone; the message, or the next review of the copy, names the files to check.
- **Do not open a copy's folder yourself**, for example in a shell with a Git prompt or in an editor. Its Git settings belong to Pi and could run commands as you. Wolfpack itself never runs Git there.
- The package installer has network access and can send simple read requests to services on this machine.
- Conversations do not survive a server restart; the copy does. Start Pi again in the same copy.

### Projects on another machine

The copy always runs on the Linux host. The machine with the project needs the same Wolfpack version. It alone knows the project's folder: it sends the copy, fetches the approved result and applies it.

Not supported: dependencies that are folders in the project (`file:`), folders inside a larger repository, and shallow or partial clones. pnpm and Yarn lockfiles are not updated when a package is added.

## Opt into task-worker readiness

`--task-worker` selects prompt-free launch and endpoint readiness, not a tool
permission policy. A human can direct the session and it can delegate with or
without an assignment. In wolfpack-tasks 0.4.0, `WOLFPACK_TASK_WORKER=1` only
keeps idle polling at one second and archives queued answers and information
from before an accepted completion instead of waking the finished worker.

Add `--task-worker` to `session create` or `agent spawn` only with `--project-dir <absolute-existing-worktree>`. It requires the child (or top-level session) to use the Pi or Claude harness; a child may select one with `--harness pi` or `--harness claude` regardless of the parent's supported harness. Claude task workers are described in [Claude task workers](#claude-task-workers); the rest of this section describes Pi task workers. It accepts optional `--model` for child Pi and Claude sessions, and rejects named-only project selection, `--prompt`, `--prompt-file`, `--plan`, and `--notify-parent`. `--readiness-timeout-ms <1..60000>` bounds the server gate (default 30000 ms); the CLI request deadline includes a small response grace period.

Before creating anything, Wolfpack resolves and validates only the resources it will launch: `WOLFPACK_TASK_WORKER_PI_EXECUTABLE` (otherwise `pi` from `PATH`) and `WOLFPACK_TASK_WORKER_PI_TASKS_EXTENSION` (otherwise `$PI_CODING_AGENT_DIR/npm/node_modules/@sgtbeatdown/wolfpack-tasks/src/extension.ts`, falling back to the pre-rename `@sgtbeatdown/pi-tasks` install path while it is the only one present, or `~/.pi/agent/...` when the Pi config directory is unset). Both configured paths must be absolute; the executable must be a regular executable file (working package-manager symlinks are accepted), and the extension must be a readable regular file.

### host-owned launch policy

Workers inherit normal Pi extension discovery by default while retaining the mandatory Pi Tasks extension. Set `extensionPolicy: "isolated"` to disable discovery, or add readable absolute local extension files. The private host file is `~/.wolfpack/task-worker-policy.json`; services/tests may set the absolute `WOLFPACK_TASK_WORKER_POLICY_PATH` override. The dashboard's host-wide Agents & tools control changes only `defaults.extensionPolicy` in that private file; it never exposes or edits environment, project, extension-path, or Pi-option overrides. The policy is deliberately not a repository file: an untrusted checkout cannot select executable extensions or inject environment before Pi makes its own project-trust decision.

```json
{
  "defaults": {
    "extensionPolicy": "isolated",
    "extensions": ["/opt/wolfpack/extensions/worker-tools.ts"],
    "env": { "PI_ASYNC_PREFIX_COMPACTION_START_RATIO": "0.5" },
    "piOptions": { "thinking": "high", "offline": true }
  },
  "projects": {
    "/absolute/canonical/worktree": { "extensionPolicy": "inherit" }
  }
}
```

Precedence is defaults, then host defaults, then the canonical server project key, then the per-spawn override. Scalars replace; `extensions` replaces the optional list (`[]` clears it); `env` and `piOptions` merge by key, and a `null` override explicitly clears one inherited key. Pi Tasks remains mandatory and is canonicalized/deduplicated with optional files. Present malformed, unreadable, oversized, dangling, or unsupported configuration fails before session creation; an absent host file keeps the inherited-discovery default.

Allowed `piOptions` are only `thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `offline`, and `verbose`. Model selection remains the existing child `--model` option. There is no arbitrary argv or shell escape hatch. Worker env names, values, and count are bounded; `WOLFPACK_*`, identity/relay/config/executable-resolution variables, and shell transport values are reserved. Ordinary provider/application values and `PI_ASYNC_PREFIX_COMPACTION_START_RATIO` are allowed. After precedence and null-clearing, the aggregate UTF-8 bytes of environment names and values must not exceed 32 KiB; this cross-field byte rule is enforced at runtime because JSON Schema cannot represent it. Configured values are injected before the worker's normal `SHELL -lic` startup, so shell rc files may override them; values never appear in Pi argv.

Use `--task-worker-policy-file <local-json-file>` to send one parsed per-spawn override to the selected host. It is read locally, never embedded in a shell command. Add `--task-worker-dry-run --json` to either task-worker launch path to validate the same host/project policy without creating a session. Its typed result lists mode, canonical extension paths, safe Pi options, environment **key names only**, and source precedence; it never returns environment values or raw host policy contents.

`inherit` enables Pi's normal global and, after Pi trust, project extension discovery. Extra extensions and inherited extensions execute as the host user; this is resource selection, not a sandbox. Wolfpack never passes `--approve` or mutates Pi trust. A project may therefore prompt for trust, and readiness still proves only the live Pi session/root/relay endpoint—not extension execution, model readiness, or task success. The same policy resolves on the target host for Tailnet launches; local CLI policy-file paths are sent as parsed data, so they must not be assumed to exist remotely.

Common examples:

1. no policy file or flags: normal Pi discovery plus mandatory Pi Tasks.
2. host default `{ "extensionPolicy": "inherit" }`: normal global discovery, with project resources still subject to Pi trust.
3. canonical project override `{ "extensionPolicy": "isolated", "extensions": ["/opt/wolfpack/repo-tools.ts"] }`: discovery disabled while one local allowlisted extension remains loaded.
4. worker override `{ "env": { "PI_ASYNC_PREFIX_COMPACTION_START_RATIO": "0.5" }, "piOptions": { "thinking": "high", "offline": true } }`: safe worker env and bounded native Pi options.
5. Tailnet preview: `wolfpack --machine host.tailnet.ts.net agent spawn --project-dir /absolute/worktree --task-worker --task-worker-dry-run --json`; this evaluates the remote host policy and creates nothing.

The child launches Pi with the explicit extension and `WOLFPACK_TASK_WORKER=1`; no startup assignment prompt runs. Success waits only for the exact live broker `sessionId`, exact canonical project root, Pi harness, and a lease-valid endpoint in the selected relay profile. The normal memory-owned profile also checks that endpoint and epoch have not changed before returning. It does not infer model readiness, task execution, or state from terminal output. A ready local success additionally returns `taskEndpoint: { relay, id }`.

### Claude task workers

Claude task workers need the Claude task integration, which `wolfpack setup` installs and records as `claudeTaskIntegration: true` in `~/.wolfpack/config.json`. The integration is on only while that flag is set and the managed-settings drop-in `wolfpack.json` sets `channelsEnabled: true` and allows the `wolfpack-tasks` channel plugin; Wolfpack reads both files for each launch and request. While it is off, a Claude task-worker launch fails before session creation with `INVALID_REQUEST` (HTTP 400). The error names `claudeTaskIntegration` and `wolfpack setup` when the flag is off, and names the drop-in problem, `wolfpack setup` and `wolfpack doctor` when the drop-in is missing or wrong. Wolfpack resolves `claude` from `PATH` and launches `claude [--model <model>] --channels plugin:wolfpack-tasks@wolfpack-tasks` with `WOLFPACK_TASK_WORKER=1` and `WOLFPACK_PORT`; no startup prompt runs. A child `--model` passes to Claude's native per-session `--model` option; it does not change Claude's saved default model. The task tools come from the `wolfpack-tasks` Claude plugin, so the Pi host policy and `--task-worker-policy-file` do not apply. The CLI rejects `--task-worker-policy-file`, and the server rejects `taskWorkerPolicy` with `INVALID_REQUEST` and the error `taskWorkerPolicy applies only to Pi task workers`. `--task-worker-dry-run --json` checks the integration gate and resolves the `claude` executable, then returns `taskWorkerLaunch: { harness, executable, channel, model? }` without creating a session. Readiness checks the same exact session id, project root, Claude harness and lease-valid relay endpoint.

While the integration is on (flag and drop-in), every ordinary session that launches the stock `claude` command also gets `--channels plugin:wolfpack-tasks@wolfpack-tasks` and `WOLFPACK_PORT`, so it can receive task mail. `--channels` takes several values, so Wolfpack puts `--` before a startup prompt (`claude --channels <spec> -- <prompt>`). Wrapper commands that only contain `claude` launch unchanged.

For a remote launch or exact `session status` selection, the CLI resolves that
endpoint through the coordinator's **local** live registration and host-verified
trusted Tailnet peer route (all visible online peers are assumed honest). `WOLFPACK_SESSION_NAME` must identify the local coordinator;
normal JWT configuration must authorize both control servers. The resulting
`taskEndpoint` is a locally routable opaque alias, with `taskRouting` describing
the source epoch/origin and `remoteTaskTransport` retaining the destination's
registration metadata. Resolution is bounded to 12 seconds after the remote
operation. Remote `list --json` does not allocate routes for the whole fleet: it
prints `remoteTaskEndpoint`/`remoteTaskTransport` and asks you to select an exact
session with `session status`.

If qualification fails, there is **no `taskEndpoint`**: the output retains the
remote `sessionId`, records `taskEndpointError`, and selected launch/status exits
nonzero. The remote session may have been successfully created and is **retained**;
inspect or explicitly kill that exact remote ID rather than blindly retrying
creation. This is not a claim of cleanup, task execution, or delivery.

After creation, a failed root/identity/liveness/endpoint check or deadline kills only the exact created stable ID. Failure responses use `TASK_WORKER_NOT_READY`; they retain `createdSession` plus `cleanup: "completed" | "unconfirmed"`. Resource preflight failure returns `TASK_WORKER_PREFLIGHT_FAILED` without creating a session.

## Spawn a child agent

```bash
wolfpack agent spawn <project> [--harness <agent>] [--name <session>] [--model <provider/model>] [--prompt|--prompt-file|--plan <value>] [--notify-parent] [--outlive-parent] [--json]
wolfpack agent spawn --project-dir <path> [--harness <agent>] [--name <session>] [--model <provider/model>] [--prompt|--prompt-file|--plan <value>] [--notify-parent] [--outlive-parent] [--task-worker [--task-worker-policy-file <path>] [--task-worker-dry-run] [--readiness-timeout-ms <1..60000>]] [--json]
```

- performs one `POST /api/session-open` request.
- uses the same mutually exclusive name/`--project-dir` selection and server validation as top-level creation.
- requires `WOLFPACK_SESSION_NAME` and `WOLFPACK_AGENT_KIND` from the current parent agent.
- resolves the parent through structured broker identity; the parent must still use a supported agent harness.
- inherits the parent harness by default. `--harness <pi|claude|codex|gemini|cursor>` selects a different child harness without changing parent lineage; `shell` is not accepted for children.
- accepts `--name <session>` for meaningful child names such as `200-security-review`; if omitted, derives `<parent>-sub-agent`, then numbered names.
- for Pi and Claude children, accepts a bounded nonblank `--model <provider/model>` value and passes it unchanged to the harness's native `--model` option. The parent harness does not matter; a child other than Pi or Claude rejects `--model` and `--task-worker` before creation.
- passes only explicit startup instructions; it does not inherit the parent transcript, model context, or summary.
- supports `--plan <file>` and `--prompt-file <file>` like top-level creation.
- `--notify-parent` adds a compact child instruction to call `wolfpack agent notify-parent` when done or blocked. That command queues the message in the live parent's inbox and also notifies enrolled human devices (see below). Startup prompts and `--notify-parent` are for manual or interactive sessions: they give no task ID, deadline or tracked completion. Delegated agent work uses a `--task-worker` endpoint (or an existing session's registered endpoint) and one task assignment instead; see [Opt into task-worker readiness](#opt-into-task-worker-readiness).
- stores structured parent ID/name metadata and sends a best-effort typed browser notification when opened.
- if the parent check fails after an ordinary child launches, the error includes `createdSession: { session, sessionId }` and `cleanup`. `completed` confirms that exact UUID is gone or dead; `unconfirmed` means check it before retrying. `retained` means `--outlive-parent` left cleanup to you. Stopping the child cannot undo actions it already took.
- records the child's cleanup policy in its parent identity: `cascade` by default, `outlive` with `--outlive-parent`. A `cascade` child is killed with its parent (see [Parent-owned teardown](#parent-owned-teardown)); an `outlive` child keeps running.
- json success has the same fields as top-level creation, including stable `sessionId`; `harness` reports the child's harness.

`wolfpack session open` remains a deprecated compatibility alias for `wolfpack agent spawn` and accepts the same selectors, optional `--harness`, and Pi- or Claude-child model selection. It never means top-level creation.

The browser project picker keeps the configured-root catalog as its default. **Open existing directory** accepts a server-local absolute path; it does not enumerate the filesystem or create directories outside `WOLFPACK_DEV_DIR`.

## Keep handoffs short

For a manual or interactive plan session (outside the task contract), prefer the compact generator:

```bash
wolfpack agent spawn <project> --name 200-implementation --plan .plans/000-task.md --notify-parent --json
```

Put durable instructions in the repository plan. Pick a short issue/role slug for `--name` so the delegation graph stays readable. Do not duplicate the plan, source inventory, testing policy, and architecture in every launch prompt. For bespoke long text, write it to a file and use `--prompt-file`.

## List and inspect without terminal scraping

```bash
wolfpack list --json
wolfpack session status <session-or-id> [--json]
wolfpack session inbox <session-or-id> [--since <seq>] [--json]
wolfpack agent inbox [--since <seq>] [--json]
wolfpack agent children [--json]
wolfpack session read <session-or-id> [--json]
```

- `list --json` uses the lightweight `/api/session-control/list` route and returns active structured identities as one JSON envelope, without terminal previews.
- `status` returns canonical name, stable ID, active state, project path, `projectDir` alias, project name, harness, optional parent identity, and bounded `terminal` liveness (`ready | dead | unavailable`). It also adds optional read-only `runtimeState`: the last agent runtime state (`AgentRuntimeState`: `state`, `authority`, `source`, `freshness`, `observedAt`, `changedAt`, and more) that the session observer recorded, about every 5 seconds. `runtimeState` is absent until the first observation of the session. Wolfpack itself treats `working`, `running` and `output` as busy, the same set that holds back quiet alerts for a parent. With `authority: "program"` the state comes from the program's own OSC 7501 report. With `authority: "fallback"` it comes only from rendered terminal changes (`output` or `idle`), which is weak evidence. Claude sessions populate the field like any session; without an OSC 7501 emitter they get only the `fallback` states. Dead targets return `SESSION_DEAD`; unknown, ambiguous, and backend-unavailable targets use the same structured failure envelope. It does not capture terminal output.
- `read` is the explicit full broker-snapshot operation.

### Relay degradation and recovery

Session identity and terminal liveness come from the broker, not the task relay. If optional registration lookup times out, is closed, or cannot be admitted, `/api/session-control/list` and `/api/session-control/status` still return HTTP 200 for live sessions. Each affected session adds `taskRelay: { status: "unavailable", recovery: string }` and omits `taskEndpoint`/`taskTransport`. Inspect these fields in `--json` output: this is a degraded metadata read, **not** task readiness or a retry-safe task result. Successful lookup with no registration simply omits those fields and `taskRelay`; healthy payloads are unchanged. Dead, missing, ambiguous, and genuinely unavailable broker responses retain their existing failure codes. Dead-status and inbox reads do not query the relay.

registration lookup retains bounded admission/deadlines. with default SQLite relay storage, timeout stops the worker and returns an explicit potentially committed outcome. the server owner confirms termination before the next request reopens the same private journal and epoch. it never replays the interrupted mutation or recreates endpoint identities. compatible endpoints automatically resume recorded protocol work. explicit memory-only server storage retains its stopped-until-restart behavior; both use the unchanged `volatile-v1` wire interface. transient pressure can clear without a restart. for persistent storage, ownership or process failures, inspect the [recovery contract](task-recovery.md) before an owner-authorized service operation:

1. On a **managed-service host**, explicitly run `wolfpack service restart --server-only`. This restarts only the Wolfpack server and leaves sessions broker-owned; do not use `--broker` for relay recovery.
2. For a **foreground host**, first verify whether the invocation owns the broker; see the [installation lifetime contract](installation.md#curl-installer-persistent-cli). Restart through the existing launch mechanism preserves sessions **only when the broker is verified to be independently owned**. Stopping/restarting a foreground invocation that owns its broker terminates that broker and its sessions; stopping only its server child triggers the same cleanup and is not a preservation workaround. For an invocation-owned broker or unknown ownership, do not restart unless you explicitly accept session loss. The managed-service command is not foreground-process recovery.
3. the same live RAM-only plugin processes automatically resume their original generation, endpoint and recorded outbox against the reopened SQLite relay; no `/reload`, new assignment or manual rebind is required. plugin-process restart is not recovered. a memory-only server loses its epoch and requires fresh binding. verify registration separately from exact-ID terminal liveness.

server SQLite journals preserve accepted mail, receipts and forwarding identities; memory-only server state is still lost. interrupted mutations may have committed. retry only committed protocol envelope/ACK identities, never user tool actions or assignment execution. mismatched/corrupt state is blocked rather than silently replaced. live plugins retain semantic/presentation state in RAM; durable task transport is not exactly-once execution.

### Passive visible-screen snapshots

`GET /api/session-control/snapshot?sessionId=<full UUID>` is the dashboard's read-only inspection surface. When a terminal opens into an occupied-session conflict, its overlay offers **Inspect** beside **Take Control**; ordinary session cards remain compact. The overlay pins the selected session UUID and machine before inspection, captures the current visible screen at the broker's existing geometry, and returns bounded plain text plus capture time, rows, columns, cache freshness, and an explicit truncation flag. It does not attach a PTY websocket, subscribe to output, send input, resize, reflow, or acquire terminal control. Snapshots are not live; clients refresh at most every two seconds and must present capture age. The server bounds active captures, cache entries, text, and encoded responses; busy or unavailable captures are retryable.
- names remain accepted for humans; automation should retain and use `sessionId` returned by create, spawn, list, or status.
- selectors that ambiguously match a name and another session's ID fail closed.
- Pi/agent task layers may use `session status <selector> --json` only as Wolfpack-owned target evidence: selector resolution, broker/session existence, stable identity, project path, harness, and terminal liveness. They must not infer Pi model readiness or task completion from Wolfpack status. `runtimeState` is an advisory busy/idle observation, for example to choose a wake mode; it is not readiness or completion evidence.

## Parent-owned teardown

Teardown is parent-owned: when the parent decides a child is no longer needed, it must explicitly tear down that exact session. Completion or blocking alone is not an automatic cleanup trigger; a persistent role session may be retained for follow-up. In Pi, `/quit` exits the harness only; it does not call Wolfpack teardown, so the shell-backed Wolfpack session may remain active.

```bash
# Local
wolfpack kill <session-or-id> --json

# Configured Tailnet peer
wolfpack --machine <short-name-or-fqdn> kill <session-or-id> --json
```

`kill` accepts the same opaque selector rules as inspection. It uses Wolfpack's ordinary global API auth policy; `--machine` first verifies the configured Tailnet target and carries the normal JWT authorization when configured. A local JSON success is `{ "ok": true, "session": string, "sessionId": string, "cascaded": [...] }`; a remote JSON success retains those fields and adds verified `machine` identity. After success, verify teardown through the matching target's active-session list:

```bash
wolfpack list --json
wolfpack --machine <short-name-or-fqdn> list --json
```

The killed `sessionId` must be absent. Do not treat `/quit` as a substitute, and do not kill a session without explicit authority for that exact target.

### Child cleanup cascade

A child spawned with the default `cascade` policy is killed together with its parent. The cascade is recursive: each child's own recorded policy decides whether it follows its parent, so an `outlive` child and its subtree stay running. A child created before the policy existed has no recorded policy and never cascades.

- triggers: a successful `POST /api/kill` of the parent, or the parent's death. Death means a lifecycle exit frame, or a dead or missing entry in a session table that the server read successfully. An unavailable read is not death.
- `cascaded` in the kill response lists each cascade child as `{ sessionId, session, outcome, reason? }`. `outcome` is `killed`, `already_gone` (the child was already dead in the session table, or the broker answered the kill with `session_not_alive` or `unknown_session`; its own cascade children still follow their policy) or `failed` with a `reason`. A failed child keeps its children.
- when the session table cannot be read after the kill, the parent is still killed, `cascaded` is empty and `cascadeError` gives the reason. The server retries cleanup on the next successful session table read in the same boot, even if the exit notification arrived during the kill. The browser and human CLI warn about incomplete cleanup and failed child kills; JSON retains the per-child results.
- a parent-death cascade logs each child at info (`parent death cascade`, with `parentSessionId` and `childSessionId`).
- each session is cascaded at most once per server boot; a cycle or a second trigger does not kill again.
- same machine only. The cascade reads and kills through the local backend and never calls a peer.
- no cascade after a server restart: the first session table after startup is the baseline, so a parent that died while the server was down does not cascade its children. Kill them explicitly.
- `wolfpack agent children --json` reports each child's `cleanup`: `cascade`, `outlive`, or `none` when no policy is recorded.

## Send and wait

```bash
wolfpack session send <session-or-id> <text...> [--no-enter] [--ensure-submitted] [--observe-ms <1..10000>] [--json]
wolfpack session wait <session-or-id> <text> [--timeout-ms <1..600000>] [--json]
wolfpack session prompt <session-or-id> <prompt...> --until <text> [--no-enter] [--timeout-ms <1..600000>] [--json]
```

- `send` writes through the broker input plane and appends Enter unless `--no-enter` is set. In a Claude session, Enter after non-empty text is its own write, ~100 ms after the text, because Claude Code reads text and Enter that arrive together as a paste and keeps the Enter as a newline; `--observe-ms` counts from that Enter. Writes to one Claude session wait for each other, so another `send` or `prompt` cannot land between a text and its Enter; that wait counts against the caller's deadline, and other sessions do not wait. Other harnesses get the text and Enter in one write. `prompt` writes the same way. Like `prompt`, the server pins the resolved `sessionId`, subscribes to output, then writes, and reports what it saw within `--observe-ms` (default 1500, max 10000). One deadline bounds each write, including the status reads before and after it and the subscribe; nothing is written once it has run out, and nothing observed after it counts, including a status read answered or stamped after it:
  - `delivery`: `delivered` (output, or a program status change the broker stamped after the write, followed it), `not_delivered` (nothing was written; `reason` is `target_unavailable`, `target_replaced`, `target_exited`, `replay_gap`, `backend_unavailable` (for example, the output subscription never became ready), or `timed_out` when the window ran out before the write could start, including while it waited for earlier writes to the same Claude session), or `unverified`.
  - `outcome`: `submitted` (the program's OSC 7501 root status was seen waiting and then left it with a record stamped after the write: `idle` to any other state, or `done` to `working`, `blocked` or `error`. Claude Code and Pi report `done` between turns, so `done` counts as waiting; `done` to `idle` or to a re-stamped `done` is not a new turn. A status the broker stamped at or before the write, even if its paced event arrives later, is not evidence, and a busy program going straight to `done` or `blocked` is not submission; records are ordered by that stamp, so a status read that returns a snapshot older than one already pushed, or taken before a clear that already arrived, is ignored, and two records with the same stamp but different states leave the outcome `unverified`), `pasted_not_submitted` (the text arrived but an `idle` or `done` status stayed untouched, so Enter was swallowed), `not_delivered`, or `unverified` (no status record, a busy status, a status that changed but stayed waiting, no observed waiting status before the change, or no evidence). With `--no-enter` nothing is submitted and `outcome` mirrors `delivery`.
  - `ok` is true for `submitted` or `unverified` (`delivered` or `unverified` with `--no-enter`); `observedMs` is the time watched after the write, never more than `--observe-ms` per write.
  - `--ensure-submitted` re-sends one `\r` when the first write reads as `pasted_not_submitted` and adds `retried: true` only when that `\r` was written; if it could not be written, the first result stands. It never retries twice or on any other outcome.
  - Submission needs a program that reports OSC 7501 status (see [broker-protocol.md](broker-protocol.md#program-status-osc-7501)). An `idle` record left by a program that exited without clearing it (no OSC 133 shell integration) can make a shell command read as `pasted_not_submitted`. A `done` record survives both exit and OSC 133 prompts, so the shell that an agent session leaves after Claude Code or Pi exits reads the same way, and `--ensure-submitted` then writes one extra `\r` to that shell.
  - Exit codes: `0` for `submitted`, `delivered` and `unverified`; `7` for `pasted_not_submitted`; `3` when not delivered because the target is gone or replaced; `6` when not delivered for any other reason. A backend that could not take the input still answers HTTP `503`, now with the outcome fields beside `error`; `--json` prints those validated fields with the generic `BACKEND_UNAVAILABLE` error. Plain output prints the outcome (yellow) unless it is `submitted` or `delivered`; `--json` prints the full response.
  - Servers from before outcome reporting answer `{ok, session, sessionId}` only; the CLI treats that as success (exit `0`).
- `wait` checks the current snapshot, then subscribes from its sequence number with a bounded buffer and timeout.
- `prompt` performs one `POST /api/session-control/prompt` request. The server resolves the selector once, pins the returned `sessionId`, registers broker output observation, waits for subscription readiness, records `outputBoundarySeq`, and only then writes input to that stable ID.
- `prompt --until` is explicitly an `output contains` terminal primitive. It does not infer agent or task completion. Typed agent-state and delegated-task predicates remain deferred to #209 and #211.
- prompt outcomes are `matched`, `timed_out`, `target_exited`, `target_unavailable`, `target_replaced`, `replay_gap`, or `backend_unavailable`. The bounded JSON envelope always includes canonical `session`, stable `sessionId`, `outcome`, and nullable `outputBoundarySeq`.
- `target_replaced` means the pinned stable ID disappeared while its resolved session name now maps to a different stable ID; callers must re-resolve explicitly before retrying.
- typed agent-state/delegated-task predicates and explicit cancellation are still deferred until #211 provides the structured event/cursor substrate; `prompt --until` remains output-contains only.
- JSON responses from standalone `wait` retain their existing shape for backward compatibility; `send` adds the outcome fields above.

### Notify and poll the parent inbox

`wolfpack agent notify-parent [--message <text>] [--json]` wraps `POST /api/notify`; it is intended for manual or interactive children launched with `--notify-parent`. It is outside the task contract: a notification, or a refused one followed by runtime `done`, is not task completion evidence. The CLI sends the parent ID/name from `WOLFPACK_PARENT_SESSION_ID` / `WOLFPACK_PARENT_SESSION_NAME` and an optional informational `from` from `WOLFPACK_SESSION_NAME`. The server queues the message only for that exact live parent ID **and** name, and still sends web push to the human's devices enrolled on this host (see [phone-pwa-notifications.md](phone-pwa-notifications.md)). The message itself is never typed into the parent terminal; a matching child's message becomes a [child event](#child-events), and only its enumerated fields can reach the parent as a [typed note](#delivery-to-the-parent-agent).

- CLI messages must contain non-whitespace text and fit within **500 UTF-16 code units** (not Unicode code points). Blank or overlong messages exit `2` before any request, with a `notification not sent` diagnostic and the actual length. The CLI does not truncate.
- `POST /api/notify` retains `ok: true` for acceptance, `sent`, `failed`, `pruned`, `delivered` (`sent > 0`), and push-only `reason` when not delivered: `no_subscriptions` or `delivery_failed`. Rate limiting and push subscription handling are unchanged.
- It also returns `parentInbox: {queued:true, seq}` or `{queued:false, reason:"no_parent"|"parent_not_found"}`. `no_parent` means no session target; `parent_not_found` means the exact live ID/name could not be confirmed (including backend unavailability). A same-name replacement is never substituted.
- `from` is optional, at most 100 Unicode code points, and **unverified**: it is not authenticated sender identity or task-completion evidence.
- Exit `0` when the inbox is queued, even without push subscriptions or when push fails; plain output reports `parent inbox queued (seq N)` and warns about missing/failed push delivery. Otherwise the existing push exits apply: `0` when delivered (or legacy `ok:true` without `delivered`), `8` for `no_subscriptions`, `6` for `delivery_failed`. Plain output also reports why the inbox was not queued.
- Malformed or contradictory delivery/inbox fields remain protocol errors (exit `1`, `invalid /api/notify response: …`). `--json` prints the full response, including the inbox result, without plain warnings.

Poll without terminal scraping:

```bash
wolfpack agent inbox --json
wolfpack agent inbox --since 12 --json
wolfpack session inbox <parent-session-id> --since 12 --json
# optional live follow (no replay)
wolfpack events --session <parent-session-id> --kinds parent_notified,child_event --json
```

Both inbox commands call `GET /api/session-control/inbox?session=<name-or-id>[&since=<seq>]`, using the same selector and not-found/dead/ambiguous/unavailable envelopes as `session status`. `agent inbox` resolves the current agent session from its Wolfpack environment, preferring the injected stable ID; it uses the same missing/unsupported-context error path as spawn. Both support the verified `--machine` selector like status; this reads that host's inbox, not a cross-machine relay.

Inbox reads are available to any caller with this host's ordinary API access, the same as `session status`. They are not parent-private and must not be treated as private child/parent messaging.

The response is `{session, sessionId, bootId, notifications:[{seq, at, message, from?, childEvent?}]}`. `bootId` identifies the inbox store that assigned the sequences; when it changes, sequences restarted, so read again without `since`. `seq` starts at 1 per parent, `at` is an ISO timestamp, and `since` is a non-negative safe integer returning only entries with `seq > since`. Reads do not consume entries; retain the last sequence to avoid duplicates. Plain output is `seq at [from] message` per entry (sender omitted when absent); line breaks are replaced with spaces in human inbox/event lines, while JSON preserves the original text.

Malformed inbox success replies exit `1`; JSON output is an `ok:false` error envelope with code `INVALID_INBOX_RESPONSE`, while plain output diagnoses the invalid inbox response on stderr. Both aliases validate identity, entries and limits before reporting success, including the exact stable self ID when known.

By default, `parent-inbox-v1.sqlite` beside the relay journal retains the newest **100** entries per parent session ID. Notifications, child events, consumed sequences and the store ID survive server restarts. Parent exit deletes that inbox. The first authoritative broker listing prunes absent parents; an unavailable broker is not proof of exit. Explicit `WOLFPACK_TASK_RELAY_STORAGE=memory` loses the inbox and changes the ID on restart. A corrupt or unreadable store returns HTTP 503 with a `PARENT_INBOX_STORAGE_*` code, never an empty replacement.

Slow pollers can miss evicted entries. A harness restart still loses its in-flight task state. The parent inbox is not a durable task ledger or an acknowledgement protocol. Verify the child's actual work before cleanup. Delegated work uses the task tools instead: a `--task-worker` endpoint child (Pi or Claude) reports with `agent_task_message` and `agent_task_done` on its task ID, and the parent calls `agent_task_ack`. Task-worker launches reject `--notify-parent`.

#### Child events

The server also tells a parent what its children did, with no child action. It derives events from the observed runtime state of every live session whose identity names a parent (`agent spawn` children), on this machine only. Each event is a parent inbox entry with a structured `childEvent` (kind `wolfpack.child_event/v1`) and a `child_event` live event:

- `blocked`: the child's own status (OSC 7501 program status or the project status manifest) says it waits for input; carries `inputKind?` and the program's `message?`.
- `error`: the child's own status says it failed.
- `done`: a runtime/turn settlement notice, not task completion. The program reported `done`, or the child went from busy to `idle` after a `session send` wrote input with Enter to it. The send arms this when the write succeeds, not when its observation returns, so a child that finishes while the send is still observed is reported. A `--no-enter` send or a failed write does not arm it.
- `exited`: the child session exited or was killed; carries `reason`, `exitCode?`/`signal?` and up to 5 `lastLines` of its last observed screen. The broker exit frame or a successful session table read reports it, whichever comes first, and the child gets one `exited` either way. The server remembers the last 1024 exited child session IDs, so an observation that read the child as live before its exit does not track it again. A table read reports a tracked child that is listed dead or is gone from the list, so an exit missed while the broker was disconnected is still reported. An exit found this way carries no `exitCode` or `signal`. While a kill reply is outstanding the table waits for it, and a successful kill reports `reason: "killed"`. An unavailable table reports nothing.
- `message`: `agent notify-parent` from a sender whose unverified `from` name matches a live child of this parent. The entry keeps the message text; other senders stay plain notifications.

`done` can occur between phases of one assignment, and a child can resume work and report it again. Human-facing output calls it `runtime settled`; structured JSON retains `event: "done"` and its runtime `state`. Task results are the task protocol's separate terminal indication, not parent acceptance. For full-startup children, require an explicit completion/blocker handoff. Verify the actual work before accepting either kind of handoff.

`childEvent` fields: `kind`, `eventId` (child session ID, `bootId` and `seq`), `bootId`, `seq` (the entry's inbox sequence), `childSessionId`, `childName`, `parentSessionId`, `event`, `state` (the child's runtime state), optional `inputKind`, `message` (at most 500 code points), `lastLines`, `authority`, `reason`, `exitCode`, `signal`, and `observedAt`. New optional fields may be added; ignore unknown fields. The entry `message` is a one-line summary (for example `blocked (permission): run rm?`) and `from` is the child name.

A child produces at most one event per entry into a state: repeated reports in the same state do not repeat the event. A child spawned by this server process is tracked from creation, so its first `blocked`, `error` or `done` is reported even when it is the first state observed. A child first seen after a server restart (restart recovery) uses that first observation as a baseline and produces no event, so events that happened while the server was down are lost. Screen heuristics alone never produce `blocked` or `error`. A `blocked` child event (program or manifest status) also starts a "Needs input" web push episode at the moment the child became blocked, so the push needs no screen change (see [phone-pwa-notifications.md](phone-pwa-notifications.md)). When the screen capture failed at that moment, the episode starts at the first observation with a fresh capture while the child is still blocked; a block whose episode already became due keeps that episode across a capture gap: it does not start another one, a delivered push is not sent again, and a failed push resumes its remaining retries. It goes through the same quiet-alert policy: it is sent after the quiet interval (30 s by default) if the child is still blocked, never in `disabled` mode, with the usual per-session debounce and retry limit. Recipients are frozen when the alert first becomes due and is emitted, as for every quiet alert: a device enrolled after the child blocked but before then gets the push, and a device enrolled later does not. An episode that a screen change already started is adopted, so one block sends one push. A screen change while the child stays blocked does not start a new push: the block keeps its episode until a fresh status shows the child left needs-input, and a later block pushes again. When the child leaves needs-input before the push is due, the episode that the block started is dropped, so no "Idle" alert follows without a screen change; an episode that a screen change started stays. When the block's episode replaced an earlier quiet alert that had already become due, that alert comes back: a failed push resumes its remaining retries and a delivered one is not sent again. It does not come back after the quiet-alert settings changed or when the child exited. Child events add no other push.

#### Delivery to the parent agent

The server also delivers each child event to the parent agent. The first available path wins:

1. **Relay envelope.** If the parent session holds a live task-relay registration whose connect `protocolVersions` include `1001` (the child-event capability marker), the server accepts one envelope into that endpoint's inbox. The envelope keeps the relay wire version, comes from a server-owned source endpoint, has `envelopeId` `wolfpack.child_event:<eventId>`, and its `payload` is the `childEvent` object itself (`kind: "wolfpack.child_event/v1"`). Endpoints and peers cannot send a payload of that kind (`SOURCE_MISMATCH`), so one in a local inbox came from this server. Endpoints without the marker receive nothing, because a current adapter rejects a whole inbox page that holds an unknown payload. The server falls back to a typed note only when the relay definitely did not accept the envelope. When acceptance is uncertain (for example the relay worker reset after the request reached it), the event stays in the parent inbox and no note is typed, so the parent never gets the event twice. With the default SQLite relay, a child event that the relay accepted survives a server restart while the parent's plugin process stays alive; the parent inbox separately preserves its entries, consumed sequences and cursor. A harness restart still loses in-flight delivery at that endpoint. A relay storage failure (owner failure) during the send counts as uncertain acceptance.
2. **Typed note.** Otherwise the server types one tagged line into the parent terminal, for example `[wolfpack] child events: worker-1 error; worker-2 exited (exit code 1) (details: wolfpack agent inbox --json)`. Runtime `done` (human output: `runtime settled`), `blocked` and an explicit `exited` with `reason: killed` are never typed: they mark turn settlement, a runtime input request or teardown, not a task outcome or task question. Tracked work reports through its task, and a `blocked` child still starts the human's "Needs input" push. They still go to the relay (step 1) and stay in the parent inbox. It types only when all of these hold:
   - the parent's own OSC 7501 program status is fresh and `idle` or `done` (never `blocked`, `working` or `failed`, and never for manifest or screen-heuristic status);
   - no viewer typed into the parent terminal in the last 60 s;
   - at least 15 s passed since the previous note to that parent;
   - `childEventTypedNotes` is not `false` in `~/.wolfpack/config.json` (read on each use; no restart needed).

   Events that wait coalesce into one note: at most 8 are listed and the rest are counted as `+k more`. Events that arrive while a note is being sent wait for the next note. At most 50 events wait per parent; when more arrive, the oldest waiting events are dropped and counted in the next note. A note carries only the child name (reduced to `[A-Za-z0-9._-]`, at most 40 characters), the event, the input kind and exit details. It never carries `message` or `lastLines`, so a child cannot type instructions into its parent. The note uses the observed send path with `ensureSubmitted`. The status, viewer-input and setting guards are checked again right before each write, after the wait for earlier writes to that terminal: before the text, before its separate Enter, and before the `ensureSubmitted` retry Enter. Each check reads the parent's root program status fresh and refuses a parent that the exact-ID read reports as exited. The check uses the newest status from that read and from the status pushes that arrived during the read, ordered by broker stamp; it refuses when two different states carry the same newest stamp. A failed check writes nothing more, so an Enter alone never goes to a parent that stopped waiting. When the check fails before the text, the note stays queued and the attempt is not counted. When the check fails after the text and before its Enter (`partial_write_refused`, logged once as a warning with the parent and event IDs), the note text may remain unsent in the parent's input; the note is not typed again, and the events stay available through `wolfpack agent inbox`. When nothing was written for another reason, the events wait for up to 3 attempts. When the outcome is not `submitted`, the note is not typed again. Queued events are dropped after 30 minutes, when the parent exits, when the setting turns notes off, or when an `agent wait` reply already returned them to the parent. A note whose send is already waiting checks this again right before its text: when the parent received any of its events meanwhile, nothing is written, and the remaining events wait for the next note. After the text is written, receipt no longer stops the note, because a refused Enter would leave the text unsent in the parent input. Receipt is best effort: a wait whose client closed before the reply records nothing, a reply that fails during the write still counts, and an event evicted from the 100-entry inbox counts as not received, so it can still be typed once. Only the wait reply counts as receipt. Inbox reads do not: `session inbox` reads any session's inbox through the same route as `agent inbox`, so the server cannot tell a parent's own read. The relay path (step 1) has no such check: an accepted envelope stays in the parent endpoint's inbox. The server checks the guards on each observation (about every 5 s), so a note can lag the event by that interval.
3. **Inbox only.** Without either path the event stays in the parent inbox and on the event stream.

Only interactive terminal input counts as viewer input; `session send` and typed notes do not. A viewer's own unsent text that is older than 60 s can be submitted together with a note.

#### Wait for children

```bash
wolfpack agent children [--json]
wolfpack agent wait --children any|all [--timeout <seconds>] [--since <seq> --boot-id <id>] [--json]
```

Both commands act for the current agent session (the injected stable ID, otherwise `WOLFPACK_SESSION_NAME`) on this machine; they reject `--machine`.

- `agent children` calls `GET /api/session-control/children?session=<self>`. It lists the live children whose identity names this session, sorted by name, with `cleanup` (the recorded policy: `cascade`, `outlive` or `none`), `state` (the last recorded runtime state, or `unknown`), `authority` and `stale` when a state exists, `settled`, and `lastEvent` (the newest child event in the parent inbox, when one is retained).
- `agent wait` calls `GET /api/session-control/children/wait?session=<self>&children=any|all&timeoutMs=<ms>[&since=<seq>&bootId=<id>]` and blocks until the server answers. `--timeout` is in seconds (default 180, maximum 600). The response has `outcome`, the child `events` after the cursor, `bootId`, `since` (the cursor used) and `cursor`.
  - `any` returns `events` as soon as at least one child event is newer than the cursor, also one that already waited before the call. It returns `no_children` when there are no live children and no newer events.
  - `all` returns `settled` when every live child is settled, and also when no live child remains but newer events exist; otherwise `no_children`. A child is settled when its last fresh tracked state is `idle`, `needs-input`, `done`, `failed`, `stopped` or `off` and no task delivered by `session send` is still pending. The server checks again about every second and at each child event, so a child that settles without an event is found. On a timeout, `pending` names the children that are not settled.
  - `timeout` is a check-in result, not a failure: every outcome exits 0. Act on `outcome`.
- The events in a reply count as received by the parent: a typed note that still waits normally does not repeat them. This is best effort; see [Delivery to the parent agent](#delivery-to-the-parent-agent) for the limits.
- Pass the returned `cursor` as `--since` together with the returned `bootId` as `--boot-id`. The cursor survives server restarts for the same parent incarnation and SQLite store. A missing or different store ID reads every retained event. `truncated: true` means the 100-entry inbox bound dropped entries after the cursor; read `wolfpack agent inbox --json` or `wolfpack agent children --json` to recover the current state.
- At most 32 waits run at the same time per server; another wait gets HTTP 429 (`CHILD_WAIT_BUSY`, `Retry-After: 5`). A wait ends without an answer when its client disconnects.

Wait results are wake-ups, not task-completion evidence. JSON `settled: true` and `outcome: "settled"` describe runtime settlement only, including blocked, failed or exited children; they do not mean an assignment succeeded. Human output makes this distinction explicit. Verify the child's work and status before acting on it.

### Current session identity

`wolfpack session current-context [--json|--shell]` returns the current session's stable broker UUID after one read-only, exact-ID lookup against the local backend (5-second request deadline):

```json
{"ok":true,"verified":true,"sessionId":"11111111-1111-4111-8111-111111111111","session":"wolfpack","projectDir":"/work/wolfpack","harness":"pi"}
```

The broker assigns `WOLFPACK_SESSION_ID` **before** starting each PTY child, overriding inherited/caller-supplied values. Each new child session therefore receives its own UUID, not its parent's. The CLI validates that UUID, name, project and harness against a live/ready session; `--shell` prints safely quoted identity assignments only after verification. Plain output is UUID, name and project directory, one per line.

This requires a **new session launched by the updated broker** and a reachable local server. Missing, stale, mismatched or unavailable identity fails with nonzero status; JSON failures have `ok: false`. There is no old-session migration, name/list/process-ancestry fallback or `--machine` self-discovery. A same-name replacement is never substituted. Verification checks live identity consistency; environment variables are not an authentication boundary against their owner.

The Agent Context skill can use verified self-identity when asked to update “this session,” without asking the user to copy or confirm a UUID. Explicitly targeting another session still requires its exact UUID. Activating a broker upgrade terminates its existing terminals; schedule that upgrade and then launch fresh sessions.

## Read, write and edit files

```bash
wolfpack [--machine <short-name-or-fqdn>] file read <path> [--json]
wolfpack [--machine <short-name-or-fqdn>] file write <path> (--stdin | --from <local-file>) [--create-only] [--json]
wolfpack [--machine <short-name-or-fqdn>] file edit <path> --old <text> --new <text> [--all] [--json]
```

These commands reach any path that the wolfpack server user can access: the same power as a shell session on that machine. `POST /api/file/read`, `POST /api/file/write` and `POST /api/file/edit` sit behind the same global API gate as session create: the origin check, then JWT validation when JWT auth is configured, then the rate limits. There is no route-specific bypass and no extra authorization layer. When JWT auth is not configured, access is the same as for session create today: any client that passes the origin check can use them. `--machine` uses the verified Tailnet selector described above, and a failed handshake fails the command with no localhost fallback.

- Paths: the server requires an absolute path. Without `--machine`, the CLI resolves a relative path against the local working directory; with `--machine`, it refuses a relative path before any request. Symlinks are followed like a shell follows them, and every result reports `resolvedPath`. A dangling symlink is refused (`DANGLING_SYMLINK`).
- Size: files, write content and edit results are limited to 10 MiB (10485760 bytes). A larger file fails with `FILE_TOO_LARGE` and its `size`; the CLI refuses large local content before any request. Directories, FIFOs and other non-regular files fail with `NOT_A_FILE`.
- `read`: text that round-trips through UTF-8 unchanged (a BOM is kept) is returned with `encoding: "utf8"`; other content is returned base64 with `binary: true`. Without `--json`, the CLI writes the exact bytes to stdout with no added newline.
- `write`: the content goes to a temp file in the target's directory, is synced, and replaces the target in one rename, so a failed write leaves the old file intact. An existing file keeps its mode; a new file gets the default mode under the server umask. `--create-only` refuses an existing file (`FILE_EXISTS`), including one that appears during the write.
- `edit`: exact text replacement in a UTF-8 text file (`BINARY_FILE` otherwise). Without `--all`, `--old` must match exactly once; zero or several matches fail with `EDIT_MATCH_COUNT` and `matches`, and the file stays unchanged. The result reports `replacements`. The write is atomic like `write`. `--old` must not be empty; `--new` may be empty, and either value may start with `-`.
- Errors: `{ "error": message, "code": string, "size"?, "maxBytes"?, "matches"? }` with codes `INVALID_REQUEST`, `REQUEST_TOO_LARGE`, `PATH_NOT_ABSOLUTE`, `NOT_FOUND`, `PERMISSION_DENIED`, `NOT_A_FILE`, `SYMLINK_LOOP`, `DANGLING_SYMLINK`, `FILE_TOO_LARGE`, `FILE_EXISTS`, `BINARY_FILE`, `EDIT_MATCH_COUNT` and `IO_FAILED`. CLI `--json` failures are `{ "ok": false, "error": { "code", "message" }, ...details }`, plus `machine` for a remote target. Exit codes: `1` for a refused operation, `2` for a usage error, `5` for an auth failure.
- Audit: each write and edit, successful or failed, is logged at info level by the `remote-ops` component with the path, byte count, replacement count or error code, and duration. File content is never logged.
- Limits: there is no locking. Two concurrent edits of one file can lose one update. The rename replaces a hard link with a new file, and the replaced file is owned by the server user. Create-only needs hard-link support in the target filesystem.

## Run commands

```bash
wolfpack [--machine <short-name-or-fqdn>] exec --cwd <dir> [--timeout <seconds>] [--json] -- <program> [args...]
```

`POST /api/exec` runs one program on the server machine as the wolfpack server user: the same power as a shell session there. It sits behind the same global API gate as session create and the file routes: the origin check, then JWT validation when JWT auth is configured, then the rate limits. There is no route-specific bypass. When JWT auth is not configured, any client that passes the origin check can run commands. `--machine` uses the verified Tailnet selector, and a failed handshake fails the command with no localhost fallback.

- Arguments: everything after `--` is the argv, sent verbatim and run without a shell, so pipes, globs, `$VAR` and `~` are not expanded; run `sh -c '...'` explicitly when you need a shell. `--` is required, and options are read only before it, so the command's own flags (including `--json` or `--machine`) pass through unchanged. The program is resolved through the server's `PATH`. At most 1024 arguments; NUL bytes are refused.
- `--cwd` is required and must be an existing directory (`CWD_NOT_FOUND`, `CWD_NOT_DIRECTORY`). The server requires an absolute path. Without `--machine`, the CLI resolves a relative `--cwd` locally; with `--machine`, it refuses a relative one before any request.
- Environment: the command gets the server's environment, not the caller's; the request cannot set variables. stdin is closed.
- Timeout: `--timeout` / `timeoutSeconds` defaults to 120 and is at most 600. The command runs in its own process group. On timeout the server kills the whole group with `SIGKILL` and reports `timedOut: true`. The group is also killed when the command exits (after up to 500 ms to read the remaining output), so background children cannot outlive the request, and when the client disconnects before the result.
- Output: stdout and stderr are each kept up to 1 MiB (1048576 bytes). The rest is read and counted but dropped: `stdoutBytes`/`stderrBytes` give the total, and `stdoutTruncated`/`stderrTruncated` are set. Output that is valid UTF-8 is returned with `encoding: "utf8"`; other output is base64. A cut multi-byte character at the cap is dropped.
- Result: `{ "ok": true, "cwd", "exitCode", "signal", "timedOut", "durationMs", "stdout", "stdoutEncoding", "stdoutBytes", "stdoutTruncated", "stderr", "stderrEncoding", "stderrBytes", "stderrTruncated" }`. `exitCode` is `null` when a signal ended the command.
- Concurrency: at most 4 commands run at once per server; another request fails with `429` `EXEC_BUSY` and `maxConcurrent`.
- Errors: `{ "error": message, "code": string, "maxBytes"?, "maxConcurrent"? }` with codes `INVALID_REQUEST`, `REQUEST_TOO_LARGE`, `CWD_NOT_ABSOLUTE`, `CWD_NOT_FOUND`, `CWD_NOT_DIRECTORY`, `COMMAND_NOT_FOUND`, `PERMISSION_DENIED`, `EXEC_BUSY` and `SPAWN_FAILED`.
- CLI exit codes: without `--json`, the CLI writes the command's stdout and stderr bytes unchanged, notes truncation and timeout on stderr, and exits with the command's exit code, `124` on timeout, or `128` + the signal number. Those values can overlap the wolfpack codes below (`1` refused or unreachable, `2` usage, `5` auth). Use `--json` to tell them apart: it prints the result and exits `0` whenever the command ran, and failures use the usual `{ "ok": false, "error": { "code", "message" }, ... }` shape with exit `1`, `2` or `5`.
- Audit: each exec, successful or failed, is logged at info level by the `remote-ops` component with the cwd, `argv[0]`, exit code or signal, timeout flag, output byte counts or error code, and duration. Other arguments and the output are never logged.
- Limits: a child that leaves the process group (`setsid`, a daemonizing fork) is not killed by the group kill. The CLI waits for the result up to the timeout plus 30 seconds; if no result arrives by then, it gives up and the server kills the command on the disconnect.

## Follow live events

```bash
wolfpack events [--kinds <kind,...>] [--session <name-or-id>] [--json]
```

Streams `GET /api/events` (server-sent events, ordinary API auth). Kinds:

- `session.created` — `sessionId`, `session`, `cwd`
- `session.exited` — `sessionId`, `session` (when known), `reason` (`exit` or `killed`), `exitCode?`, `signal?`
- `session.state` — `session`, `sessionId?`, `state`, `label`, `transitionSequence`, plus `inputKind?` and `message?` when the state comes from the program's own OSC 7501 status report; published when an agent's runtime state transitions, including a blocked program switching to a different request (new `inputKind` or `message`) while staying `needs-input`. Observed every ~5s, so expect up to that much latency.
- `parent_notified` — parent `session`, `sessionId`, inbox `seq`, `message`, optional unverified `from`; emitted when a parent inbox entry is queued. `--session` matches the parent name or ID, not the sender.
- `child_event` — parent `session`, `sessionId`, and the structured `childEvent` described in [Child events](#child-events); emitted with the inbox entry. `--session` matches the parent or the child name or ID.
- `task.updated` — `taskId`, `eventId`, `eventType` (canonical task event, e.g. `task.completed`), `sequence`; emitted by the machine holding the task's sender ledger.

Every event also carries a per-server-process monotonic `id` and an ISO `at`. `--session` matches a name or stable id and excludes task events. `--json` prints one event object per line; otherwise one human line per event.

The stream is live-only: there is no replay, so events published while disconnected are lost. The command exits `1` when the server is unreachable or closes the stream (scripts own reconnection), `2` for an invalid filter (checked before connecting; the server also rejects it with `400`), and `5` on auth failure. At most 32 concurrent streams per server (`429`).

## Exit codes

- `0`: success
- `1`: unexpected API failure or ambiguous selector. When the server could not be reached (a connect error such as `ECONNREFUSED`, `EPERM` or Bun's `FailedToOpenSocket`, or a sandbox network proxy's non-JSON HTTP `403`, reported as `proxy denial (HTTP 403)`), `session`/`agent` commands and `events` name the request URL and the cause and print a hint that a sandboxed agent cannot reach the local server (a reachability hint for `--machine` targets); `--json` adds `url`, `cause` and `hint` to `error` and keeps the command's usual `code` and exit code. A request deadline or an error without a connect code keeps the generic message.
- `2`: usage error
- `3`: missing/unknown project, session, or context
- `4`: wait timeout
- `5`: auth failure
- `6`: backend unavailable
- `7`: `send` delivered the text but it was not submitted (`pasted_not_submitted`)
- `8`: `agent notify-parent` did not queue a parent inbox entry and this host has no push subscription to deliver to (`no_subscriptions`)

Grid/layout ownership remains in the browser. Session commands never reconstruct browser state from terminal output.
