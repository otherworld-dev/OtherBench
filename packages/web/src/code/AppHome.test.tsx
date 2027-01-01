import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat, Project } from '@otherbench/core/ports/store.js';

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      chats: { ...actual.api.chats, create: vi.fn() },
      turns: { ...actual.api.turns, create: vi.fn() },
      apps: { ...actual.api.apps, patch: vi.fn(), issues: { list: vi.fn(), get: vi.fn(), comment: vi.fn(), close: vi.fn(), reopen: vi.fn() } },
    },
  };
});

import { ApiError, api } from '../state/api.js';
import { appTabId } from '../state/appTab.js';
import { useFeatures } from '../state/features.js';
import { ALL_APPS_TAB_ID } from '../state/allAppsTab.js';
import { DEFAULT_PANE_STATE } from '../state/panes.js';
import { useOtherBenchStore } from '../state/store.js';
import { AppHome } from './AppHome.js';

const app = (over: Partial<App> = {}): App => ({
  id: 'a1', name: 'OtherBench', workspace: null, workspaceRoot: 'E:/Git/OtherBench', githubRepo: 'otherworld-dev/OtherBench', linkedProjectId: 'p1', defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
});
const project: Project = { id: 'p1', name: 'Planning', description: '', instructions: '', workspace: null, defaultProfileId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 };
const chat = (id: string, over: Partial<Chat> = {}): Chat => ({
  id, title: `Chat ${id}`, profileId: 'prof', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
  projectId: null, appId: 'a1', memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
});

