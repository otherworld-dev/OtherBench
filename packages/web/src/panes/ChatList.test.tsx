import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, AppFolder, Chat, Project } from '@otherbench/core/ports/store.js';
import type { Profile } from '@otherbench/core/types/config.js';

const desktopListeners = new Map<string, () => void>();
const unlisten = vi.fn();
vi.mock('../desktop/bridge.js', () => ({
  onDesktopEvent: vi.fn(async (name: string, cb: () => void) => {
    desktopListeners.set(name, cb);
    return unlisten;
  }),
  undock: vi.fn(async () => {}),
  dock: vi.fn(async () => {}),
}));

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      chats: { ...actual.api.chats, list: vi.fn(), create: vi.fn(), patch: vi.fn(), delete: vi.fn(), export: vi.fn() },
      projects: { list: vi.fn(), create: vi.fn(), patch: vi.fn(), delete: vi.fn() },
      apps: { ...actual.api.apps, list: vi.fn(), patch: vi.fn(), delete: vi.fn() },
      appFolders: { list: vi.fn(), create: vi.fn(), patch: vi.fn(), delete: vi.fn() },
      schedules: { ...actual.api.schedules, list: vi.fn() },
      searchChats: vi.fn(),
      health: vi.fn(),
    },
  };
});

vi.mock('../lib/saveFile.js', () => ({ saveFile: vi.fn() }));

import { saveFile } from '../lib/saveFile.js';
import { useToasts } from '../lib/toasts.js';
import { headingSelector } from './sidebar/focus.js';
import { ApiError, api } from '../state/api.js';
import { appTabId } from '../state/appTab.js';
import { DEFAULT_PANE_STATE } from '../state/panes.js';
import { resetAppPopoutForTests } from '../state/appPopout.js';
import { resetCodeAppsOnlyForTests, setCodeAppsOnly } from '../state/codeAppsOnly.js';
import { resetOneProjectOpenForTests, setOneProjectOpen } from '../state/oneProjectOpen.js';
import { resetTabHoverForTests, setHoveredTabOwner } from '../state/tabHover.js';
import { requestTabMenu, resetTabMenuForTests, useTabRename } from '../state/tabMenu.js';
import { COLLAPSED_GROUPS_STORAGE_KEY, NO_PROJECT_KEY, resetSidebarGroupsForTests, setGroupCollapsed, UNKNOWN_APP_KEY } from '../state/sidebarGroups.js';
import { resetGroupSortsForTests, setGroupSort } from '../state/sidebarSort.js';
import { useOtherBenchStore } from '../state/store.js';
import { ChatList } from './ChatList.js';
import { CHAT_DRAG_MIME } from './sidebar/ChatRow.js';
import { PROJECT_DRAG_MIME } from './sidebar/ProjectGroup.js';

const mockedCreate = vi.mocked(api.chats.create);
const mockedPatch = vi.mocked(api.chats.patch);
const mockedChatList = vi.mocked(api.chats.list);
const mockedExport = vi.mocked(api.chats.export);
const mockedSaveFile = vi.mocked(saveFile);
const mockedDelete = vi.mocked(api.chats.delete);
const mockedProjectList = vi.mocked(api.projects.list);
const mockedProjectCreate = vi.mocked(api.projects.create);
const mockedProjectPatch = vi.mocked(api.projects.patch);
const mockedProjectDelete = vi.mocked(api.projects.delete);
const mockedSearch = vi.mocked(api.searchChats);
const mockedHealth = vi.mocked(api.health);
const mockedAppPatch = vi.mocked(api.apps.patch);
const mockedAppDelete = vi.mocked(api.apps.delete);
const mockedScheduleList = vi.mocked(api.schedules.list);
/** Enough of a schedule view for the delete dialogs, which only count targets. */
const scheduleOn = (target: { kind: 'chat'; chatId: string } | { kind: 'project'; projectId: string }) => ({ target }) as Awaited<ReturnType<typeof api.schedules.list>>[number];

const profile: Profile = {
  id: 'profile-1',
  name: 'Everyday',
  description: null,
  colour: null,
  connectionId: 'conn-1',
  modelId: 'm',
  systemPrompt: null,
  params: {},
  toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' },
  isDefault: true,
  archivedAt: null,
};

const chat: Chat = {
  id: 'chat-new',
  title: 'New Chat',
  profileId: 'profile-1',
  headMessageId: null,
  workspace: null,
  runsOn: 'node-self',
  workspaceRoot: null,
  pinned: false,
  projectPinned: false,
  unread: false,
  autoMode: false,
  projectId: null, appId: null,
  memoryCursor: null,
  memoryExcluded: false,
  sortOrder: 0,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

function makeChat(overrides: Partial<Chat> & { id: string }): Chat {
  return { ...chat, title: `Chat ${overrides.id}`, ...overrides };
}

function makeProject(overrides: Partial<Project> & { id: string }): Project {
  return { name: overrides.id, description: '', instructions: '', workspace: null, workspaceRoot: null, defaultProfileId: null, sortOrder: 0, createdAt: 1, updatedAt: 1, ...overrides };
}

function makeApp(overrides: Partial<App> & { id: string }): App {
  return { name: overrides.id, workspace: null, workspaceRoot: '/repo', githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1, ...overrides };
}

function makeFolder(overrides: Partial<AppFolder> & { id: string }): AppFolder {
  return { name: overrides.id, sortOrder: 0, createdAt: 1, updatedAt: 1, ...overrides };
}

/** The chat ids shown in one sidebar group, top to bottom: its rows, or under Pinned the pinned copies (`pinned-row-`). */
function rowIds(groupTestId: string): string[] {
  return within(screen.getByTestId(groupTestId))
    .queryAllByTestId(/^(chat|pinned)-row-/)
    .map((el) => el.getAttribute('data-testid')!.replace(/^(chat|pinned)-row-/, ''));
}

function headingOrder(): string[] {
  return screen.getAllByTestId(/^group-heading-/).map((el) => el.getAttribute('data-testid')!.slice('group-heading-'.length));
}

/** A fake DataTransfer: jsdom has none. `chatId: null` stands for a non-chat drag (files). */
function dataTransfer(chatId: string | null) {
  return {
    types: chatId === null ? ['Files'] : [CHAT_DRAG_MIME],
    getData: (type: string) => (type === CHAT_DRAG_MIME && chatId !== null ? chatId : ''),
    setData: vi.fn(),
    dropEffect: 'none',
    effectAllowed: 'all',
  };
}

beforeEach(() => {
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ profiles: [profile] });
  desktopListeners.clear();
  window.localStorage.clear();
  resetSidebarGroupsForTests();
  resetOneProjectOpenForTests();
  resetGroupSortsForTests();
  // Written for Code mode's full list; the apps-only list (on by default) has its own block at the end.
  resetCodeAppsOnlyForTests();
  setCodeAppsOnly(false);
  resetAppPopoutForTests();
  resetTabMenuForTests();
  resetTabHoverForTests();
  mockedHealth.mockResolvedValue({ status: 'ok', time: '', platform: 'linux' });
  // Like the server: PATCH returns the stored row with the body applied.
  // (These tests never patch folders, whose entries a server would store in another shape.)
  mockedPatch.mockImplementation(async (id, body) => ({ ...useOtherBenchStore.getState().chats.find((c) => c.id === id)!, ...body }) as Chat);
  mockedProjectPatch.mockImplementation(async (id, body) => ({ ...useOtherBenchStore.getState().projects.find((p) => p.id === id)!, ...body }) as Project);
  mockedProjectList.mockImplementation(async () => useOtherBenchStore.getState().projects);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ChatList desktop integration', () => {
  it('starts a new chat with the default profile when the tray asks for one', async () => {
    mockedCreate.mockResolvedValue(chat);
    render(<ChatList />);
    await waitFor(() => expect(desktopListeners.has('tray-new-chat')).toBe(true));

    desktopListeners.get('tray-new-chat')!();

    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('chat-new'));
    expect(mockedCreate).toHaveBeenCalledWith({ profileId: 'profile-1' });
    // Its box takes the cursor, so typing can start at once.
    expect(useOtherBenchStore.getState().composerFocus).toBe('chat-new');
  });

  it('skips archived profiles when picking the app default profile', async () => {
    useOtherBenchStore.setState({
      profiles: [
        { ...profile, id: 'old-default', isDefault: true, archivedAt: 9 },
        { ...profile, id: 'live', isDefault: false },
      ],
    });
    mockedCreate.mockResolvedValue(chat);
    render(<ChatList />);
    await waitFor(() => expect(desktopListeners.has('tray-new-chat')).toBe(true));
    desktopListeners.get('tray-new-chat')!();
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith({ profileId: 'live' }));
  });

  it('starts an incognito chat with the default profile from its own button, and opens it', async () => {
    const user = userEvent.setup();
    mockedCreate.mockResolvedValue({ ...chat, locked: 'incognito', memoryExcluded: true });
    render(<ChatList />);
    await user.click(screen.getByRole('button', { name: 'New incognito chat' }));
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('chat-new'));
    expect(mockedCreate).toHaveBeenCalledWith({ profileId: 'profile-1', incognito: true });
  });

  it('unsubscribes on unmount', async () => {
    const { unmount } = render(<ChatList />);
    await waitFor(() => expect(desktopListeners.has('tray-new-chat')).toBe(true));

    unmount();

    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});

describe('ChatList groups', () => {
  it('shows Pinned, then projects by sortOrder and name, then No project; a pinned chat in its project too, counted once; archived nowhere', () => {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-b', name: 'Beta', sortOrder: 1 }), makeProject({ id: 'p-a', name: 'alpha', sortOrder: 1 }), makeProject({ id: 'p-z', name: 'Zed' })],
      chats: [
        makeChat({ id: 'c1', projectId: 'p-a' }),
        makeChat({ id: 'c2', projectId: 'p-b', pinned: true }),
        makeChat({ id: 'c3' }),
        makeChat({ id: 'c4', projectId: 'p-a', archivedAt: 5, title: 'Archived one' }),
      ],
    });
    render(<ChatList />);

    expect(headingOrder()).toEqual(['p-z', 'p-a', 'p-b', NO_PROJECT_KEY]);
    expect(rowIds('group-pinned')).toEqual(['c2']);
    expect(rowIds('group-p-b')).toEqual(['c2']);
    expect(screen.getByTestId('group-count-p-b')).toHaveTextContent('1');
    expect(rowIds('group-p-a')).toEqual(['c1']);
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c3']);
    expect(screen.queryByText('Archived one')).toBeNull();
    expect(within(screen.getByTestId('group-p-z')).getByText('No chats yet')).toBeInTheDocument();
    expect(within(screen.getByTestId(`group-${NO_PROJECT_KEY}`)).queryByRole('button', { name: 'Project actions' })).toBeNull();
    expect(within(screen.getByTestId(`group-${NO_PROJECT_KEY}`)).queryByRole('button', { name: /^New chat in/ })).toBeNull();
  });

  it("names a pinned chat's project in Pinned only, and none for a chat with no project", () => {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: [
        makeChat({ id: 'c1', projectId: 'p-a', pinned: true }),
        makeChat({ id: 'c2', pinned: true }),
        makeChat({ id: 'c3', projectId: 'p-a' }),
      ],
    });
    render(<ChatList />);

    expect(within(screen.getByTestId('pinned-row-c1')).getByTestId('row-project-name')).toHaveTextContent('Alpha');
    expect(screen.getByRole('button', { name: /, in Alpha$/ })).toBeInTheDocument();
    // Its row in its own project needs no name: the heading above says it.
    expect(within(screen.getByTestId('chat-row-c1')).queryByTestId('row-project-name')).toBeNull();
    expect(within(screen.getByTestId('pinned-row-c2')).queryByTestId('row-project-name')).toBeNull();
    expect(within(screen.getByTestId('chat-row-c2')).queryByTestId('row-project-name')).toBeNull();
    expect(within(screen.getByTestId('chat-row-c3')).queryByTestId('row-project-name')).toBeNull();
  });

  it('collapses a group from its arrow, remembers it across a remount, and keeps aria-expanded in step', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ projects: [makeProject({ id: 'p-a', name: 'Alpha' })], chats: [makeChat({ id: 'c1', projectId: 'p-a' })] });
    const { unmount } = render(<ChatList />);

    const arrow = screen.getByRole('button', { name: 'Collapse Alpha' });
    expect(arrow).toHaveAttribute('aria-expanded', 'true');
    await user.click(arrow);
    expect(arrow).toHaveAttribute('aria-expanded', 'false');
    expect(arrow).toHaveAccessibleName('Expand Alpha');
    expect(rowIds('group-p-a')).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY)!)).toEqual(['p-a']);

    unmount();
    resetSidebarGroupsForTests();
    render(<ChatList />);
    expect(screen.getByRole('button', { name: 'Expand Alpha' })).toHaveAttribute('aria-expanded', 'false');
  });

  it("opens a project's page in the pane from its name, not as a tab, leaving the group as it was", async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ projects: [makeProject({ id: 'p-a', name: 'Alpha' })], chats: [makeChat({ id: 'c1', projectId: 'p-a' })] });
    render(<ChatList />);

    await user.click(screen.getByRole('button', { name: /^Alpha/ }));

    expect(useOtherBenchStore.getState().paneState.tabs).toEqual([]);
    expect(useOtherBenchStore.getState().activeChatId).toBe('project:p-a');
    expect(screen.getByRole('button', { name: 'Collapse Alpha' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /^Alpha/ })).toHaveAttribute('aria-current', 'true');
  });

  it("a project's + creates a chat with only its projectId, opens it, and expands the group if it was collapsed (review focus 1)", async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ projects: [makeProject({ id: 'p-a', name: 'Alpha', workspace: null, workspaceRoot: '/w' })] });
    window.localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify(['p-a']));
    mockedCreate.mockResolvedValue(makeChat({ id: 'c-new', projectId: 'p-a', workspaceRoot: '/w' }));
    render(<ChatList />);

    await user.click(screen.getByRole('button', { name: 'New chat in Alpha' }));

    expect(mockedCreate).toHaveBeenCalledWith({ projectId: 'p-a' });
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c-new'));
    expect(screen.getByRole('button', { name: 'Collapse Alpha' })).toHaveAttribute('aria-expanded', 'true');
    expect(rowIds('group-p-a')).toEqual(['c-new']);
  });

  it('"+ New chat" creates in No project and expands No project if it was collapsed (review focus 1)', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify([NO_PROJECT_KEY]));
    mockedCreate.mockResolvedValue(makeChat({ id: 'c-new' }));
    render(<ChatList />);

    await user.click(screen.getByRole('button', { name: '+ New chat' }));

    expect(mockedCreate).toHaveBeenCalledWith({ profileId: 'profile-1' });
    await waitFor(() => expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c-new']));
  });

  it('a new chat opens in the pane, not as a tab, from + New chat or a project\'s +', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ projects: [makeProject({ id: 'p-a', name: 'Alpha' })] });
    mockedCreate.mockResolvedValueOnce(makeChat({ id: 'c-new' })).mockResolvedValueOnce(makeChat({ id: 'c-proj', projectId: 'p-a' }));
    render(<ChatList />);

    await user.click(screen.getByRole('button', { name: '+ New chat' }));
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c-new'));
    await user.click(screen.getByRole('button', { name: 'New chat in Alpha' }));
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c-proj'));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual([]);
  });

  it('searching filters every group, hides groups without a match, and shows collapsed groups expanded', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' }), makeProject({ id: 'p-b', name: 'Beta' })],
      chats: [makeChat({ id: 'c1', projectId: 'p-a' }), makeChat({ id: 'c2', projectId: 'p-b' }), makeChat({ id: 'c3' })],
    });
    window.localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify(['p-b']));
    mockedSearch.mockResolvedValue([{ chatId: 'c2' }]);
    render(<ChatList />);
    const box = screen.getByRole('searchbox', { name: 'Search chats' });

    await user.type(box, 'x');

    await waitFor(() => expect(screen.queryByTestId('group-p-a')).toBeNull());
    expect(screen.queryByTestId(`group-${NO_PROJECT_KEY}`)).toBeNull();
    expect(rowIds('group-p-b')).toEqual(['c2']);

    await user.clear(box);
    await waitFor(() => expect(screen.getByTestId('group-p-a')).toBeInTheDocument());
    expect(rowIds('group-p-b')).toEqual([]); // collapsed again
  });

  it('clearing the search while a search is in flight shows the full list (review focus 2)', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1' }), makeChat({ id: 'c2' })] });
    let resolveSearch!: (results: { chatId: string }[]) => void;
    mockedSearch.mockImplementation(() => new Promise((resolve) => (resolveSearch = resolve)));
    render(<ChatList />);
    const box = screen.getByRole('searchbox', { name: 'Search chats' });

    await user.type(box, 'x');
    await user.clear(box);
    await act(async () => resolveSearch([{ chatId: 'c1' }]));

    expect(rowIds(`group-${NO_PROJECT_KEY}`).sort()).toEqual(['c1', 'c2']);
  });

  it('New project opens the project page for a new project', async () => {
    const user = userEvent.setup();
    render(<ChatList />);
    await user.click(screen.getByRole('button', { name: 'New project' }));
    expect(useOtherBenchStore.getState().projectPage).toEqual({ mode: 'create' });
    expect(screen.queryByRole('textbox', { name: 'Project name' })).toBeNull();
    expect(mockedProjectCreate).not.toHaveBeenCalled();
  });

});

