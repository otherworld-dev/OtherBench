import { windowForMode, windowRole } from '../desktop/windows.js';
import { parseViewTab } from '../viewer/items.js';
import { isModePlace, type Place } from './mode.js';
import { DEFAULT_PANE_STATE, dropTabs, showChat, type PaneState } from './panes.js';
import { isChatTab } from './projectTab.js';
import { inMode, synced, withPanes, type ModeView } from './storePanes.js';
import type { OtherBenchState } from './storeTypes.js';

/**
 * A phone's tabs (spec 2026-12-27-phone-tabs-design), as pure functions over the store's state. Chat and Code keep
 * their tabs apart, but a phone lists them together, as a browser would: Chat's, then Code's. While a tab set shows,
 * only the set's. The tabs themselves are the ordinary ones, in each place's pane state.
 */
export interface PhoneTab {
  id: string;
  place: Place;
}

export type PhoneTabsState = ModeView & Pick<OtherBenchState, 'undocked' | 'chats'>;

export function panesOf(state: ModeView, place: Place): PaneState {
  return place === state.mode ? synced(state) : (state.awayPanes[place] ?? DEFAULT_PANE_STATE);
}

export const viewOf = ({ mode, paneState, awayPanes, activeChatId }: ModeView): ModeView => ({ mode, paneState, awayPanes, activeChatId });

/** Whether the phone lists `id`: not a chat this window doesn't have (deleted, or still loading), nor an archived one waiting in a set. */
function isListed(state: PhoneTabsState, place: Place, id: string): boolean {
  if (!isChatTab(id)) return true;
  const chat = state.chats.find((c) => c.id === id);
  if (!chat) return false;
  return isModePlace(place) || chat.archivedAt === null || panesOf(state, place).panes.includes(id);
}

/** Every open tab, in the Tabs screen's order. What a place shows without a tab (opened on a wider window) counts as its last. */
export function phoneTabs(state: PhoneTabsState): PhoneTab[] {
  const role = windowRole();
  const places: Place[] = isModePlace(state.mode)
    ? (['chat', 'code'] as const).filter((m) => m === state.mode || windowForMode(m, state.undocked, role) === role)
    : [state.mode];
  return places.flatMap((place) => {
    const panes = panesOf(state, place);
    const shown = panes.panes.filter((id): id is string => id !== null);
    return [...new Set([...panes.tabs, ...shown])].filter((id) => isListed(state, place, id)).map((id) => ({ id, place }));
  });
}

export function showTab(state: ModeView, tab: PhoneTab): ModeView {
  const view = inMode(state, tab.place);
  return { ...view, ...withPanes(showChat(synced(view), tab.id)) };
}

/** `change` applied to one place's pane state, showing or put away. */
export function changePlace(state: ModeView, place: Place, change: (panes: PaneState) => PaneState): ModeView {
  const next = change(panesOf(state, place));
  return place === state.mode ? { ...state, ...withPanes(next) } : { ...state, awayPanes: { ...state.awayPanes, [place]: next } };
}

/**
 * The tabs `gone` says closed, wherever they are. Losing the one on show goes to the next in the list, else the one
 * before (a file's tab goes back to its chat). A side put away takes its own next tab, so it isn't blank when it comes back.
 */
export function withoutTabs(state: PhoneTabsState, gone: (id: string) => boolean): ModeView {
  const before = phoneTabs(state);
  let next = viewOf(state);
  for (const place of new Set(before.filter((t) => gone(t.id)).map((t) => t.place))) {
    next = changePlace(next, place, (panes) => dropTabs(panes, gone, (id) => isListed(state, place, id)));
  }
  const at = before.findIndex((t) => t.place === state.mode && t.id === state.activeChatId);
  if (at === -1 || !gone(before[at]!.id)) return next;
  const stays = (t: PhoneTab): boolean => !gone(t.id);
  const owner = parseViewTab(before[at]!.id)?.chatId;
  const to = before.find((t) => stays(t) && t.id === owner) ?? before.slice(at + 1).find(stays) ?? before.slice(0, at).reverse().find(stays);
  return to ? showTab(next, to) : next;
}

/** A chat's own tab and those of files opened from it. */
export function tabsOfChat(chatId: string): (id: string) => boolean {
  return (id) => id === chatId || parseViewTab(id)?.chatId === chatId;
}
