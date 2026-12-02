import { useEffect, useSyncExternalStore } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';
import { useNow } from '../lib/useNow.js';
import type { PaneState } from './panes.js';
import { useOtherBenchStore } from './store.js';

/**
 * Tab tidy (Code mode): a chat whose latest reply marked it Done fades in the tab strip, and once that reply is from
 * before today (local midnight) its tab closes by itself, so finished work doesn't pile up across days. A chat that is
 * pinned, or showing in a pinned pane, keeps its tab. Only the tab closes; the chat stays in its app.
 *
 * localStorage key: whether it's on. Per device. On unless switched off ("false"), in Settings → Appearance.
 */
export const TAB_TIDY_STORAGE_KEY = 'otherbench.tabTidy';

type TidyChat = Pick<Chat, 'id' | 'pinned' | 'head'>;

/** When the chat's latest reply marked it Done, or null if it doesn't stand Done. */
export function doneAt(chat: TidyChat): number | null {
  const head = chat.head;
  if (!head || head.role !== 'assistant' || head.status !== 'complete' || head.agentStatus?.done !== true) return null;
  return head.finishedAt ?? head.createdAt;
}

/** Local midnight at the start of `now`'s day. */
export function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The tabs tidy closes now: Done before today, not pinned, not in a pinned pane. */
export function tabsToTidy(state: PaneState, chats: readonly TidyChat[], now: number): string[] {
  const cutoff = startOfDay(now);
  const inPinnedPane = new Set(state.pinned.map((i) => state.panes[i]).filter((id): id is string => typeof id === 'string'));
  return state.tabs.filter((id) => {
    const chat = chats.find((c) => c.id === id);
    if (!chat || chat.pinned || inPinnedPane.has(id)) return false;
    const at = doneAt(chat);
    return at !== null && at < cutoff;
  });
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

/** Switches tab tidy and saves it (a failed save only costs the next launch). */
export function setTabTidy(value: boolean): void {
  current = value;
  try {
    window.localStorage.setItem(TAB_TIDY_STORAGE_KEY, String(value));
  } catch {
    // storage blocked or full -- the setting still applies for this session.
  }
  listeners.forEach((l) => l());
}

/** Whether tab tidy is on, plus its setter. */
export function useTabTidySetting(): [boolean, (value: boolean) => void] {
  return [useSyncExternalStore(subscribe, getSnapshot), setTabTidy];
}

/** Test hook: forget the cached value so the next read goes back to storage. */
export function resetTabTidyForTests(): void {
  current = null;
  listeners.clear();
}

/**
 * Runs tab tidy while Code mode is showing, checking once a minute (so it happens soon after midnight with the app
 * left open, and on the first look the next morning). Returns whether Done tabs should fade.
 */
export function useTabTidy(): boolean {
  const [enabled] = useTabTidySetting();
  const mode = useOtherBenchStore((s) => s.mode);
  const paneState = useOtherBenchStore((s) => s.paneState);
  const chats = useOtherBenchStore((s) => s.chats);
  const closeTab = useOtherBenchStore((s) => s.closeTab);
  const now = useNow(60_000);
  // A tab set's Done tabs fade but stay: the set is what the user chose to keep.
  const on = enabled && mode === 'code';
  useEffect(() => {
    if (!on) return;
    for (const id of tabsToTidy(paneState, chats, now)) closeTab(id);
  }, [on, paneState, chats, now, closeTab]);
  return enabled && mode !== 'chat';
}
