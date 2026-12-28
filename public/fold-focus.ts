/** A control inside a closed fold cannot take focus. The fold's own toggle can, and stays closed. */
export function outsideFold(control: HTMLElement | null): HTMLElement | null {
  const fold = control?.closest("[inert][id]");
  return fold ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(fold.id)}"]`) : control;
}