describe('ChatList status', () => {
  const finished = (id: string, over: Partial<Chat> = {}): Chat =>
    makeChat({ id, head: { chatId: id, role: 'assistant', status: 'complete', createdAt: Date.now() - 60_000 }, ...over });

  it('marks the chats that need you in their own groups, saying what each wants, with no list of them above', () => {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: [finished('done', { projectId: 'p-a' }), finished('asking'), makeChat({ id: 'quiet' })],
      appPendingApprovals: { r1: { chatId: 'asking', messageId: 'm2', requestId: 'r1', toolName: 'ask_user', kind: 'question', at: Date.now() } },
    });
    render(<ChatList />);

    expect(screen.queryByTestId('group-needs-you')).toBeNull();
    expect(screen.queryAllByTestId(/^needs-you-row-/)).toHaveLength(0);
    expect(rowIds('group-p-a')).toEqual(['done']);
    expect(rowIds(`group-${NO_PROJECT_KEY}`).sort()).toEqual(['asking', 'quiet']);
    expect(screen.getByTestId('chat-status-done')).toHaveTextContent('Your turn');
    expect(screen.getByTestId('chat-status-asking')).toHaveTextContent('Answer');
    expect(screen.queryByTestId('chat-status-quiet')).toBeNull();
    expect(screen.getByTestId('group-count-p-a')).toHaveTextContent('1');
  });

  it('gives the whole project name as a tooltip, on the hover buttons that overlap it too', () => {
    useOtherBenchStore.setState({ projects: [makeProject({ id: 'p-a', name: 'A project name too long to fit' })], chats: [finished('done', { projectId: 'p-a', pinned: true })] });
    render(<ChatList />);
    const row = screen.getByTestId('pinned-row-done');
    expect(within(row).getByTestId('row-project-name')).toHaveAttribute('title', 'A project name too long to fit');
    expect(row.querySelector('[data-row-actions]')).toHaveAttribute('title', 'A project name too long to fit');
    expect(within(row).getByRole('button', { name: 'Nothing to do here' })).toHaveAttribute('title', 'Nothing to do here');
  });

  it('renames in the group when the menu was opened there', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ chats: [finished('done')] });
    render(<ChatList />);
    await user.click(within(screen.getByTestId('chat-row-done')).getByRole('button', { name: 'Chat actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(within(screen.getByTestId('chat-row-done')).getByRole('textbox', { name: 'Chat title' })).toBeInTheDocument();
    expect(screen.getAllByRole('textbox', { name: 'Chat title' })).toHaveLength(1);
  });

  it('keeps a chat with background tasks under its project', () => {
    useOtherBenchStore.setState({ chats: [finished('tasks'), makeChat({ id: 'quiet' })], appBackgroundChats: { tasks: 1 } });
    render(<ChatList />);
    expect(rowIds(`group-${NO_PROJECT_KEY}`).sort()).toEqual(['quiet', 'tasks']);
    expect(screen.getByTestId('chat-status-tasks')).toHaveTextContent('Background');
  });

  it('keeps the mark on a chat while it is open', () => {
    useOtherBenchStore.setState({ chats: [finished('open')] });
    useOtherBenchStore.getState().setActiveChatId('open');
    render(<ChatList />);
    expect(screen.getByTestId('chat-status-open')).toHaveTextContent('Your turn');
  });

  it('ticks a chat off from its row in the group', async () => {
    const chat = finished('done');
    vi.mocked(api.chats.patch).mockResolvedValue({ ...chat, dealtWithAt: Date.now() });
    useOtherBenchStore.setState({ chats: [chat, makeChat({ id: 'quiet' })] });
    render(<ChatList />);
    expect(within(screen.getByTestId('chat-row-quiet')).queryByRole('button', { name: 'Nothing to do here' })).toBeNull();
    await userEvent.setup().click(within(screen.getByTestId('chat-row-done')).getByRole('button', { name: 'Nothing to do here' }));
    expect(api.chats.patch).toHaveBeenCalledWith('done', { dealtWithAt: true });
    await waitFor(() => expect(within(screen.getByTestId('chat-row-done')).queryByRole('button', { name: 'Nothing to do here' })).toBeNull());
    expect(screen.queryByTestId('chat-status-done')).toBeNull();
  });

  it('gives no tick to a group row while a card waits', () => {
    useOtherBenchStore.setState({
      chats: [finished('asking')],
      appPendingApprovals: { r1: { chatId: 'asking', messageId: 'm2', requestId: 'r1', toolName: 'ask_user', kind: 'question' } },
    });
    render(<ChatList />);
    expect(screen.getByTestId('chat-status-asking')).toHaveTextContent('Answer');
    expect(within(screen.getByTestId('chat-row-asking')).queryByRole('button', { name: 'Nothing to do here' })).toBeNull();
  });

  it("marks a paired machine's chats in their groups too, with the tick there", () => {
    const paired = {
      self: { id: 'node-self', name: 'Laptop', fingerprint: 'f' },
      listening: { running: true, addresses: [] },
      peers: [{ nodeId: 'node-pc', name: 'PC', status: 'reachable' }],
    } as unknown as NonNullable<ReturnType<typeof useOtherBenchStore.getState>['machines']>;
    useOtherBenchStore.setState({ machines: paired, chats: [finished('coding', { runsOn: 'node-pc' }), finished('phd')] });
    render(<ChatList />);
    expect(rowIds(`group-${NO_PROJECT_KEY}`).sort()).toEqual(['coding', 'phd']);
    expect(screen.getByTestId('chat-status-coding')).toHaveTextContent('Your turn');
    expect(within(screen.getByTestId('chat-row-coding')).getByRole('button', { name: 'Nothing to do here' })).toBeInTheDocument();
  });

  it('while searching, chats stay in their groups with their word', async () => {
    useOtherBenchStore.setState({ chats: [finished('done', { title: 'Needle' })] });
    render(<ChatList />);
    await userEvent.setup().type(screen.getByRole('searchbox', { name: 'Search chats' }), 'Needle');
    expect(screen.getByTestId('chat-status-done')).toHaveTextContent('Your turn');
  });

  it("says on a collapsed heading what its chats are doing", () => {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: [makeChat({ id: 'busy', projectId: 'p-a' })],
      appRunningTurns: { m1: 'busy' },
    });
    setGroupCollapsed('p-a', true);
    render(<ChatList />);
    expect(screen.getByTestId('group-status-p-a')).toHaveTextContent('1 replying');
  });
});

describe('ChatList pin button', () => {
  it('pins from the row, adding the chat under Pinned (no marker there) and keeping it in its group, marked', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'First', sortOrder: 2 }), makeChat({ id: 'c2', title: 'Second', sortOrder: 1 })] });
    setGroupSort(NO_PROJECT_KEY, 'manual');
    render(<ChatList />);
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c1', 'c2']);
    await userEvent.setup().click(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Pin chat' }));
    // Pinning sends no sortOrder, so the chat keeps its place in its group.
    expect(mockedPatch).toHaveBeenCalledWith('c1', { pinned: true });
    await waitFor(() => expect(rowIds('group-pinned')).toEqual(['c1']));
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c1', 'c2']);
    expect(within(screen.getByTestId('group-pinned')).queryByTestId('pin-marker')).toBeNull();
    expect(within(screen.getByTestId('chat-row-c1')).getByTestId('pin-marker')).toBeInTheDocument();
    expect(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Unpin chat' })).toBeInTheDocument();
    expect(within(screen.getByTestId('pinned-row-c1')).getByRole('button', { name: 'Unpin chat' })).toBeInTheDocument();
  });

  it('keeps focus on the row it was pinned from, without scrolling the list', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'First' })] });
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    render(<ChatList />);
    await userEvent.setup().click(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Pin chat' }));
    await waitFor(() => expect(rowIds('group-pinned')).toEqual(['c1']));
    await waitFor(() => expect(focus).toHaveBeenLastCalledWith({ preventScroll: true }));
    expect(screen.getByTestId('chat-row-c1').querySelector('[data-row-main]')).toHaveFocus();
    focus.mockRestore();
  });

  it('unpinning from its row under Pinned takes only that row away; focus goes to its row in its group without scrolling', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'First', pinned: true })] });
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    render(<ChatList />);
    await userEvent.setup().click(within(screen.getByTestId('pinned-row-c1')).getByRole('button', { name: 'Unpin chat' }));
    expect(mockedPatch).toHaveBeenCalledWith('c1', { pinned: false });
    await waitFor(() => expect(screen.queryByTestId('group-pinned')).toBeNull());
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c1']);
    await waitFor(() => expect(screen.getByTestId('chat-row-c1').querySelector('[data-row-main]')).toHaveFocus());
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  it('says so when pinning fails', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'First' })] });
    mockedPatch.mockRejectedValueOnce(new ApiError(500, 'disk full'));
    render(<ChatList />);
    await userEvent.setup().click(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Pin chat' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't pin the chat: disk full");
  });

  it('archived rows have no pin button, and show the marker when they were pinned', () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'Old', archivedAt: 5, pinned: true })] });
    window.localStorage.setItem('otherbench.showArchived', 'true');
    render(<ChatList />);
    const row = screen.getByTestId('chat-row-c1');
    expect(within(row).queryByRole('button', { name: /pin chat/i })).toBeNull();
    expect(within(row).getByTestId('pin-marker')).toBeInTheDocument();
  });
});

