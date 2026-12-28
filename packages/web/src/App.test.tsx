import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSidebarWidthForTests } from './state/sidebarWidth.js';
import { useAuthStore } from './state/auth.js';
import { useOtherBenchStore } from './state/store.js';
import { App } from './App.js';

vi.mock('./state/api.js', () => ({
  api: {
    connections: { list: vi.fn() },
    models: { list: vi.fn() },
    profiles: { list: vi.fn() },
    chats: { list: vi.fn(), patch: vi.fn(async () => ({})) },
    projects: { list: vi.fn() },
    apps: { list: vi.fn() },
    appFolders: { list: vi.fn() },
    usage: { get: vi.fn() },
    mcpServers: { list: vi.fn(), refresh: vi.fn() },
    grants: { list: vi.fn(), revoke: vi.fn() },
    audit: { list: vi.fn() },
    nextcloud: { boards: vi.fn(async () => []), collectives: vi.fn(async () => []), detectLinks: vi.fn() },
    health: vi.fn(async () => ({ status: 'ok', time: '', platform: 'linux' })),
    addons: { list: vi.fn(async () => []) },
  },
}));

// The app-wide event stream is tested on its own (state/store.test.ts, server events.test.ts).
// Likewise a chat's stream: opening a chat here connects to nothing.
vi.mock('./state/useChatSync.js', () => ({ useChatSync: () => {} }));
vi.mock('./state/useAppEvents.js', () => ({ useAppEvents: () => {} }));
vi.mock('./overview/useOverview.js', () => ({ useOverview: () => {} }));
vi.mock('./views/QuickChat.js', () => ({ QuickChat: () => <div data-testid="quick-chat-view" /> }));
vi.mock('./views/IndicatorView.js', () => ({ IndicatorView: () => <div data-testid="indicator-view" /> }));

import { api } from './state/api.js';

const mockedConnections = vi.mocked(api.connections.list);
const mockedModels = vi.mocked(api.models.list);
const mockedProfiles = vi.mocked(api.profiles.list);
const mockedChats = vi.mocked(api.chats.list);
const mockedProjects = vi.mocked(api.projects.list);
const mockedApps = vi.mocked(api.apps.list);
const mockedAppFolders = vi.mocked(api.appFolders.list);
const mockedUsage = vi.mocked(api.usage.get);
const mockedMcpList = vi.mocked(api.mcpServers.list);
const mockedGrantsList = vi.mocked(api.grants.list);
const mockedAuditList = vi.mocked(api.audit.list);

