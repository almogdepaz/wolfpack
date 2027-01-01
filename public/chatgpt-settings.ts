import { bindAutonomySetting } from "./autonomy-setting";
import { onSettingsOpen } from "./settings-open";
import { chatgptRequest, type Reply } from "./chatgpt-request";

/** The sign-in attempt key stays in this page, never storage, navigation or terminal input. */
function bindChatGPTSettings(): void {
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
  /** Which sandboxed sessions have model access; unknown on failure. Each has its own Stop, for exactly that session. */
  let reads = 0;
  const access = field("access");
  const line = (text: string) => Object.assign(document.createElement("p"), { className: "settings-description", textContent: text });
  // Only the newest read may update the lines: an older, slower reply must not hide a Stop.
  const refreshAccess = (read = ++reads) => chatgptRequest({ action: "access" }).then(({ access: sessions = [] }) => {
    if (read !== reads) return;
    access.replaceChildren(...sessions.flatMap(({ sessionId, message }) => {
      const stop = Object.assign(document.createElement("button"), { className: "provider-refresh-btn", value: "stop", textContent: "Stop model access" });
      stop.dataset.session = sessionId;
      const text = line(message);
      text.id = `chatgpt-access-${sessionId}`;
      stop.setAttribute("aria-describedby", text.id);
      return [text, stop];
    }), ...(sessions.length ? [] : [line("Model access: none.")]));
  }, () => {
    if (read === reads) access.replaceChildren(line("Model access: unknown."));
  });

  function step(name: "start" | "return" | "plan") {
    for (const id of ["start", "return", "plan"]) field(id).hidden = name !== id;
    callback.value = "";
    link.removeAttribute("href");
    if (name !== "return") key = undefined;
  }

  function show(reply: Reply) {
    const text = reply.summary;
    if (!text) return step("start");
    step("plan");
    shown = reply.profile;
    // Enable plan use consents again for this profile; disconnecting first would drop its registration.
    if (shown) profile.value = shown;
    field("enable").hidden = reply.status !== "plan-disabled";
    field("connected").textContent = text;
  }

  async function run(action: string, session?: string): Promise<void> {
    if (action === "finish") callback.value = callback.value.trim();
    if ((action === "begin" && !profile.reportValidity()) || (action === "finish" && !callback.reportValidity())) return;
    const popup = action === "begin" ? window.open() : null;
    if (popup) popup.opener = null;
    panel.disabled = true;
    status.textContent = action === "status" ? "" : "Working…";
    const data = action === "begin" ? { profile: profile.value } : action === "finish" ? { key, callback: callback.value }
      : action === "cancel" ? { key } : action === "logout" ? { profile: shown } : action === "stop" ? { sessionId: session } : {};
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
      else if (action === "stop") await refreshAccess();
      else if (action === "logout") { show(reply); void refreshAccess(); }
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
    if (!panel.disabled && event.target instanceof HTMLButtonElement) void run(event.target.value, event.target.dataset.session);
  };
  let known = false;
  // Each opening: a session may have gained or lost access since. Nothing is asked before Settings is used.
  onSettingsOpen(() => {
    if (!known) void run("status");
    known = true;
    void refreshAccess();
  });
}

bindChatGPTSettings();
bindAutonomySetting();
