import { browserAuthFetch } from "./browser-auth";

export interface Reply {
  key?: string;
  url?: string;
  error?: string;
  message?: string;
  profile?: string;
  status?: string;
  /** Host-worded account line for a connected profile; absent when signed out. */
  summary?: string;
  models?: string[];
  id?: string;
  model?: string;
  /** Sessions with model access, each with its line in the host's words. */
  access?: { sessionId: string; message: string }[];
  stopped?: boolean;
}

/** Same-origin ChatGPT request to this host. Rejects with the host's message on failure. */
export async function chatgptRequest(body: object): Promise<Reply> {
  const response = await browserAuthFetch("/api/chatgpt", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    redirect: "error", mode: "same-origin", signal: AbortSignal.timeout(60_000),
  });
  const reply: Reply = await response.json();
  if (!response.ok) throw Object.assign(new Error(reply.error || "ChatGPT request failed."), { status: response.status });
  return reply;
}
