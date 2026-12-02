import { useSyncExternalStore } from 'react';

/**
 * Whose tab the pointer is over, as `tabOwner` names it (`app:<id>` or `project:<id>`), or null. The sidebar lights
 * that app's or project's heading while it lasts, so a tab says where it lives without being opened. Not saved.
 */
let owner: string | null = null;
const listeners = new Set<() => void>();

export function setHoveredTabOwner(next: string | null): void {
  if (owner === next) return;
  owner = next;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHoveredTabOwner(): string | null {
  return useSyncExternalStore(subscribe, () => owner);
}

/** Test hook. */
export function resetTabHoverForTests(): void {
  owner = null;
  listeners.clear();
}