function reset(): void {
  window.localStorage.clear();
  resetSidebarWidthForTests();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  mockedConnections.mockReset();
  mockedModels.mockReset();
  mockedProfiles.mockReset();
  mockedChats.mockReset();
  mockedProjects.mockReset().mockResolvedValue([]);
  mockedApps.mockReset().mockResolvedValue([]);
  mockedAppFolders.mockReset().mockResolvedValue([]);
  mockedUsage.mockReset();
  // The Inspector's honest-state sections (task 26) mount alongside every
  // other App view regardless of which one the test is exercising -- give
  // them a benign default so this file's tests, which are about
  // connections/models/profiles/chats/usage, aren't also asserting on (or
  // spamming console.error from) MCP/grants/audit polling they don't care about.
  mockedMcpList.mockReset().mockResolvedValue([]);
  mockedGrantsList.mockReset().mockResolvedValue([]);
  mockedAuditList.mockReset().mockResolvedValue([]);

  // jsdom doesn't implement matchMedia -- App's narrow-layout breakpoint
  // (useMediaQuery, lib/useMediaQuery.ts) needs it just to mount.
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe('App bootstrap', () => {
  beforeEach(reset);
  afterEach(cleanup);

  // IMPORTANT (task 19/20 brief): a cold load with the server down must not
  // render identically to a genuinely fresh install. Before the fix, all
  // four bootstrap fetches failed silently (console.error only), leaving
  // the UI showing "No chats yet..." with no indication anything was wrong.
  it('loads projects at startup alongside the rest of the reference data', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockResolvedValue([]);
    mockedProjects.mockResolvedValue([
      { id: 'p-a', name: 'Alpha', description: '', instructions: '', workspace: null, workspaceRoot: null, defaultProfileId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 },
    ]);

    render(<App />);

    await waitFor(() => expect(useOtherBenchStore.getState().projects.map((p) => p.id)).toEqual(['p-a']));
  });

  it('loads apps at startup too (spec 2026-10-20-code-tab-design)', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockResolvedValue([]);
    mockedApps.mockResolvedValue([
      { id: 'a-1', name: 'OtherBench', workspace: null, githubRepo: 'o/r', linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 },
    ]);

    render(<App />);

    await waitFor(() => expect(useOtherBenchStore.getState()).toMatchObject({ appsLoaded: true, apps: [{ id: 'a-1' }] }));
  });

  it('shows the app form while appPage is set, and closes it with the store', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockResolvedValue([]);
    render(<App />);
    expect(screen.queryByTestId('app-view')).toBeNull();

    act(() => useOtherBenchStore.getState().openAppPage({ mode: 'create' }));
    expect(await screen.findByTestId('app-view')).toHaveTextContent('New app');
    act(() => useOtherBenchStore.getState().closeAppPage());
    expect(screen.queryByTestId('app-view')).toBeNull();
  });

  it('has a Sign out button in sign-in mode only', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockResolvedValue([]);
    const first = render(<App />);
    await screen.findByRole('button', { name: 'Settings' });
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    first.unmount();

    useAuthStore.setState({ mode: 'login', status: 'ready' });
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('shows a clear unreachable-server banner when every bootstrap fetch fails', async () => {
    mockedConnections.mockRejectedValue(new TypeError('Failed to fetch'));
    mockedModels.mockRejectedValue(new TypeError('Failed to fetch'));
    mockedProfiles.mockRejectedValue(new TypeError('Failed to fetch'));
    mockedChats.mockRejectedValue(new TypeError('Failed to fetch'));
    mockedProjects.mockRejectedValue(new TypeError('Failed to fetch'));
    mockedApps.mockRejectedValue(new TypeError('Failed to fetch'));
    mockedAppFolders.mockRejectedValue(new TypeError('Failed to fetch'));

    render(<App />);

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(/can.t reach the otherbench server/i);
    expect(banner).toHaveTextContent(/may not be running/i);
  });

  it('does NOT show the unreachable banner on a genuine fresh install (server reachable, nothing configured yet)', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockResolvedValue([]);

    render(<App />);

    // Give the bootstrap effect's promises a tick to settle.
    await screen.findByText(/no chats yet/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does NOT show the unreachable banner when only some of the four fetches fail', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockRejectedValue(new Error('transient 500'));

    render(<App />);

    await screen.findByText(/no chats yet/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens the usage/pricing overlay from the header button, and closes it again', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockResolvedValue([]);
    mockedUsage.mockResolvedValue({ profiles: [], chats: [], buckets: [], totalMeasuredCost: 0, totalCancelledCount: 0, totalUnmeasuredErrorCount: 0 });
    const user = userEvent.setup();

    render(<App />);
    await screen.findByText(/no chats yet/i);

    await user.click(screen.getByRole('button', { name: 'Usage' }));
    expect(await screen.findByTestId('usage-view')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close usage view/i }));
    expect(screen.queryByTestId('usage-view')).not.toBeInTheDocument();
  });

  it('opens the settings overlay from the header button, and closes it again', async () => {
    mockedConnections.mockResolvedValue([]);
    mockedModels.mockResolvedValue([]);
    mockedProfiles.mockResolvedValue([]);
    mockedChats.mockResolvedValue([]);
    const user = userEvent.setup();

    render(<App />);
    await screen.findByText(/no chats yet/i);

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByTestId('settings-view')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close settings/i }));
    expect(screen.queryByTestId('settings-view')).not.toBeInTheDocument();
  });
});

