/**
 * The macOS sandbox of an isolated copy, using the system's own `sandbox-exec`. Everything is denied except what is
 * named here. Unlike on Linux there is no separate view of the disk: paths are the real ones, and a program that
 * outlives its session keeps running, but keeps these limits too, because no process can leave its profile.
 */
import { existsSync, realpathSync } from "node:fs";
import { IsolatedCopyError } from "./copy-package.js";

export interface MacAccess {
  /** Folders or files to read, by their real path. */
  readonly read: readonly string[];
  /** Folders to read and write, by their real path. */
  readonly write: readonly string[];
  /** The only socket it may connect to. */
  readonly socket?: string;
  /** Reaches the internet and this machine's own services. Only for the package installer. */
  readonly network?: true;
}

/** System programs and libraries. Not `/usr` or `/opt/homebrew` as a whole: databases and settings of services live in their `var` and `etc`. */
const SYSTEM = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/libexec", "/usr/share", "/System/Library", "/System/Cryptexes",
  "/System/Volumes/Preboot/Cryptexes", "/Library/Apple", "/Library/Developer/CommandLineTools", "/Applications/Xcode.app/Contents/Developer", "/private/var/db/dyld", "/private/var/db/timezone", "/private/var/select",
  "/private/etc/ssl", ...["/opt/homebrew", "/usr/local"].flatMap(root => ["bin", "sbin", "lib", "opt", "Cellar", "share", "include", "Frameworks", "etc/openssl@3", "etc/ca-certificates"].map(name => `${root}/${name}`))];
const SYSTEM_FILES = ["/private/etc/localtime", "/private/etc/protocols", "/private/etc/services", "/private/etc/passwd", "/private/etc/paths", "/private/etc/shells"];
/** Named one by one: a program needs few of them. */
const SYSCTL = ["argmax", "boottime", "hostname", "maxfilesperproc", "maxproc", "ngroups", "osproductversion", "osrelease", "ostype", "osvariant_status", "osversion", "secure_kernel", "usrstack64", "version"];

/**
 * `(deny default)` does not cover every operation: without the first one here, a program reads the environment, and so
 * the keys, of the owner's other programs. The others are named so that a macOS version cannot open them unnoticed.
 */
const DENIED = ["process-info*", "mach-lookup", "mach-register", "mach-priv*", "mach-task*", "iokit*", "ipc-posix*", "ipc-sysv*", "appleevent-send", "lsopen", "job-creation",
  "distributed-notification-post", "user-preference*", "device*", "nvram*", "system*", "network*"];

const quoted = (path: string) => {
  if (!path.startsWith("/") || /[\x00-\x1f\x7f]/.test(path)) throw new IsolatedCopyError("This folder's name cannot be used for an isolated copy on macOS.");
  return `"${path.replace(/[\\"]/g, "\\$&")}"`;
};
const list = (kind: string, paths: readonly string[]) => paths.map(path => `(${kind} ${quoted(path)})`).join(" ");
/** Programs look up each folder above a path; they learn that it exists, not what is in it. */
const above = (paths: readonly string[]) => [...new Set(paths.flatMap(path => path.split("/").slice(1, -1).map((_, index, parts) => `/${parts.slice(0, index + 1).join("/")}`)))];

/** `TTY` is the session's own terminal, passed as a parameter: the owner's others belong to the same user. */
export function macProfile({ read, write, socket, network }: MacAccess, terminal = false): string {
  const readable = [...SYSTEM, ...read, ...write];
  return `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
${DENIED.map(operation => `(deny ${operation})`).join(" ")}
(allow process-info* (target same-sandbox))
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "sysctl.proc_cputype" "vm.loadavg" ${SYSCTL.map(name => `"kern.${name}"`).join(" ")}))
(allow file-read-metadata (literal "/") ${list("literal", [...above([...readable, ...SYSTEM_FILES]), "/etc", "/tmp", "/var", "/dev"])})
(allow file-read-data (literal "/") (literal "/dev"))
(allow file-read* ${list("subpath", readable)} ${list("literal", SYSTEM_FILES)})
(allow file-read* file-write* file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper"))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom") (subpath "/dev/fd"))
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))
${terminal ? '(allow file-read* file-write* file-ioctl (literal (param "TTY")))\n' : ""}${write.length ? `(allow file-write* file-link ${list("subpath", write)})\n(allow network-bind network-inbound network-outbound ${list("subpath", write)})\n` : ""}${socket ? `(allow file-read* (literal ${quoted(socket)}))\n(allow network-outbound (literal ${quoted(socket)}))\n` : ""}${network ? `(allow network-outbound)
(allow system-socket)
(allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf"))
(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.trustd.agent"))
` : ""}`;
}

const env = (values: Readonly<Record<string, string>>) => ["/usr/bin/env", "-i", ...Object.entries(values).map(([name, value]) => `${name}=${value}`)];

/**
 * Apple's `/usr/bin/git`, `python3` and `cc` only look up the real ones, which needs more access than the sandbox
 * gives; use those directly.
 */
export function macDeveloperBin(): string {
  const chosen = ["/var/db/xcode_select_link", "/Library/Developer/CommandLineTools"].find(path => existsSync(`${path}/usr/bin/git`));
  if (!chosen) throw new IsolatedCopyError("Isolated copies need Apple's command line tools. Run xcode-select --install.");
  return `${realpathSync(chosen)}/usr/bin`;
}
/** The Node that runs Pi: the first one the owner's shell finds. */
export function macNode(): string {
  const found = Bun.which("node", { PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` });
  if (!found) throw new IsolatedCopyError("Pi needs Node 22.19 or newer. Install Node, then try again.");
  return realpathSync(found);
}
export const macPath = (first: readonly string[] = []) => [...first, "/opt/homebrew/bin", "/usr/local/bin", macDeveloperBin(), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");

/** A tool of ours without a terminal, near what an agent wrote or a package registry sent. */
export const macTool = (access: MacAccess, values: Readonly<Record<string, string>>, command: readonly string[]) =>
  [...env(values), "/usr/bin/sandbox-exec", "-p", macProfile(access), ...command];

/**
 * Trusted, around the sandbox: only here is the terminal's name known. The session's own home goes with it, and is
 * deleted from inside the sandbox: a program left behind could swap a folder for a link meanwhile.
 */
const LAUNCH = `tty=$(/usr/bin/tty) || exit 1
profile=$1 home=$2; shift 2
trap : INT
/usr/bin/sandbox-exec -D "TTY=$tty" -p "$profile" "$@"; code=$?
/usr/bin/sandbox-exec -D "TTY=$tty" -p "$profile" /bin/rm -rf -- "$home"
exit $code`;
export const macSession = (access: MacAccess, home: string, values: Readonly<Record<string, string>>, command: readonly string[]) =>
  [...env({ ...values, HOME: home, TMPDIR: `${home}/tmp` }), "/bin/sh", "-c", LAUNCH, "sh", macProfile({ ...access, write: [...access.write, home] }, true), home, ...command];
