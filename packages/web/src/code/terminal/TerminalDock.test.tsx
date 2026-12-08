import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';

vi.mock('./TerminalTab.js', () => ({
  TerminalTab: ({ app, place, onHide }: { app: App; place: string; onHide?: () => void }) => (
    <div data-testid="terminal-stub" data-place={place}>
      {app.id}
      <button type="button" onClick={onHide}>
        hide
      </button>
    </div>
  ),
}));
const terminalStatus = vi.hoisted((): { value: null | { available: boolean; shells: never[] } } => ({ value: { available: true, shells: [] } }));
vi.mock('./status.js', () => ({ useTerminalStatus: () => terminalStatus.value }));

import { DEFAULT_CODE_PANEL_LAYOUT } from '../../state/codePanelLayout.js';
import { DEFAULT_PANE_STATE } from '../../state/panes.js';
import { useOtherBenchStore } from '../../state/store.js';
import { TerminalDock } from './TerminalDock.js';

const app = (id: string): App => ({ id, name: `App ${id}`, workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 });
const chat = (id: string, appId: string | null): Chat => ({
  id, title: `Chat ${id}`, profileId: 'prof', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
  projectId: null, appId, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1,
});
const underChat = { ...DEFAULT_CODE_PANEL_LAYOUT, terminal: 'chat' as const, dockOpen: true };

beforeEach(() => {
  terminalStatus.value = { available: true, shells: [] };
  window.localStorage.clear();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({
    mode: 'code',
    apps: [app('a1')],
    appsLoaded: true,
    chats: [chat('c1', 'a1')],
    paneState: { ...DEFAULT_PANE_STATE, tabs: ['c1'], panes: ['c1'] },
    activeChatId: 'c1',
    codePanelLayout: underChat,
  });
});
afterEach(() => cleanup());

describe('TerminalDock', () => {
  it("shows the focused chat's app's terminal while it lives under the chat", () => {
    render(<TerminalDock />);
    expect(screen.getByTestId('terminal-stub')).toHaveTextContent('a1');
    expect(screen.getByTestId('terminal-stub')).toHaveAttribute('data-place', 'chat');
  });

  it('shows nothing while the terminal is in the panel, terminals are off, or in Chat mode', () => {
    for (const set of [
      () => useOtherBenchStore.setState({ codePanelLayout: DEFAULT_CODE_PANEL_LAYOUT }),
      () => (terminalStatus.value = { available: false, shells: [] }),
      () => useOtherBenchStore.setState({ mode: 'chat' }),
    ]) {
      set();
      const { unmount } = render(<TerminalDock />);
      expect(screen.queryByTestId('terminal-dock')).toBeNull();
      expect(screen.queryByTestId('terminal-dock-bar')).toBeNull();
      unmount();
      terminalStatus.value = { available: true, shells: [] };
      useOtherBenchStore.setState({ mode: 'code', codePanelLayout: underChat });
    }
  });

  it('hiding keeps the terminal living under the chat, as a bar that opens it again', async () => {
    render(<TerminalDock />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'hide' }));
    expect(useOtherBenchStore.getState().codePanelLayout).toMatchObject({ terminal: 'chat', dockOpen: false });
    expect(screen.queryByTestId('terminal-dock')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show terminal' }));
    expect(screen.getByTestId('terminal-stub')).toHaveTextContent('a1');
  });

  it('its top edge resizes it: up is taller, keys step, double-click resets', () => {
    render(<TerminalDock />);
    const bar = screen.getByRole('separator', { name: 'Resize terminal' });
    fireEvent.keyDown(bar, { key: 'ArrowUp' });
    expect(useOtherBenchStore.getState().codePanelLayout.dockHeight).toBe(17);
    fireEvent.doubleClick(bar);
    expect(useOtherBenchStore.getState().codePanelLayout.dockHeight).toBe(16);
    fireEvent.pointerDown(bar, { button: 0, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientY: 340, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientY: 340, pointerId: 1 });
    expect(useOtherBenchStore.getState().codePanelLayout.dockHeight).toBe(26);
  });

  it('asks for an app when the focused pane has none', () => {
    useOtherBenchStore.setState({ activeChatId: null, paneState: { ...DEFAULT_PANE_STATE, tabs: [], panes: [null] } });
    render(<TerminalDock />);
    expect(screen.getByTestId('terminal-dock-empty')).toHaveTextContent('Pick an app or a chat');
  });
});
