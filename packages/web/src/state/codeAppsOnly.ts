import { useSyncExternalStore } from 'react';

/**
 * localStorage key: whether Code mode's sidebar lists just the apps, each app's chats popping out beside it when
 * clicked (spec 2026-12-01-code-nav-design), instead of every app with its chats under it. Per device. On unless
 * switched off ("false"), in Settings → Appearance.
 */
export const CODE_APPS_ONLY_STORAGE_KEY = 'otherbench.codeAppsOnly';

let current: boolean | null = null;
const listeners = new Set<() => void>();

function load(): boolean {
  try {
    return window.localStorage.getItem(CODE_APPS_ONLY_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function getSnapshot(): boolean {
  if (current === null) current = load();
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Switches the setting and saves it (a failed save only costs the next launch). */
export function setCodeAppsOnly(value: boolean): void {
  current = value;
  try {
    window.localStorage.setItem(CODE_APPS_ONLY_STORAGE_KEY, String(value));
  } catch {
    // storage blocked or full -- the setting still applies for this session.
  }
  listeners.forEach((l) => l());
}

/** Whether Code mode's sidebar lists apps only, read once (outside a component). */
export function codeAppsOnly(): boolean {
  return getSnapshot();
}

/** Whether Code mode's sidebar lists apps only, plus its setter. */
export function useCodeAppsOnly(): [boolean, (value: boolean) => void] {
  return [useSyncExternalStore(subscribe, getSnapshot), setCodeAppsOnly];
}

/** Test hook: forget the cached value so the next read goes back to storage. */
export function resetCodeAppsOnlyForTests(): void {
  current = null;
  listeners.clear();
}