beforeEach(() => {
  window.localStorage.clear();
  useFeatures.setState({ github: true, nextcloud: true });
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({
    mode: 'code',
    paneState: { ...DEFAULT_PANE_STATE, tabs: [appTabId('a1')], panes: [appTabId('a1')] },
    activeChatId: appTabId('a1'),
    projects: [project],
    projectsLoaded: true,
  });
  vi.mocked(api.apps.issues.list).mockResolvedValue({
    repo: 'otherworld-dev/OtherBench',
    issues: [{ number: 48, title: 'MCP tools vanish on reconnect', state: 'open', author: 'alex', labels: [], comments: 0, createdAt: '2026-10-10T10:00:00Z', updatedAt: '2026-10-10T10:00:00Z', url: 'https://github.com/x/y/issues/48' }],
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AppHome', () => {
  it('shows the name, folder, GitHub repo and linked project', () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    render(<AppHome appId="a1" />);
    expect(screen.getByRole('heading', { level: 2, name: 'OtherBench' })).toBeInTheDocument();
    expect(screen.getByTestId('app-home-folder')).toHaveTextContent('E:/Git/OtherBench');
    expect(screen.getByTestId('app-home-repo')).toHaveTextContent('otherworld-dev/OtherBench');
    expect(screen.getByTestId('app-home-project')).toHaveTextContent('Planning');
  });

  it('shows no repo and no issues while GitHub is turned off', () => {
    useFeatures.setState({ github: false });
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    render(<AppHome appId="a1" />);
    expect(screen.queryByTestId('app-home-repo')).toBeNull();
    expect(screen.queryByTestId('app-home-issues')).toBeNull();
    expect(api.apps.issues.list).not.toHaveBeenCalled();
  });

  it("New chat creates a chat in the app and opens it", async () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    vi.mocked(api.chats.create).mockResolvedValue(chat('c9'));
    render(<AppHome appId="a1" />);
    await userEvent.setup().click(screen.getByTestId('app-home-new-chat'));
    await waitFor(() => expect(api.chats.create).toHaveBeenCalledWith({ appId: 'a1' }));
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c9'));
    expect(useOtherBenchStore.getState().chats.map((c) => c.id)).toEqual(['c9']);
  });

  it('Incognito creates an incognito chat in the app and opens it, one at a time', async () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    let made!: (c: Chat) => void;
    vi.mocked(api.chats.create).mockReturnValue(new Promise((resolve) => (made = resolve)));
    render(<AppHome appId="a1" />);
    const button = screen.getByRole('button', { name: 'New incognito chat in OtherBench' });
    expect(button).toHaveTextContent('Incognito');
    await userEvent.setup().click(button);
    expect(button).toBeDisabled();
    expect(screen.getByTestId('app-home-new-chat')).toBeDisabled();
    made(chat('c9', { locked: 'incognito-app' }));
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c9'));
    expect(vi.mocked(api.chats.create).mock.calls).toEqual([[{ appId: 'a1', incognito: true }]]);
  });

  it('New chat sits in the Chats heading', () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    render(<AppHome appId="a1" />);
    expect(within(screen.getByTestId('app-home-chats')).getByTestId('app-home-new-chat')).toBeInTheDocument();
  });

  it('the start box makes a chat in the app and sends the message', async () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    vi.mocked(api.chats.create).mockResolvedValue(chat('c7'));
    vi.mocked(api.turns.create).mockResolvedValue({ userMessageId: 'u1', assistantMessageIds: ['m1'] });
    render(<AppHome appId="a1" />);
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'Start a chat in OtherBench' }), 'Fix the receipt upload');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.chats.create).toHaveBeenCalledWith({ appId: 'a1' }));
    await waitFor(() =>
      expect(api.turns.create).toHaveBeenCalledWith('c7', { parentId: null, parts: [{ type: 'text', text: 'Fix the receipt upload' }], profileIds: ['prof'] })
    );
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c7'));
  });

  it('a failed New chat says why', async () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    vi.mocked(api.chats.create).mockRejectedValue(new ApiError(400, 'App not found.'));
    render(<AppHome appId="a1" />);
    await userEvent.setup().click(screen.getByTestId('app-home-new-chat'));
    expect(await screen.findByText('App not found.')).toBeInTheDocument();
  });

  it("lists the app's chats, and a click shows one", async () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true, chats: [chat('c1'), chat('c2', { appId: 'other' }), chat('c3', { archivedAt: 5 })] });
    render(<AppHome appId="a1" />);
    const list = screen.getByTestId('app-home-chats');
    expect(within(list).getAllByRole('listitem').map((r) => r.getAttribute('data-chat-id'))).toEqual(['c1']);
    await userEvent.setup().click(within(list).getByRole('button', { name: /^Chat c1/ }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('c1');
  });

  it('still lists the chats of an app that sits in a folder', () => {
    useOtherBenchStore.setState({
      apps: [app({ folderId: 'f1' })],
      appFolders: [{ id: 'f1', name: 'Games', sortOrder: 0, createdAt: 1, updatedAt: 1 }],
      appsLoaded: true,
      chats: [chat('c1'), chat('c2', { appId: 'other' })],
    });
    render(<AppHome appId="a1" />);
    expect(within(screen.getByTestId('app-home-chats')).getAllByRole('listitem').map((r) => r.getAttribute('data-chat-id'))).toEqual(['c1']);
  });

  it("a closed app's home still lists its chats", () => {
    useOtherBenchStore.setState({
      apps: [app({ open: false })],
      appsLoaded: true,
      chats: [chat('c1', { sortOrder: 1 }), chat('c2', { pinned: true }), chat('c3', { sortOrder: 2 }), chat('c4', { appId: 'other' })],
    });
    render(<AppHome appId="a1" />);
    expect(within(screen.getByTestId('app-home-chats')).getAllByRole('listitem').map((r) => r.getAttribute('data-chat-id'))).toEqual(['c2', 'c3', 'c1']);
  });

  it('shows the open issues', async () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    render(<AppHome appId="a1" />);
    expect(await within(screen.getByTestId('app-home-issues')).findByTestId('issue-row-48')).toHaveTextContent('MCP tools vanish on reconnect');
  });

  it('in a narrow window, Panel opens the Code panel overlay', async () => {
    useOtherBenchStore.setState({ apps: [app()], appsLoaded: true });
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({ matches: true, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      render(<AppHome appId="a1" />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Panel' }));
      expect(useOtherBenchStore.getState().inspectorOverlayOpen).toBe(true);
    } finally {
      window.matchMedia = original;
    }
  });

  it("another app's home starts its issues afresh: open issues, its own list", async () => {
    useOtherBenchStore.setState({ apps: [app(), app({ id: 'a2', name: 'Other' })], appsLoaded: true });
    const user = userEvent.setup();
    const { rerender } = render(<AppHome appId="a1" />);
    await within(screen.getByTestId('app-home-issues')).findByTestId('issue-row-48');
    await user.click(screen.getByRole('button', { name: 'Closed' }));
    await waitFor(() => expect(api.apps.issues.list).toHaveBeenLastCalledWith('a1', 'closed'));
    vi.mocked(api.apps.issues.list).mockClear();
    rerender(<AppHome appId="a2" />);
    await waitFor(() => expect(api.apps.issues.list).toHaveBeenCalledWith('a2', 'open'));
    expect(api.apps.issues.list).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Open' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('waits for the app list before calling an app missing', () => {
    render(<AppHome appId="a1" />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();
  });

  it('an app that no longer exists says so, and its tab can be closed', async () => {
    useOtherBenchStore.setState({ apps: [], appsLoaded: true });
    render(<AppHome appId="a1" />);
    expect(screen.getByText(/This app no longer exists/)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Close' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual([]);
  });

  it("an open app's home has Close app, which closes it", async () => {
    useOtherBenchStore.setState({ apps: [app({ open: true })], appsLoaded: true });
    vi.mocked(api.apps.patch).mockResolvedValue(app({ open: false }));
    render(<AppHome appId="a1" />);
    expect(screen.queryByRole('button', { name: 'Keep in sidebar' })).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Close app' }));
    await waitFor(() => expect(api.apps.patch).toHaveBeenCalledWith('a1', { open: false }));
    await waitFor(() => expect(useOtherBenchStore.getState().apps[0]?.open).toBe(false));
    expect(await screen.findByRole('button', { name: 'Keep in sidebar' })).toBeInTheDocument();
  });

  it("a closed app's home has Keep in sidebar, which opens it", async () => {
    useOtherBenchStore.setState({ apps: [app({ open: false })], appsLoaded: true });
    vi.mocked(api.apps.patch).mockResolvedValue(app({ open: true }));
    render(<AppHome appId="a1" />);
    expect(screen.queryByRole('button', { name: 'Close app' })).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Keep in sidebar' }));
    await waitFor(() => expect(api.apps.patch).toHaveBeenCalledWith('a1', { open: true }));
    await waitFor(() => expect(useOtherBenchStore.getState().apps[0]?.open).toBe(true));
  });

  it('a failed close says why and leaves the app open', async () => {
    useOtherBenchStore.setState({ apps: [app({ open: true })], appsLoaded: true });
    vi.mocked(api.apps.patch).mockRejectedValue(new ApiError(500, 'Server down.'));
    render(<AppHome appId="a1" />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Close app' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Server down.');
    expect(useOtherBenchStore.getState().apps[0]?.open).toBe(true);
  });

  it("the breadcrumb's All apps opens the All apps page and names the folder, or Unfiled", async () => {
    useOtherBenchStore.setState({ apps: [app({ folderId: 'f1' })], appsLoaded: true, appFolders: [{ id: 'f1', name: 'Work', sortOrder: 0, createdAt: 1, updatedAt: 1 }] });
    const { unmount } = render(<AppHome appId="a1" />);
    const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumb).getByText('Work')).toBeInTheDocument();
    expect(within(crumb).getByText('OtherBench')).toBeInTheDocument();
    await userEvent.setup().click(within(crumb).getByRole('button', { name: 'All apps' }));
    expect(useOtherBenchStore.getState().activeChatId).toBe(ALL_APPS_TAB_ID);
    unmount();
    useOtherBenchStore.setState({ apps: [app({ folderId: null })] });
    render(<AppHome appId="a1" />);
    expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Unfiled')).toBeInTheDocument();
  });
});
