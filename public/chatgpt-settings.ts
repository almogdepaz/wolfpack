import { browserAuthFetch } from "./browser-auth";

interface Reply {
  key?: string;
  url?: string;
  error?: string;
  message?: string;
  profile?: string;
  status?: string;
  models?: string[];
  id?: string;
  model?: string;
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

const CONNECTED: Record<string, string> = {
  saved: "Connected as {profile}.",
  expired: "Connected as {profile}.",
  "plan-disabled": "{profile} is signed in without plan access. Enable plan use to allow it.",
  "refresh-uncertain": "{profile}: renewal could not be confirmed. Disconnect, remove Wolfpack in ChatGPT settings, then sign in again.",
};

/** The sign-in attempt key stays in this page, never storage, navigation or terminal input. */
export function bindChatGPTSettings(): void {
  const panel = document.querySelector<HTMLFieldSetElement>("#settings-chatgpt")!;
  const field = <T extends HTMLElement = HTMLElement>(id: string) => panel.querySelector<T>(`#chatgpt-${id}`)!;
  const status = field("status");
  const link = field<HTMLAnchorElement>("link");
  const callback = field<HTMLInputElement>("callback");
  const profile = field<HTMLInputElement>("profile");
  field("host").textContent = location.host;
  let key: string | undefined;
  /** The profile this page shows; Disconnect acts on it even if another tab connects a different one. */
  let shown: string | undefined;

  function step(name: "start" | "return" | "plan") {
    for (const id of ["start", "return", "plan"]) field(id).hidden = name !== id;
    callback.value = "";
    link.removeAttribute("href");
    if (name !== "return") key = undefined;
  }

  function show(reply: Reply) {
    const text = reply.status && CONNECTED[reply.status];
    if (!text) return step("start");
    step("plan");
    shown = reply.profile;
    // Enable plan use consents again for this profile; disconnecting first would drop its registration.
    if (shown) profile.value = shown;
    field("enable").hidden = reply.status !== "plan-disabled";
    field("connected").textContent = text.replace("{profile}", reply.profile || "");
  }

  async function run(action: string): Promise<void> {
    if (action === "finish") callback.value = callback.value.trim();
    if ((action === "begin" && !profile.reportValidity()) || (action === "finish" && !callback.reportValidity())) return;
    const popup = action === "begin" ? window.open() : null;
    if (popup) popup.opener = null;
    panel.disabled = true;
    status.textContent = action === "status" ? "" : "Working…";
    const data = action === "begin" ? { profile: profile.value } : action === "finish" ? { key, callback: callback.value }
      : action === "cancel" ? { key } : action === "logout" ? { profile: shown } : {};
    callback.value = "";
    try {
      const reply = await chatgptRequest({ action, ...data });
      status.textContent = reply.message || "";
      if (action === "begin" && reply.url && reply.key && reply.url.startsWith("https://auth.openai.com/api/accounts/authorize?")) {
        key = reply.key;
        step("return");
        link.href = reply.url;
        popup?.location.replace(reply.url);
      } else if (action === "cancel") step("start");
      else show(reply);
    } catch (error) {
      popup?.close();
      const code = (error as { status?: number }).status;
      // A finished or refused sign-in attempt cannot be retried with the same key.
      if (code === 403 || (action === "finish" && code !== 400)) step("start");
      status.textContent = code === undefined ? "Could not confirm the result. Check the connection before retrying." : (error as Error).message;
    } finally {
      panel.disabled = false;
    }
  }
  panel.onclick = event => {
    if (!panel.disabled && event.target instanceof HTMLButtonElement) void run(event.target.value);
  };
  void run("status");
}
