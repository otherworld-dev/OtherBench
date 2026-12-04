import { useSyncExternalStore } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';
import { useOtherBenchStore } from './store.js';

/**
 * Tab tidy (Code mode and tab sets): a chat whose latest reply marked it Done fades in the tab strip. The tab stays
 * until the user closes it.
 *
 * localStorage key: whether it's on. Per device. On unless switched off ("false"), in Settings → Appearance.
 */
export const TAB_TIDY_STORAGE_KEY = 'otherbench.tabTidy';

type TidyChat = Pick<Chat, 'head'>;

/** When the chat's latest reply marked it Done, or null if it doesn't stand Done. */
export function doneAt(chat: TidyChat): number | null {
  const head = chat.head;
  if (!head || head.role !== 'assistant' || head.status !== 'complete' || head.agentStatus?.done !== true) return null;
  return head.finishedAt ?? head.createdAt;
}

let current: boolean | null = null;
const listeners = new Set<() => void>();

function load(): boolean {
  try {
    return window.localStorage.getItem(TAB_TIDY_STORAGE_KEY) !== 'false';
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

/** Switches the fading and saves it (a failed save only costs the next launch). */
export function setTabTidy(value: boolean): void {
  current = value;
  try {
    window.localStorage.setItem(TAB_TIDY_STORAGE_KEY, String(value));
  } catch {
    // storage blocked or full -- the setting still applies for this session.
  }
  listeners.forEach((l) => l());
}

/** Whether Done tabs fade, plus its setter. */
export function useTabTidySetting(): [boolean, (value: boolean) => void] {
  return [useSyncExternalStore(subscribe, getSnapshot), setTabTidy];
}

/** Test hook: forget the cached value so the next read goes back to storage. */
export function resetTabTidyForTests(): void {
  current = null;
  listeners.clear();
}

/**
 * Whether Done tabs should fade: switched on, and not in Chat mode. Nothing closes a tab but the user; a Done tab
 * used to close by itself the next day, which shut long-running chats that were still in use.
 */
export function useTabTidy(): boolean {
  const [enabled] = useTabTidySetting();
  const mode = useOtherBenchStore((s) => s.mode);
  return enabled && mode !== 'chat';
}
