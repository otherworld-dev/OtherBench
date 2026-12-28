import { useMemo } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';
import { toast } from '../lib/toasts.js';
import { parseViewTab } from '../viewer/items.js';
import { isModePlace, type Place } from './mode.js';
import { tabOwnerName, tabTitle } from './openTabs.js';
import { showChat } from './panes.js';
import { changePlace, panesOf, phoneTabs, showTab, tabsOfChat, viewOf, withoutTabs, type PhoneTab } from './phoneTabsModel.js';
import { isChatTab } from './projectTab.js';
import { useOtherBenchStore } from './store.js';
import type { ModeView } from './storePanes.js';
import { setOfPlace } from './tabSets.js';

/** What a place's focused pane shows. */
function shownIn(state: ModeView, place: Place): string | null {
  const panes = panesOf(state, place);
  return panes.panes[panes.focusedPane] ?? null;
}

/** Closes tabs on a phone, wherever they are (`withoutTabs`), with Undo in a toast. */
export function closePhoneTabs(ids: readonly string[]): void {
  const state = useOtherBenchStore.getState();
  const before = phoneTabs(state);
  const closed = before.filter((t) => ids.includes(t.id));
  if (closed.length === 0) return;
  const old = viewOf(state);
  const next = withoutTabs(state, (id) => ids.includes(id));
  useOtherBenchStore.setState(next);

  const set = state.tabSets.find((s) => s.id === setOfPlace(state.mode));
  const what = closed.length === 1 ? (tabTitle(closed[0]!.id, state) ?? 'the tab') : `${closed.length} tabs`;
  toast({
    text: set ? `Took ${what} out of ${set.name}.` : `Closed ${what}.`,
    tone: 'ok',
    action: { label: 'Undo', run: () => reopen(before, closed, old, next) },
  });
}

/** An archived chat leaves a phone's tabs, with its files' (a deleted one does in the store). */
export function dropChatOnPhone(chatId: string): void {
  useOtherBenchStore.setState(withoutTabs(useOtherBenchStore.getState(), tabsOfChat(chatId)));
}

/**
 * Undo: `closed` back in the places they had in `before`. Each side shows again what it did in `old`, and so does the
 * window, unless something else was opened there since (it no longer shows what closing left, `after`).
 */
function reopen(before: readonly PhoneTab[], closed: readonly PhoneTab[], old: ModeView, after: ModeView): void {
  const state = useOtherBenchStore.getState();
  // A chat deleted meanwhile, or a set, has nothing to come back to.
  const alive = (id: string): boolean => {
    const chatId = parseViewTab(id)?.chatId ?? (isChatTab(id) ? id : null);
    return chatId === null || state.chats.some((c) => c.id === chatId);
  };
  const back = closed.filter((t) => alive(t.id) && (isModePlace(t.place) || state.tabSets.some((s) => s.id === setOfPlace(t.place))));
  let next: ModeView = viewOf(state);
  for (const place of new Set(back.map((t) => t.place))) {
    const order = before.flatMap((t) => (t.place === place ? [t.id] : []));
    const ids = back.flatMap((t) => (t.place === place ? [t.id] : []));
    const shown = shownIn(old, place);
    const again = shown !== null && ids.includes(shown) && shownIn(state, place) === shownIn(after, place);
    next = changePlace(next, place, (panes) => {
      const has = new Set([...panes.tabs, ...ids]);
      const tabs = [...order.filter((id) => has.has(id)), ...panes.tabs.filter((id) => !order.includes(id))];
      return again ? showChat({ ...panes, tabs }, shown) : { ...panes, tabs };
    });
  }
  const unmoved = state.mode === after.mode && state.activeChatId === after.activeChatId;
  const shown = back.find((t) => t.place === old.mode && t.id === old.activeChatId);
  useOtherBenchStore.setState(unmoved && shown ? showTab(next, shown) : next);
}

export interface PhoneTabRow extends PhoneTab {
  title: string;
  /** The app or project it belongs to; empty for a page, which names itself, and for a chat in neither. */
  owner: string;
  /** The tab's chat; undefined for a file or a page. */
  chat: Chat | undefined;
}

/** The tabs as the phone draws them. */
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
    return phoneTabs({ mode, paneState, awayPanes, activeChatId, undocked, chats }).map((t) => {
      const chat = isChatTab(t.id) ? chats.find((c) => c.id === t.id) : undefined;
      const owner = chat && chat.appId === null && chat.projectId === null ? '' : tabOwnerName(t.id, names);
      return { ...t, title: tabTitle(t.id, names) ?? '', owner, chat };
    });
  }, [mode, paneState, awayPanes, activeChatId, undocked, chats, projects, projectsLoaded, apps, appsLoaded]);
}
