import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { PHONE_BREAKPOINT } from '../lib/useMediaQuery.js';
import { useToasts } from '../lib/toasts.js';
import { viewTabId } from '../viewer/items.js';
import { resetCodeAppsOnlyForTests } from './codeAppsOnly.js';
import { closeTabs } from './closeTabs.js';
import { DEFAULT_PANE_STATE } from './panes.js';
import { closePhoneTabs, dropChatOnPhone } from './phoneTabs.js';
import { phoneTabs } from './phoneTabsModel.js';
import { useOtherBenchStore } from './store.js';

function chat(id: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
    projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

const app: App = { id: 'a', name: 'App', workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 };
const s = () => useOtherBenchStore.getState();
const listed = (): string[] => phoneTabs(s()).map((t) => t.id);
const undo = (): void => useToasts.getState().toasts.at(-1)!.action!.run();

const original = window.matchMedia;
function screenIs(phone: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: phone && media === PHONE_BREAKPOINT, media, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
}

beforeEach(() => {
  screenIs(true);
  window.localStorage.clear();
  resetCodeAppsOnlyForTests();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useToasts.setState({ toasts: [] });
  useOtherBenchStore.setState({
    mode: 'chat',
    chats: [chat('p1'), chat('p2'), chat('p3'), chat('c1', { appId: 'a' }), chat('c2', { appId: 'a' })],
    apps: [app],
  });
});
afterEach(() => {
  window.matchMedia = original;
});

describe('opening a chat on a phone', () => {
  it('makes every opened chat a tab, once', () => {
    s().setActiveChatId('p1');
    s().setActiveChatId('p2');
    s().setActiveChatId('p1');
    expect(listed()).toEqual(['p1', 'p2']);
    expect(s().paneState.tabs).toEqual(['p1', 'p2']);
    expect(s().activeChatId).toBe('p1');
  });

  it('keeps a chat that was on show without a tab when another opens', () => {
    useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, panes: ['p1'] }, activeChatId: 'p1' });
    expect(listed()).toEqual(['p1']);
    s().setActiveChatId('p2');
    expect(s().paneState.tabs).toEqual(['p1', 'p2']);
    s().setActiveChatId('c1');
    expect(listed()).toEqual(['p1', 'p2', 'c1']);
  });

  it('never splits the screen for Open in new tab', () => {
    s().setActiveChatId('p1');
    s().openTab('p2');
    expect(s().paneState.panes).toEqual(['p2']);
    expect(listed()).toEqual(['p1', 'p2']);
  });

  it('closes the Tabs screen, whatever opened the chat', () => {
    for (const open of [() => s().setActiveChatId('p1'), () => s().showAsTab('p2'), () => s().openTab('p3')]) {
      s().setPhoneTabsOpen(true);
      open();
      expect(s().phoneTabsOpen).toBe(false);
    }
  });

  it('leaves a wide window as it was: a chat opened from the list is no tab', () => {
    screenIs(false);
    s().setActiveChatId('p1');
    s().setActiveChatId('p2');
    expect(s().paneState.tabs).toEqual([]);
    s().openTab('p3');
    expect(s().paneState.panes).toEqual(['p2', 'p3']);
  });

  it('lists only a showing tab set, and leaves the set alone when an outside chat opens', () => {
    s().setActiveChatId('p1');
    s().createTabSet('Work');
    const set = s().mode;
    s().showAsTab('c1');
    expect(listed()).toEqual(['c1']);
    s().setActiveChatId('p2');
    expect(s().mode).toBe('chat');
    expect(listed()).toEqual(['p1', 'p2']);
    expect(s().awayPanes[set]!.tabs).toEqual(['c1']);
  });
});

