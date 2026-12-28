import { resolve4, resolve6 } from "node:dns/promises";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { IsolatedCopyError, runTool } from "./copy-package.js";

const MAX_URL = 500;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_HOPS = 4;
const TIMEOUT_MS = 40_000;
const READABLE = /^(text\/|application\/(json|xml|xhtml\+xml|javascript|yaml|x-yaml|toml|ld\+json|[a-z.+-]*\+(json|xml))\b)/i;

/** Everything that is not the public internet: this machine, home and company networks, Tailscale, cloud metadata. */
const inside = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) inside.addSubnet(net, bits, "ipv4");
/** Of IPv6 only global unicast is public, without the ranges that wrap or document other addresses. */
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) inside.addSubnet(net, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !inside.check(address, "ipv4");
  return family === 6 && global6.check(address, "ipv6") && !inside.check(address, "ipv6");
}

/** The address the owner is shown and the only one that is requested; throws with a reason for Pi. */
export function pageAddress(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new IsolatedCopyError("That is not a web address."); }
  if (url.protocol !== "https:" || url.port || url.username || url.password) throw new IsolatedCopyError("Only plain https:// addresses can be opened.");
  url.hash = "";
  if (url.href.length > MAX_URL) throw new IsolatedCopyError(`The address is longer than ${MAX_URL} characters.`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) || !host.includes(".") || /\.(local|localhost|internal|lan|home|arpa|ts\.net)\.?$/i.test(host)) throw new IsolatedCopyError("Only public websites can be opened.");
  return url;
}

export type Lookup = (host: string) => Promise<string[]>;
const lookup: Lookup = async host => (await Promise.all([resolve4(host).catch(() => []), resolve6(host).catch(() => [])])).flat();

/**
 * Fetches one page into `folder/page`. No cookies, credentials or scripts. The connection goes to the very
 * address that was checked, so a name cannot point elsewhere a moment later. Another site is never followed.
 */
export async function fetchPage(address: string, folder: string, resolve: Lookup = lookup): Promise<{ type: string; url: string }> {
  let url = pageAddress(address);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const [body, head] = [join(folder, ".body"), join(folder, ".head")];
  try {
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const addresses = await resolve(url.hostname);
      if (!addresses.length) throw new IsolatedCopyError(`${url.hostname} was not found.`);
      if (!addresses.every(isPublicAddress)) throw new IsolatedCopyError("Only public websites can be opened.");
      const target = addresses[0]!;
      const status = Number(await runTool(["/usr/bin/curl", "-q", "--silent", "--show-error", "--globoff", "--proto", "=https", "--noproxy", "*", "--max-redirs", "0", "--max-time", "30", "--max-filesize", String(MAX_BYTES), "--compressed",
        "--resolve", `${url.hostname}:443:${isIP(target) === 6 ? `[${target}]` : target}`, "--user-agent", "Mozilla/5.0 (compatible; Wolfpack)", "--header", "Accept: text/html,text/plain,application/json;q=0.9,*/*;q=0.1",
        "--dump-header", head, "--output", body, "--write-out", "%{http_code}", "--url", url.href], "The page could not be fetched.", TIMEOUT_MS));
      const headers = readFileSync(head, "latin1").split(/\r?\n/);
      const header = (name: string) => headers.findLast(line => line.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? "";
      if (status >= 300 && status < 400 && header("location")) {
        const next = pageAddress(new URL(header("location"), url).href);
        if (next.hostname !== url.hostname) throw new IsolatedCopyError(`It redirects to ${next.href}. Ask for that address if you need it.`);
        url = next;
        continue;
      }
      if (status !== 200) throw new IsolatedCopyError(`The site answered with HTTP ${status}.`);
      const type = header("content-type");
      if (!READABLE.test(type)) throw new IsolatedCopyError("It is not a text page.");
      if (statSync(body).size > MAX_BYTES) throw new IsolatedCopyError("The page is larger than 5 MB.");
      renameSync(body, join(folder, "page"));
      return { type: /html/i.test(type) ? "html" : "text", url: url.href };
    }
    throw new IsolatedCopyError("It redirects too many times.");
  } finally { for (const file of [body, head]) rmSync(file, { force: true }); }
}
