import { basename, dirname } from "node:path";
import type { Ask } from "./copy-asks.js";
import { isCopyWork } from "./copy-location.js";
import { IsolatedCopies } from "./isolated-copy.js";
import type { PushPayload } from "./push.js";

/** Restricted Pi answered without calling another tool, so it waits for its owner. */
export interface RestrictedWaiting { readonly projectDir: string; readonly turnMs: number }

const ASKED = { package: "a package", skill: "a skill", page: "a web page" } as const;

/**
 * Pi is stopped until the owner answers, so this one is sent at once. It carries no words of the sandbox: the owner
 * has not allowed anything yet, and the request itself is shown where it is answered.
 */
export function askNotice(workDir: string, ask: Ask): PushPayload {
  const folder = dirname(workDir);
  const { id, project } = new IsolatedCopies(dirname(folder)).get(basename(folder));
  return { title: `Pi asks for ${ASKED[ask.kind]}`, body: `${project}: open to read the request and decide.`, tag: `wolfpack-ask-${id}`, url: `/copies.html?review=${id}` };
}

/** Shorter turns are a conversation; the owner is most likely looking at it. */
const WORTH_A_NOTICE_MS = 20_000;

/** The one notification of a finished piece of work in an isolated copy; it opens the review. */
export async function finishedNotice({ projectDir, turnMs }: RestrictedWaiting): Promise<PushPayload | undefined> {
  if (turnMs < WORTH_A_NOTICE_MS || !isCopyWork(projectDir)) return undefined;
  const folder = dirname(projectDir);
  const copies = new IsolatedCopies(dirname(folder));
  const { id, project } = copies.get(basename(folder));
  const { changes, unsupported } = await copies.freeze(id);
  const count = changes.length + unsupported.length;
  return {
    title: `Pi finished: ${project}`, tag: `wolfpack-copy-${id}`, url: `/copies.html?review=${id}`,
    body: count ? `${count} ${count === 1 ? "file" : "files"} changed. Open to review.` : "No files changed. Pi is waiting for you.",
  };
}