describe('closing tabs on a phone', () => {
  beforeEach(() => {
    for (const id of ['p1', 'p2', 'c1', 'c2']) s().setActiveChatId(id);
  });

  it('moves to the next tab, or the one before from the end, across Chat and Code', () => {
    expect(listed()).toEqual(['p1', 'p2', 'c1', 'c2']);
    s().setActiveChatId('p2');
    closePhoneTabs(['p2']);
    expect([s().mode, s().activeChatId]).toEqual(['code', 'c1']);
    closePhoneTabs(['c1']);
    expect(s().activeChatId).toBe('c2');
    closePhoneTabs(['c2']);
    expect([s().mode, s().activeChatId]).toEqual(['chat', 'p1']);
    closePhoneTabs(['p1']);
    expect(s().activeChatId).toBeNull();
    expect(listed()).toEqual([]);
  });

  it('closes a tab behind the one showing without moving, and keeps the Tabs screen open', () => {
    s().setPhoneTabsOpen(true);
    closePhoneTabs(['p1']);
    expect([s().activeChatId, s().phoneTabsOpen]).toEqual(['c2', true]);
    expect(listed()).toEqual(['p2', 'c1', 'c2']);
  });

  it('goes from a closed file tab back to its chat', () => {
    const file = viewTabId('p1', { kind: 'file', path: 'a.txt' });
    s().openTab(file);
    closePhoneTabs([file]);
    expect(s().activeChatId).toBe('p1');
  });

  it('Undo puts tabs back in their places and shows the one that was showing', () => {
    s().setActiveChatId('p1');
    closePhoneTabs(['p1', 'c1']);
    expect(s().activeChatId).toBe('p2');
    undo();
    expect(listed()).toEqual(['p1', 'p2', 'c1', 'c2']);
    expect(s().activeChatId).toBe('p1');
  });

  it('Undo leaves the view alone once something else was opened, and a deleted chat stays gone', () => {
    s().setActiveChatId('p1');
    closePhoneTabs(['p1', 'c1']);
    s().setActiveChatId('c2');
    s().removeChat('c1');
    undo();
    expect(s().activeChatId).toBe('c2');
    expect(listed()).toEqual(['p1', 'p2', 'c2']);
  });

  it('the shared close goes the same way as the phone one, and an archived chat leaves with no toast', () => {
    s().setActiveChatId('p2');
    dropChatOnPhone('p2');
    expect(s().activeChatId).toBe('c1');
    expect(useToasts.getState().toasts).toEqual([]);
    closeTabs(['c1']);
    expect(s().activeChatId).toBe('c2');
    expect(useToasts.getState().toasts.at(-1)?.text).toBe('Closed Chat c1.');
  });

  it('goes to the next tab when the open chat is deleted, here or by another device, taking its files along', () => {
    s().setActiveChatId('p1');
    s().openTab(viewTabId('p1', { kind: 'file', path: 'a.txt' }));
    s().setActiveChatId('p1');
    s().applyAppEvent({ type: 'chat-deleted', chatId: 'p1' });
    expect(listed()).toEqual(['p2', 'c1', 'c2']);
    expect(s().activeChatId).toBe('p2');
    s().removeChat('p2');
    expect([s().mode, s().activeChatId]).toEqual(['code', 'c1']);
  });

  it('never lands on a tab the screen leaves out: a chat that has gone, or an archived one in a set', () => {
    s().setActiveChatId('p1');
    useOtherBenchStore.setState({ chats: s().chats.filter((c) => c.id !== 'p2') });
    closePhoneTabs(['p1']);
    expect(s().activeChatId).toBe('c1');

    s().createTabSet('Work');
    s().showAsTab('p3');
    s().showAsTab('c1');
    s().upsertChat(chat('p3', { archivedAt: 1 }));
    expect(listed()).toEqual(['c1']);
    closePhoneTabs(['c1']);
    expect(s().activeChatId).toBeNull();
    expect(s().paneState.tabs).toEqual(['p3']);
  });

  it('leaves the other side showing one of its own tabs, and Undo what it did show', () => {
    expect(s().mode).toBe('code');
    closePhoneTabs(['p2']);
    expect(s().awayPanes.chat!.panes).toEqual(['p1']);
    undo();
    expect(s().awayPanes.chat!.panes).toEqual(['p2']);
    expect(s().activeChatId).toBe('c2');
  });

  it('opens a chat though every pane was pinned on a wider window', () => {
    const ids = ['c1', 'c2', 'x1', 'x2'];
    useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, layout: 'grid-4', tabs: ids, panes: ids, pinned: [0, 1, 2, 3] }, activeChatId: 'c1', chats: [...s().chats, chat('c3', { appId: 'a' })] });
    s().setActiveChatId('c3');
    expect(s().activeChatId).toBe('c3');
  });
});
