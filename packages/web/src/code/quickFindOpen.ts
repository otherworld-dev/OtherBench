const OPEN_EVENT = 'otherbench-quick-find';

/** Opens quick find from a button (a tab set's +), as Ctrl+K does. */
export function openQuickFind(): void {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

/** Calls `listener` on each `openQuickFind`; returns the unsubscribe. */
export function onQuickFindRequest(listener: () => void): () => void {
  window.addEventListener(OPEN_EVENT, listener);
  return () => window.removeEventListener(OPEN_EVENT, listener);
}
