import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { resetAppPopoutForTests, useAppPopout } from '../state/appPopout.js';
import { resetCodeAppsOnlyForTests, setCodeAppsOnly } from '../state/codeAppsOnly.js';
import { useOtherBenchStore } from '../state/store.js';
import { QuickFind } from './QuickFind.js';

function app(id: string, name: string): App {
  return { id, name, workspace: null, workspaceRoot: '/r', githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 };
}

function chat(id: string, title: string, over: Partial<Chat> = {}): Chat {
  return {
    id,
    title,
    profileId: 'p',
    headMessageId: null,
    workspace: null,
    runsOn: 'node-self',
    workspaceRoot: null,
    pinned: false,
    projectPinned: false,
    unread: false,
    autoMode: false,
    projectId: null,
    appId: 'A',
    memoryCursor: null,
    memoryExcluded: false,
    sortOrder: 0,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

/** Shows which app's chats are popped out, as the sidebar would. */
function PopoutProbe() {
  return <span data-testid="popout">{useAppPopout() ?? 'none'}</span>;
}

function setup(mode: 'code' | 'chat' = 'code') {
  useOtherBenchStore.setState({
    mode,
    apps: [app('A', 'Markaloud'), app('B', 'Budget')],
    chats: [chat('c1', 'Stripe webhook retries', { updatedAt: 3 }), chat('c2', 'Landing page copy', { updatedAt: 2 }), chat('c3', 'OCR receipts', { appId: 'B' })],
  });
  render(
    <>
      <button type="button">before</button>
      <QuickFind />
      <PopoutProbe />
    </>
  );
  return userEvent.setup();
}

function pressCtrlK(target: Window | Element = window) {
  fireEvent.keyDown(target, { key: 'k', ctrlKey: true });
}

beforeEach(() => {
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  window.localStorage.clear();
  resetCodeAppsOnlyForTests();
  resetAppPopoutForTests();
});
afterEach(cleanup);

describe('QuickFind (spec 2026-12-01-code-nav-design)', () => {
  it('Ctrl+K opens it in Code mode, with recent Code chats listed and the box focused', () => {
    setup();
    pressCtrlK();
    expect(screen.getByRole('dialog', { name: 'Quick find' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Find a Code chat or app' })).toHaveFocus();
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('does nothing in Chat mode, or from a Code terminal', () => {
    setup('chat');
    pressCtrlK();
    expect(screen.queryByRole('dialog', { name: 'Quick find' })).toBeNull();
    act(() => useOtherBenchStore.setState({ mode: 'code' }));
    const terminal = document.createElement('div');
    terminal.setAttribute('data-terminal', '');
    document.body.appendChild(terminal);
    pressCtrlK(terminal);
    expect(screen.queryByRole('dialog', { name: 'Quick find' })).toBeNull();
    terminal.remove();
  });

  it('typing narrows it; Enter opens the chat as a tab and closes the box', async () => {
    const user = setup();
    pressCtrlK();
    await user.keyboard('landing');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog', { name: 'Quick find' })).toBeNull();
    const { activeChatId, paneState } = useOtherBenchStore.getState();
    expect(activeChatId).toBe('c2');
    expect(paneState.tabs).toEqual(['c2']);
    expect(paneState.layout).toBe('single');
  });

  it('the arrow keys move the pick', async () => {
    const user = setup();
    pressCtrlK();
    const options = () => screen.getAllByRole('option');
    expect(options()[0]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}');
    expect(options()[1]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(options()[2]).toHaveAttribute('aria-selected', 'true');
  });

  it('an app pops its chats out beside the apps-only sidebar', async () => {
    const user = setup();
    pressCtrlK();
    await user.keyboard('budget');
    expect(screen.getByTestId('quick-find-app-B')).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('popout')).toHaveTextContent('B');
  });

  it("with the full sidebar list, an app opens its home instead", async () => {
    setCodeAppsOnly(false);
    const user = setup();
    pressCtrlK();
    await user.keyboard('budget{Enter}');
    expect(useOtherBenchStore.getState().activeChatId).toBe('app:B');
  });

  it('Esc closes it and focus goes back', async () => {
    const user = setup();
    screen.getByRole('button', { name: 'before' }).focus();
    pressCtrlK();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Quick find' })).toBeNull();
    expect(screen.getByRole('button', { name: 'before' })).toHaveFocus();
  });
});
