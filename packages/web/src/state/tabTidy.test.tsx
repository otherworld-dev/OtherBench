import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { ChatHead } from '@otherbench/core/types/overview.js';
import { TabBar } from '../panes/TabBar.js';
import type { Place } from './mode.js';
import { DEFAULT_PANE_STATE, type PaneState } from './panes.js';
import { useOtherBenchStore } from './store.js';
import { doneAt, resetTabTidyForTests, setTabTidy, startOfDay, tabsToTidy, TAB_TIDY_STORAGE_KEY } from './tabTidy.js';

const NOW = new Date(2026, 11, 2, 9, 30).getTime();
const YESTERDAY = new Date(2026, 11, 1, 22, 0).getTime();
const THIS_MORNING = new Date(2026, 11, 2, 8, 0).getTime();

function head(over: Partial<ChatHead> = {}): ChatHead {
  return { chatId: 'x', role: 'assistant', status: 'complete', createdAt: YESTERDAY, finishedAt: YESTERDAY, agentStatus: { done: true }, ...over } as ChatHead;
}

function chat(id: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
    projectId: null, appId: 'A', memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

const panes = (tabs: string[], over: Partial<PaneState> = {}): PaneState => ({ ...DEFAULT_PANE_STATE, tabs, panes: [tabs.at(-1) ?? null], ...over });

describe('doneAt', () => {
  it('is when a complete reply marked the chat Done', () => {
    expect(doneAt(chat('a', { head: head() }))).toBe(YESTERDAY);
    expect(doneAt(chat('a', { head: head({ finishedAt: undefined, createdAt: 5 }) }))).toBe(5);
  });

  it('is null for a reply with work left, still streaming, failed, from the user, or with no status', () => {
    expect(doneAt(chat('a', { head: head({ agentStatus: { done: false } as ChatHead['agentStatus'] }) }))).toBeNull();
    expect(doneAt(chat('a', { head: head({ status: 'streaming' }) }))).toBeNull();
    expect(doneAt(chat('a', { head: head({ status: 'error' }) }))).toBeNull();
    expect(doneAt(chat('a', { head: head({ role: 'user' }) }))).toBeNull();
    expect(doneAt(chat('a', { head: head({ agentStatus: undefined }) }))).toBeNull();
    expect(doneAt(chat('a'))).toBeNull();
  });
});

describe('tabsToTidy', () => {
  it('closes chats marked Done before today, and leaves ones Done today', () => {
    const chats = [chat('old', { head: head() }), chat('today', { head: head({ finishedAt: THIS_MORNING }) }), chat('open')];
    expect(tabsToTidy(panes(['old', 'today', 'open']), chats, NOW)).toEqual(['old']);
  });

  it('keeps pinned chats, chats in a pinned pane, and tabs that are not chats', () => {
    const chats = [chat('pin', { pinned: true, head: head() }), chat('inPane', { head: head() }), chat('loose', { head: head() })];
    const state = panes(['pin', 'inPane', 'loose', 'app:A'], { layout: 'columns-2', panes: ['inPane', 'loose'], pinned: [0] });
    expect(tabsToTidy(state, chats, NOW)).toEqual(['loose']);
  });

  it('counts the day from local midnight', () => {
    expect(startOfDay(NOW)).toBe(new Date(2026, 11, 2).getTime());
  });
});

describe('TabBar with tab tidy', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetTabTidyForTests();
    useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  });
  afterEach(cleanup);

  function setup(mode: Place, chats: Chat[], tabs: string[]): void {
    useOtherBenchStore.setState({ mode, chats, paneState: panes(tabs), activeChatId: tabs.at(-1)!, appsLoaded: true });
    render(<TabBar narrow={false} />);
  }

  it('in Code mode closes a tab Done before today and fades one Done today', () => {
    // Done this morning by the real clock, so it's always "today" whenever the test runs.
    const today = Date.now() - 1000;
    setup('code', [chat('old', { head: head() }), chat('today', { head: head({ finishedAt: today }) }), chat('open')], ['old', 'today', 'open']);
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['today', 'open']);
    expect(screen.getByTestId('tab-today').dataset.done).toBe('true');
    expect(screen.getByTestId('tab-open').dataset.done).toBeUndefined();
  });

  it('in a tab set fades a Done tab but never closes it', () => {
    setup('set:s1', [chat('old', { head: head() }), chat('open')], ['old', 'open']);
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['old', 'open']);
    expect(screen.getByTestId('tab-old').dataset.done).toBe('true');
  });

  it('leaves Chat mode alone', () => {
    setup('chat', [chat('old', { head: head() }), chat('open')], ['old', 'open']);
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['old', 'open']);
    expect(screen.getByTestId('tab-old').dataset.done).toBeUndefined();
  });

  it('does nothing when switched off in Appearance', () => {
    setTabTidy(false);
    expect(window.localStorage.getItem(TAB_TIDY_STORAGE_KEY)).toBe('false');
    setup('code', [chat('old', { head: head() }), chat('open')], ['old', 'open']);
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['old', 'open']);
    expect(screen.getByTestId('tab-old').dataset.done).toBeUndefined();
  });
});