describe('ChatList pinned chat in two places', () => {
  const mainOf = (testId: string): HTMLElement => screen.getByTestId(testId).querySelector<HTMLElement>('[data-row-main]')!;

  function setup(over: Partial<ReturnType<typeof useOtherBenchStore.getState>> = {}) {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: [
        makeChat({ id: 'c1', title: 'First', projectId: 'p-a', pinned: true, sortOrder: 3 }),
        makeChat({ id: 'c2', title: 'Second', pinned: true, sortOrder: 2 }),
        makeChat({ id: 'c3', title: 'Third', projectId: 'p-a', sortOrder: 1 }),
      ],
      activeChatId: 'c1',
      ...over,
    });
    render(<ChatList />);
    return userEvent.setup();
  }

  it('marks the open chat on both rows, and shows what it is doing on both, counting it once in its project', () => {
    setup({ appRunningTurns: { m1: 'c1' } });
    expect(mainOf('pinned-row-c1')).toHaveAttribute('aria-current', 'true');
    expect(mainOf('chat-row-c1')).toHaveAttribute('aria-current', 'true');
    const word = screen.getByTestId('chat-status-c1').textContent;
    expect(word).toBeTruthy();
    expect(screen.getByTestId('pinned-status-c1')).toHaveTextContent(word);
    expect(screen.getByTestId('group-count-p-a')).toHaveTextContent('2');
    // A folded group's heading sums its chats' status: the pinned one once.
    act(() => setGroupCollapsed('p-a', true));
    expect(screen.getByTestId('group-status-p-a')).toHaveTextContent('1 replying');
  });

  it('opens the menu, and renames, on the row it was opened from only', async () => {
    const user = setup();
    await user.click(within(screen.getByTestId('pinned-row-c1')).getByRole('button', { name: 'Chat actions' }));
    expect(within(screen.getByTestId('pinned-row-c1')).getByRole('button', { name: 'Chat actions' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat actions' })).toHaveAttribute('aria-expanded', 'false');

    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(within(screen.getByTestId('pinned-row-c1')).getByRole('textbox', { name: 'Chat title' })).toBeInTheDocument();
    expect(within(screen.getByTestId('chat-row-c1')).queryByRole('textbox')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(mainOf('pinned-row-c1')).toHaveFocus());

    await user.click(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat actions' }));
    expect(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat actions' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByTestId('pinned-row-c1')).getByRole('button', { name: 'Chat actions' })).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(mainOf('chat-row-c1')).toHaveFocus());
  });

  it('Tab passes through both rows of a pinned chat', async () => {
    const user = setup();
    screen.getByRole('searchbox', { name: 'Search chats' }).focus();
    const visited: string[] = [];
    for (let i = 0; i < 40; i++) {
      await user.tab();
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.hasAttribute('data-row-main')) visited.push(active.closest('li')!.getAttribute('data-testid')!);
    }
    expect(visited).toEqual(expect.arrayContaining(['pinned-row-c1', 'pinned-row-c2', 'chat-row-c1', 'chat-row-c2', 'chat-row-c3']));
    expect(visited.indexOf('pinned-row-c1')).toBeLessThan(visited.indexOf('chat-row-c1'));
  });

  it('renders both rows without React key warnings', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup({
      chats: [makeChat({ id: 'c1', title: 'First', projectId: 'p-a', pinned: true, head: { chatId: 'c1', role: 'assistant', status: 'complete', createdAt: Date.now() - 60_000 } })],
      activeChatId: null,
    });
    expect(screen.getByTestId('pinned-row-c1')).toBeInTheDocument();
    expect(screen.getByTestId('chat-row-c1')).toBeInTheDocument();
    expect(error.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    error.mockRestore();
  });

  it('archiving from the row under Pinned moves focus to the next row there', async () => {
    const user = setup();
    await user.click(within(screen.getByTestId('pinned-row-c1')).getByRole('button', { name: 'Chat actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    await waitFor(() => expect(screen.queryByTestId('pinned-row-c1')).toBeNull());
    expect(screen.queryByTestId('chat-row-c1')).toBeNull();
    await waitFor(() => expect(mainOf('pinned-row-c2')).toHaveFocus());
  });
});

describe('ChatList drag and drop', () => {
  beforeEach(() => {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: [makeChat({ id: 'c1' }), makeChat({ id: 'c2', projectId: 'p-a' })],
    });
  });

  it('highlights a project heading while a chat is dragged over it, and dropping moves the chat there', async () => {
    render(<ChatList />);
    const heading = screen.getByTestId('group-heading-p-a');

    fireEvent.dragOver(heading, { dataTransfer: dataTransfer('c1') });
    expect(heading).toHaveAttribute('data-drop-active', 'true');
    fireEvent.drop(heading, { dataTransfer: dataTransfer('c1') });
    expect(heading).not.toHaveAttribute('data-drop-active');

    // Filed at the top of the project: one above its first chat.
    expect(mockedPatch).toHaveBeenCalledWith('c1', { projectId: 'p-a', sortOrder: 1 });
    await waitFor(() => expect(rowIds('group-p-a')).toEqual(['c1', 'c2']));
  });

  it('dropping on No project moves the chat out of its project, to the top while No project is sorted by hand', async () => {
    setGroupSort(NO_PROJECT_KEY, 'manual');
    render(<ChatList />);
    fireEvent.drop(screen.getByTestId(`group-heading-${NO_PROJECT_KEY}`), { dataTransfer: dataTransfer('c2') });
    expect(mockedPatch).toHaveBeenCalledWith('c2', { projectId: null, sortOrder: 1 });
    await waitFor(() => expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c2', 'c1']));
  });

  it('ignores drags that are not chats, clears the highlight on leave, and sends nothing for a drop on the chat\'s own group (review focus 3)', () => {
    render(<ChatList />);
    const heading = screen.getByTestId('group-heading-p-a');

    fireEvent.dragOver(heading, { dataTransfer: dataTransfer(null) });
    expect(heading).not.toHaveAttribute('data-drop-active');
    fireEvent.dragOver(heading, { dataTransfer: dataTransfer('c2') });
    fireEvent.dragLeave(heading, { dataTransfer: dataTransfer('c2') });
    expect(heading).not.toHaveAttribute('data-drop-active');

    fireEvent.drop(heading, { dataTransfer: dataTransfer('c2') });
    expect(mockedPatch).not.toHaveBeenCalled();
  });

  it('shows an empty Pinned drop zone while a chat is dragged and nothing is pinned; dropping pins it', async () => {
    render(<ChatList />);
    expect(screen.queryByTestId('pinned-drop-zone')).toBeNull();
    fireEvent.dragStart(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat c1' }), { dataTransfer: dataTransfer('c1') });
    const zone = screen.getByTestId('pinned-drop-zone');
    expect(zone).toHaveTextContent('Drop here to pin');
    fireEvent.dragOver(zone, { dataTransfer: dataTransfer('c1') });
    expect(zone).toHaveAttribute('data-drop-active', 'true');
    fireEvent.drop(zone, { dataTransfer: dataTransfer('c1') });
    expect(mockedPatch).toHaveBeenCalledWith('c1', { sortOrder: 0, pinned: true });
    await waitFor(() => expect(rowIds('group-pinned')).toEqual(['c1']));
    expect(screen.queryByTestId('pinned-drop-zone')).toBeNull();
  });

  it('puts the drop zone in place of the search box, so the list does not move under the pointer', () => {
    render(<ChatList />);
    fireEvent.dragStart(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat c1' }), { dataTransfer: dataTransfer('c1') });
    expect(within(screen.getByTestId('chat-list-scroll')).queryByTestId('pinned-drop-zone')).toBeNull();
    expect(screen.getByTestId('pinned-drop-zone')).toBeInTheDocument();
    expect(screen.queryByRole('searchbox', { name: 'Search chats' })).toBeNull();
    fireEvent.dragEnd(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat c1' }), { dataTransfer: dataTransfer('c1') });
    expect(screen.getByRole('searchbox', { name: 'Search chats' })).toBeInTheDocument();
  });

  it('takes the drop zone away when the drag ends without a drop', () => {
    render(<ChatList />);
    const row = within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat c1' });
    fireEvent.dragStart(row, { dataTransfer: dataTransfer('c1') });
    expect(screen.getByTestId('pinned-drop-zone')).toBeInTheDocument();
    fireEvent.dragEnd(row, { dataTransfer: dataTransfer('c1') });
    expect(screen.queryByTestId('pinned-drop-zone')).toBeNull();
  });

  it('has no drop zone while something is already pinned', () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1' }), makeChat({ id: 'p', pinned: true })] });
    render(<ChatList />);
    fireEvent.dragStart(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat c1' }), { dataTransfer: dataTransfer('c1') });
    expect(screen.queryByTestId('pinned-drop-zone')).toBeNull();
  });

  it('has no drop zone while searching', async () => {
    mockedSearch.mockResolvedValue([{ chatId: 'c1' }]);
    render(<ChatList />);
    await userEvent.setup().type(screen.getByRole('searchbox', { name: 'Search chats' }), 'x');
    await waitFor(() => expect(screen.queryByTestId('group-p-a')).toBeNull());
    fireEvent.dragStart(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat c1' }), { dataTransfer: dataTransfer('c1') });
    expect(screen.queryByTestId('pinned-drop-zone')).toBeNull();
  });

  it('a pinned chat dragged from Pinned onto a project joins it and stays under Pinned; the project counts it once', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', pinned: true })] });
    render(<ChatList />);
    expect(screen.getByTestId('group-count-p-a')).toHaveTextContent('0');

    fireEvent.dragStart(screen.getByTestId('pinned-row-c1').querySelector('[data-row-main]')!, { dataTransfer: dataTransfer('c1') });
    fireEvent.drop(screen.getByTestId('group-heading-p-a'), { dataTransfer: dataTransfer('c1') });

    // No pinned: false, and no sortOrder: its place under Pinned stays as it was.
    expect(mockedPatch).toHaveBeenCalledWith('c1', { projectId: 'p-a' });
    await waitFor(() => expect(screen.getByTestId('group-count-p-a')).toHaveTextContent('1'));
    expect(rowIds('group-pinned')).toEqual(['c1']);
    expect(rowIds('group-p-a')).toEqual(['c1']);
  });
});

describe('ChatList chat menu', () => {
  function setup() {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha', sortOrder: 0 }), makeProject({ id: 'p-b', name: 'Beta', sortOrder: 1 })],
      chats: [makeChat({ id: 'c1', title: 'First', projectId: 'p-a' }), makeChat({ id: 'c2', title: 'Second' })],
      activeChatId: 'c1',
    });
    render(<ChatList />);
    return userEvent.setup();
  }
  const row = (title: string) => screen.getByRole('button', { name: title });

  it("a click on a chat opens it with the cursor in its message box; Enter opens it and keeps the row's place", async () => {
    const user = setup();
    await user.click(row('Second'));
    expect(useOtherBenchStore.getState().activeChatId).toBe('c2');
    expect(useOtherBenchStore.getState().composerFocus).toBe('c2');

    row('First').focus();
    await user.keyboard('{Enter}');
    expect(useOtherBenchStore.getState().activeChatId).toBe('c1');
    expect(useOtherBenchStore.getState().composerFocus).toBe('c2');
  });

  it('right-click opens the menu on its first item; Escape closes it and returns focus to the row', async () => {
    const user = setup();
    fireEvent.contextMenu(row('First'), { clientX: 40, clientY: 50 });

    expect(screen.getByRole('menu', { name: 'Chat actions' })).toBeInTheDocument();
    for (const name of ['Open in new tab', 'Rename', 'Pin', 'Move to project…', 'Archive', 'Delete…']) {
      expect(screen.getByRole('menuitem', { name })).toBeInTheDocument();
    }
    expect(screen.getByRole('menuitem', { name: 'Open in new tab' })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(row('First')).toHaveFocus());
  });

  it('Shift+F10 and the context-menu key on a focused row open the same menu', async () => {
    const user = setup();
    row('Second').focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(screen.getByRole('menu', { name: 'Chat actions' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(row('Second')).toHaveFocus());

    fireEvent.keyDown(row('Second'), { key: 'ContextMenu' });
    expect(screen.getByRole('menu', { name: 'Chat actions' })).toBeInTheDocument();
  });

  it('the ⋯ button toggles the menu, and a click outside or a scroll closes it', async () => {
    const user = setup();
    const more = within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat actions' });

    await user.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    await user.click(more);
    expect(screen.queryByRole('menu')).toBeNull();

    await user.click(more);
    const search = screen.getByRole('searchbox', { name: 'Search chats' });
    await user.click(search);
    expect(screen.queryByRole('menu')).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(search).toHaveFocus(); // a pointerdown-outside dismiss does not steal focus (R4)

    await user.click(more);
    // The menu listens for scrolls from the frame after it opens (the opening click's own scroll comes a frame late).
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    fireEvent.scroll(screen.getByTestId('chat-list-scroll'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('Rename edits the title in place: Enter saves the trimmed title, Esc cancels, empty is refused', async () => {
    const user = setup();
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Chat title' });
    expect(input).toHaveFocus();
    expect(input).toHaveValue('First');

    await user.clear(input);
    await user.keyboard('{Enter}');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(mockedPatch).not.toHaveBeenCalled();

    await user.type(input, '  Renamed  {Enter}');
    await waitFor(() => expect(row('Renamed')).toBeInTheDocument());
    expect(mockedPatch).toHaveBeenCalledWith('c1', { title: 'Renamed' });
    await waitFor(() => expect(row('Renamed')).toHaveFocus());

    fireEvent.contextMenu(row('Renamed'));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    await user.type(screen.getByRole('textbox', { name: 'Chat title' }), 'xyz{Escape}');
    expect(row('Renamed')).toBeInTheDocument();
    expect(mockedPatch).toHaveBeenCalledTimes(1);
  });

  it('a title change from elsewhere while renaming does not overwrite what the user typed (review focus 4)', async () => {
    const user = setup();
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Chat title' });
    await user.clear(input);
    await user.type(input, 'Mine');

    act(() => useOtherBenchStore.getState().upsertChat({ ...useOtherBenchStore.getState().chats.find((c) => c.id === 'c1')!, title: 'Auto title' }));

    expect(input).toHaveValue('Mine');
    await user.keyboard('{Enter}');
    expect(mockedPatch).toHaveBeenCalledWith('c1', { title: 'Mine' });
  });

  it('the menu reflects the chat as it is now, not as it was when opened (review focus 4)', () => {
    setup();
    fireEvent.contextMenu(row('First'));

    act(() => useOtherBenchStore.getState().upsertChat({ ...useOtherBenchStore.getState().chats.find((c) => c.id === 'c1')!, pinned: true }));

    expect(screen.getByRole('menuitem', { name: 'Unpin' })).toBeInTheDocument();
  });

  it('Pin in project keeps the chat at the top of its project, marked, and the menu then offers Unpin from project', async () => {
    const user = setup();
    act(() => useOtherBenchStore.setState({ chats: [...useOtherBenchStore.getState().chats, makeChat({ id: 'c3', title: 'Third', projectId: 'p-a', sortOrder: 50 })] }));
    expect(rowIds('group-p-a')).toEqual(['c3', 'c1']);
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Pin in project' }));
    expect(mockedPatch).toHaveBeenCalledWith('c1', { projectPinned: true });
    await waitFor(() => expect(rowIds('group-p-a')).toEqual(['c1', 'c3']));
    expect(within(screen.getByTestId('chat-row-c1')).getByTestId('project-pin-marker')).toBeInTheDocument();
    expect(within(screen.getByTestId('chat-row-c3')).queryByTestId('project-pin-marker')).toBeNull();
    fireEvent.contextMenu(row('First'));
    expect(screen.getByRole('menuitem', { name: 'Unpin from project' })).toBeInTheDocument();
  });

  it('Pin adds the chat under Pinned, keeps it in its group and puts focus back on the row it came from; the menu then offers Unpin', async () => {
    const user = setup();
    fireEvent.contextMenu(row('Second'));
    await user.click(screen.getByRole('menuitem', { name: 'Pin' }));

    expect(mockedPatch).toHaveBeenCalledWith('c2', { pinned: true });
    await waitFor(() => expect(rowIds('group-pinned')).toEqual(['c2']));
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c2']);
    const groupRow = screen.getByTestId('chat-row-c2').querySelector<HTMLElement>('[data-row-main]')!;
    await waitFor(() => expect(groupRow).toHaveFocus());
    fireEvent.contextMenu(groupRow);
    expect(screen.getByRole('menuitem', { name: 'Unpin' })).toBeInTheDocument();
  });

  it("Don't add to memory marks the row, and the menu then offers Add to memory", async () => {
    const user = setup();
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: "Don't add to memory" }));

    expect(mockedPatch).toHaveBeenCalledWith('c1', { memoryExcluded: true });
    await waitFor(() => expect(within(screen.getByTestId('chat-row-c1')).getByTestId('memory-excluded-marker')).toBeInTheDocument());
    await waitFor(() => expect(row('First')).toHaveFocus());

    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Add to memory' }));
    expect(mockedPatch).toHaveBeenLastCalledWith('c1', { memoryExcluded: false });
    await waitFor(() => expect(screen.queryByTestId('memory-excluded-marker')).toBeNull());
  });

  it('a chat outside any project can be kept out of memory too, since it feeds the global note', async () => {
    const user = setup();
    fireEvent.contextMenu(row('Second'));
    await user.click(screen.getByRole('menuitem', { name: "Don't add to memory" }));
    await waitFor(() => expect(within(screen.getByTestId('chat-row-c2')).getByTestId('memory-excluded-marker')).toBeInTheDocument());
  });

  it('Move to project… lists every project plus No project, marks and focuses the current one, and moves the chat', async () => {
    const user = setup();
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Move to project…' }));

    const sub = screen.getByRole('menu', { name: 'Move to project…' });
    expect(within(sub).getAllByRole('menuitemradio').map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(within(sub).getByRole('menuitemradio', { name: 'Alpha' })).toHaveFocus();
    await user.click(within(sub).getByRole('menuitemradio', { name: 'Beta' }));

    expect(mockedPatch).toHaveBeenCalledWith('c1', expect.objectContaining({ projectId: 'p-b' }));
    await waitFor(() => expect(rowIds('group-p-b')).toEqual(['c1']));
    expect(useOtherBenchStore.getState().chats.find((c) => c.id === 'c1')!.workspaceRoot).toBeNull();
  });

  it('Open in new tab adds the chat as a tab and shows it; once open the item reads Go to tab (#824)', async () => {
    const user = setup();
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Open in new tab' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['c1']);
    expect(useOtherBenchStore.getState().activeChatId).toBe('c1');

    fireEvent.contextMenu(row('First'));
    expect(screen.getByRole('menuitem', { name: 'Go to tab' })).toBeInTheDocument();
  });

  it('Move to project… > New project… makes a project named after the chat and moves the chat into it (#824)', async () => {
    mockedProjectCreate.mockResolvedValue(makeProject({ id: 'p-new', name: 'First' }));
    const user = setup();
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Move to project…' }));
    await user.click(screen.getByRole('menuitem', { name: 'New project…' }));

    expect(mockedProjectCreate).toHaveBeenCalledWith({ name: 'First' });
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledWith('c1', expect.objectContaining({ projectId: 'p-new' })));
    await waitFor(() => expect(rowIds('group-p-new')).toEqual(['c1']));
  });

  it('a chat whose project no longer exists shows under No project; its menu marks No project, and choosing it cleans up (review focus 5)', async () => {
    useOtherBenchStore.setState({ projects: [], chats: [makeChat({ id: 'c9', title: 'Orphan', projectId: 'gone' })] });
    render(<ChatList />);
    const user = userEvent.setup();
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c9']);

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Orphan' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move to project…' }));
    const noProject = screen.getByRole('menuitemradio', { name: 'No project' });
    expect(noProject).toHaveAttribute('aria-checked', 'true');
    await user.click(noProject);

    expect(mockedPatch).toHaveBeenCalledWith('c9', { projectId: null });
  });

  it('Archive hides the chat and clears the selection when it was open', async () => {
    const user = setup();
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));

    expect(mockedPatch).toHaveBeenCalledWith('c1', { archivedAt: expect.any(Number) });
    await waitFor(() => expect(screen.queryByTestId('chat-row-c1')).toBeNull());
    expect(useOtherBenchStore.getState().activeChatId).toBeNull();
  });

  it('Delete… asks first: Cancel keeps the chat and refocuses its row, Delete removes it', async () => {
    const user = setup();
    mockedDelete.mockResolvedValue(undefined);

    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    const dialog = screen.getByRole('alertdialog', { name: "Delete 'First'? This can't be undone." });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockedDelete).not.toHaveBeenCalled();
    await waitFor(() => expect(row('First')).toHaveFocus());

    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(mockedDelete).toHaveBeenCalledWith('c1');
    await waitFor(() => expect(screen.queryByTestId('chat-row-c1')).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(useOtherBenchStore.getState().activeChatId).toBeNull();
  });

  it("Delete… says how many of the chat's schedules go with it, and nothing when it has none", async () => {
    const user = setup();
    mockedScheduleList.mockResolvedValue([scheduleOn({ kind: 'chat', chatId: 'c1' }), scheduleOn({ kind: 'chat', chatId: 'c1' }), scheduleOn({ kind: 'chat', chatId: 'c2' })]);
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    const dialog = screen.getByRole('alertdialog', { name: "Delete 'First'? This can't be undone." });
    await waitFor(() => expect(dialog).toHaveTextContent('Its 2 schedules are deleted too.'));
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    mockedScheduleList.mockResolvedValue([scheduleOn({ kind: 'project', projectId: 'c1' })]);
    fireEvent.contextMenu(row('First'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await waitFor(() => expect(mockedScheduleList).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent('schedule');
  });
});

describe('ChatList chat menu focus and unarchive (R4)', () => {
  it('Esc with the opener row hidden (its group collapsed) falls back to the chat list', async () => {
    useOtherBenchStore.setState({ projects: [makeProject({ id: 'p-a', name: 'Alpha' })], chats: [makeChat({ id: 'c1', title: 'First', projectId: 'p-a' })] });
    render(<ChatList />);
    const user = userEvent.setup();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'First' }));
    act(() => setGroupCollapsed('p-a', true));
    expect(screen.queryByTestId('chat-row-c1')).toBeNull();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Chats' })).toHaveFocus());
  });

  it('a chat deleted elsewhere closes its open menu and leaves focus in the list', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'First' })] });
    render(<ChatList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: 'First' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();

    act(() => useOtherBenchStore.getState().removeChat('c1'));

    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Chats' })).toHaveFocus());
  });

  it('after Delete, focus lands on a neighbouring row', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'First' }), makeChat({ id: 'c2', title: 'Second' })], activeChatId: null });
    mockedDelete.mockResolvedValue(undefined);
    render(<ChatList />);
    const user = userEvent.setup();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'First' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByTestId('chat-row-c1')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Second' })).toHaveFocus());
  });

  it('Unpin sends pinned: false even if the chat was pinned after the menu opened', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'First' })] });
    render(<ChatList />);
    const user = userEvent.setup();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'First' }));
    act(() => useOtherBenchStore.getState().upsertChat({ ...useOtherBenchStore.getState().chats.find((c) => c.id === 'c1')!, pinned: true }));
    await user.click(screen.getByRole('menuitem', { name: 'Unpin' }));
    expect(mockedPatch).toHaveBeenCalledWith('c1', { pinned: false });
  });
});

describe('ChatList + New project focus (Task 9 carry-over)', () => {

  it('keeps keyboard focus on a + button while a chat is being created (aria-disabled, not disabled)', async () => {
    const user = userEvent.setup();
    let resolveCreate!: (c: Chat) => void;
    mockedCreate.mockImplementation(() => new Promise((resolve) => (resolveCreate = resolve)));
    render(<ChatList />);
    const newChat = screen.getByRole('button', { name: '+ New chat' });
    newChat.focus();
    await user.keyboard('{Enter}');

    expect(newChat).toHaveFocus();
    expect(newChat).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    await act(async () => resolveCreate(makeChat({ id: 'c-new' })));
    expect(newChat).toHaveFocus();
  });
});

