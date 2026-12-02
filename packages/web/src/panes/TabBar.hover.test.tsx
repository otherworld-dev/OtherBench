import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import { appTabId } from '../state/appTab.js';
import { DEFAULT_PANE_STATE } from '../state/panes.js';
import { useOtherBenchStore } from '../state/store.js';
import { resetTabHoverForTests, useHoveredTabOwner } from '../state/tabHover.js';
import { TabBar } from './TabBar.js';

function chat(id: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
    projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

function Probe() {
  return <span data-testid="owner">{useHoveredTabOwner() ?? 'none'}</span>;
}

function setup(...ids: string[]): void {
  useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: ids, panes: [ids.at(-1)!] }, activeChatId: ids.at(-1)! });
  render(
    <>
      <TabBar narrow={false} />
      <Probe />
    </>
  );
}

const owner = (): string | null => screen.getByTestId('owner').textContent;

beforeEach(() => {
  window.localStorage.clear();
  resetTabHoverForTests();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ chats: [chat('a', { appId: 'A' }), chat('b', { projectId: 'p1' }), chat('c')], appsLoaded: true });
});
afterEach(cleanup);

describe('TabBar says whose tab the pointer is on', () => {
  it("names a chat's app, else its project, an app's own page, and nothing for a chat in neither", () => {
    setup('a', 'b', 'c', appTabId('A'));
    fireEvent.mouseEnter(screen.getByTestId('tab-a'));
    expect(owner()).toBe('app:A');
    fireEvent.mouseLeave(screen.getByTestId('tab-a'));
    expect(owner()).toBe('none');
    fireEvent.mouseEnter(screen.getByTestId('tab-b'));
    expect(owner()).toBe('project:p1');
    fireEvent.mouseEnter(screen.getByTestId(`tab-${appTabId('A')}`));
    expect(owner()).toBe('app:A');
    fireEvent.mouseEnter(screen.getByTestId('tab-c'));
    expect(owner()).toBe('none');
  });

  it('lets go when the tab under the pointer is closed', () => {
    setup('a', 'c');
    fireEvent.mouseEnter(screen.getByTestId('tab-a'));
    expect(owner()).toBe('app:A');
    act(() => useOtherBenchStore.getState().closeTab('a'));
    expect(owner()).toBe('none');
  });
});