describe('App view', () => {
  beforeEach(() => {
    reset();
    for (const list of [mockedConnections, mockedModels, mockedProfiles, mockedChats, mockedProjects]) list.mockResolvedValue([]);
  });
  // Unmount before jsdom goes away: a still-mounted App runs effects (matchMedia) after teardown.
  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/');
  });

  it('renders the quick-chat view when the URL has view=quick, and the main app otherwise', () => {
    window.history.replaceState({}, '', '/?view=quick');
    const { unmount } = render(<App />);
    expect(screen.getByTestId('quick-chat-view')).toBeInTheDocument();
    unmount();
    window.history.replaceState({}, '', '/');
    render(<App />);
    expect(screen.queryByTestId('quick-chat-view')).not.toBeInTheDocument();
  });

  it('renders only the computer-use indicator when the URL has view=indicator', () => {
    window.history.replaceState({}, '', '/?view=indicator&title=Budget');
    render(<App />);
    expect(screen.getByTestId('indicator-view')).toBeInTheDocument();
    expect(screen.queryByTestId('quick-chat-view')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Expand inspector' })).toBeNull();
    window.history.replaceState({}, '', '/');
  });

  it('has no top bar', () => {
    render(<App />);
    expect(screen.queryByRole('banner')).toBeNull();
  });

  it('shows the inspector as a disabled strip while no chat is selected, without changing the saved state', async () => {
    render(<App />);
    const strip = await screen.findByRole('button', { name: 'Expand inspector' });
    expect(strip).toHaveAttribute('aria-disabled', 'true');
    expect(useOtherBenchStore.getState().inspectorCollapsed).toBe(false);
    expect(screen.queryByRole('complementary', { name: 'Inspector' })).toBeNull();
  });

  it('in Code mode the right column is the code panel, not the inspector (spec 2026-10-20-code-tab-design)', async () => {
    useOtherBenchStore.setState({ mode: 'code' });
    render(<App />);
    expect(await screen.findByRole('complementary', { name: 'Code panel' })).toBeInTheDocument();
    expect(screen.getByTestId('code-panel-empty')).toHaveTextContent('Pick an app or a chat');
    expect(screen.queryByRole('button', { name: 'Expand inspector' })).toBeNull();
  });

  it('the Overview replaces the tab bar, panes, and right column while it is open', async () => {
    render(<App />);
    expect(await screen.findByTestId('tab-bar')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Overview' }));
    expect(await screen.findByTestId('overview-view')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-bar')).toBeNull();
    expect(screen.queryByTestId('pane-0')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Expand inspector' })).toBeNull();
  });

  it('sizes the sidebar column from --sidebar-w, capped at 40% of the window', () => {
    const { container } = render(<App />);
    expect((container.firstElementChild as HTMLElement).style.gridTemplateColumns).toBe('min(var(--sidebar-w, 16.25rem), 40vw) minmax(0, 1fr)');
    expect(screen.getByRole('separator', { name: 'Resize sidebar' })).toBeInTheDocument();
  });

  it('folds the sidebar to a strip that keeps Settings, remembers it, and brings it back', async () => {
    const user = userEvent.setup();
    const { container } = render(<App />);
    const root = container.firstElementChild as HTMLElement;
    await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));

    expect(screen.getByTestId('sidebar-strip')).toBeInTheDocument();
    expect(root.style.gridTemplateColumns).toBe('auto minmax(0, 1fr)');
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).toBeNull();
    expect(window.localStorage.getItem('otherbench.sidebarCollapsed')).toBe('true');
    // The list stays mounted (it draws a tab's menu), folded away, and without a second set of footer buttons.
    expect(screen.getByTestId('sidebar-list-folded')).toHaveClass('invisible');
    expect(screen.getAllByRole('button', { name: 'Settings' })).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByTestId('settings-view')).toBeInTheDocument();
  });

  it('Expand sidebar on the strip puts the full sidebar back', async () => {
    useOtherBenchStore.setState({ sidebarCollapsed: true });
    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(screen.queryByTestId('sidebar-strip')).toBeNull();
    expect(screen.queryByTestId('sidebar-list-folded')).toBeNull();
    expect((container.firstElementChild as HTMLElement).style.gridTemplateColumns).toBe('min(var(--sidebar-w, 16.25rem), 40vw) minmax(0, 1fr)');
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument();
  });
});

