import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import { DEFAULT_PANE_STATE } from '../state/panes.js';
import { ALL_APPS_TAB_ID } from '../state/allAppsTab.js';
import { appTabId } from '../state/appTab.js';
import { projectTabId } from '../state/projectTab.js';
import { useOtherBenchStore } from '../state/store.js';
import { CHAT_DRAG_MIME } from './sidebar/ChatRow.js';
import { TAB_DRAG_MIME, TabBar } from './TabBar.js';
import { viewTabId } from '../viewer/items.js';

function chat(id: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
    projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

/** `ids` as tabs, the last on show in the one pane. */
function openTabs(...ids: string[]): void {
  useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: ids, panes: [ids.at(-1)!] }, activeChatId: ids.at(-1)! });
}

const tabNames = (): string[] => within(screen.getByRole('tablist')).getAllByRole('tab').map((t) => t.getAttribute('title') ?? '');

/** A fake DataTransfer: jsdom has none. */
function dataTransfer(type: string, value: string) {
  return { types: [type], getData: (t: string) => (t === type ? value : ''), setData: () => {}, dropEffect: 'none', effectAllowed: 'all' };
}

beforeEach(() => {
  window.localStorage.clear();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ chats: [chat('a', { projectId: 'p1' }), chat('b', { projectId: 'p2' }), chat('c')], paneState: DEFAULT_PANE_STATE, activeChatId: null });
});

afterEach(cleanup);

