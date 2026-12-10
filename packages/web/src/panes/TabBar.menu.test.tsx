import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return { ...actual, api: { ...actual.api, chats: { ...actual.api.chats, patch: vi.fn() } } };
});

import { api } from '../state/api.js';
import { appTabId } from '../state/appTab.js';
import { DEFAULT_PANE_STATE } from '../state/panes.js';
import { useOtherBenchStore } from '../state/store.js';
import { onTabMenuRequest, resetTabMenuForTests, startTabRename } from '../state/tabMenu.js';
import { TabBar } from './TabBar.js';

const mockedPatch = vi.mocked(api.chats.patch);

function chat(id: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
    projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

function openTabs(...ids: string[]): void {
  useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: ids, panes: [ids.at(-1)!] }, activeChatId: ids.at(-1)! });
}

beforeEach(() => {
  window.localStorage.clear();
  resetTabMenuForTests();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ chats: [chat('a'), chat('b')], paneState: DEFAULT_PANE_STATE, activeChatId: null });
});
afterEach(() => {
  cleanup();
  mockedPatch.mockReset();
});

describe('TabBar tab menus', () => {
  it("a right-click on a chat's tab asks the sidebar for that chat's menu at the pointer", () => {
    const asked = vi.fn();
    onTabMenuRequest(asked);
    openTabs('a', 'b');
    render(<TabBar narrow={false} />);
    fireEvent.contextMenu(screen.getByTestId('tab-a'), { clientX: 40, clientY: 12 });
    expect(asked).toHaveBeenCalledWith('a', { x: 40, y: 12 });
    // The sidebar draws it, so the tab strip draws no menu of its own.
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('Shift+F10 on a focused tab asks for the menu too', async () => {
    const asked = vi.fn();
    onTabMenuRequest(asked);
    openTabs('a');
    render(<TabBar narrow={false} />);
    screen.getByRole('tab', { name: /Chat a/ }).focus();
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    expect(asked).toHaveBeenCalledWith('a', expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }));
  });

  it('a tab that is not a chat gets a menu that closes it, or the others', async () => {
    const asked = vi.fn();
    onTabMenuRequest(asked);
    useOtherBenchStore.setState({ apps: [], appsLoaded: true });
    openTabs('a', 'b', appTabId('gone'));
    render(<TabBar narrow={false} />);
    fireEvent.contextMenu(screen.getByTestId(`tab-${appTabId('gone')}`), { clientX: 5, clientY: 5 });
    expect(asked).not.toHaveBeenCalled();
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Close tab', 'Close other tabs', 'Move right', 'Move down', 'Save these tabs as a set']);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Close other tabs' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual([appTabId('gone')]);
    fireEvent.contextMenu(screen.getByTestId(`tab-${appTabId('gone')}`), { clientX: 5, clientY: 5 });
    expect(screen.getByRole('menuitem', { name: 'Close other tabs' })).toBeDisabled();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Close tab' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual([]);
  });

  it('Rename edits the title in the tab and saves it', async () => {
    mockedPatch.mockImplementation(async (id, body) => ({ ...chat(id), ...body }) as Chat);
    openTabs('a', 'b');
    render(<TabBar narrow={false} />);
    act(() => startTabRename('a'));
    const field = screen.getByRole('textbox', { name: 'Chat title' });
    expect(field).toHaveValue('Chat a');
    await userEvent.clear(field);
    await userEvent.type(field, 'Webhook retries{Enter}');
    expect(mockedPatch).toHaveBeenCalledWith('a', { title: 'Webhook retries' });
    await waitFor(() => expect(screen.getByRole('tab', { name: /Webhook retries/ })).toBeInTheDocument());
    expect(screen.queryByRole('textbox', { name: 'Chat title' })).toBeNull();
  });

  it('Esc leaves the title as it was', async () => {
    openTabs('a');
    render(<TabBar narrow={false} />);
    act(() => startTabRename('a'));
    await userEvent.type(screen.getByRole('textbox', { name: 'Chat title' }), 'x{Escape}');
    expect(mockedPatch).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: /Chat a/ })).toBeInTheDocument();
  });
});