describe('App on a phone (below 640px)', () => {
  beforeEach(() => {
    reset();
    for (const list of [mockedConnections, mockedModels, mockedProfiles, mockedChats, mockedProjects]) list.mockResolvedValue([]);
    // Every breakpoint matches: narrow and phone.
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });
  afterEach(() => cleanup());

  it('ignores a folded sidebar saved on a bigger screen and offers no Collapse button', () => {
    useOtherBenchStore.setState({ sidebarCollapsed: true });
    render(<App />);
    expect(screen.queryByTestId('sidebar-strip')).toBeNull();
    expect(screen.queryByTestId('sidebar-list-folded')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Collapse sidebar' })).toBeNull();
  });

  it('puts the sidebar in a drawer opened from the bar at the top, closed by the backdrop or by opening Settings', async () => {
    const user = userEvent.setup();
    const { container } = render(<App />);
    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute('data-phone');
    expect(root.style.gridTemplateColumns).toBe('minmax(0, 1fr)');
    const drawer = screen.getByTestId('sidebar-drawer');
    expect(drawer).toHaveClass('invisible');
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Open the sidebar' }));
    expect(drawer).not.toHaveClass('invisible');
    await user.click(screen.getByTestId('drawer-backdrop'));
    expect(drawer).toHaveClass('invisible');

    await user.click(screen.getByRole('button', { name: 'Open the sidebar' }));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByTestId('settings-view')).toBeInTheDocument();
    expect(drawer).toHaveClass('invisible');
  });

  it('closes the drawer when the Overview is chosen in it', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Open the sidebar' }));
    await user.click(screen.getByRole('button', { name: 'Overview' }));
    expect(await screen.findByTestId('overview-view')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-drawer')).toHaveClass('invisible');
    expect(screen.getByTestId('phone-bar')).toHaveTextContent('Overview');
  });

  const chat = (id: string, over: object = {}): never =>
    ({ id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'n', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false, projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over }) as never;

  it('opens the Tabs screen from the count, and the Chats screen once the last tab is closed', async () => {
    const user = userEvent.setup();
    mockedChats.mockResolvedValue([chat('one'), chat('two')]);
    render(<App />);
    await screen.findAllByText('Chat one');
    act(() => useOtherBenchStore.getState().setActiveChatId('one'));
    act(() => useOtherBenchStore.getState().setActiveChatId('two'));
    expect(screen.queryByTestId('tab-bar')).toBeNull();
    await user.click(screen.getByRole('button', { name: '2 open tabs' }));
    const tabs = screen.getByTestId('phone-tabs');
    await user.click(within(tabs).getByRole('button', { name: 'Close tab Chat two' }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('one');
    expect(screen.getByTestId('phone-tabs')).toBeInTheDocument();
    await user.click(within(tabs).getByRole('button', { name: 'Close tab Chat one' }));
    expect(screen.queryByTestId('phone-tabs')).toBeNull();
    expect(screen.getByTestId('sidebar-drawer')).not.toHaveClass('invisible');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: '0 open tabs' }));
    expect(screen.getByTestId('phone-tabs')).toHaveTextContent('No open tabs.');
  });

  it("opens the chat's menu when its title is held, with the Chats screen closed, and renames in the bar", async () => {
    const user = userEvent.setup();
    mockedChats.mockResolvedValue([chat('one')]);
    render(<App />);
    await screen.findAllByText('Chat one');
    act(() => useOtherBenchStore.getState().setActiveChatId('one'));
    fireEvent.contextMenu(screen.getByTestId('phone-title'));
    const menu = screen.getByRole('menu', { name: 'Chat actions' });
    expect(within(menu).getByRole('menuitem', { name: 'Close tab' })).toBeEnabled();
    expect(within(menu).queryByRole('menuitem', { name: /^Move (left|right|up|down)$/ })).toBeNull();
    await user.click(within(menu).getByRole('menuitem', { name: /Rename/ }));
    expect(within(screen.getByTestId('phone-bar')).getByRole('textbox', { name: 'Chat title' })).toHaveValue('Chat one');
  });
});
