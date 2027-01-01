/** This machine's default for autonomous follow-through. Loaded beside the terminal app, which is at its size budget. */
import { browserAuthFetch } from "./browser-auth";
import { onSettingsOpen } from "./settings-open";

async function settings(change?: object): Promise<unknown> {
  const response = await browserAuthFetch("/api/settings", change
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) } : {});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json() as { settings?: { autonomousDefault?: unknown } }).settings?.autonomousDefault;
}

export function bindAutonomySetting(): void {
  const toggle = document.querySelector<HTMLInputElement>("#autonomous-default")!;
  const status = document.querySelector<HTMLElement>("#autonomous-default-status")!;
  /** An answer from before a change, or from an earlier opening, must not undo what is shown. */
  let revision = 0;
  let saving = false;
  async function read(): Promise<void> {
    if (saving) return;
    const mine = ++revision;
    toggle.disabled = true;
    const enabled = await settings().catch(() => undefined);
    if (mine !== revision) return;
    toggle.checked = enabled === true;
    toggle.disabled = typeof enabled !== "boolean";
    status.textContent = toggle.disabled ? "Unavailable on this server." : "";
  }
  toggle.addEventListener("change", async () => {
    const enabled = toggle.checked;
    saving = toggle.disabled = true;
    revision++;
    status.textContent = "Saving…";
    try {
      if (await settings({ autonomousDefault: enabled }) !== enabled) throw new Error("Unconfirmed autonomy setting");
      status.textContent = "Saved for new sessions.";
    } catch {
      toggle.checked = !enabled;
      status.textContent = "Could not save autonomous follow-through.";
    } finally {
      saving = toggle.disabled = false;
    }
  });
  onSettingsOpen(() => void read());
}
