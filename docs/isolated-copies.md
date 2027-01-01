# isolated copies

Run a coding agent on the machine you use every day, without giving it that machine. Pi or a shell gets a private copy of one project. It cannot reach your home folder, other projects, logins or network. Your project changes only when you review the result and apply it.

No second computer or virtual machine is needed. This is experimental, off by default, and runs on Linux and macOS. See [macOS](#macos) for its limits there.

## when to use one

**Use it when the machine has data an agent must not see**: personal files, keys, browser profiles, client work. A normal session runs as you and can read all of it.

| use | when |
| --- | --- |
| **normal session** | You accept that the agent can reach everything you can, or the work needs that: your logins, the network, Git push, Plans, child agents, or an agent other than Pi. |
| **isolated copy with Pi** | The machine has sensitive data. You do not trust the code or the instructions in it. You want to leave Pi alone with a task. You want to review every change before it reaches your project. You want several attempts at the same project at once. |
| **shell in an isolated copy** | You want to run the tests or scripts of an unfamiliar project away from your files and logins. |
| **[restricted Pi on live files](session-control.md#restricted-pi-on-linux-experimental)** (CLI only) | You must see each edit in your editor as it happens, and accept that there is no review before your files change. |

**Do not use a copy** when:

- the work needs the network throughout, for example calls to a live API, a remote database, or packages from pip or Cargo;
- the project is a folder inside a larger repository, a shallow or partial clone, or not a Git repository;
- the work depends on ignored files such as `.env`, local databases or build output. They are never copied;
- the committed history has secrets that Pi must not see. History is copied as it is.

**It protects against that one session only.** Normal sessions on the same machine still run as you, with full access.

Two copies of one project do not know about each other. If both change the same file, the first Apply goes in and the second is refused.

## turn it on

1. On Linux, meet [step 1 of the operator setup](session-control.md#operator-setup); the other steps there are not needed. On macOS, install Apple's command line tools (`xcode-select --install`), and Node 22.19 or newer for Pi.
2. For Pi, sign in to a model on that host: [connect ChatGPT](session-control.md#connect-chatgpt-in-settings-experimental-linux-host), or sign `pi` in with `/login` to Anthropic or OpenAI (**Sign in with ChatGPT**). **Settings → ChatGPT** works only on a Linux host so far. A shell needs neither.
3. On that host, turn on **Settings → Isolated copies**.
4. Select **New session**, pick a project and tap **pi** or **shell**, as for any session. **Isolated** is on for each new session.

The first time you start Pi, a page asks for its model and skills. After that one tap starts it with the same choice; **Model and skills** changes it. The page also opens when a file is left out that you have not been told about, and for a project on another machine.

Turn **Isolated** off to start one normal session. Agents that cannot run isolated yet, such as Claude Code and Codex, say so and start only then. A project you are just creating has nothing to copy, so its first session is not isolated; the page says that too.

**All copies** (`/copies.html`) lists the existing ones, to review, continue or discard. If you turn the setting off, you can still review, apply and discard existing copies, but nothing new starts.

## what can run in it

**Start with**, on the model page, lists what can run in the copy:

- **Pi with a ChatGPT plan model**, after [connecting ChatGPT](session-control.md#connect-chatgpt-in-settings-experimental-linux-host).
- **Pi with a Claude or OpenAI model**, if `pi` on this machine is signed in to Anthropic or OpenAI (`/login`, or a key). The model Pi itself starts with is chosen the first time. Some listed models may not be available to your account; Pi then says so. Wolfpack asks your installed Pi to make each request on the host; the login never enters the sandbox. **With a Claude account sign-in, Anthropic bills this per token as extra usage, not from your plan.** An Anthropic or OpenAI API key is billed as usual. Images are not sent.
- **A shell**, without any agent or model. **New shell** also opens one beside Pi in an existing copy. It has the same limits as Pi and cannot ask for packages or pages.

You can work in as many copies at once as you like, with one Pi per copy. Each session has its own request guard, so several together can use a plan or an account faster. The link in the header says how many are waiting for you, and **Settings → ChatGPT** can stop the model access of each one.

## from start to apply

1. **Start.** Check what will be copied. The page lists the uncommitted files it will include and those it leaves out (names that look like secrets, links, files over 16 MB). Ignored files are never included. Tick the skills Pi should have. **Committed history is copied as it is**, with any secret that is in it.
2. **Work.** Pi can commit in the copy, but it has no remote, network or credentials. Locked packages are installed first (Bun, npm, pnpm and Yarn lockfiles), with scripts off.
3. **Review.** When Pi stops, a bar above the terminal and a button in the header or sidebar say how many files changed. The review opens over the terminal, which stays connected; Escape or **Close** leaves everything as it is. After a longer turn you get one notification. Files that can run by themselves come first; that marking is a hint, not a complete list. If the page cannot show every changed line, it says so and does not offer Apply.
4. **Apply.** Writes exactly the reviewed result as uncommitted edits: every file or none. It refuses if a touched file changed meanwhile. After Apply the panel closes and you are back with Pi. Nothing is committed or pushed, and no hooks run. You can go on and apply again; the next review shows only what is new.
5. **Commit and push**, if you want, from the same panel: first **Commit**, then **Push**, each with its own button. You can also do both in a terminal as always.
   - A commit has only the files applied from this copy. What else you have staged or edited stays as it is. If one of those files also has edits of your own from before, the panel says so. If one changed after Apply, commit in a terminal.
   - A push shows every commit it sends, and to where. It never forces.
   - **Hooks of the project do not run** (for example `pre-commit`), because applied files can change what they do. The panel names those it skips. Files with a Git filter, and pushes of projects with Git LFS, need a terminal.
6. **Discard** stops Pi and any shell of the copy, then deletes it and the saved originals. It asks first.

## when Pi needs something from outside

Pi asks and waits. You see the request with its reason, and **Allow** or **Refuse**. Nothing is sent before you allow it.

| Request | What Wolfpack does |
| --- | --- |
| Package | Installs that one package from the project's own package files, not from Pi's edits. Exact version, scripts off, at least 3 days old. |
| Web page | Fetches that one public `https` address without cookies. Other sites and private networks are refused. **The address can carry data out, so read all of it.** |
| Skill | Gives Pi a read-only copy of a skill that Pi uses on this machine. |

## what it protects, and what it does not

- Your project, home, other projects, credentials and network are out of reach of Pi and the shell while it works. What Pi reads is sent to the model provider you chose: OpenAI or Anthropic.
- This is not a virtual machine. It relies on the host's own system to enforce the limits.
- **After Apply the files are real** and can run on your machine. The review is the safeguard.
- The original of every changed file is saved under `$WOLFPACK_DIR/copy-origin/<copy>/applies/<n>/original/` until you discard the copy. If Apply is interrupted while you also move, lock or edit files, it can end partly undone; the message, or the next review of the copy, names the files to check.
- **Do not open a copy's folder yourself**, for example in a shell with a Git prompt or in an editor. Its Git settings belong to Pi and could run commands as you. Wolfpack itself never runs Git there.
- The package installer has network access and can send simple read requests to services on this machine.
- Conversations do not survive a server restart; the copy does. Start Pi again in the same copy.

## macOS

The limits come from the system's own `sandbox-exec`, which Apple marks as deprecated; a later macOS may change it.

- **Nothing in a copy can open or reach a network port**, not even one of its own on `localhost`. Tests and development servers that need one fail. macOS cannot tell a copy's own port from those of your other programs.
- Tools from Homebrew and Apple's command line tools work, and `bun`. Other tools in your home folder, for example from `nvm` or `rustup`, are not visible.
- There is no `/tmp`. Programs that follow `TMPDIR` work.
- A program that keeps running after its session ended keeps the same limits. It can still change that copy, but never what you already reviewed.

## projects on another machine

The copy runs on the machine whose page you use. The machine with the project needs the same Wolfpack version. It alone knows the project's folder: it sends the copy, fetches the approved result and applies it. So far this is tested only with test servers on one Linux machine, not between two real machines or with a project on macOS.

## not supported

Dependencies that are folders in the project (`file:`), folders inside a larger repository, and shallow or partial clones. pnpm and Yarn lockfiles are not updated when a package is added.
