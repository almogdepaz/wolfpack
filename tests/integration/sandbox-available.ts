import { existsSync } from "node:fs";

/** Whether this machine can run an isolated copy: Bubblewrap on Linux, sandbox-exec with Apple's command line tools on macOS. */
export const sandboxAvailable = process.platform === "darwin"
  ? existsSync("/Library/Developer/CommandLineTools/usr/bin/git") || existsSync("/var/db/xcode_select_link/usr/bin/git")
  : ["bwrap", "python3", "git", "prlimit"].every(bin => existsSync(`/usr/bin/${bin}`))
    && Bun.spawnSync(["/usr/bin/bwrap", "--unshare-user", "--ro-bind", "/", "/", "/bin/true"]).success;