describe('ChatList project menu', () => {
  function setup() {
    useOtherBenchStore.setState({
      profiles: [profile, { ...profile, id: 'profile-2', name: 'Coder', isDefault: false }, { ...profile, id: 'profile-old', name: 'Old', isDefault: false, archivedAt: 9 }],
      projects: [makeProject({ id: 'p-a', name: 'Alpha', sortOrder: 0 }), makeProject({ id: 'p-b', name: 'Beta', sortOrder: 1 })],
      chats: [makeChat({ id: 'c1', title: 'First', projectId: 'p-a' })],
    });
    render(<ChatList />);
    return userEvent.setup();
  }
  const actions = (key: string) => within(screen.getByTestId(`group-heading-${key}`)).getByRole('button', { name: 'Project actions' });
  const heading = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });

  it('offers the project actions, with Move up disabled on the first project and Move down on the last', async () => {
    const user = setup();
    await user.click(actions('p-a'));
    expect(screen.getByRole('menu', { name: 'Project actions' })).toBeInTheDocument();
    for (const name of ['Rename', 'Project settings…', 'Delete…']) expect(screen.getByRole('menuitem', { name })).toBeEnabled();
    expect(screen.queryByRole('menuitem', { name: 'Set folder…' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Move down' })).toBeEnabled();

    await user.keyboard('{Escape}');
    await user.click(actions('p-b'));
    expect(screen.getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
  });

  it('Shift+F10 on a project heading opens its menu; Escape returns focus to the heading', async () => {
    const user = setup();
    heading('Alpha').focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(screen.getByRole('menu', { name: 'Project actions' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(heading('Alpha')).toHaveFocus());
  });

  it('opening a chat menu closes an open project menu, and the other way round', async () => {
    const user = setup();
    await user.click(actions('p-a'));
    await user.click(within(screen.getByTestId('chat-row-c1')).getByRole('button', { name: 'Chat actions' }));
    expect(screen.getAllByRole('menu').map((m) => m.getAttribute('aria-label'))).toEqual(['Chat actions']);

    await user.click(actions('p-a'));
    expect(screen.getAllByRole('menu').map((m) => m.getAttribute('aria-label'))).toEqual(['Project actions']);
  });

  it('Rename edits the name in place and saves it', async () => {
    const user = setup();
    await user.click(actions('p-a'));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Project name' });
    await user.clear(input);
    await user.type(input, 'Renamed{Enter}');

    expect(mockedProjectPatch).toHaveBeenCalledWith('p-a', { name: 'Renamed' });
    await waitFor(() => expect(heading('Renamed')).toBeInTheDocument());
  });

  it('Project settings… opens the project page for that project', async () => {
    const user = setup();
    await user.click(actions('p-a'));
    await user.click(screen.getByRole('menuitem', { name: 'Project settings…' }));
    expect(useOtherBenchStore.getState().projectPage).toEqual({
      mode: 'edit',
      projectId: 'p-a',
      returnFocus: '[data-testid="group-heading-p-a"] [data-heading-main]',
    });
  });

  it('Move down swaps the project with the next one', async () => {
    const user = setup();
    await user.click(actions('p-a'));
    await user.click(screen.getByRole('menuitem', { name: 'Move down' }));

    await waitFor(() => expect(headingOrder()).toEqual(['p-b', 'p-a', NO_PROJECT_KEY]));
    expect(mockedProjectPatch).toHaveBeenCalledWith('p-b', { sortOrder: 0 });
    expect(mockedProjectPatch).toHaveBeenCalledWith('p-a', { sortOrder: 1 });
  });

  it('Delete… confirms, then the project goes and its chats show under No project', async () => {
    const user = setup();
    mockedProjectDelete.mockResolvedValue(undefined);
    await user.click(actions('p-a'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));

    const dialog = screen.getByRole('alertdialog', { name: "Delete project 'Alpha'?" });
    expect(dialog).toHaveTextContent('Its chats move to No project.');
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(mockedProjectDelete).toHaveBeenCalledWith('p-a');
    await waitFor(() => expect(screen.queryByTestId('group-p-a')).toBeNull());
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c1']);
  });

  it("Delete… adds a line for the project's own schedule, which goes with it", async () => {
    const user = setup();
    mockedScheduleList.mockResolvedValue([scheduleOn({ kind: 'project', projectId: 'p-a' }), scheduleOn({ kind: 'project', projectId: 'p-b' }), scheduleOn({ kind: 'chat', chatId: 'c1' })]);
    await user.click(actions('p-a'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    const dialog = screen.getByRole('alertdialog', { name: "Delete project 'Alpha'?" });
    await waitFor(() => expect(dialog).toHaveTextContent('Its chats move to No project. Its schedule is deleted too.'));
  });

  it('Delete… treats a 404 as already removed: the project goes and the dialog closes', async () => {
    const user = setup();
    mockedProjectDelete.mockRejectedValue(new ApiError(404, 'Project "p-a" not found.'));
    await user.click(actions('p-a'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByTestId('group-p-a')).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c1']);
  });

  it('gives each project group heading an h3 around its name, with the arrow just before it', () => {
    setup();
    const group = within(screen.getByTestId('group-p-a'));
    const h3 = group.getByRole('heading', { level: 3 });
    expect(within(h3).getByRole('button', { name: /^Alpha/ })).toHaveAttribute('data-heading-main');
    expect(group.getByRole('button', { name: 'Collapse Alpha' })).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('ChatList archived section', () => {
  function setup() {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: [
        makeChat({ id: 'c1', title: 'Live', projectId: 'p-a', updatedAt: 10 }),
        makeChat({ id: 'c2', title: 'Old one', projectId: 'p-a', archivedAt: 5, updatedAt: 20 }),
        makeChat({ id: 'c3', title: 'Old two', archivedAt: 6, updatedAt: 30 }),
      ],
    });
    render(<ChatList />);
    return userEvent.setup();
  }
  const toggle = () => screen.getByRole('button', { name: /archived/ });
  const archivedIds = () =>
    within(screen.getByTestId('archived-section'))
      .queryAllByTestId(/^chat-row-/)
      .map((el) => el.getAttribute('data-testid')!.slice('chat-row-'.length));

  it('has no toggle when nothing is archived', () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1' })] });
    render(<ChatList />);
    expect(screen.queryByRole('button', { name: /archived/ })).toBeNull();
  });

  it('shows a collapsed "Show archived (N)" toggle that opens and closes the list', async () => {
    const user = setup();
    expect(toggle()).toHaveTextContent('Show archived (2)');
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(archivedIds()).toEqual([]);

    await user.click(toggle());
    expect(toggle()).toHaveTextContent('Hide archived');
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(archivedIds()).toEqual(['c3', 'c2']);

    await user.click(toggle());
    expect(archivedIds()).toEqual([]);
  });

  it('remembers the open state per device', async () => {
    const user = setup();
    await user.click(toggle());
    expect(window.localStorage.getItem('otherbench.showArchived')).toBe('true');

    cleanup();
    render(<ChatList />);
    expect(toggle()).toHaveTextContent('Hide archived');
    expect(archivedIds()).toEqual(['c3', 'c2']);
  });

  it('clicking an archived chat opens it; its menu offers Unarchive, not Archive', async () => {
    const user = setup();
    await user.click(toggle());
    await user.click(screen.getByRole('button', { name: 'Old one' }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('c2');

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Old one' }));
    expect(screen.getByRole('menuitem', { name: 'Unarchive' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Archive' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Delete…' })).toBeInTheDocument();
  });

  it('Unarchive returns the chat to its group', async () => {
    const user = setup();
    await user.click(toggle());
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Old one' }));
    await user.click(screen.getByRole('menuitem', { name: 'Unarchive' }));

    expect(mockedPatch).toHaveBeenCalledWith('c2', { archivedAt: null });
    await waitFor(() => expect(rowIds('group-p-a')).toEqual(['c2', 'c1']));
    expect(archivedIds()).toEqual(['c3']);
    expect(toggle()).toHaveTextContent('Hide archived');
  });

  it('a search filters the archived list too', async () => {
    const user = setup();
    mockedSearch.mockResolvedValue([{ chatId: 'c3' }]);
    await user.click(toggle());
    await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'x');

    await waitFor(() => expect(archivedIds()).toEqual(['c3']));
    expect(toggle()).toHaveTextContent('Hide archived');
  });
});

describe('ChatList reordering (#823)', () => {
  beforeEach(() => {
    // No project starts sorted by recent activity, where rows don't reorder.
    setGroupSort(NO_PROJECT_KEY, 'manual');
    useOtherBenchStore.setState({
      // The pinned chat has a project of its own, so its row there stays out of the other groups' orders.
      projects: [makeProject({ id: 'p-a', name: 'Alpha' }), makeProject({ id: 'p-pin', name: 'Kept' })],
      chats: [
        makeChat({ id: 'a', sortOrder: 30 }),
        makeChat({ id: 'b', sortOrder: 20 }),
        makeChat({ id: 'c', sortOrder: 10 }),
        makeChat({ id: 'x', projectId: 'p-a', sortOrder: 5 }),
        makeChat({ id: 'pin', projectId: 'p-pin', pinned: true, sortOrder: 1 }),
      ],
    });
  });

  /**
   * Drags `chatId` onto the top or bottom half of row `targetId` (`pinned-row-` for its row under Pinned). jsdom rows
   * have no height, so the half is set via clientY against a stubbed rect.
   */
  function dropOnRow(chatId: string, targetId: string, half: 'top' | 'bottom', prefix: 'chat-row-' | 'pinned-row-' = 'chat-row-'): void {
    const row = screen.getByTestId(`${prefix}${targetId}`);
    row.getBoundingClientRect = () => ({ top: 100, height: 20, bottom: 120, left: 0, right: 100, width: 100, x: 0, y: 100, toJSON: () => ({}) });
    // jsdom has no DragEvent, so clientY has to be put on the event by hand.
    const at = (event: Event): Event => Object.defineProperty(event, 'clientY', { value: half === 'top' ? 105 : 115 });
    fireEvent(row, at(createEvent.dragOver(row, { dataTransfer: dataTransfer(chatId) })));
    expect(row).toHaveAttribute('data-drop-position', half === 'top' ? 'before' : 'after');
    fireEvent(row, at(createEvent.drop(row, { dataTransfer: dataTransfer(chatId) })));
    expect(row).not.toHaveAttribute('data-drop-position');
  }

  it('dropping on the top half of a row places the chat above it, with one PATCH half way between', async () => {
    render(<ChatList />);
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['a', 'b', 'c']);
    dropOnRow('c', 'b', 'top');
    expect(mockedPatch).toHaveBeenCalledTimes(1);
    expect(mockedPatch).toHaveBeenCalledWith('c', { sortOrder: 25 });
    await waitFor(() => expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['a', 'c', 'b']));
  });

  it('dropping on the bottom half of a row places the chat below it', async () => {
    render(<ChatList />);
    dropOnRow('a', 'c', 'bottom');
    expect(mockedPatch).toHaveBeenCalledWith('a', { sortOrder: 9 });
    await waitFor(() => expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['b', 'c', 'a']));
  });

  it('dropping on a row in another project moves the chat there, at that place, in one PATCH', async () => {
    render(<ChatList />);
    dropOnRow('b', 'x', 'top');
    expect(mockedPatch).toHaveBeenCalledWith('b', { sortOrder: 6, projectId: 'p-a' });
    await waitFor(() => expect(rowIds('group-p-a')).toEqual(['b', 'x']));
  });

  it('dropping a chat among the pinned ones pins it and leaves it in its group too', async () => {
    render(<ChatList />);
    dropOnRow('a', 'pin', 'bottom', 'pinned-row-');
    expect(mockedPatch).toHaveBeenLastCalledWith('a', { sortOrder: 0, pinned: true });
    await waitFor(() => expect(rowIds('group-pinned')).toEqual(['pin', 'a']));
    // Pinned now, so it leads its group.
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['a', 'b', 'c']);
  });

  it("dropping a pinned chat among another group's rows files it there, leading it, and keeps it pinned", async () => {
    render(<ChatList />);
    dropOnRow('pin', 'b', 'top');
    expect(mockedPatch).toHaveBeenLastCalledWith('pin', { sortOrder: 25, projectId: null });
    await waitFor(() => expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['pin', 'a', 'b', 'c']));
    expect(rowIds('group-pinned')).toEqual(['pin']);
  });

  it("a pinned chat reorders among its group's pinned chats by its row there without being unpinned", async () => {
    useOtherBenchStore.setState({
      chats: [...useOtherBenchStore.getState().chats, makeChat({ id: 'k2', projectId: 'p-pin', pinned: true, sortOrder: 9 }), makeChat({ id: 'k3', projectId: 'p-pin', sortOrder: 20 })],
    });
    render(<ChatList />);
    expect(rowIds('group-p-pin')).toEqual(['k2', 'pin', 'k3']);
    dropOnRow('pin', 'k2', 'top');
    expect(mockedPatch).toHaveBeenLastCalledWith('pin', { sortOrder: 10 });
    await waitFor(() => expect(rowIds('group-p-pin')).toEqual(['pin', 'k2', 'k3']));
    expect(rowIds('group-pinned')).toEqual(['pin', 'k2']);
  });

  it('Move up / Move down act on the section of the row the menu was opened from', async () => {
    useOtherBenchStore.setState({ chats: useOtherBenchStore.getState().chats.map((c) => (c.id === 'a' ? { ...c, pinned: true } : c)) });
    const user = userEvent.setup();
    render(<ChatList />);
    expect(rowIds('group-pinned')).toEqual(['a', 'pin']);

    // Alone in its project: nowhere to go there.
    fireEvent.contextMenu(screen.getByTestId('chat-row-pin').querySelector('[data-row-main]')!);
    expect(screen.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
    await user.keyboard('{Escape}');

    // Second under Pinned: up, above the first, and focus stays on that row.
    fireEvent.contextMenu(screen.getByTestId('pinned-row-pin').querySelector('[data-row-main]')!);
    await user.click(screen.getByRole('menuitem', { name: 'Move up' }));
    expect(mockedPatch).toHaveBeenLastCalledWith('pin', { sortOrder: 31 });
    await waitFor(() => expect(rowIds('group-pinned')).toEqual(['pin', 'a']));
    await waitFor(() => expect(screen.getByTestId('pinned-row-pin').querySelector('[data-row-main]')).toHaveFocus());
  });

  it("dropping a chat among a project's pinned chats pins it there, and dropping it back among the rest unpins it", async () => {
    useOtherBenchStore.setState({
      chats: [...useOtherBenchStore.getState().chats, makeChat({ id: 'kept', projectId: 'p-a', projectPinned: true, sortOrder: 2 }), makeChat({ id: 'y', projectId: 'p-a', sortOrder: 8 })],
    });
    render(<ChatList />);
    expect(rowIds('group-p-a')).toEqual(['kept', 'y', 'x']);

    dropOnRow('x', 'kept', 'bottom');
    expect(mockedPatch).toHaveBeenLastCalledWith('x', { sortOrder: 1, projectPinned: true });
    await waitFor(() => expect(rowIds('group-p-a')).toEqual(['kept', 'x', 'y']));

    dropOnRow('x', 'y', 'bottom');
    expect(mockedPatch).toHaveBeenLastCalledWith('x', { sortOrder: 7, projectPinned: false });
    await waitFor(() => expect(rowIds('group-p-a')).toEqual(['kept', 'y', 'x']));
  });

  it('dropping a chat from another group among a project\'s pinned chats moves and pins it in one PATCH', async () => {
    useOtherBenchStore.setState({ chats: [...useOtherBenchStore.getState().chats, makeChat({ id: 'kept', projectId: 'p-a', projectPinned: true, sortOrder: 2 })] });
    render(<ChatList />);
    dropOnRow('a', 'kept', 'top');
    expect(mockedPatch).toHaveBeenLastCalledWith('a', { sortOrder: 3, projectPinned: true, projectId: 'p-a' });
    await waitFor(() => expect(rowIds('group-p-a')).toEqual(['a', 'kept', 'x']));
  });

  it('dropping a chat onto itself, or where it already is, sends nothing', () => {
    render(<ChatList />);
    dropOnRow('b', 'b', 'top');
    dropOnRow('b', 'a', 'bottom');
    expect(mockedPatch).not.toHaveBeenCalled();
  });

  it('rows are not drop targets while searching or in Show archived', async () => {
    mockedSearch.mockResolvedValue([{ chatId: 'a' }, { chatId: 'b' }]);
    render(<ChatList />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search chats' }), { target: { value: 'q' } });
    await waitFor(() => expect(screen.queryByTestId('chat-row-c')).not.toBeInTheDocument());
    const row = screen.getByTestId('chat-row-b');
    fireEvent.dragOver(row, { dataTransfer: dataTransfer('a') });
    expect(row).not.toHaveAttribute('data-drop-position');
  });

  it('Move up and Move down in the chat menu reorder within the section', async () => {
    const user = userEvent.setup();
    render(<ChatList />);
    fireEvent.contextMenu(screen.getByTestId('chat-row-b').querySelector('[data-row-main]')!);
    await user.click(screen.getByRole('menuitem', { name: 'Move up' }));
    expect(mockedPatch).toHaveBeenLastCalledWith('b', { sortOrder: 31 });
    await waitFor(() => expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['b', 'a', 'c']));

    fireEvent.contextMenu(screen.getByTestId('chat-row-b').querySelector('[data-row-main]')!);
    expect(screen.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
    await user.click(screen.getByRole('menuitem', { name: 'Move down' }));
    expect(mockedPatch).toHaveBeenLastCalledWith('b', { sortOrder: 20 });
  });

  it('a failed reorder says so and reloads the server order', async () => {
    mockedPatch.mockRejectedValueOnce(new Error('down'));
    mockedChatList.mockResolvedValue(useOtherBenchStore.getState().chats);
    render(<ChatList />);
    dropOnRow('c', 'a', 'top');
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't move the chat");
    expect(mockedChatList).toHaveBeenCalled();
  });
});

describe('ChatList export (#820)', () => {
  beforeEach(() => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'Trip: plans' })] });
    mockedSaveFile.mockReset();
  });

  function openExport(): void {
    fireEvent.contextMenu(screen.getByTestId('chat-row-c1').querySelector('[data-row-main]')!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  }

  it('Export… > Markdown fetches the export and saves it named after the chat', async () => {
    const blob = new Blob(['# Trip']);
    mockedExport.mockResolvedValue(blob);
    render(<ChatList />);
    openExport();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Markdown (shown conversation)' }));
    await waitFor(() => expect(mockedSaveFile).toHaveBeenCalledWith(blob, 'Trip- plans.md'));
    expect(mockedExport).toHaveBeenCalledWith('c1', 'markdown');
  });

  it('Export… > JSON saves a .json file, and a failure says so', async () => {
    mockedExport.mockResolvedValueOnce(new Blob(['{}']));
    render(<ChatList />);
    openExport();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'JSON (every branch)' }));
    await waitFor(() => expect(mockedSaveFile).toHaveBeenCalledWith(expect.any(Blob), 'Trip- plans.json'));

    mockedExport.mockRejectedValueOnce(new ApiError(500, 'disk full'));
    openExport();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'JSON (every branch)' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't export the chat: disk full");
  });
});

