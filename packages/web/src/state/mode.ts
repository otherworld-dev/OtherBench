import type { Chat } from '@otherbench/core/ports/store.js';

/**
 * Which half of the window is showing (spec 2026-10-20-code-tab-design, "Code
 * is a whole-window mode"). Chat mode shows projects and the chats outside
 * any app; Code mode shows apps and their chats. Each keeps its own tabs and
 * pane layout (the store's `paneState`/`awayPanes`).
 */
export type Mode = 'chat' | 'code';

/** Somewhere with tabs and a pane layout of its own: a mode, or a tab set (spec 2026-12-02-tab-sets-design). */
export type Place = Mode | `set:${string}`;

/** A mode's place, where chats are filed by `modeOfChat`; a tab set holds any chat. */
export function isModePlace(place: Place): place is Mode {
  return place === 'chat' || place === 'code';
}

/** localStorage key: the mode showing. Per browser and never synced (the spec's "Which mode is showing" call). */
export const MODE_STORAGE_KEY = 'otherbench.mode';

/** The stored place; anything missing, unreadable or unknown is Chat mode, where every existing user starts. A set is the caller's to check. */
export function loadMode(): Place {
  try {
    const stored = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (stored?.startsWith('set:')) return stored as Place;
    return stored === 'code' ? 'code' : 'chat';
  } catch {
    return 'chat';
  }
}

export function saveMode(mode: Place): void {
  try {
    window.localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    // storage blocked or full -- the mode still applies for this session.
  }
}

/** The mode a chat lives in: an app chat only in Code mode, any other only in Chat mode (the spec's "Chats live in one mode only"). */
export function modeOfChat(chat: Chat): Mode {
  return chat.appId ? 'code' : 'chat';
}
