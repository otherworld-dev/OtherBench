import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return { ...actual, api: { ...actual.api, chats: { ...actual.api.chats, create: vi.fn() } } };
});

import { api } from '../state/api.js';
import { resetAppPopoutForTests, useAppPopout } from '../state/appPopout.js';
import { resetCodeAppsOnlyForTests, setCodeAppsOnly } from '../state/codeAppsOnly.js';
import { useOtherBenchStore } from '../state/store.js';
import { ConversationStrip } from './ConversationStrip.js';

const mockedCreate = vi.mocked(api.chats.create);

const app: App = { id: 'A', name: 'Markaloud', workspace: null, workspaceRoot: '/r', githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 };

function chat(id: string, title: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false,
    autoMode: false, projectId: null, appId: 'A', memoryCursor: null, memoryExcluded: false, sortOrder: 0, archivedAt: null, createdAt: 1, updatedAt: 1, ...over,
  };
}

const here = chat('c1', 'Stripe webhook retries', { updatedAt: 1 });
const other = chat('c2', 'Landing page copy', { updatedAt: 5 });
const waiting = chat('c3', 'Rubric import', { updatedAt: 2 });

function PopoutProbe() {
  return <span data-testid="popout">{useAppPopout() ?? 'none'}</span>;
}

function setup(over: Partial<ReturnType<typeof useOtherBenchStore.getState>> = {}) {
  useOtherBenchStore.setState({ mode: 'code', apps: [app], chats: [here, other, waiting, chat('gone', 'Archived one', { archivedAt: 9 })], ...over });
  render(
    <>
      <ConversationStrip chat={here} />
      <PopoutProbe />
    </>
  );
  return userEvent.setup();
}

beforeEach(() => {
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  window.localStorage.clear();
  resetCodeAppsOnlyForTests();
  resetAppPopoutForTests();
});
afterEach(() => {
  cleanup();
  mockedCreate.mockReset();
});

describe('ChatBreadcrumb (spec 2026-12-01-code-nav-design)', () => {
  it('an app chat shows App › Title; a chat outside an app just its title', () => {
    setup();
    const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(crumb).toHaveTextContent('Markaloud›Stripe webhook retries');
    cleanup();
    useOtherBenchStore.setState({ chats: [] });
    render(<ConversationStrip chat={chat('p1', 'Plain chat', { appId: null })} />);
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull();
    expect(screen.getByText('Plain chat')).toBeInTheDocument();
  });

  it("the app's name pops its chats out, or opens its home with the full sidebar list", async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: 'Markaloud' }));
    expect(screen.getByTestId('popout')).toHaveTextContent('A');
    cleanup();
    setCodeAppsOnly(false);
    const again = setup();
    await again.click(screen.getByRole('button', { name: 'Markaloud' }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('app:A');
  });

  it("the title lists the app's chats, waiting ones first, then latest; this one ticked; archived ones left out", async () => {
    const user = setup({ appPendingApprovals: { r1: { chatId: 'c3', kind: 'tool' } } as never });
    await user.click(screen.getByRole('button', { name: /Stripe webhook retries/ }));
    const items = screen.getAllByRole('menuitemradio').map((el) => el.textContent);
    expect(items).toEqual(['Rubric import · needs you', 'Landing page copy', 'Stripe webhook retries✓']);
  });

  it('picking a chat opens it as a tab', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: /Stripe webhook retries/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Landing page copy/ }));
    const { activeChatId, paneState } = useOtherBenchStore.getState();
    expect(activeChatId).toBe('c2');
    expect(paneState.tabs).toEqual(['c2']);
  });

  it('+ New chat starts a chat in the app and opens it as a tab', async () => {
    mockedCreate.mockResolvedValue(chat('c-new', 'New Chat'));
    const user = setup();
    await user.click(screen.getByRole('button', { name: /Stripe webhook retries/ }));
    await user.click(screen.getByRole('menuitem', { name: '+ New chat in Markaloud' }));
    expect(mockedCreate).toHaveBeenCalledWith({ appId: 'A' });
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c-new'));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['c-new']);
  });
});