describe('ChatList footer row', () => {
  const actionsRow = () => screen.getByRole('button', { name: '+ New chat' }).parentElement!;

  it('stays a single line by default, so the desktop and open-mode sidebar are unchanged', () => {
    render(<ChatList footer={<button type="button">Extra</button>} />);
    expect(actionsRow()).not.toHaveClass('flex-wrap');
    expect(within(actionsRow()).getByRole('button', { name: 'Extra' })).toBeInTheDocument();
  });

  it('can wrap onto a second line, so a fourth button stays reachable at phone width', () => {
    render(<ChatList wrapFooter footer={<button type="button">Extra</button>} />);
    expect(actionsRow()).toHaveClass('flex-wrap');
  });
});

describe('ChatList long groups', () => {
  /** Twelve chats in project Alpha, c0 at the top by hand. */
  function seedAlpha(extra: Partial<Chat> = {}): void {
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: Array.from({ length: 12 }, (_, i) => makeChat({ id: `c${i}`, projectId: 'p-a', sortOrder: 100 - i, ...extra })),
    });
  }

  it('shows the first 10 chats and a Show more for the rest; Show fewer folds them again', async () => {
    const user = userEvent.setup();
    seedAlpha();
    render(<ChatList />);
    expect(rowIds('group-p-a')).toHaveLength(10);
    expect(screen.getByTestId('group-count-p-a')).toHaveTextContent('12');

    await user.click(screen.getByRole('button', { name: 'Show 2 more' }));
    expect(rowIds('group-p-a')).toHaveLength(12);
    // Focus moves to the first chat it revealed.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('chat-row-c10').querySelector('[data-row-main]')));

    await user.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(rowIds('group-p-a')).toHaveLength(10);
  });

  it('keeps the open chat in view past the cap', () => {
    seedAlpha();
    useOtherBenchStore.setState({ activeChatId: 'c11' });
    render(<ChatList />);
    expect(rowIds('group-p-a')).toEqual([...Array.from({ length: 10 }, (_, i) => `c${i}`), 'c11']);
    expect(screen.getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
  });

  it('shows every match while searching, with no Show more', async () => {
    seedAlpha();
    mockedSearch.mockResolvedValue(Array.from({ length: 12 }, (_, i) => ({ chatId: `c${i}` })));
    render(<ChatList />);
    await userEvent.setup().type(screen.getByRole('searchbox', { name: 'Search chats' }), 'zz');
    await waitFor(() => expect(rowIds('group-p-a')).toHaveLength(12));
    expect(screen.queryByTestId('group-more-p-a')).toBeNull();
  });
});

describe('ChatList sorting by recent activity', () => {
  const hour = 3_600_000;

  // Midday on a fixed day: on the real clock a chat from a minute ago is yesterday's in the first minute after midnight.
  // Only Date is faked, so userEvent's timers still run.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    const now = Date.now();
    useOtherBenchStore.setState({
      projects: [makeProject({ id: 'p-a', name: 'Alpha' })],
      chats: [
        makeChat({ id: 'old', projectId: 'p-a', sortOrder: 30, updatedAt: now - 40 * 24 * hour }),
        makeChat({ id: 'new', projectId: 'p-a', sortOrder: 10, updatedAt: now - 60_000 }),
        makeChat({ id: 'loose-old', sortOrder: 30, updatedAt: now - 40 * 24 * hour }),
        makeChat({ id: 'loose-new', sortOrder: 10, updatedAt: now - 60_000 }),
      ],
    });
  });

  it('No project starts by recent activity under date headings; projects start by hand', () => {
    render(<ChatList />);
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['loose-new', 'loose-old']);
    expect(screen.getByTestId(`bucket-${NO_PROJECT_KEY}-today`)).toHaveTextContent('Today');
    expect(screen.getByTestId(`bucket-${NO_PROJECT_KEY}-older`)).toHaveTextContent('Older');
    expect(rowIds('group-p-a')).toEqual(['old', 'new']);
    expect(screen.queryByTestId('bucket-p-a-today')).toBeNull();
  });

  it("a project's menu switches it to recent activity and back, remembered on this device", async () => {
    const user = userEvent.setup();
    render(<ChatList />);
    await user.click(within(screen.getByTestId('group-heading-p-a')).getByRole('button', { name: 'Project actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Sort by recent activity' }));
    expect(rowIds('group-p-a')).toEqual(['new', 'old']);
    expect(window.localStorage.getItem('otherbench.groupSort')).toBe(JSON.stringify({ 'p-a': 'recent' }));

    await user.click(within(screen.getByTestId('group-heading-p-a')).getByRole('button', { name: 'Project actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Sort manually' }));
    expect(rowIds('group-p-a')).toEqual(['old', 'new']);
  });

  it("No project's own menu switches it to manual", async () => {
    const user = userEvent.setup();
    render(<ChatList />);
    await user.click(screen.getByRole('button', { name: 'No project actions' }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    await user.click(screen.getByRole('menuitem', { name: 'Sort manually' }));
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['loose-old', 'loose-new']);
    expect(screen.queryByTestId(`bucket-${NO_PROJECT_KEY}-today`)).toBeNull();
  });

  it('a recent group has no Move up / Move down and its rows are not drop targets', () => {
    render(<ChatList />);
    fireEvent.contextMenu(screen.getByTestId('chat-row-loose-new').querySelector('[data-row-main]')!);
    expect(screen.queryByRole('menuitem', { name: 'Move up' })).toBeNull();
    const row = screen.getByTestId('chat-row-loose-old');
    fireEvent.dragOver(row, { dataTransfer: dataTransfer('loose-new') });
    expect(row).not.toHaveAttribute('data-drop-position');
  });

  it("shows each row's age", () => {
    render(<ChatList />);
    expect(within(screen.getByTestId('chat-row-loose-new')).getByTestId('row-age')).toHaveTextContent('1m');
    expect(within(screen.getByTestId('chat-row-old')).getByTestId('row-age')).toHaveTextContent('1mo');
  });
});

describe('ChatList search and filter chips', () => {
  it('finds a chat by its title at once, and adds message-text hits when the server answers', async () => {
    let resolveSearch!: (results: { chatId: string }[]) => void;
    mockedSearch.mockImplementation(() => new Promise((resolve) => (resolveSearch = resolve)));
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'c1', title: 'Sidebar overflow' }), makeChat({ id: 'c2', title: 'Other' }), makeChat({ id: 'c3', title: 'Third' })] });
    render(<ChatList />);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search chats' }), { target: { value: 'OVERFLOW side' } });
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['c1']);
    expect(mockedSearch).toHaveBeenCalledWith('OVERFLOW side');

    await act(async () => resolveSearch([{ chatId: 'c3' }]));
    expect(rowIds(`group-${NO_PROJECT_KEY}`).sort()).toEqual(['c1', 'c3']);
  });

  it('Needs you / working keeps only chats with a status, and the open chat', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({
      chats: [makeChat({ id: 'busy' }), makeChat({ id: 'quiet' }), makeChat({ id: 'open' })],
      appRunningTurns: { m1: 'busy' },
      activeChatId: 'open',
    });
    render(<ChatList />);
    const chip = screen.getByRole('button', { name: 'Needs you / working' });
    expect(chip).toHaveAttribute('aria-pressed', 'false');

    await user.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(rowIds(`group-${NO_PROJECT_KEY}`).sort()).toEqual(['busy', 'open']);

    await user.click(chip);
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toHaveLength(3);
  });

  it('says so when the chips match nothing', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'quiet' })] });
    render(<ChatList />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Needs you / working' }));
    expect(screen.getByText('No chats match these filters.')).toBeInTheDocument();
  });

  it('offers the Machine chip only with a paired machine, and keeps the chats that run on the one picked', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'here', runsOn: 'node-self' }), makeChat({ id: 'there', runsOn: 'node-lap' })] });
    render(<ChatList />);
    expect(screen.queryByRole('combobox', { name: 'Machine' })).toBeNull();

    act(() =>
      useOtherBenchStore.setState({
        machines: {
          self: { id: 'node-self', name: 'Desk', fingerprint: 'f' },
          listening: { running: true, addresses: [] },
          peers: [{ nodeId: 'node-lap', name: 'Laptop', status: 'reachable' }],
        } as unknown as NonNullable<ReturnType<typeof useOtherBenchStore.getState>['machines']>,
      })
    );
    const select = screen.getByRole('combobox', { name: 'Machine' });
    await user.selectOptions(select, 'Laptop');
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['there']);
    await user.selectOptions(select, 'Desk (this machine)');
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['here']);
    await user.selectOptions(select, 'Any machine');
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toHaveLength(2);
  });
});

