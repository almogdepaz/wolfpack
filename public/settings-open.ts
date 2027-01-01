/** Runs at each opening of Settings, which the terminal app announces; also when it is open before this script has loaded. */
export function onSettingsOpen(action: () => void): void {
  document.addEventListener("settings-open", action);
  if (document.querySelector("#settings-view:not([inert])")) action();
}
