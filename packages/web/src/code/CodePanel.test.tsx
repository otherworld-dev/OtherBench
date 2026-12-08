import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';

vi.mock('../panes/Inspector.js', () => ({
  Inspector: ({ chat }: { chat: Chat | null }) => <div data-testid="inspector-stub">{chat?.id ?? 'none'}</div>,
}));
vi.mock('./IssuesTab.js', () => ({ IssuesTab: ({ app, owner }: { app: App; owner: string }) => <div data-testid="issues-stub" data-owner={owner}>{app.id}</div> }));
vi.mock('./GitTab.js', () => ({
  GitTab: ({ app, owner, showIssues, onShownIssues }: { app: App; owner: string; showIssues?: boolean; onShownIssues?: () => void }) => (
    <button type="button" data-testid="git-stub" data-owner={owner} data-show-issues={String(showIssues === true)} onClick={() => onShownIssues?.()}>
      {app.id}
    </button>
  ),
}));
vi.mock('./terminal/TerminalTab.js', () => ({ TerminalTab: ({ app }: { app: App }) => <div data-testid="terminal-stub">{app.id}</div> }));
const terminalStatus = vi.hoisted(() => ({ value: null as null | { available: boolean; shells: never[] } }));
vi.mock('./terminal/status.js', () => ({ useTerminalStatus: () => terminalStatus.value }));
vi.mock('./DeckTab.js', () => ({ DeckTab: ({ owner }: { app: App; owner: string }) => <div data-testid="deck-stub" data-owner={owner} /> }));
vi.mock('./WikiTab.js', () => ({ WikiTab: ({ owner }: { app: App; owner: string }) => <div data-testid="wiki-stub" data-owner={owner} /> }));
vi.mock('./LinksTab.js', () => ({ LinksTab: ({ app }: { app: App }) => <div data-testid="links-stub">{app.id}</div> }));
vi.mock('./FilesTab.js', () => ({ FilesTab: ({ app, chatId }: { app: App; chatId: string | null }) => <div data-testid="files-stub">{`${app.id}:${chatId ?? 'none'}`}</div> }));

import { appTabId } from '../state/appTab.js';
import { useFeatures } from '../state/features.js';
import { DEFAULT_PANE_STATE } from '../state/panes.js';
import { useOtherBenchStore } from '../state/store.js';
import { openApp } from '../overview/openFromOverview.js';
import { CodePanel } from './CodePanel.js';
import { useGitTab } from './git/gitTabState.js';

const app = (id: string): App => ({ id, name: `App ${id}`, workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 });
const chat = (id: string, appId: string | null): Chat => ({
  id, title: `Chat ${id}`, profileId: 'prof', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
  projectId: null, appId, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1,
});

function focus(id: string | null): void {
  useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: id ? [id] : [], panes: [id] }, activeChatId: id });
}