describe('TabBar (#824)', () => {
  it('marks the tab of a chat in a pinned pane', () => {
    useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, layout: 'columns-2', tabs: ['a', 'b'], panes: ['a', 'b'], pinned: [0] }, activeChatId: 'a' });
    render(<TabBar narrow={false} />);
    expect(screen.getByTestId('tab-pinned-a')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-pinned-b')).not.toBeInTheDocument();
  });

  it('with no tabs it still shows, for the layout picker and as a drop target, but not on a narrow screen; opening a tab opens the chat', () => {
    const { rerender } = render(<TabBar narrow={true} />);
    expect(screen.queryByTestId('tab-bar')).not.toBeInTheDocument();
    rerender(<TabBar narrow={false} />);
    expect(screen.getByRole('button', { name: 'Layout: One chat' })).toBeInTheDocument();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    useOtherBenchStore.getState().openTab('b');
    rerender(<TabBar narrow={false} />);
    expect(tabNames()).toEqual(['Chat b']);
    expect(useOtherBenchStore.getState().activeChatId).toBe('b');
  });

  it('a sidebar click shows a chat without making it a tab, as a preview at the end; clicking a tab shows that chat', async () => {
    openTabs('a', 'b');
    useOtherBenchStore.getState().setActiveChatId('c');
    const user = userEvent.setup();
    render(<TabBar narrow={false} />);
    expect(tabNames()).toEqual(['Chat a', 'Chat b', expect.stringMatching(/^Chat c \(not kept as a tab/)]);
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['a', 'b']);
    expect(screen.getByTestId('tab-c')).toHaveAttribute('data-preview', 'true');
    expect(screen.queryByRole('button', { name: 'Close tab Chat c' })).toBeNull();
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true']);
    await user.click(screen.getByRole('tab', { name: 'Chat a' }));
    expect(useOtherBenchStore.getState().activeChatId).toBe('a');
    // The cursor goes on to the chat's message box.
    expect(useOtherBenchStore.getState().composerFocus).toBe('a');
  });

  it('a tab reached with the arrow keys, or a tab that is not a chat, asks nothing of the message box', async () => {
    const home = projectTabId('p1');
    openTabs('a', 'b', home);
    useOtherBenchStore.getState().setActiveChatId('a');
    const user = userEvent.setup();
    render(<TabBar narrow={false} />);
    screen.getByRole('tab', { name: 'Chat a' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(useOtherBenchStore.getState().activeChatId).toBe('b');
    await user.click(screen.getAllByRole('tab')[2]!);
    expect(useOtherBenchStore.getState().activeChatId).toBe(home);
    expect(useOtherBenchStore.getState().composerFocus).toBeNull();
  });

  it('closing a tab takes its chat out of the pane, showing the next tab instead', async () => {
    openTabs('a', 'b');
    const user = userEvent.setup();
    render(<TabBar narrow={false} />);
    await user.click(screen.getByRole('button', { name: 'Close tab Chat b' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['a']);
    expect(useOtherBenchStore.getState().activeChatId).toBe('a');
    await user.click(screen.getByRole('button', { name: 'Close tab Chat a' }));
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual([]);
    expect(useOtherBenchStore.getState().activeChatId).toBeNull();
  });

  it('switching layout keeps the tab bar, numbers tabs by pane, and fills new panes with tabs', async () => {
    openTabs('a', 'b');
    const user = userEvent.setup();
    render(<TabBar narrow={false} />);
    await user.click(screen.getByRole('button', { name: 'Layout: One chat' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Two side by side' }));
    expect(screen.queryByRole('menu', { name: 'Layout' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Layout: Two side by side' })).toBeInTheDocument();
    expect(useOtherBenchStore.getState().paneState.panes).toEqual(['b', 'a']);
    expect(screen.getByTestId('tab-pane-b')).toHaveTextContent('1');
    expect(screen.getByTestId('tab-pane-a')).toHaveTextContent('2');
  });

  it('offers no layouts in a narrow window', () => {
    useOtherBenchStore.getState().openTab('a');
    render(<TabBar narrow />);
    expect(screen.queryByRole('button', { name: /^Layout/ })).not.toBeInTheDocument();
  });

  it('picks the layout from one dropdown that lists every layout and ticks the current one', async () => {
    useOtherBenchStore.getState().openTab('a');
    const user = userEvent.setup();
    render(<TabBar narrow={false} />);
    const button = screen.getByRole('button', { name: 'Layout: One chat' });
    expect(button).toHaveAttribute('aria-haspopup', 'menu');
    expect(screen.getAllByRole('button').filter((b) => /side by side|stacked|grid/i.test(b.getAttribute('aria-label') ?? ''))).toEqual([]);
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const items = screen.getAllByRole('menuitemradio');
    expect(items.map((i) => i.textContent.replace('✓', '').trim())).toEqual(['One chat', 'Two side by side', 'Two stacked', 'Three side by side', 'One big, two stacked', 'Four in a grid']);
    expect(screen.getByRole('menuitemradio', { name: 'One chat' })).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Layout' })).toBeNull();
    expect(button).toHaveFocus();
  });

  it('says in a word what a tab is doing, or what it wants', () => {
    openTabs('a', 'b');
    useOtherBenchStore.setState({ appRunningTurns: { m1: 'a' }, appPendingApprovals: { r1: { chatId: 'b', messageId: 'm2', requestId: 'r1', toolName: 'Write' } } });
    render(<TabBar narrow={false} />);
    expect(screen.getByTestId('tab-status-a')).toHaveTextContent('Replying');
    expect(screen.getByTestId('tab-status-b')).toHaveTextContent('Approve');
  });

  it('says Answer on a tab when its reply asks a question', () => {
    useOtherBenchStore.getState().openTab('a');
    useOtherBenchStore.setState({ appPendingApprovals: { a1: { chatId: 'a', messageId: 'm1', requestId: 'a1', toolName: 'ask_user', kind: 'question' } } });
    render(<TabBar narrow={false} />);
    expect(screen.getByTestId('tab-status-a')).toHaveTextContent('Answer');
  });

  it('a chat dragged from the sidebar onto a tab opens as a tab there; a dragged tab moves', () => {
    openTabs('a', 'b');
    render(<TabBar narrow={false} />);
    fireEvent.drop(screen.getByTestId('tab-a'), { dataTransfer: dataTransfer(CHAT_DRAG_MIME, 'c') });
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['c', 'a', 'b']);
    const drop = createEvent.drop(screen.getByTestId('tab-bar'), { dataTransfer: dataTransfer(TAB_DRAG_MIME, 'c') });
    fireEvent(screen.getByTestId('tab-bar'), drop);
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['a', 'b', 'c']);
  });

  it('arrow keys move between tabs and Delete closes the focused one', async () => {
    openTabs('a', 'b', 'c');
    useOtherBenchStore.getState().setActiveChatId('a');
    const user = userEvent.setup();
    render(<TabBar narrow={false} />);
    screen.getByRole('tab', { name: 'Chat a' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(useOtherBenchStore.getState().activeChatId).toBe('b');
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Chat b' })).toHaveFocus());
    await user.keyboard('{Delete}');
    expect(useOtherBenchStore.getState().paneState.tabs).toEqual(['a', 'c']);
  });

  it("shows a viewer tab by its file's name", () => {
    const view = viewTabId('chat-1', { kind: 'file', path: 'C:\\ws\\notes.md' });
    useOtherBenchStore.setState({ paneState: { ...useOtherBenchStore.getState().paneState, tabs: [view] } });
    render(<TabBar narrow={false} />);
    expect(screen.getByRole('tab', { name: 'notes.md' })).toBeInTheDocument();
  });

  it('names the tab strip for any kind of tab, and says what closing each kind leaves behind', () => {
    useOtherBenchStore.getState().setProjects([{ id: 'p1', name: 'Alpha', description: '', instructions: '', workspace: null, defaultProfileId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 }]);
    useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: ['a', projectTabId('p1')], panes: ['a'] }, activeChatId: 'a' });
    render(<TabBar narrow={false} />);
    expect(screen.getByRole('tablist', { name: 'Open tabs' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close tab Chat a' })).toHaveAttribute('title', 'Close tab (the chat stays in the sidebar)');
    expect(screen.getByRole('button', { name: 'Close tab Alpha' })).toHaveAttribute('title', 'Close tab (the project stays in the sidebar)');
  });

  it('labels a project tab Loading… until the project list arrives', () => {
    useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: [projectTabId('p1')], panes: [projectTabId('p1')] }, activeChatId: projectTabId('p1') });
    render(<TabBar narrow={false} />);
    expect(screen.getByRole('tab', { name: /Loading…/ })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Missing project/ })).toBeNull();
  });

  it('labels a project tab with the project name, or Missing project, with no status', () => {
    useOtherBenchStore.getState().setProjects([{ id: 'p1', name: 'Alpha', description: '', instructions: '', workspace: null, defaultProfileId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 }]);
    useOtherBenchStore.setState({
      paneState: { ...DEFAULT_PANE_STATE, tabs: [projectTabId('p1'), projectTabId('gone')], panes: [projectTabId('p1')] },
      activeChatId: projectTabId('p1'),
      appRunningTurns: { m1: projectTabId('p1') },
    });
    render(<TabBar narrow={false} />);
    expect(screen.getByRole('tab', { name: /Alpha/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Missing project/ })).toBeInTheDocument();
    expect(screen.queryByTestId(`tab-status-${projectTabId('p1')}`)).toBeNull();
  });

  it('labels an app tab with the app name, Loading… before the list arrives, or Missing app after (spec 2026-10-20-code-tab-design)', () => {
    useOtherBenchStore.setState({ mode: 'code', paneState: { ...DEFAULT_PANE_STATE, tabs: [appTabId('a1'), appTabId('gone')], panes: [appTabId('a1')] }, activeChatId: appTabId('a1') });
    const { rerender } = render(<TabBar narrow={false} />);
    expect(screen.getAllByRole('tab', { name: /Loading…/ })).toHaveLength(2);
    useOtherBenchStore.getState().setApps([{ id: 'a1', name: 'OtherBench', workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 }]);
    useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: [appTabId('a1'), appTabId('gone')], panes: [appTabId('a1')] }, activeChatId: appTabId('a1') });
    rerender(<TabBar narrow={false} />);
    expect(screen.getByRole('tab', { name: /OtherBench/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Missing app/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close tab OtherBench' })).toHaveAttribute('title', 'Close tab (the app stays in the sidebar)');
  });

  it("names a chat's app in small text over its title, and a file from it; other tabs keep a blank line so all stay one height", () => {
    const app = { id: 'app1', name: 'OtherBench', workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 };
    useOtherBenchStore.setState({ chats: [chat('a', { appId: 'app1' }), chat('b', { projectId: 'p1' })], apps: [app], appsLoaded: true });
    const view = viewTabId('a', { kind: 'file', path: 'C:\\ws\\notes.md' });
    openTabs('a', 'b', appTabId('app1'), view);
    const { rerender } = render(<TabBar narrow={false} />);
    expect(screen.getByTestId('tab-app-a')).toHaveTextContent('OtherBench');
    expect(screen.getByTestId(`tab-app-${view}`)).toHaveTextContent('OtherBench');
    // The tab is still named by its title alone.
    expect(screen.getByRole('tab', { name: 'Chat a' })).toBeInTheDocument();
    // The project chat and the app's own page (already named for it) get the line, empty.
    expect(screen.getByTestId('tab-app-b').textContent?.trim()).toBe('');
    expect(screen.getByTestId(`tab-app-${appTabId('app1')}`).textContent?.trim()).toBe('');
    // With no chat from an app open, no tab has the line.
    openTabs('b');
    rerender(<TabBar narrow={false} />);
    expect(screen.queryByTestId('tab-app-b')).not.toBeInTheDocument();
  });

  it('labels the All apps tab "All apps" (plan 2026-11-04-open-apps)', () => {
    useOtherBenchStore.setState({ mode: 'code', paneState: { ...DEFAULT_PANE_STATE, tabs: [ALL_APPS_TAB_ID], panes: [ALL_APPS_TAB_ID] }, activeChatId: ALL_APPS_TAB_ID });
    render(<TabBar narrow={false} />);
    expect(screen.getByRole('tab', { name: /All apps/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close tab All apps' })).toHaveAttribute('title', 'Close tab (All apps stays in the sidebar)');
  });
});

describe('TabBar tints (spec 2026-11-29-tab-tints-design)', () => {
  const tint = (id: string): string | null => screen.getByTestId(`tab-${id}`).getAttribute('data-tint');

  it('tints a tab by its app, else its project, and leaves the rest plain', () => {
    useOtherBenchStore.setState({ chats: [chat('a', { projectId: 'p1', appId: 'app1' }), chat('b', { projectId: 'p1' }), chat('c')] });
    const view = viewTabId('a', { kind: 'file', path: 'C:\\ws\\notes.md' });
    openTabs('a', 'b', 'c', appTabId('app1'), projectTabId('p1'), ALL_APPS_TAB_ID, view);
    render(<TabBar narrow={false} />);
    expect(tint('a')).not.toBeNull();
    expect(tint('a')).toBe(tint(appTabId('app1')));
    expect(tint('b')).not.toBeNull();
    expect(tint('b')).toBe(tint(projectTabId('p1')));
    expect(tint('c')).toBeNull();
    expect(tint(ALL_APPS_TAB_ID)).toBeNull();
    expect(tint(view)).toBeNull();
  });

  it('marks only the open tab as open', () => {
    openTabs('a', 'b');
    render(<TabBar narrow={false} />);
    expect(screen.getByTestId('tab-b')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('tab-a')).not.toHaveAttribute('data-active');
  });

  it('puts an icon on file, app and project tabs, none on a chat or All apps', () => {
    const view = viewTabId('a', { kind: 'file', path: 'C:\\ws\\notes.md' });
    openTabs('a', appTabId('app1'), projectTabId('p1'), ALL_APPS_TAB_ID, view);
    render(<TabBar narrow={false} />);
    expect(screen.getByTestId(`tab-kind-${appTabId('app1')}`)).toBeInTheDocument();
    expect(screen.getByTestId(`tab-kind-${projectTabId('p1')}`)).toBeInTheDocument();
    expect(screen.getByTestId(`tab-kind-${view}`)).toBeInTheDocument();
    expect(screen.queryByTestId('tab-kind-a')).not.toBeInTheDocument();
    expect(screen.queryByTestId(`tab-kind-${ALL_APPS_TAB_ID}`)).not.toBeInTheDocument();
  });

  it('a tab for a missing app still shows, tinted from its id', () => {
    useOtherBenchStore.setState({ apps: [], appsLoaded: true });
    openTabs(appTabId('gone'));
    render(<TabBar narrow={false} />);
    expect(screen.getByRole('tab', { name: /Missing app/ })).toBeInTheDocument();
    expect(tint(appTabId('gone'))).not.toBeNull();
  });

  it('keeps the drop marker on the open tab', () => {
    openTabs('a', 'b');
    render(<TabBar narrow={false} />);
    fireEvent.dragOver(screen.getByTestId('tab-b'), { dataTransfer: dataTransfer(TAB_DRAG_MIME, 'a') });
    const tab = screen.getByTestId('tab-b');
    expect(tab).toHaveAttribute('data-drop-before', 'true');
    expect(tab).toHaveAttribute('data-active', 'true');
    expect(tab.className).toContain('shadow-[inset_2px_0_0_var(--accent)]');
  });
});
