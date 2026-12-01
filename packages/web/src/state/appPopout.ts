import { useSyncExternalStore } from 'react';

/**
 * Which app's chats pop out beside Code mode's apps-only sidebar (spec 2026-12-01-code-nav-design), or null for
 * none. Not saved: the pop-out is a passing view. Kept outside the main store so the breadcrumb and quick find,
 * which live outside the sidebar, can open it too.
 */
let current: string | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function set(appId: string | null): void {
  if (current === appId) return;
  current = appId;
  listeners.forEach((l) => l());
}

/** Pops out `appId`'s chats, replacing any other app's. */
export function openAppPopout(appId: string): void {
  set(appId);
}

export function closeAppPopout(): void {
  set(null);
}

/** The same app's row clicked again closes it; another app's switches to that app. */
export function toggleAppPopout(appId: string): void {
  set(current === appId ? null : appId);
}

export function useAppPopout(): string | null {
  return useSyncExternalStore(subscribe, () => current);
}

/** Test hook. */
export function resetAppPopoutForTests(): void {
  current = null;
  listeners.clear();
}