beforeEach(() => {
  terminalStatus.value = null;
  window.localStorage.clear();
  useFeatures.setState({ github: true, nextcloud: true, chatAgenda: false, gitTab: false, deck: true, wiki: true, links: true });
  useGitTab.setState({ views: {}, issuesRequested: false });
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ mode: 'code', apps: [app('a1'), app('a2')], appsLoaded: true, chats: [chat('c1', 'a2')] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CodePanel', () => {
  describe('with the Git tab on (spec 2026-12-08-git-tab-design)', () => {
    beforeEach(() => useFeatures.setState({ gitTab: true }));

    it('has Git in the place of Issues', () => {
      useOtherBenchStore.setState({ codePanelTab: 'git' });
      focus('c1');
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      const labels = screen.getAllByRole('tab').map((t) => t.textContent);
      expect(labels[0]).toBe('Git');
      expect(labels).not.toContain('Issues');
      expect(screen.getByTestId('git-stub')).toHaveTextContent('a2');
      expect(screen.getByTestId('git-stub')).toHaveAttribute('data-owner', 'c1');
      expect(screen.getByTestId('git-stub')).toHaveAttribute('data-show-issues', 'false');
    });

    it('a saved or default Issues tab is the Git tab, opened where it was left, not on Issues', () => {
      useOtherBenchStore.setState({ codePanelTab: 'issues' });
      focus(appTabId('a1'));
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.getByRole('tab', { name: 'Git' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('git-stub')).toHaveAttribute('data-show-issues', 'false');
    });

    it('the Overview asking for an app’s issues opens the Git tab on its Issues view, once', async () => {
      openApp('a1');
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.getByRole('tab', { name: 'Git' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('git-stub')).toHaveAttribute('data-show-issues', 'true');
      // The tab says it has shown them, and the request is spent.
      await userEvent.click(screen.getByTestId('git-stub'));
      expect(screen.getByTestId('git-stub')).toHaveAttribute('data-show-issues', 'false');
    });

    it('stays when GitHub is turned off, since its local views need no GitHub', () => {
      useFeatures.setState({ github: false });
      useOtherBenchStore.setState({ codePanelTab: 'git' });
      focus(appTabId('a1'));
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.getByRole('tab', { name: 'Git' })).toHaveAttribute('aria-selected', 'true');
    });

    it('sits beside the Nextcloud tab, which still opens its parts', async () => {
      useOtherBenchStore.setState({ codePanelTab: 'git' });
      focus(appTabId('a1'));
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      await userEvent.click(screen.getByRole('tab', { name: 'Nextcloud' }));
      expect(screen.getByTestId('deck-stub')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('tab', { name: 'Git' }));
      expect(screen.getByTestId('git-stub')).toBeInTheDocument();
    });
  });

  it('with the Git tab off, a saved Git tab shows Issues and there is no Git tab', () => {
    useOtherBenchStore.setState({ codePanelTab: 'git' });
    focus(appTabId('a1'));
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.queryByRole('tab', { name: 'Git' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Issues' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('issues-stub')).toBeInTheDocument();
  });

  it('puts the Agenda tab first only while the chat agenda is on, and shows the focused chat agenda', async () => {
    focus('c1');
    const { unmount } = render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.queryByRole('tab', { name: 'Agenda' })).toBeNull();
    unmount();
    useFeatures.setState({ chatAgenda: true });
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveTextContent('Agenda');
    await userEvent.click(tabs[0]!);
    expect(screen.getByTestId('chat-agenda-empty')).toHaveTextContent('No agenda yet.');
  });

  it('opens on the saved tab', () => {
    useOtherBenchStore.setState({ codePanelTab: 'files' });
    focus(appTabId('a1'));
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('files-stub')).toHaveTextContent('a1:none');
  });

  it('gives the open tab the accent line and no other tab (spec 2026-11-29-tab-tints-design)', () => {
    useOtherBenchStore.setState({ codePanelTab: 'files' });
    focus(appTabId('a1'));
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    const files = screen.getByRole('tab', { name: 'Files' });
    expect(files.className).toContain('border-t-[var(--accent)]');
    const others = screen.getAllByRole('tab').filter((t) => t !== files);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((t) => !t.className.includes('--accent'))).toBe(true);
  });

  it("follows the focused app chat's app, and the Chat tab holds the Inspector for that chat", async () => {
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getByTestId('issues-stub')).toHaveTextContent('a2');
    // The chat's own Issues view.
    expect(screen.getByTestId('issues-stub')).toHaveAttribute('data-owner', 'c1');
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.getByTestId('inspector-stub')).toHaveTextContent('c1');
    expect(useOtherBenchStore.getState().codePanelTab).toBe('chat');
  });

  it('shows one Nextcloud tab, then Notes, in order', () => {
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Issues', 'Nextcloud', 'Notes', 'Files', 'Chat']);
  });

  it('the Nextcloud tab switches between Deck, Wiki and Links, and comes back to the last one used', async () => {
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Nextcloud' }));
    expect(screen.getByTestId('deck-stub')).toHaveAttribute('data-owner', 'c1');
    expect(screen.getByTestId('nextcloud-part-deck')).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByTestId('nextcloud-part-wiki'));
    expect(screen.getByTestId('wiki-stub')).toHaveAttribute('data-owner', 'c1');
    expect(screen.getByRole('tab', { name: 'Nextcloud' })).toHaveAttribute('aria-selected', 'true');
    expect(useOtherBenchStore.getState().codePanelTab).toBe('wiki');
    await user.click(screen.getByRole('tab', { name: 'Files' }));
    await user.click(screen.getByRole('tab', { name: 'Nextcloud' }));
    expect(screen.getByTestId('wiki-stub')).toBeInTheDocument();
    await user.click(screen.getByTestId('nextcloud-part-links'));
    expect(screen.getByTestId('links-stub')).toHaveTextContent('a2');
  });

  it('the switcher shows only the parts that are on, none with one part, and a saved part that is off shows the first one on', () => {
    useFeatures.setState({ wiki: false });
    useOtherBenchStore.setState({ codePanelTab: 'wiki' });
    focus('c1');
    const { unmount } = render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Nextcloud' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('deck-stub')).toBeInTheDocument();
    expect(screen.getByTestId('nextcloud-part-links')).toBeInTheDocument();
    expect(screen.queryByTestId('nextcloud-part-wiki')).toBeNull();
    unmount();
    useFeatures.setState({ deck: false });
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getByTestId('links-stub')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Nextcloud' })).toBeNull();
  });

  it('with Deck, Wiki and Links all off there is no Nextcloud tab, and a saved Deck tab shows Files', () => {
    useFeatures.setState({ deck: false, wiki: false, links: false });
    useOtherBenchStore.setState({ codePanelTab: 'deck' });
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Issues', 'Notes', 'Files', 'Chat']);
    expect(screen.getByTestId('files-stub')).toBeInTheDocument();
  });

  it('leaves out Issues while GitHub is off, and a saved Issues tab shows Files', () => {
    useFeatures.setState({ github: false });
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Nextcloud', 'Notes', 'Files', 'Chat']);
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('issues-stub')).toBeNull();
  });

  it('leaves out the Nextcloud tab while Nextcloud is off (Notes stays), and a saved Deck tab shows Files', () => {
    useFeatures.setState({ nextcloud: false });
    useOtherBenchStore.setState({ codePanelTab: 'deck' });
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Issues', 'Notes', 'Files', 'Chat']);
    expect(screen.getByTestId('files-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('deck-stub')).toBeNull();
  });

  it("the strip clips its measuring row, and a long app name can't crowd the tabs", () => {
    useOtherBenchStore.setState({ apps: [app('a1'), { ...app('a2'), name: 'A very long app name that would push every tab into More tabs' }] });
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getByRole('tablist').parentElement).toHaveClass('overflow-hidden');
    const name = screen.getByTestId('code-panel-app-name');
    expect(name).toHaveClass('max-w-[25%]', 'truncate');
    expect(name).toHaveAttribute('title', 'A very long app name that would push every tab into More tabs');
    for (const t of screen.getAllByRole('tab')) expect(t).toHaveClass('px-2');
  });

  it('a saved deck tab renders the Deck tab with the chat as owner', () => {
    useOtherBenchStore.setState({ codePanelTab: 'deck' });
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getByTestId('deck-stub')).toHaveAttribute('data-owner', 'c1');
  });

  it('the Files tab gets the focused app chat', async () => {
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Files' }));
    expect(screen.getByTestId('files-stub')).toHaveTextContent('a2:c1');
  });

  it('with no app in the focused pane it asks for one', () => {
    focus(null);
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.getByTestId('code-panel-empty')).toHaveTextContent('Pick an app or a chat');
    expect(screen.queryByTestId('issues-stub')).not.toBeInTheDocument();
  });

  it('collapses to a strip that expands it', async () => {
    const toggle = vi.fn();
    focus(appTabId('a1'));
    const { rerender } = render(<CodePanel collapsed={true} onToggleCollapsed={toggle} />);
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Expand code panel' }));
    expect(toggle).toHaveBeenCalledTimes(1);
    rerender(<CodePanel collapsed={false} onToggleCollapsed={toggle} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Collapse code panel' }));
    expect(toggle).toHaveBeenCalledTimes(2);
  });

  it('no Terminal tab when terminals are unavailable, and a saved Terminal tab shows Issues', () => {
    terminalStatus.value = { available: false, shells: [] };
    useOtherBenchStore.setState({ codePanelTab: 'terminal' });
    focus(appTabId('a1'));
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    expect(screen.queryByRole('tab', { name: 'Terminal' })).not.toBeInTheDocument();
    expect(screen.getByTestId('issues-stub')).toHaveTextContent('a1');
    expect(screen.getByTestId('issues-stub')).toHaveAttribute('data-owner', appTabId('a1'));
  });

  it('a Terminal tab when terminals are available, holding the focused app', async () => {
    terminalStatus.value = { available: true, shells: [] };
    focus('c1');
    render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Terminal' }));
    expect(screen.getByTestId('terminal-stub')).toHaveTextContent('a2');
    expect(useOtherBenchStore.getState().codePanelTab).toBe('terminal');
  });

  describe('split into halves (spec 2026-12-08-terminal-placement-design)', () => {
    it('shows no bottom half until ⬓ opens one, on Terminal by default, and ✕ hides it', async () => {
      terminalStatus.value = { available: true, shells: [] };
      useOtherBenchStore.setState({ codePanelTab: 'files' });
      focus('c1');
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.queryByTestId('code-panel-lower')).toBeNull();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Show bottom half' }));
      expect(screen.getByTestId('code-panel-lower-tab-terminal')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('files-stub')).toBeInTheDocument();
      expect(screen.getByTestId('terminal-stub')).toHaveTextContent('a2');
      expect(screen.getByRole('separator', { name: 'Resize panel halves' })).toBeInTheDocument();
      await user.click(screen.getAllByRole('button', { name: 'Hide bottom half' }).at(-1)!);
      expect(screen.queryByTestId('code-panel-lower')).toBeNull();
      expect(useOtherBenchStore.getState().codePanelLayout.split).toBe(false);
    });

    it('opening the bottom half under a top Terminal saves the tab it shows, so nothing thinks the terminal is below', async () => {
      terminalStatus.value = { available: true, shells: [] };
      useOtherBenchStore.setState({ codePanelTab: 'terminal' });
      focus('c1');
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Show bottom half' }));
      expect(screen.getByTestId('code-panel-lower-tab-issues')).toHaveAttribute('aria-selected', 'true');
      expect(useOtherBenchStore.getState().codePanelLayout.lower).toBe('issues');
    });

    it("without terminals the bottom half opens on the first tab the top isn't showing", async () => {
      useOtherBenchStore.setState({ codePanelTab: 'issues' });
      focus(appTabId('a1'));
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Show bottom half' }));
      expect(screen.getByTestId('code-panel-lower-tab-nextcloud')).toHaveAttribute('aria-selected', 'true');
    });

    it('a saved bottom Issues tab is the Git tab while that is on, and never sits beside it in the top', () => {
      useFeatures.setState({ gitTab: true });
      useOtherBenchStore.setState({ codePanelTab: 'files', codePanelLayout: { ...useOtherBenchStore.getState().codePanelLayout, split: true, lower: 'issues' } });
      focus(appTabId('a1'));
      const { unmount } = render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.getByTestId('code-panel-lower-tab-git')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('git-stub')).toHaveTextContent('a1');
      unmount();
      useOtherBenchStore.setState({ codePanelTab: 'issues' });
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.getByTestId('code-panel-tab-git')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getAllByTestId('git-stub')).toHaveLength(1);
    });

    it("the Nextcloud tab's switcher in the bottom half changes that half's part, and the top keeps its tab", async () => {
      useOtherBenchStore.setState({ codePanelTab: 'issues', codePanelLayout: { ...useOtherBenchStore.getState().codePanelLayout, split: true, lower: 'deck' } });
      focus(appTabId('a1'));
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.getByTestId('deck-stub')).toBeInTheDocument();
      await userEvent.setup().click(screen.getByTestId('nextcloud-part-wiki'));
      expect(screen.getByTestId('wiki-stub')).toBeInTheDocument();
      const s = useOtherBenchStore.getState();
      expect(s.codePanelTab).toBe('issues');
      expect(s.codePanelLayout.lower).toBe('wiki');
      expect(s.nextcloudTab).toBe('wiki');
    });

    it("picking the other half's tab swaps the two", async () => {
      terminalStatus.value = { available: true, shells: [] };
      useOtherBenchStore.setState({ codePanelTab: 'files', codePanelLayout: { ...useOtherBenchStore.getState().codePanelLayout, split: true } });
      focus('c1');
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      await userEvent.setup().click(screen.getByTestId('code-panel-tab-terminal'));
      expect(screen.getByTestId('code-panel-tab-terminal')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('code-panel-lower-tab-files')).toHaveAttribute('aria-selected', 'true');
      expect(useOtherBenchStore.getState().codePanelTab).toBe('terminal');
      expect(useOtherBenchStore.getState().codePanelLayout.lower).toBe('files');
    });

    it('leaves Terminal out of both strips while it lives under the chat', () => {
      terminalStatus.value = { available: true, shells: [] };
      useOtherBenchStore.setState({ codePanelLayout: { ...useOtherBenchStore.getState().codePanelLayout, split: true, terminal: 'chat' } });
      focus('c1');
      render(<CodePanel collapsed={false} onToggleCollapsed={() => {}} />);
      expect(screen.queryByRole('tab', { name: 'Terminal' })).toBeNull();
      expect(screen.queryByTestId('terminal-stub')).toBeNull();
    });
  });
});
