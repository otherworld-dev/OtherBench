import type { Place } from './mode.js';

/**
 * Tab sets (spec 2026-12-02-tab-sets-design): named sets of tabs mixing any Chat and Code chats. A set is live: its
 * tabs and layout are its pane state, saved as they change (the store's `paneState` while it shows, else its
 * `awayPanes` entry). This is the list of them, in sidebar order. Per device.
 */
export interface TabSet {
  id: string;
  name: string;
}

export const TAB_SETS_STORAGE_KEY = 'otherbench.tabSets';
/** localStorage key: the set last shown, which the Sets button goes back to. */
export const LAST_TAB_SET_STORAGE_KEY = 'otherbench.tabSets.last';
export const TAB_SET_NAME_MAX = 60;

export const setPlace = (id: string): Place => `set:${id}`;

/** The set a place is, or null for a mode. */
export function setOfPlace(place: Place): string | null {
  return place.startsWith('set:') ? place.slice('set:'.length) : null;
}

export function loadTabSets(): TabSet[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(TAB_SETS_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    return parsed.flatMap((s: unknown): TabSet[] => {
      const { id, name } = (s ?? {}) as Partial<TabSet>;
      if (typeof id !== 'string' || id === '' || typeof name !== 'string' || name === '' || seen.has(id)) return [];
      seen.add(id);
      return [{ id, name }];
    });
  } catch {
    return [];
  }
}

export function saveTabSets(sets: readonly TabSet[]): void {
  try {
    window.localStorage.setItem(TAB_SETS_STORAGE_KEY, JSON.stringify(sets));
  } catch {
    // storage blocked or full -- the sets still apply for this session.
  }
}

export function loadLastTabSet(): string | null {
  try {
    return window.localStorage.getItem(LAST_TAB_SET_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveLastTabSet(id: string): void {
  try {
    window.localStorage.setItem(LAST_TAB_SET_STORAGE_KEY, id);
  } catch {
    // storage blocked or full -- the Sets button goes to the first set.
  }
}

/** "Set 1", "Set 2"…: the first not taken. */
export function nextSetName(sets: readonly TabSet[]): string {
  for (let n = 1; ; n++) {
    const name = `Set ${n}`;
    if (!sets.some((s) => s.name === name)) return name;
  }
}
