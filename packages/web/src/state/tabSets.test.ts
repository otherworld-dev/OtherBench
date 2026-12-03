import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { showsCodePanel } from '../code/panelOwner.js';
import { useToasts } from '../lib/toasts.js';
import { viewTabId } from '../viewer/items.js';
import { appTabId } from './appTab.js';
import { resetCodeAppsOnlyForTests, setCodeAppsOnly } from './codeAppsOnly.js';
import { closeTabs } from './closeTabs.js';
import { MODE_STORAGE_KEY } from './mode.js';
import { DEFAULT_PANE_STATE, PANE_STATE_STORAGE_KEY } from './panes.js';
import { showNewChat } from './showNewChat.js';
import { useOtherBenchStore } from './store.js';
import { loadTabSets, TAB_SETS_STORAGE_KEY } from './tabSets.js';

function chat(id: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
    projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

const app: App = { id: 'a', name: 'App', workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 };
const s = () => useOtherBenchStore.getState();
const names = (): string[] => s().tabSets.map((t) => t.name);

beforeEach(() => {
  window.localStorage.clear();
  resetCodeAppsOnlyForTests();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useToasts.setState({ toasts: [] });
  useOtherBenchStore.setState({
    mode: 'chat',
    paneState: { ...DEFAULT_PANE_STATE, tabs: ['p1'], panes: ['p1'] },
    awayPanes: { code: { ...DEFAULT_PANE_STATE, tabs: ['c1'], panes: ['c1'] } },
    activeChatId: 'p1',
    chats: [chat('p1'), chat('p2'), chat('c1', { appId: 'a' }), chat('c2', { appId: 'a' })],
    apps: [app],
  });
});

describe('tab sets in the store', () => {
  it('Sets makes a first set, then goes back to the last one shown', () => {
    s().openTabSets();
    expect(names()).toEqual(['Set 1']);
    const first = s().mode;
    const second = s().createTabSet('Two');
    s().setMode('chat');
    s().openTabSets();
    expect(s().mode).toBe(`set:${second}`);
    s().setMode(first);
    s().setMode('code');
    s().openTabSets();
    expect(s().mode).toBe(first);
    expect(s().tabSets).toHaveLength(2);
  });

  it('a set holds Chat and Code chats together, and leaves both modes as they were', () => {
    s().openTabSets();
    const place = s().mode;
    s().showAsTab('p1');
    s().showAsTab('c1');
    expect(s().mode).toBe(place);
    expect(s().paneState).toMatchObject({ tabs: ['p1', 'c1'], panes: ['c1'] });
    s().setMode('chat');
    expect(s().paneState).toMatchObject({ tabs: ['p1'], panes: ['p1'] });
    s().setMode('code');
    expect(s().paneState).toMatchObject({ tabs: ['c1'], panes: ['c1'] });
    s().setMode(place);
    expect(s().paneState).toMatchObject({ tabs: ['p1', 'c1'], panes: ['c1'] });
  });

  it("stays in the set for its own chats, and goes to the chat's mode for one opened from elsewhere", () => {
    s().openTabSets();
    const place = s().mode;
    s().showAsTab('p1');
    s().showAsTab('c1');
    s().setActiveChatId('p1');
    expect(s().mode).toBe(place);
    s().setActiveChatId(viewTabId('c1', { kind: 'file', path: 'x.ts' }));
    expect(s().mode).toBe(place);
    s().setActiveChatId('c2');
    expect(s().mode).toBe('code');
    s().setMode(place);
    s().setActiveChatId('p2');
    expect(s().mode).toBe('chat');
    expect(s().awayPanes[place]?.tabs).not.toContain('p2');
  });

  it('what shows in a set is always one of its tabs: a chat dropped on a pane, or just started', () => {
    s().openTabSets();
    s().setLayout('columns-2');
    s().placeChat(1, 'c1');
    expect(s().paneState).toMatchObject({ tabs: ['c1'], panes: [null, 'c1'] });
    showNewChat('p2');
    expect(s().paneState.tabs).toEqual(['c1', 'p2']);
  });

  it("an app's chat just started is a tab in Code mode while its sidebar lists apps only", () => {
    showNewChat('c2');
    expect(s().mode).toBe('code');
    expect(s().paneState).toMatchObject({ tabs: ['c1', 'c2'], panes: ['c2'], layout: 'single' });
  });

  it('a Chat mode chat just started shows in the pane, not as a tab, and an app chat likewise when its row is in the sidebar', () => {
    showNewChat('p2');
    expect(s().mode).toBe('chat');
    expect(s().paneState).toMatchObject({ tabs: ['p1'], panes: ['p2'] });
    setCodeAppsOnly(false);
    showNewChat('c2');
    expect(s().mode).toBe('code');
    expect(s().paneState).toMatchObject({ tabs: ['c1'], panes: ['c2'] });
  });

  it('closing tabs takes them out of the set, with an Undo that puts them back in place', () => {
    s().openTabSets();
    for (const id of ['p1', 'c1', 'p2']) s().showAsTab(id);
    closeTabs(['p1', 'c1']);
    expect(s().paneState.tabs).toEqual(['p2']);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual(['2 tabs taken out of Set 1.']);
    const undo = useToasts.getState().toasts[0]!.action!.run;
    const place = s().mode;
    s().setMode('chat');
    undo();
    expect(s().awayPanes[place]?.tabs).toEqual(['p1', 'c1', 'p2']);
  });

  it('closing a tab in Chat mode says nothing', () => {
    closeTabs(['p1']);
    expect(s().paneState.tabs).toEqual([]);
    expect(useToasts.getState().toasts).toEqual([]);
  });

  it('renames, duplicates, moves and deletes, and a delete can be undone', () => {
    const one = s().createTabSet('One');
    s().showAsTab('c1');
    s().createTabSet('Two');
    s().duplicateTabSet(one);
    expect(names()).toEqual(['One', 'One copy', 'Two']);
    expect(s().awayPanes[`set:${s().tabSets[1]!.id}`]?.tabs).toEqual(['c1']);
    s().moveTabSet(one, 1);
    expect(names()).toEqual(['One copy', 'One', 'Two']);
    s().moveTabSet(one, 1);
    s().moveTabSet(one, 1);
    expect(names()).toEqual(['One copy', 'Two', 'One']);
    s().renameTabSet(one, 'Uno');
    s().setMode(`set:${one}`);
    const key = `${PANE_STATE_STORAGE_KEY}.set:${one}`;
    const undo = s().deleteTabSet(one);
    expect(names()).toEqual(['One copy', 'Two']);
    expect(s().mode).toBe(`set:${s().tabSets[1]!.id}`);
    expect(s().awayPanes[`set:${one}`]).toBeUndefined();
    expect(window.localStorage.getItem(key)).toBeNull();
    undo();
    expect(names()).toEqual(['One copy', 'Two', 'Uno']);
    expect(s().mode).toBe(`set:${one}`);
    expect(s().paneState.tabs).toEqual(['c1']);
    expect(JSON.parse(window.localStorage.getItem(key)!).tabs).toEqual(['c1']);
  });

  it('deleting the last set goes to Chat mode', () => {
    const id = s().createTabSet();
    s().deleteTabSet(id);
    expect(s().mode).toBe('chat');
    expect(s().paneState.tabs).toEqual(['p1']);
  });

  it('Add to set puts a chat in a set, or a new one, without going there', () => {
    const id = s().createTabSet('One');
    s().setMode('chat');
    expect(s().addToTabSet(id, 'c1')).toMatchObject({ name: 'One' });
    s().addToTabSet(id, 'p2');
    s().addToTabSet(id, 'c1');
    expect(s().mode).toBe('chat');
    expect(s().awayPanes[`set:${id}`]).toMatchObject({ tabs: ['c1', 'p2'], panes: ['c1'] });
    const made = s().addToTabSet(null, 'p1')!;
    expect(names()).toEqual(['One', 'Set 1']);
    expect(s().awayPanes[`set:${made.id}`]?.tabs).toEqual(['p1']);
    s().setMode(`set:${id}`);
    s().addToTabSet(id, 'c2');
    expect(s().paneState).toMatchObject({ tabs: ['c1', 'p2', 'c2'], panes: ['c1'] });
    expect(s().addToTabSet('gone', 'c1')).toBeNull();
  });

  it('Save these tabs as a set copies the tabs and layout, what shows included, and leaves the mode as it was', () => {
    s().setLayout('columns-2');
    s().setActiveChatId('p2');
    const panes = s().paneState;
    s().saveTabsAsSet();
    expect(s().mode).toBe(`set:${s().tabSets[0]!.id}`);
    expect(s().renamingTabSet).toBe(s().tabSets[0]!.id);
    expect(s().paneState.layout).toBe('columns-2');
    expect(new Set(s().paneState.tabs)).toEqual(new Set(['p1', 'p2']));
    s().setMode('chat');
    expect(s().paneState).toEqual(panes);
  });

  it('the right column follows the focused tab', () => {
    s().openTabSets();
    expect(showsCodePanel(s())).toBe(false);
    s().showAsTab('c1');
    expect(showsCodePanel(s())).toBe(true);
    s().showAsTab('p1');
    expect(showsCodePanel(s())).toBe(false);
    s().showAsTab(appTabId('a'));
    expect(showsCodePanel(s())).toBe(true);
  });

  it('a fresh load comes back to the set, its tabs and the other sets', async () => {
    s().createTabSet('Other');
    s().showAsTab('p2');
    const id = s().createTabSet('Mine');
    s().showAsTab('c1');
    s().showAsTab('not-loaded-yet');
    vi.resetModules();
    const fresh = (await import('./store.js')).useOtherBenchStore.getState();
    expect(fresh.mode).toBe(`set:${id}`);
    expect(fresh.paneState.tabs).toEqual(['c1', 'not-loaded-yet']);
    expect(fresh.tabSets.map((t) => t.name)).toEqual(['Other', 'Mine']);
    expect(fresh.awayPanes[`set:${fresh.tabSets[0]!.id}`]?.tabs).toEqual(['p2']);
    expect(fresh.awayPanes.code?.tabs).toEqual(['c1']);
  });

  it('starts in Chat mode when the remembered set has gone, and drops unreadable entries', async () => {
    window.localStorage.setItem(MODE_STORAGE_KEY, 'set:gone');
    window.localStorage.setItem(TAB_SETS_STORAGE_KEY, JSON.stringify([{ id: 'x', name: 'X' }, { id: 'x', name: 'again' }, null, { id: 1 }]));
    expect(loadTabSets()).toEqual([{ id: 'x', name: 'X' }]);
    vi.resetModules();
    expect((await import('./store.js')).useOtherBenchStore.getState().mode).toBe('chat');
  });
});
