import { useMemo } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';
import { windowForMode } from '../desktop/windows.js';
import { toast } from '../lib/toasts.js';
import { parseViewTab } from '../viewer/items.js';
import { isModePlace, type Place } from './mode.js';
import { tabOwnerName, tabTitle } from './openTabs.js';
import { DEFAULT_PANE_STATE, dropTabs, showChat, type PaneState } from './panes.js';
import { isChatTab } from './projectTab.js';
import { useOtherBenchStore, WINDOW_ROLE } from './store.js';
import { inMode, synced, withPanes, type ModeView } from './storePanes.js';
import type { OtherBenchState } from './storeTypes.js';
import { setOfPlace } from './tabSets.js';

/**
 * A phone's tabs (spec 2026-12-27-phone-tabs-design). Chat and Code keep their tabs apart, but a phone lists them
 * together, as a browser would: Chat's, then Code's. While a tab set shows, only the set's. The tabs themselves are
 * the ordinary ones, in each place's pane state.
 */
export interface PhoneTab {
  id: string;
  place: Place;
}

type Listed = ModeView & Pick<OtherBenchState, 'undocked'>;

function panesOf(state: ModeView, place: Place): PaneState {
  return place === state.mode ? synced(state) : (state.awayPanes[place] ?? DEFAULT_PANE_STATE);
}

/** Every open tab, in the Tabs screen's order. What a place shows without a tab (opened on a wider window) counts as its last. */
export function phoneTabs(state: Listed): PhoneTab[] {
  const places: Place[] = isModePlace(state.mode)
    ? (['chat', 'code'] as const).filter((m) => m === state.mode || windowForMode(m, state.undocked, WINDOW_ROLE) === WINDOW_ROLE)
    : [state.mode];
  return places.flatMap((place) => {
    const panes = panesOf(state, place);
    const shown = panes.panes.filter((id): id is string => id !== null);
    return [...new Set([...panes.tabs, ...shown])].map((id) => ({ id, place }));
  });
}

function showTab(state: ModeView, tab: PhoneTab): ModeView {
  const view = inMode(state, tab.place);
  return { ...view, ...withPanes(showChat(synced(view), tab.id)) };
}

/** `change` applied to one place's pane state, showing or put away. */
function changePlace(state: ModeView, place: Place, change: (panes: PaneState) => PaneState): ModeView {
  const next = change(panesOf(state, place));
  return place === state.mode ? { ...state, ...withPanes(next) } : { ...state, awayPanes: { ...state.awayPanes, [place]: next } };
}

const viewOf = ({ mode, paneState, awayPanes, activeChatId }: ModeView): ModeView => ({ mode, paneState, awayPanes, activeChatId });

/**
 * Closes tabs wherever they are. Closing the one on show goes to the next in the list, else the one before (a file's
 * tab goes back to its chat). A toast offers Undo, unless `quiet` (the chat was archived or deleted).
 */
export function closePhoneTabs(ids: readonly string[], quiet = false): void {
  const state = useOtherBenchStore.getState();
  const before = phoneTabs(state);
  const closing = new Set(ids);
  const closed = before.filter((t) => closing.has(t.id));
  if (closed.length === 0) return;
  let next: ModeView = viewOf(state);
  for (const place of new Set(closed.map((t) => t.place))) next = changePlace(next, place, (panes) => dropTabs(panes, closing));

  const at = before.findIndex((t) => t.place === state.mode && t.id === state.activeChatId);
  const leaving = at !== -1 && closing.has(before[at]!.id) ? before[at]! : null;
  if (leaving) {
    const left = (t: PhoneTab): boolean => !closing.has(t.id);
    const owner = parseViewTab(leaving.id)?.chatId;
    const to = before.find((t) => left(t) && t.id === owner) ?? before.slice(at + 1).find(left) ?? before.slice(0, at).reverse().find(left);
    if (to) next = showTab(next, to);
  }
  useOtherBenchStore.setState(next);
  if (quiet) return;

  const set = state.tabSets.find((s) => s.id === setOfPlace(state.mode));
  const what = closed.length === 1 ? (tabTitle(closed[0]!.id, state) ?? 'the tab') : `${closed.length} tabs`;
  toast({
    text: set ? `Took ${what} out of ${set.name}.` : `Closed ${what}.`,
    tone: 'ok',
    action: { label: 'Undo', run: () => reopen(before, closed, leaving, { mode: next.mode, activeChatId: next.activeChatId }) },
  });
}

/** Undo: `closed` back in the places they had in `before`; `shown` on show again, unless something else was opened since (`after`). */
function reopen(before: readonly PhoneTab[], closed: readonly PhoneTab[], shown: PhoneTab | null, after: Pick<ModeView, 'mode' | 'activeChatId'>): void {
  const state = useOtherBenchStore.getState();
  // A chat deleted meanwhile, or a set, has nothing to come back to.
  const back = closed.filter(
    (t) => (!isChatTab(t.id) || state.chats.some((c) => c.id === t.id)) && (isModePlace(t.place) || state.tabSets.some((s) => s.id === setOfPlace(t.place)))
  );
  let next: ModeView = viewOf(state);
  for (const place of new Set(back.map((t) => t.place))) {
    const order = before.flatMap((t) => (t.place === place ? [t.id] : []));
    next = changePlace(next, place, (panes) => {
      const has = new Set([...panes.tabs, ...back.flatMap((t) => (t.place === place ? [t.id] : []))]);
      return { ...panes, tabs: [...order.filter((id) => has.has(id)), ...panes.tabs.filter((id) => !order.includes(id))] };
    });
  }
  const unmoved = state.mode === after.mode && state.activeChatId === after.activeChatId;
  if (unmoved && shown && back.includes(shown)) next = showTab(next, shown);
  useOtherBenchStore.setState(next);
}

export interface PhoneTabRow extends PhoneTab {
  title: string;
  /** The app or project it belongs to; empty for a page, which names itself. */
  owner: string;
  /** The tab's chat; undefined for a file or a page. */
  chat: Chat | undefined;
}

/** The tabs as the phone draws them: a chat this window hasn't loaded is left out, and so is an archived one waiting in a set. */
export function usePhoneTabs(): PhoneTabRow[] {
  const mode = useOtherBenchStore((s) => s.mode);
  const paneState = useOtherBenchStore((s) => s.paneState);
  const awayPanes = useOtherBenchStore((s) => s.awayPanes);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const undocked = useOtherBenchStore((s) => s.undocked);
  const chats = useOtherBenchStore((s) => s.chats);
  const projects = useOtherBenchStore((s) => s.projects);
  const projectsLoaded = useOtherBenchStore((s) => s.projectsLoaded);
  const apps = useOtherBenchStore((s) => s.apps);
  const appsLoaded = useOtherBenchStore((s) => s.appsLoaded);
  return useMemo(() => {
    const names = { chats, projects, projectsLoaded, apps, appsLoaded };
    return phoneTabs({ mode, paneState, awayPanes, activeChatId, undocked }).flatMap((t) => {
      const title = tabTitle(t.id, names);
      const chat = isChatTab(t.id) ? chats.find((c) => c.id === t.id) : undefined;
      if (title === null || (!isModePlace(t.place) && t.id !== activeChatId && (chat?.archivedAt ?? null) !== null)) return [];
      // A chat in no app or project needs no name for that.
      const owner = chat && chat.appId === null && chat.projectId === null ? '' : tabOwnerName(t.id, names);
      return [{ ...t, title, owner, chat }];
    });
  }, [mode, paneState, awayPanes, activeChatId, undocked, chats, projects, projectsLoaded, apps, appsLoaded]);
}