describe('ChatList sub-projects (spec 2026-10-15-sub-projects-design §4-§5)', () => {
  beforeEach(() => {
    useOtherBenchStore.setState({
      projects: [
        makeProject({ id: 'p-g', name: 'OtherBench', sortOrder: 0 }),
        makeProject({ id: 'p-d', name: 'Desktop', parentId: 'p-g', sortOrder: 0 }),
        makeProject({ id: 'p-s', name: 'Sync', parentId: 'p-g', sortOrder: 1 }),
        makeProject({ id: 'p-x', name: 'PhD', sortOrder: 1 }),
      ],
      chats: [makeChat({ id: 'g1', projectId: 'p-g' }), makeChat({ id: 'd1', projectId: 'p-d', unread: true }), makeChat({ id: 'd2', projectId: 'p-d' })],
    });
  });

  it("shows sub-projects inside their parent's group, with the parent counting their chats", () => {
    render(<ChatList />);
    expect(headingOrder()).toEqual(['p-g', 'p-d', 'p-s', 'p-x', NO_PROJECT_KEY]);
    const desktop = screen.getByTestId('group-p-d');
    expect(screen.getByTestId('group-p-g')).toContainElement(desktop);
    expect(rowIds('group-p-d')).toEqual(['d1', 'd2']);
    expect(screen.getByTestId('group-count-p-g')).toHaveTextContent('3');
    expect(screen.getByTestId('group-count-p-d')).toHaveTextContent('2');
    // An empty sub-project shows its own "No chats yet", not its parent's.
    expect(within(screen.getByTestId('group-p-s')).getByText('No chats yet')).toBeInTheDocument();
  });

  it('shows pinned chats above the sub-projects: pinned in project, then pinned, then the sub-projects and the rest', () => {
    useOtherBenchStore.setState({
      chats: [
        makeChat({ id: 'g1', projectId: 'p-g', sortOrder: 9 }),
        makeChat({ id: 'gp', projectId: 'p-g', pinned: true, sortOrder: 1 }),
        makeChat({ id: 'k', projectId: 'p-g', projectPinned: true }),
        makeChat({ id: 'd1', projectId: 'p-d' }),
      ],
    });
    render(<ChatList />);
    expect(rowIds('group-p-g')).toEqual(['k', 'gp', 'd1', 'g1']);
  });

  it("says on a collapsed parent what its sub-projects' chats are doing", () => {
    useOtherBenchStore.setState({ appRunningTurns: { m1: 'd1' } });
    setGroupCollapsed('p-g', true);
    render(<ChatList />);
    expect(screen.getByTestId('group-status-p-g')).toHaveTextContent('1 replying');
  });

  it('opening a parent project folds the other parents and No project, but leaves its own sub-projects open', async () => {
    const user = userEvent.setup();
    setGroupCollapsed('p-g', true);
    render(<ChatList />);
    await user.click(screen.getByRole('button', { name: 'Expand OtherBench' }));
    expect(screen.getByRole('button', { name: 'Collapse OtherBench' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Expand PhD' })).toHaveAttribute('aria-expanded', 'false');
    // No project's heading is its toggle (no separate arrow): read the saved set for it.
    expect(JSON.parse(window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY)!)).toEqual(expect.arrayContaining(['p-x', NO_PROJECT_KEY]));
    expect(JSON.parse(window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY)!)).not.toContain('p-g');
    expect(rowIds('group-p-d')).toEqual(['d1', 'd2']);
  });

  it('opening a sub-project leaves its siblings and the other parents as they were', async () => {
    const user = userEvent.setup();
    setGroupCollapsed('p-d', true);
    render(<ChatList />);
    await user.click(screen.getByRole('button', { name: 'Expand Desktop' }));
    expect(screen.getByRole('button', { name: 'Collapse Sync' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Collapse PhD' })).toBeInTheDocument();
  });

  it('with One project open at a time switched off, opening a parent leaves the others open', async () => {
    const user = userEvent.setup();
    setOneProjectOpen(false);
    setGroupCollapsed('p-g', true);
    render(<ChatList />);
    await user.click(screen.getByRole('button', { name: 'Expand OtherBench' }));
    expect(screen.getByRole('button', { name: 'Collapse PhD' })).toHaveAttribute('aria-expanded', 'true');
    expect(JSON.parse(window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY)!)).toEqual([]);
  });

  it('collapsing the parent hides its sub-projects too', async () => {
    render(<ChatList />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Collapse OtherBench' }));
    expect(screen.queryByTestId('group-p-d')).toBeNull();
    expect(screen.getByTestId('group-count-p-g')).toHaveTextContent('3');
  });

  it('dropping a chat on a sub-project heading files it there', async () => {
    render(<ChatList />);
    fireEvent.drop(screen.getByTestId('group-heading-p-s'), { dataTransfer: dataTransfer('g1') });
    expect(mockedPatch).toHaveBeenCalledWith('g1', expect.objectContaining({ projectId: 'p-s' }));
    await waitFor(() => expect(rowIds('group-p-s')).toEqual(['g1']));
  });

  it('New sub-project… opens the project page with the parent chosen; a sub-project has none', async () => {
    const user = userEvent.setup();
    render(<ChatList />);
    await user.click(within(screen.getByTestId('group-heading-p-g')).getByRole('button', { name: 'Project actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'New sub-project…' }));
    expect(useOtherBenchStore.getState().projectPage).toMatchObject({ mode: 'create', parentId: 'p-g' });

    await user.click(within(screen.getByTestId('group-heading-p-d')).getByRole('button', { name: 'Project actions' }));
    expect(screen.queryByRole('menuitem', { name: 'New sub-project…' })).toBeNull();
  });

  it('Move under… puts a project under another, opening that group; a project with sub-projects has no Move under…', async () => {
    const user = userEvent.setup();
    setGroupCollapsed('p-x', true);
    render(<ChatList />);
    await user.click(within(screen.getByTestId('group-heading-p-g')).getByRole('button', { name: 'Project actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Move under…' })).toBeNull();
    await user.keyboard('{Escape}');

    await user.click(within(screen.getByTestId('group-heading-p-d')).getByRole('button', { name: 'Project actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move under…' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'PhD' }));
    expect(mockedProjectPatch).toHaveBeenCalledWith('p-d', { parentId: 'p-x' });
    await waitFor(() => expect(screen.getByTestId('group-p-x')).toContainElement(screen.getByTestId('group-p-d')));
  });

  it("Move up / Move down move a sub-project among its parent's sub-projects only", async () => {
    const user = userEvent.setup();
    render(<ChatList />);
    await user.click(within(screen.getByTestId('group-heading-p-s')).getByRole('button', { name: 'Project actions' }));
    expect(screen.getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
    await user.click(screen.getByRole('menuitem', { name: 'Move up' }));
    expect(mockedProjectPatch).toHaveBeenCalledWith('p-s', { sortOrder: 0 });
    expect(mockedProjectPatch).toHaveBeenCalledWith('p-d', { sortOrder: 1 });
    expect(mockedProjectPatch).toHaveBeenCalledTimes(2);
  });

  it('deleting a parent says what happens to its sub-projects', async () => {
    const user = userEvent.setup();
    render(<ChatList />);
    await user.click(within(screen.getByTestId('group-heading-p-g')).getByRole('button', { name: 'Project actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Its sub-projects become top-level projects.');
  });

  it("names a pinned chat's sub-project after its parent, and lists sub-projects indented in Move to project…", async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ id: 'pin', projectId: 'p-d', pinned: true })] });
    render(<ChatList />);
    expect(within(screen.getByTestId('pinned-row-pin')).getByTestId('row-project-name')).toHaveTextContent('OtherBench / Desktop');

    fireEvent.contextMenu(screen.getByTestId('pinned-row-pin').querySelector('[data-row-main]')!);
    await userEvent.setup().click(screen.getByRole('menuitem', { name: 'Move to project…' }));
    const items = screen.getAllByRole('menuitemradio');
    expect(items.map((i) => i.textContent.replace('✓', '').trim())).toEqual(['OtherBench', 'Desktop', 'Sync', 'PhD', 'No project']);
    // Sub-projects sit one step in.
    expect(items.map((i) => i.querySelector('.pl-3') !== null)).toEqual([false, true, true, false, false]);
  });
});

describe('ChatList dragging project headings', () => {
  beforeEach(() => {
    useOtherBenchStore.setState({
      projects: [
        makeProject({ id: 'p-a', name: 'Alpha', sortOrder: 0 }),
        makeProject({ id: 'p-b', name: 'Beta', sortOrder: 1 }),
        makeProject({ id: 'p-c', name: 'Gamma', sortOrder: 2 }),
        makeProject({ id: 'p-a1', name: 'Alpha one', parentId: 'p-a', sortOrder: 0 }),
        makeProject({ id: 'p-a2', name: 'Alpha two', parentId: 'p-a', sortOrder: 1 }),
      ],
    });
  });

  const projectTransfer = (id: string) => ({ types: [PROJECT_DRAG_MIME], getData: (t: string) => (t === PROJECT_DRAG_MIME ? id : ''), setData: vi.fn(), dropEffect: 'none', effectAllowed: 'all' });
  const nameOf = (id: string) => screen.getByTestId(`group-heading-${id}`).querySelector<HTMLElement>('[data-heading-main]')!;

  /** Drags project `id`'s heading onto the top or bottom half of `targetId`'s heading and drops it. */
  function dragHeading(id: string, targetId: string, half: 'top' | 'bottom'): HTMLElement {
    fireEvent.dragStart(nameOf(id), { dataTransfer: projectTransfer(id) });
    const target = screen.getByTestId(`group-heading-${targetId}`);
    target.getBoundingClientRect = () => ({ top: 100, height: 20, bottom: 120, left: 0, right: 100, width: 100, x: 0, y: 100, toJSON: () => ({}) });
    const at = (event: Event): Event => Object.defineProperty(event, 'clientY', { value: half === 'top' ? 105 : 115 });
    fireEvent(target, at(createEvent.dragOver(target, { dataTransfer: projectTransfer(id) })));
    return target;
  }

  it('dropping a heading on the top half of another puts it above, and saves the new order', async () => {
    render(<ChatList />);
    const target = dragHeading('p-c', 'p-a', 'top');
    expect(target).toHaveAttribute('data-drop-position', 'before');
    fireEvent(target, Object.defineProperty(createEvent.drop(target, { dataTransfer: projectTransfer('p-c') }), 'clientY', { value: 105 }));

    await waitFor(() => expect(headingOrder().filter((k) => ['p-a', 'p-b', 'p-c'].includes(k))).toEqual(['p-c', 'p-a', 'p-b']));
    expect(mockedProjectPatch.mock.calls).toEqual([
      ['p-c', { sortOrder: 0 }],
      ['p-a', { sortOrder: 1 }],
      ['p-b', { sortOrder: 2 }],
    ]);
    expect(target).not.toHaveAttribute('data-drop-position');
  });

  it('reorders sub-projects among themselves, and a heading from another level is not a target', async () => {
    render(<ChatList />);
    const sibling = dragHeading('p-a2', 'p-a1', 'top');
    expect(sibling).toHaveAttribute('data-drop-position', 'before');
    fireEvent(sibling, Object.defineProperty(createEvent.drop(sibling, { dataTransfer: projectTransfer('p-a2') }), 'clientY', { value: 105 }));
    await waitFor(() => expect(mockedProjectPatch).toHaveBeenCalledWith('p-a2', { sortOrder: 0 }));

    mockedProjectPatch.mockClear();
    const otherLevel = dragHeading('p-a1', 'p-b', 'bottom');
    expect(otherLevel).not.toHaveAttribute('data-drop-position');
    fireEvent.drop(otherLevel, { dataTransfer: projectTransfer('p-a1') });
    expect(mockedProjectPatch).not.toHaveBeenCalled();
  });

  it('a drop where the project already is sends nothing, and headings are not draggable while searching', async () => {
    render(<ChatList />);
    const target = dragHeading('p-a', 'p-b', 'top');
    fireEvent(target, Object.defineProperty(createEvent.drop(target, { dataTransfer: projectTransfer('p-a') }), 'clientY', { value: 105 }));
    expect(mockedProjectPatch).not.toHaveBeenCalled();

    expect(nameOf('p-a')).toHaveAttribute('draggable', 'true');
    // A search hides groups without a match, so give Alpha one.
    act(() => useOtherBenchStore.setState({ chats: [makeChat({ id: 'c-alpha', title: 'Alpha notes', projectId: 'p-a' })] }));
    mockedSearch.mockResolvedValue([]);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search chats' }), { target: { value: 'Alpha' } });
    await waitFor(() => expect(nameOf('p-a')).toHaveAttribute('draggable', 'false'));
  });
});

describe('ChatList Code mode (spec 2026-10-20-code-tab-design, Goals 1 and 8)', () => {
  const alpha = makeApp({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha' });
  const beta = makeApp({ id: 'B', name: 'Beta', workspaceRoot: '/beta' });

  function setup(over: Partial<ReturnType<typeof useOtherBenchStore.getState>> = {}) {
    useOtherBenchStore.setState({
      apps: [alpha, beta],
      appsLoaded: true,
      projects: [makeProject({ id: 'p-a', name: 'Planning' })],
      chats: [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A', workspaceRoot: '/alpha' }), makeChat({ id: 'cp', title: 'Plain', projectId: 'p-a' })],
      ...over,
    });
    render(<ChatList />);
    return userEvent.setup();
  }

  it('clicking Code in the mode switch calls setMode("code")', async () => {
    const setMode = vi.fn();
    const user = setup({ setMode });
    const modeSwitch = screen.getByTestId('mode-switch');
    expect(within(modeSwitch).getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(modeSwitch).getByRole('button', { name: 'Code' }));
    expect(setMode).toHaveBeenCalledWith('code');
  });

  it('switches the list between modes: Code shows the app and its chat, not projects; Chat hides the app chat', async () => {
    const user = setup();
    expect(screen.queryByTestId('chat-row-ca')).toBeNull();
    expect(screen.getByTestId('chat-row-cp')).toBeInTheDocument();

    await user.click(within(screen.getByTestId('mode-switch')).getByRole('button', { name: 'Code' }));
    expect(useOtherBenchStore.getState().mode).toBe('code');
    expect(within(screen.getByTestId('group-heading-A')).getByText('Alpha')).toBeInTheDocument();
    expect(rowIds('group-A')).toEqual(['ca']);
    expect(screen.getByTestId('group-B')).toBeInTheDocument();
    expect(screen.queryByTestId('group-p-a')).toBeNull();
    expect(screen.queryByTestId(`group-${NO_PROJECT_KEY}`)).toBeNull();
    expect(screen.queryByTestId('chat-row-cp')).toBeNull();
    expect(screen.getByRole('button', { name: '+ New app' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ New chat' })).toBeNull();
  });

  it('a chat whose app is not loaded shows in an Unknown app group at the end', () => {
    setup({ mode: 'code', chats: [makeChat({ id: 'cx', title: 'Stray', appId: 'gone' })] });
    expect(headingOrder()).toEqual(['A', 'B', UNKNOWN_APP_KEY]);
    expect(within(screen.getByTestId(`group-heading-${UNKNOWN_APP_KEY}`)).getByText('Unknown app')).toBeInTheDocument();
    expect(rowIds(`group-${UNKNOWN_APP_KEY}`)).toEqual(['cx']);
  });

  it("clicking an app's name opens its home", async () => {
    const user = setup({ mode: 'code' });
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('app:A');
    expect(screen.getByRole('button', { name: /^Alpha/ })).toHaveAttribute('aria-current', 'true');
  });

  it("an app's heading collapses its group from the arrow", async () => {
    const user = setup({ mode: 'code' });
    await user.click(screen.getByRole('button', { name: 'Collapse Alpha' }));
    expect(screen.queryByTestId('chat-row-ca')).toBeNull();
    expect(screen.getByRole('button', { name: 'Expand Alpha' })).toHaveAttribute('aria-expanded', 'false');
  });

  it("an app's + New chat row creates a chat in the app and shows it", async () => {
    mockedCreate.mockResolvedValue(makeChat({ id: 'c-new', title: 'New Chat', appId: 'B', workspaceRoot: '/beta' }));
    const user = setup({ mode: 'code' });
    await user.click(screen.getByTestId('app-new-chat-B'));
    expect(mockedCreate).toHaveBeenCalledWith({ appId: 'B' });
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c-new'));
    expect(useOtherBenchStore.getState().mode).toBe('code');
    expect(rowIds('group-B')).toEqual(['c-new']);
  });

  it('+ New app opens the app form', async () => {
    const user = setup({ mode: 'code' });
    await user.click(screen.getByRole('button', { name: '+ New app' }));
    expect(useOtherBenchStore.getState().appPage).toEqual({ mode: 'create' });
  });

  it('search works in Code mode: only matching app chats, and apps without a match hide', async () => {
    mockedSearch.mockResolvedValue([]);
    const user = setup({ mode: 'code', chats: [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A' }), makeChat({ id: 'cb', title: 'Other', appId: 'B' })] });
    await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'sse');
    await waitFor(() => expect(screen.queryByTestId('group-B')).toBeNull());
    expect(rowIds('group-A')).toEqual(['ca']);
  });

  it('a Chat mode search lists a matching app chat under "In Code mode", and clicking it switches to Code mode (I3)', async () => {
    mockedSearch.mockResolvedValue([]);
    const user = setup();
    await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'sse');
    const section = await screen.findByTestId('other-mode-section');
    expect(within(section).getByRole('heading', { name: 'In Code mode' })).toBeInTheDocument();
    expect(rowIds('other-mode-section')).toEqual(['ca']);
    expect(screen.queryByText('No chats match your search.')).toBeNull();
    await user.click(within(section).getByRole('button', { name: 'Fix SSE' }));
    expect(useOtherBenchStore.getState().mode).toBe('code');
    expect(useOtherBenchStore.getState().activeChatId).toBe('ca');
  });

  it('a Code mode search lists a matching plain chat under "In Chat mode"; nothing shows there when not searching (I3)', async () => {
    mockedSearch.mockResolvedValue([]);
    const user = setup({ mode: 'code' });
    expect(screen.queryByTestId('other-mode-section')).toBeNull();
    await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'plain');
    const section = await screen.findByTestId('other-mode-section');
    expect(within(section).getByRole('heading', { name: 'In Chat mode' })).toBeInTheDocument();
    expect(rowIds('other-mode-section')).toEqual(['cp']);
    await user.click(within(section).getByRole('button', { name: 'Plain' }));
    expect(useOtherBenchStore.getState().mode).toBe('chat');
    expect(useOtherBenchStore.getState().activeChatId).toBe('cp');
  });

  it("a pinned app chat's menu has no Move up / Move down: Code mode has no hand ordering (D1)", async () => {
    setup({ mode: 'code', chats: [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A', pinned: true }), makeChat({ id: 'cb', title: 'Other', appId: 'A' })] });
    for (const name of ['Fix SSE', 'Other']) {
      fireEvent.contextMenu(screen.getByRole('button', { name }));
      expect(screen.getByRole('menu', { name: 'Chat actions' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Move up' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Move down' })).toBeNull();
      fireEvent.keyDown(screen.getByRole('menu', { name: 'Chat actions' }), { key: 'Escape' });
    }
  });

  it('Move to app… sends PATCH {appId}, and the active chat is followed into Code mode', async () => {
    const user = setup({ activeChatId: 'cp' });
    mockedPatch.mockImplementation(
      async (id, body) => ({ ...useOtherBenchStore.getState().chats.find((c) => c.id === id)!, ...body, projectId: null, workspaceRoot: '/alpha' }) as Chat
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Plain' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move to app…' }));
    await user.click(within(screen.getByRole('menu', { name: 'Move to app…' })).getByRole('menuitemradio', { name: 'Alpha' }));

    expect(mockedPatch).toHaveBeenCalledWith('cp', { appId: 'A' });
    await waitFor(() => expect(useOtherBenchStore.getState().mode).toBe('code'));
    expect(useOtherBenchStore.getState().activeChatId).toBe('cp');
    expect(useOtherBenchStore.getState().chats.find((c) => c.id === 'cp')!.appId).toBe('A');
    await waitFor(() => expect(rowIds('group-A').sort()).toEqual(['ca', 'cp']));
  });

  it('Move to app… on a chat that is not open moves it without switching mode', async () => {
    const user = setup({ activeChatId: null });
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Plain' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move to app…' }));
    await user.click(within(screen.getByRole('menu', { name: 'Move to app…' })).getByRole('menuitemradio', { name: 'Beta' }));
    await waitFor(() => expect(screen.queryByTestId('chat-row-cp')).toBeNull());
    expect(useOtherBenchStore.getState().mode).toBe('chat');
  });

  it('in Code mode, Move out of app sends {appId: null} and the active chat follows to Chat mode', async () => {
    const user = setup({ mode: 'code' });
    act(() => useOtherBenchStore.getState().setActiveChatId('ca'));
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Fix SSE' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move out of app' }));

    expect(mockedPatch).toHaveBeenCalledWith('ca', { appId: null });
    await waitFor(() => expect(useOtherBenchStore.getState().mode).toBe('chat'));
    expect(useOtherBenchStore.getState().activeChatId).toBe('ca');
    expect(rowIds(`group-${NO_PROJECT_KEY}`)).toEqual(['ca']);
  });

  it('in Code mode, Move to app… moves the chat to another app', async () => {
    const user = setup({ mode: 'code' });
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Fix SSE' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move to app…' }));
    await user.click(within(screen.getByRole('menu', { name: 'Move to app…' })).getByRole('menuitemradio', { name: 'Beta' }));
    expect(mockedPatch).toHaveBeenCalledWith('ca', { appId: 'B' });
    await waitFor(() => expect(rowIds('group-B')).toEqual(['ca']));
  });

  it("an app's menu offers Rename, Edit…, Close app, Move up / Move down and Delete…; Rename saves the new name", async () => {
    mockedAppPatch.mockImplementation(async (id, body) => ({ ...useOtherBenchStore.getState().apps.find((a) => a.id === id)!, ...body }));
    const user = setup({ mode: 'code' });
    await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'App actions' }));
    const menu = screen.getByRole('menu', { name: 'App actions' });
    expect(within(menu).getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Rename', 'Edit…', 'Close app', 'Move up', 'Move down', 'Delete…']);
    await user.click(within(menu).getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'App name' });
    await user.clear(input);
    await user.type(input, 'Renamed{Enter}');
    expect(mockedAppPatch).toHaveBeenCalledWith('A', { name: 'Renamed' });
    await waitFor(() => expect(within(screen.getByTestId('group-heading-A')).getByText('Renamed')).toBeInTheDocument());
  });

  it('Edit… opens the app form on that app', async () => {
    const user = setup({ mode: 'code' });
    await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'App actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit…' }));
    expect(useOtherBenchStore.getState().appPage).toEqual({ mode: 'edit', appId: 'A', returnFocus: '[data-testid="group-heading-A"] [data-heading-main]' });
  });

  it('Delete… confirms, then the app goes and its chats go back to Chat mode, not deleted', async () => {
    mockedAppDelete.mockResolvedValue(undefined);
    const user = setup({ mode: 'code' });
    await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'App actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete Alpha?' });
    expect(dialog).toHaveTextContent('Its chats move back to Chat mode; nothing is deleted.');
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(mockedAppDelete).toHaveBeenCalledWith('A');
    await waitFor(() => expect(screen.queryByTestId('group-A')).toBeNull());
    expect(useOtherBenchStore.getState().chats.find((c) => c.id === 'ca')!.appId).toBeNull();
    expect(mockedDelete).not.toHaveBeenCalled();
  });

  describe('open apps (plan 2026-11-04-open-apps)', () => {
    const closed = (a: App): App => ({ ...a, open: false });
    const gamma = makeApp({ id: 'G', name: 'Gamma', workspaceRoot: '/gamma', sortOrder: 2 });

    beforeEach(() => {
      useToasts.setState({ toasts: [] });
      mockedAppPatch.mockImplementation(async (id, body) => ({ ...useOtherBenchStore.getState().apps.find((a) => a.id === id)!, ...body }));
    });

    function lastToast() {
      return useToasts.getState().toasts.at(-1)!;
    }

    it('shows an All apps entry with the app count that opens the All apps page', async () => {
      const user = setup({ mode: 'code', apps: [alpha, closed(beta), gamma] });
      const entry = screen.getByTestId('all-apps-entry');
      expect(entry).toHaveTextContent('All apps');
      expect(within(entry).getByTestId('all-apps-count')).toHaveTextContent('3');
      // The count reads with its noun, not as a bare number.
      expect(entry).toHaveAccessibleName('All apps 3 apps');
      expect(screen.getByRole('button', { name: 'All apps 3 apps' })).toBe(entry);
      expect(entry).not.toHaveAttribute('aria-current');
      // Above the app list.
      expect(entry.compareDocumentPosition(screen.getByTestId('group-A')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await user.click(entry);
      expect(useOtherBenchStore.getState().activeChatId).toBe('apps:all');
      expect(useOtherBenchStore.getState().mode).toBe('code');
      expect(entry).toHaveAttribute('aria-current', 'page');
    });

    it('has no All apps entry in Chat mode', () => {
      setup();
      expect(screen.queryByTestId('all-apps-entry')).toBeNull();
    });

    it('lists only open apps', () => {
      setup({ mode: 'code', apps: [alpha, closed(beta), gamma], chats: [makeChat({ id: 'cb', title: 'Beta chat', appId: 'B' })] });
      expect(headingOrder()).toEqual(['A', 'G']);
      expect(screen.queryByTestId('chat-row-cb')).toBeNull();
    });

    it('× closes an app and toasts with Undo', async () => {
      const user = setup({ mode: 'code' });
      await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'Close Alpha' }));
      expect(mockedAppPatch).toHaveBeenCalledWith('A', { open: false });
      await waitFor(() => expect(screen.queryByTestId('group-A')).toBeNull());
      expect(headingOrder()).toEqual(['B']);
      expect(lastToast()).toMatchObject({ text: "Closed Alpha. It's still in All apps.", tone: 'ok', action: { label: 'Undo' } });
      // Nothing else: no chat archived, moved or deleted.
      expect(mockedPatch).not.toHaveBeenCalled();
      expect(mockedDelete).not.toHaveBeenCalled();
      expect(mockedAppPatch).toHaveBeenCalledTimes(1);
    });

    it("× leaves the app's open tabs alone: its home and its chat stay open in their panes", async () => {
      const paneState = { ...DEFAULT_PANE_STATE, tabs: [appTabId('A'), 'ca'], layout: 'columns-2' as const, panes: [appTabId('A'), 'ca'], focusedPane: 1 };
      const user = setup({ mode: 'code', paneState, activeChatId: 'ca' });
      const before = useOtherBenchStore.getState().paneState;
      await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'Close Alpha' }));
      await waitFor(() => expect(screen.queryByTestId('group-A')).toBeNull());
      expect(useOtherBenchStore.getState().paneState).toEqual(before);
      expect(useOtherBenchStore.getState().paneState.tabs).toEqual([appTabId('A'), 'ca']);
      expect(useOtherBenchStore.getState().activeChatId).toBe('ca');
    });

    it("Undo patches open true and keeps the app's current name", async () => {
      const user = setup({ mode: 'code' });
      await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'Close Alpha' }));
      await waitFor(() => expect(screen.queryByTestId('group-A')).toBeNull());
      // A rename from another machine syncs in before the Undo.
      act(() => useOtherBenchStore.getState().upsertApp({ ...alpha, name: 'Alpha 2', open: false }));
      act(() => lastToast().action!.run());
      expect(mockedAppPatch).toHaveBeenLastCalledWith('A', { open: true });
      await waitFor(() => expect(within(screen.getByTestId('group-heading-A')).getByText('Alpha 2')).toBeInTheDocument());
      expect(useOtherBenchStore.getState().apps.find((a) => a.id === 'A')).toMatchObject({ name: 'Alpha 2', open: true });
    });

    it('Undo puts focus on the app it brought back', async () => {
      const user = setup({ mode: 'code' });
      await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'Close Alpha' }));
      await waitFor(() => expect(screen.queryByTestId('group-A')).toBeNull());
      act(() => lastToast().action!.run());
      await waitFor(() => expect(document.activeElement).toBe(document.querySelector(headingSelector('A'))));
    });

    it('a close that fails says so and leaves the app open', async () => {
      mockedAppPatch.mockRejectedValue(new Error('offline'));
      const user = setup({ mode: 'code' });
      await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'Close Alpha' }));
      expect(await screen.findByText(/Couldn't close the app/)).toBeInTheDocument();
      expect(screen.getByTestId('group-A')).toBeInTheDocument();
      expect(useToasts.getState().toasts).toEqual([]);
    });

    it('an Undo that fails says so in a toast', async () => {
      const user = setup({ mode: 'code' });
      await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'Close Alpha' }));
      await waitFor(() => expect(screen.queryByTestId('group-A')).toBeNull());
      mockedAppPatch.mockRejectedValue(new Error('offline'));
      act(() => lastToast().action!.run());
      await waitFor(() => expect(lastToast()).toMatchObject({ text: "Couldn't put Alpha back in the sidebar -- please try again.", tone: 'error' }));
      expect(screen.queryByTestId('group-A')).toBeNull();
    });

    it('a closed app with a waiting card shows with "Shown because a chat needs you" and no ×', async () => {
      const user = setup({
        mode: 'code',
        apps: [alpha, closed(beta), closed(gamma)],
        chats: [makeChat({ id: 'cb', title: 'Beta chat', appId: 'B' }), makeChat({ id: 'cg', title: 'Gamma chat', appId: 'G' })],
        appPendingApprovals: { r1: { chatId: 'cb', messageId: 'm2', requestId: 'r1', toolName: 'ask_user', kind: 'question', at: Date.now() } },
        appRunningTurns: { m1: 'cg', m2: 'cb' },
      });
      // In its place in the order; a card wins over running.
      expect(headingOrder()).toEqual(['A', 'B', 'G']);
      expect(screen.getByTestId('group-note-B')).toHaveTextContent('Shown because a chat needs you');
      expect(screen.getByTestId('group-note-G')).toHaveTextContent('Shown because a chat is running');
      expect(screen.queryByTestId('group-note-A')).toBeNull();
      expect(within(screen.getByTestId('group-heading-B')).queryByRole('button', { name: 'Close Beta' })).toBeNull();
      expect(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'Close Alpha' })).toBeInTheDocument();
      // Nor is there a Close app in its menu: it is closed already, so Keep in sidebar takes its place.
      await user.click(within(screen.getByTestId('group-heading-B')).getByRole('button', { name: 'App actions' }));
      expect(within(screen.getByRole('menu', { name: 'App actions' })).getAllByRole('menuitem').map((el) => el.textContent)).toEqual([
        'Rename',
        'Edit…',
        'Keep in sidebar',
        'Move up',
        'Move down',
        'Delete…',
      ]);
    });

    it("Keep in sidebar on a closed app's menu opens it: its note and the reason it shows go, the × comes", async () => {
      const user = setup({
        mode: 'code',
        apps: [alpha, closed(beta)],
        chats: [makeChat({ id: 'cb', title: 'Beta chat', appId: 'B' })],
        appRunningTurns: { m1: 'cb' },
      });
      expect(screen.getByTestId('group-note-B')).toHaveTextContent('Shown because a chat is running');
      await user.click(within(screen.getByTestId('group-heading-B')).getByRole('button', { name: 'App actions' }));
      await user.click(screen.getByRole('menuitem', { name: 'Keep in sidebar' }));
      expect(mockedAppPatch).toHaveBeenCalledWith('B', { open: true });
      await waitFor(() => expect(useOtherBenchStore.getState().apps.find((a) => a.id === 'B')!.open).toBe(true));
      expect(screen.queryByTestId('group-note-B')).toBeNull();
      expect(within(screen.getByTestId('group-heading-B')).getByRole('button', { name: 'Close Beta' })).toBeInTheDocument();
      // Once the chat stops it stays: it is open now.
      act(() => useOtherBenchStore.setState({ appRunningTurns: {} }));
      expect(headingOrder()).toEqual(['A', 'B']);
    });

    it('a Keep in sidebar that fails says so and leaves the app closed', async () => {
      mockedAppPatch.mockRejectedValue(new Error('offline'));
      const user = setup({ mode: 'code', apps: [alpha, closed(beta)], chats: [makeChat({ id: 'cb', title: 'Beta chat', appId: 'B' })], appRunningTurns: { m1: 'cb' } });
      await user.click(within(screen.getByTestId('group-heading-B')).getByRole('button', { name: 'App actions' }));
      await user.click(screen.getByRole('menuitem', { name: 'Keep in sidebar' }));
      expect(await screen.findByText(/Couldn't keep the app in the sidebar/)).toBeInTheDocument();
      expect(useOtherBenchStore.getState().apps.find((a) => a.id === 'B')!.open).toBe(false);
    });

    it('a closed app whose chat is only your-turn stays hidden', () => {
      const finished = makeChat({ id: 'cb', title: 'Beta chat', appId: 'B', head: { chatId: 'cb', role: 'assistant', status: 'complete', createdAt: Date.now() - 60_000 } });
      setup({ mode: 'code', apps: [alpha, closed(beta)], chats: [finished] });
      expect(headingOrder()).toEqual(['A']);
      expect(screen.queryByTestId('chat-row-cb')).toBeNull();
    });

    it('focusing a chat of a closed idle app leaves it out of the sidebar', () => {
      setup({ mode: 'code', apps: [alpha, closed(beta)], chats: [makeChat({ id: 'cb', title: 'Beta chat', appId: 'B' })] });
      act(() => useOtherBenchStore.getState().setActiveChatId('cb'));
      expect(useOtherBenchStore.getState().activeChatId).toBe('cb');
      expect(headingOrder()).toEqual(['A']);
      expect(mockedAppPatch).not.toHaveBeenCalled();
      expect(useOtherBenchStore.getState().apps.find((a) => a.id === 'B')!.open).toBe(false);
    });

    describe('ordering apps in the sidebar', () => {
      const appTransfer = (id: string) => ({ types: [PROJECT_DRAG_MIME], getData: (t: string) => (t === PROJECT_DRAG_MIME ? id : ''), setData: vi.fn(), dropEffect: 'none', effectAllowed: 'all' });
      const nameOf = (id: string) => screen.getByTestId(`group-heading-${id}`).querySelector<HTMLElement>('[data-heading-main]')!;

      /** Drags app `id`'s heading over the top or bottom half of `targetId`'s heading; drops it when `drop`. */
      function dragApp(id: string, targetId: string, half: 'top' | 'bottom', drop = true): HTMLElement {
        fireEvent.dragStart(nameOf(id), { dataTransfer: appTransfer(id) });
        const target = screen.getByTestId(`group-heading-${targetId}`);
        target.getBoundingClientRect = () => ({ top: 100, height: 20, bottom: 120, left: 0, right: 100, width: 100, x: 0, y: 100, toJSON: () => ({}) });
        const at = (event: Event): Event => Object.defineProperty(event, 'clientY', { value: half === 'top' ? 105 : 115 });
        fireEvent(target, at(createEvent.dragOver(target, { dataTransfer: appTransfer(id) })));
        if (drop) fireEvent(target, at(createEvent.drop(target, { dataTransfer: appTransfer(id) })));
        return target;
      }

      const a0 = makeApp({ id: 'A', name: 'Alpha', sortOrder: 0 });
      const b1 = makeApp({ id: 'B', name: 'Beta', sortOrder: 1 });
      const g2 = makeApp({ id: 'G', name: 'Gamma', sortOrder: 2 });

      it("dragging an app's heading onto another's top half puts it above, and saves the order", async () => {
        setup({ mode: 'code', apps: [a0, b1, g2] });
        expect(nameOf('G')).toHaveAttribute('draggable', 'true');
        dragApp('G', 'A', 'top');
        await waitFor(() => expect(headingOrder()).toEqual(['G', 'A', 'B']));
        expect(mockedAppPatch.mock.calls).toEqual([
          ['G', { sortOrder: 0 }],
          ['A', { sortOrder: 1 }],
          ['B', { sortOrder: 2 }],
        ]);
      });

      it('a drop below an app lands straight under it, and the closed apps between keep their order', async () => {
        // Beta is closed and hidden between Alpha and Gamma.
        setup({ mode: 'code', apps: [a0, closed(b1), g2] });
        expect(headingOrder()).toEqual(['A', 'G']);
        const target = dragApp('A', 'G', 'bottom', false);
        expect(target).toHaveAttribute('data-drop-position', 'after');
        fireEvent(target, Object.defineProperty(createEvent.drop(target, { dataTransfer: appTransfer('A') }), 'clientY', { value: 115 }));
        await waitFor(() => expect(headingOrder()).toEqual(['G', 'A']));
        expect(mockedAppPatch.mock.calls).toEqual([
          ['B', { sortOrder: 0 }],
          ['G', { sortOrder: 1 }],
          ['A', { sortOrder: 2 }],
        ]);
      });

      it('an app in another folder is not a drop target: filing stays on the All apps page', () => {
        const folder = { id: 'f1', name: 'Work', sortOrder: 0, createdAt: 1, updatedAt: 1 };
        setup({ mode: 'code', apps: [{ ...a0, folderId: 'f1' }, b1], appFolders: [folder] });
        expect(headingOrder()).toEqual(['A', 'B']);
        const target = dragApp('B', 'A', 'top');
        expect(target).not.toHaveAttribute('data-drop-position');
        expect(mockedAppPatch).not.toHaveBeenCalled();
      });

      it('Move up / Move down in the menu step past the shown app beside it, off at either end', async () => {
        const user = setup({ mode: 'code', apps: [a0, closed(b1), g2] });
        const menuItems = () => within(screen.getByRole('menu', { name: 'App actions' })).getAllByRole('menuitem').map((el) => el.textContent);
        await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'App actions' }));
        expect(menuItems()).toEqual(['Rename', 'Edit…', 'Close app', 'Move up', 'Move down', 'Delete…']);
        expect(screen.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
        await user.click(screen.getByRole('menuitem', { name: 'Move down' }));
        await waitFor(() => expect(headingOrder()).toEqual(['G', 'A']));
        expect(mockedAppPatch.mock.calls).toEqual([
          ['B', { sortOrder: 0 }],
          ['G', { sortOrder: 1 }],
          ['A', { sortOrder: 2 }],
        ]);
        await waitFor(() => expect(document.activeElement).toBe(nameOf('A')));
      });

      it('a reorder that fails says so and reloads the apps from the server', async () => {
        mockedAppPatch.mockRejectedValue(new Error('offline'));
        vi.mocked(api.apps.list).mockResolvedValue([a0, b1, g2]);
        setup({ mode: 'code', apps: [a0, b1, g2] });
        dragApp('G', 'A', 'top');
        expect(await screen.findByText(/Couldn't reorder the apps/)).toBeInTheDocument();
        expect(api.apps.list).toHaveBeenCalled();
        expect(headingOrder()).toEqual(['A', 'B', 'G']);
      });

      it('headings are not draggable while searching, and the menu has no Move up / Move down', async () => {
        mockedSearch.mockResolvedValue([]);
        const user = setup({ mode: 'code', apps: [a0, b1], chats: [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A' })] });
        await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'sse');
        await waitFor(() => expect(screen.queryByTestId('group-B')).toBeNull());
        expect(nameOf('A')).toHaveAttribute('draggable', 'false');
        await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'App actions' }));
        expect(screen.queryByRole('menuitem', { name: 'Move up' })).toBeNull();
      });
    });

    it("search shows a closed app's matching chat", async () => {
      mockedSearch.mockResolvedValue([]);
      const user = setup({ mode: 'code', apps: [alpha, closed(beta)], chats: [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A' }), makeChat({ id: 'cb', title: 'Beta chat', appId: 'B' })] });
      const search = screen.getByRole('searchbox', { name: 'Search chats' });
      await user.type(search, 'beta');
      await waitFor(() => expect(rowIds('group-B')).toEqual(['cb']));
      expect(screen.queryByTestId('group-A')).toBeNull();
      // Found by the search, not opened: no × on a closed app.
      expect(within(screen.getByTestId('group-heading-B')).queryByRole('button', { name: 'Close Beta' })).toBeNull();
      await user.clear(search);
      await waitFor(() => expect(screen.queryByTestId('group-B')).toBeNull());
      expect(headingOrder()).toEqual(['A']);
    });

    it('no open apps shows the empty line with an All apps link', async () => {
      const user = setup({ mode: 'code', apps: [closed(alpha), closed(beta)], chats: [] });
      const empty = screen.getByTestId('no-open-apps');
      expect(empty).toHaveTextContent('No apps open. Pick one from All apps.');
      expect(screen.queryByText(/An app is a repo folder/)).toBeNull();
      await user.click(within(empty).getByRole('button', { name: 'All apps' }));
      expect(useOtherBenchStore.getState().activeChatId).toBe('apps:all');
    });

    it('with no apps at all, says so as before', () => {
      setup({ mode: 'code', apps: [], chats: [] });
      expect(screen.getByText(/^No apps yet\. An app is a repo folder/)).toBeInTheDocument();
      expect(screen.queryByTestId('no-open-apps')).toBeNull();
    });

    it('the app menu has Close app and no Move to folder…; alone in its folder, Move up / Move down are both off', async () => {
      const user = setup({ mode: 'code', apps: [{ ...alpha, folderId: 'F1' }, beta], appFolders: [makeFolder({ id: 'F1', name: 'Games' })] });
      await user.click(within(screen.getByTestId('group-heading-A')).getByRole('button', { name: 'App actions' }));
      const menu = screen.getByRole('menu', { name: 'App actions' });
      expect(within(menu).getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Rename', 'Edit…', 'Close app', 'Move up', 'Move down', 'Delete…']);
      // Beta sits straight below in the sidebar, but it is unfiled: filing is on the All apps page.
      expect(within(menu).getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
      expect(within(menu).getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
      await user.click(within(menu).getByRole('menuitem', { name: 'Close app' }));
      expect(mockedAppPatch).toHaveBeenCalledWith('A', { open: false });
      await waitFor(() => expect(screen.queryByTestId('group-A')).toBeNull());
      expect(lastToast()).toMatchObject({ text: "Closed Alpha. It's still in All apps." });
    });

    it('there is no + New folder button and no folder heading', () => {
      setup({ mode: 'code', apps: [{ ...alpha, folderId: 'F1' }, beta, gamma], appFolders: [makeFolder({ id: 'F1', name: 'Games' })] });
      expect(screen.queryByRole('button', { name: 'New folder' })).toBeNull();
      expect(screen.queryByTestId('group-heading-folder:F1')).toBeNull();
      // One flat list, in All apps order: the folder's apps first, then the unfiled ones.
      expect(headingOrder()).toEqual(['A', 'B', 'G']);
    });
  });

  describe('app folders (plan 2026-10-25-app-folders)', () => {
    const games = makeFolder({ id: 'F1', name: 'Games', sortOrder: 0 });
    const work = makeFolder({ id: 'F2', name: 'Work', sortOrder: 1 });
    // Games holds Alpha and Beta; Work holds Wiki; Gamma is at the top level, its sortOrder below Alpha's.
    const filed = [
      { ...alpha, folderId: 'F1', sortOrder: 1 },
      { ...beta, folderId: 'F1', sortOrder: 2 },
      makeApp({ id: 'W', name: 'Wiki', folderId: 'F2', sortOrder: 0 }),
      makeApp({ id: 'G', name: 'Gamma', sortOrder: 0 }),
    ];
    const folderChats = [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A' }), makeChat({ id: 'cg', title: 'Gamma chat', appId: 'G' })];

    // Folders themselves are on the All apps page now (plan 2026-11-04-open-apps); a filed app's heading still takes chats.
    const setupFolders = () => setup({ mode: 'code', apps: filed, appFolders: [work, games], chats: folderChats });

    it('dropping a chat on an app heading inside a folder still files the chat in that app', async () => {
      setupFolders();
      const heading = screen.getByTestId('group-heading-A');
      fireEvent.dragOver(heading, { dataTransfer: dataTransfer('cg') });
      expect(heading).toHaveAttribute('data-drop-active', 'true');
      fireEvent.drop(heading, { dataTransfer: dataTransfer('cg') });
      expect(mockedPatch).toHaveBeenCalledWith('cg', { appId: 'A' });
      await waitFor(() => expect(rowIds('group-A').sort()).toEqual(['ca', 'cg']));
    });
  });
});

describe('ChatList Overview switch', () => {
  beforeEach(() => {
    useOtherBenchStore.setState({ overview: null, overviewOpen: false, mode: 'chat' });
  });

  it('has Chat, Code and Overview buttons; Overview shows the count and is pressed when open', async () => {
    useOtherBenchStore.setState({
      overview: { checkedAt: 1, checking: false, githubLogin: null, loginMismatches: [], unreachableMachines: [], total: 4, tiles: [] },
    });
    render(<ChatList />);
    const sw = screen.getByTestId('mode-switch');
    expect(within(sw).getAllByRole('button').map((b) => b.textContent?.replace(/\d+$/, ''))).toEqual(['Chat', 'Code', 'Sets', 'Overview']);
    expect(within(sw).getByTestId('overview-count')).toHaveTextContent('4');
    expect(within(sw).getByRole('button', { name: /^Chat/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.setup().click(within(sw).getByRole('button', { name: /^Overview/ }));
    expect(useOtherBenchStore.getState().overviewOpen).toBe(true);
    expect(within(sw).getByRole('button', { name: /^Overview/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(sw).getByRole('button', { name: /^Chat/ })).toHaveAttribute('aria-pressed', 'false');
  });

  it('no count pill when nothing needs you; the jump list replaces the chat list while open', () => {
    useOtherBenchStore.setState({
      overviewOpen: true,
      overview: { checkedAt: 1, checking: false, githubLogin: null, loginMismatches: [], unreachableMachines: [], total: 0, tiles: [] },
      chats: [makeChat({ id: 'cz', title: 'Zed' })],
    });
    render(<ChatList />);
    expect(screen.queryByTestId('overview-count')).toBeNull();
    expect(screen.queryByTestId('chat-row-cz')).toBeNull();
    expect(screen.getByTestId('overview-jump-list')).toBeInTheDocument();
  });

  it('choosing Chat while the Overview is open closes it', async () => {
    useOtherBenchStore.setState({ overviewOpen: true });
    render(<ChatList />);
    await userEvent.setup().click(within(screen.getByTestId('mode-switch')).getByRole('button', { name: /^Chat/ }));
    expect(useOtherBenchStore.getState().overviewOpen).toBe(false);
  });
});

describe('ChatList undock button (desktop)', () => {
  beforeEach(() => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
    useOtherBenchStore.setState({ overview: null, overviewOpen: false, mode: 'chat', undocked: [] });
  });
  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    useOtherBenchStore.setState({ undocked: [] });
  });

  it('offers nothing for Chat mode, which stays in the main window', () => {
    render(<ChatList />);
    expect(screen.queryByTestId('dock-toggle')).toBeNull();
  });

  it('opens Code, or the Overview while it shows, in a window of its own', async () => {
    const { undock } = await import('../desktop/bridge.js');
    useOtherBenchStore.setState({ mode: 'code' });
    render(<ChatList />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open Code in its own window' }));
    expect(undock).toHaveBeenLastCalledWith('code');
    act(() => useOtherBenchStore.setState({ overviewOpen: true }));
    await user.click(screen.getByRole('button', { name: 'Open the Overview in its own window' }));
    expect(undock).toHaveBeenLastCalledWith('overview');
  });

  it('marks a mode in its own window and leaves it unpressed', () => {
    useOtherBenchStore.setState({ undocked: ['code', 'overview'] });
    render(<ChatList />);
    const sw = screen.getByTestId('mode-switch');
    const code = within(sw).getByRole('button', { name: /^Code/ });
    expect(code).toHaveAttribute('title', 'Code is in its own window');
    expect(code).toHaveAttribute('aria-pressed', 'false');
    expect(within(sw).getByRole('button', { name: /^Overview/ })).toHaveAttribute('title', 'The Overview is in its own window');
    expect(within(sw).getByRole('button', { name: /^Chat/ })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('ChatList Code mode apps-only list (spec 2026-12-01-code-nav-design)', () => {
  const alpha = makeApp({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha' });
  const beta = makeApp({ id: 'B', name: 'Beta', workspaceRoot: '/beta' });

  function setup(over: Partial<ReturnType<typeof useOtherBenchStore.getState>> = {}) {
    setCodeAppsOnly(true);
    useOtherBenchStore.setState({
      mode: 'code',
      apps: [alpha, beta],
      appsLoaded: true,
      chats: [
        makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A', workspaceRoot: '/alpha' }),
        makeChat({ id: 'cb', title: 'Tidy tests', appId: 'A', workspaceRoot: '/alpha', sortOrder: 1 }),
        makeChat({ id: 'cz', title: 'Beta chat', appId: 'B', workspaceRoot: '/beta' }),
      ],
      ...over,
    });
    render(<ChatList />);
    return userEvent.setup();
  }

  it('lists one line per app with its chat count, and no chat rows', () => {
    setup();
    expect(headingOrder()).toEqual(['A', 'B']);
    expect(screen.getByTestId('group-count-A')).toHaveTextContent('2');
    expect(screen.queryByTestId('chat-row-ca')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Collapse Alpha' })).toBeNull();
  });

  it('clicking an app pops its chats out with the filter focused; clicking it again puts them away', async () => {
    const user = setup();
    const alphaRow = screen.getByRole('button', { name: /^Alpha/ });
    await user.click(alphaRow);
    const popout = screen.getByRole('dialog', { name: 'Alpha chats' });
    expect(alphaRow).toHaveAttribute('aria-expanded', 'true');
    expect(within(popout).getByRole('searchbox', { name: 'Find in Alpha' })).toHaveFocus();
    expect(rowIds('app-popout')).toEqual(['cb', 'ca']);
    await user.click(alphaRow);
    expect(screen.queryByRole('dialog', { name: 'Alpha chats' })).toBeNull();
  });

  it('another app switches the pop-out to that app', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.click(screen.getByRole('button', { name: /^Beta/ }));
    expect(screen.queryByRole('dialog', { name: 'Alpha chats' })).toBeNull();
    expect(rowIds('app-popout')).toEqual(['cz']);
  });

  it('the filter narrows the chats by title', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.type(screen.getByRole('searchbox', { name: 'Find in Alpha' }), 'tidy');
    expect(rowIds('app-popout')).toEqual(['cb']);
    await user.clear(screen.getByRole('searchbox', { name: 'Find in Alpha' }));
    await user.type(screen.getByRole('searchbox', { name: 'Find in Alpha' }), 'nothing like it');
    expect(within(screen.getByTestId('app-popout')).getByText('No chats in Alpha match.')).toBeInTheDocument();
  });

  it('picking a chat opens it as a tab, without splitting the layout, and puts the pop-out away', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.click(within(screen.getByTestId('app-popout')).getByText('Tidy tests'));
    const { activeChatId, paneState } = useOtherBenchStore.getState();
    expect(activeChatId).toBe('cb');
    expect(paneState.tabs).toEqual(['cb']);
    expect(paneState.layout).toBe('single');
    expect(screen.queryByTestId('app-popout')).toBeNull();
    // The app of the chat on show is marked in the list.
    expect(screen.getByRole('button', { name: /^Alpha/ })).toHaveAttribute('aria-current', 'true');
  });

  it('Esc puts the pop-out away and focus goes back to the app', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('app-popout')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Alpha/ })).toHaveFocus());
  });

  it('a click outside the sidebar puts it away', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('app-popout')).toBeNull();
  });

  it('App home opens the app page; + New chat creates a chat in the app', async () => {
    mockedCreate.mockResolvedValue(makeChat({ id: 'c-new', title: 'New Chat', appId: 'A', workspaceRoot: '/alpha' }));
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.click(screen.getByRole('button', { name: 'App home' }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('app:A');
    expect(screen.queryByTestId('app-popout')).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.click(screen.getByTestId('app-popout-new-chat-A'));
    expect(mockedCreate).toHaveBeenCalledWith({ appId: 'A' });
  });

  it('Incognito in the pop-out creates an incognito chat in the app and puts the pop-out away', async () => {
    mockedCreate.mockResolvedValue(makeChat({ id: 'c-new', title: 'New Chat', appId: 'A', workspaceRoot: '/alpha', locked: 'incognito-app' }));
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    const button = screen.getByRole('button', { name: 'New incognito chat in Alpha' });
    expect(button).toHaveTextContent('Incognito');
    await user.click(button);
    expect(mockedCreate).toHaveBeenCalledWith({ appId: 'A', incognito: true });
    await waitFor(() => expect(useOtherBenchStore.getState().activeChatId).toBe('c-new'));
    expect(useOtherBenchStore.getState().paneState.tabs).toContain('c-new');
    expect(screen.queryByTestId('app-popout')).toBeNull();
  });

  it('a chat waiting on the user is counted on its app and listed first under Needs you', async () => {
    const user = setup({ appPendingApprovals: { r1: { chatId: 'cb', kind: 'tool' } } as never });
    expect(screen.getByTestId('group-needs-you-A')).toHaveTextContent('1');
    expect(screen.queryByTestId('group-needs-you-B')).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    const needsYou = within(screen.getByTestId('app-popout')).getByRole('region', { name: 'Needs you' });
    expect(within(needsYou).getByTestId('chat-row-cb')).toBeInTheDocument();
  });

  it('a search shows the full list of matches instead', async () => {
    mockedSearch.mockResolvedValue([]);
    const user = setup();
    await user.click(screen.getByRole('button', { name: /^Alpha/ }));
    await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'sse');
    await waitFor(() => expect(rowIds('group-A')).toEqual(['ca']));
    expect(screen.queryByTestId('app-popout')).toBeNull();
  });
});

describe("ChatList draws a tab's chat menu (state/tabMenu.ts)", () => {
  function RenameProbe() {
    return <span data-testid="tab-rename">{useTabRename() ?? 'none'}</span>;
  }

  function setup() {
    setCodeAppsOnly(true);
    useOtherBenchStore.setState({
      mode: 'code',
      apps: [makeApp({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha' })],
      appsLoaded: true,
      chats: [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A' }), makeChat({ id: 'cb', title: 'Tidy tests', appId: 'A' })],
      paneState: { ...DEFAULT_PANE_STATE, tabs: ['ca', 'cb'], panes: ['ca'] },
      activeChatId: 'ca',
    });
    render(
      <>
        <ChatList />
        <RenameProbe />
      </>
    );
    return userEvent.setup();
  }

  const labels = (): (string | null)[] => within(screen.getByRole('menu', { name: 'Chat actions' })).getAllByRole('menuitem').map((i) => i.textContent);

  it("opens the chat's menu where asked, with Close tab, Close other tabs and the pane moves on top and no Go to tab or Move up", () => {
    setup();
    // The chat has no row on show in the apps-only list; its menu still opens.
    expect(screen.queryByTestId('chat-row-ca')).toBeNull();
    act(() => requestTabMenu('ca', { x: 30, y: 20 }));
    const items = labels();
    // From a lone pane a tab can go right or down, which splits the chat area.
    expect(items.slice(0, 7)).toEqual(['Close tab', 'Close other tabs', 'Move right', 'Move down', 'Save these tabs as a set', expect.stringMatching(/^Add to set…/), 'Rename']);
    expect(items).toEqual(expect.arrayContaining(['Pin', 'Archive', 'Delete…']));
    expect(items).not.toContain('Go to tab');
    expect(items).not.toContain('Move up');
  });

  it('Close tab and Close other tabs close tabs', async () => {
    const user = setup();
    act(() => requestTabMenu('ca', { x: 0, y: 0 }));
    await user.click(screen.getByRole('menuitem', { name: 'Close other tabs' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['ca']);
    act(() => requestTabMenu('ca', { x: 0, y: 0 }));
    expect(screen.getByRole('menuitem', { name: 'Close other tabs' })).toBeDisabled();
    await user.click(screen.getByRole('menuitem', { name: 'Close tab' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual([]);
  });

  it('Archive closes the tab too, and the pane takes the next tab', async () => {
    const user = setup();
    mockedPatch.mockImplementation(async (id, body) => ({ ...useOtherBenchStore.getState().chats.find((c) => c.id === id)!, ...body }) as Chat);
    act(() => requestTabMenu('ca', { x: 0, y: 0 }));
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    await waitFor(() => expect(useOtherBenchStore.getState().paneState).toMatchObject({ tabs: ['cb'], panes: ['cb'] }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('cb');
  });

  it('Archive leaves the tab open when it fails', async () => {
    const user = setup();
    mockedPatch.mockRejectedValue(new Error('no'));
    act(() => requestTabMenu('ca', { x: 0, y: 0 }));
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    await screen.findByText(/Couldn't archive the chat/);
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['ca', 'cb']);
  });

  it('Archive archives the chat; Delete… asks first', async () => {
    const user = setup();
    act(() => requestTabMenu('cb', { x: 0, y: 0 }));
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledWith('cb', { archivedAt: expect.any(Number) }));
    act(() => requestTabMenu('ca', { x: 0, y: 0 }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent("Delete 'Fix SSE'?");
  });

  it('Rename hands the rename to the tab', async () => {
    const user = setup();
    act(() => requestTabMenu('ca', { x: 0, y: 0 }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(screen.getByTestId('tab-rename')).toHaveTextContent('ca');
  });

  it("a row's own menu is unchanged", async () => {
    setCodeAppsOnly(false);
    useOtherBenchStore.setState({ mode: 'code', apps: [makeApp({ id: 'A', name: 'Alpha' })], appsLoaded: true, chats: [makeChat({ id: 'ca', title: 'Fix SSE', appId: 'A' })] });
    render(<ChatList />);
    fireEvent.contextMenu(within(screen.getByTestId('chat-row-ca')).getByRole('button', { name: /Fix SSE/ }));
    const items = labels();
    expect(items[0]).toBe('Open in new tab');
    expect(items).not.toContain('Close tab');
  });
});

describe('ChatList lights the app or project of a hovered tab (state/tabHover.ts)', () => {
  it("lights the app's line, in the apps-only list and the full one, and lets go when the pointer leaves", () => {
    setCodeAppsOnly(true);
    useOtherBenchStore.setState({ mode: 'code', apps: [makeApp({ id: 'A', name: 'Alpha' }), makeApp({ id: 'B', name: 'Beta' })], appsLoaded: true, chats: [makeChat({ id: 'ca', appId: 'A' })] });
    render(<ChatList />);
    expect(screen.getByTestId('group-heading-A')).not.toHaveAttribute('data-tab-hover');
    act(() => setHoveredTabOwner('app:A'));
    expect(screen.getByTestId('group-heading-A')).toHaveAttribute('data-tab-hover', 'true');
    expect(screen.getByTestId('group-heading-B')).not.toHaveAttribute('data-tab-hover');
    act(() => setCodeAppsOnly(false));
    expect(screen.getByTestId('group-heading-A')).toHaveAttribute('data-tab-hover', 'true');
    act(() => setHoveredTabOwner(null));
    expect(screen.getByTestId('group-heading-A')).not.toHaveAttribute('data-tab-hover');
  });

  it("lights a chat's project in Chat mode", () => {
    useOtherBenchStore.setState({ projects: [makeProject({ id: 'p-a', name: 'Planning' })], chats: [makeChat({ id: 'cp', projectId: 'p-a' })] });
    render(<ChatList />);
    act(() => setHoveredTabOwner('project:p-a'));
    expect(screen.getByTestId('group-heading-p-a')).toHaveAttribute('data-tab-hover', 'true');
    expect(screen.getByTestId(`group-heading-${NO_PROJECT_KEY}`)).not.toHaveAttribute('data-tab-hover');
  });
});
