import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import type { AppRepoState, GitLocalStats, GitRemotesView, GitStatus } from '@otherbench/core/types/code.js';

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      apps: {
        ...actual.api.apps,
        repo: { get: vi.fn(), record: vi.fn(), apply: vi.fn(), init: vi.fn(), clone: vi.fn(), cloneCancel: vi.fn() },
        git: { status: vi.fn(), diff: vi.fn(), branches: vi.fn(), commit: vi.fn(), pull: vi.fn(), push: vi.fn(), fetch: vi.fn(), log: vi.fn(), show: vi.fn(), stats: vi.fn(), remotes: vi.fn(), checkout: vi.fn(), branch: vi.fn() },
        githubStats: vi.fn(),
        prs: { list: vi.fn(), get: vi.fn(), create: vi.fn(), comment: vi.fn(), close: vi.fn(), reopen: vi.fn(), merge: vi.fn() },
        discussions: { list: vi.fn(), get: vi.fn() },
        gitea: { info: vi.fn(), saveToken: vi.fn(), removeToken: vi.fn(), issues: vi.fn(), issue: vi.fn(), pulls: vi.fn(), pull: vi.fn(), comment: vi.fn() },
        runs: { list: vi.fn(), get: vi.fn(), rerun: vi.fn() },
        releases: { list: vi.fn(), get: vi.fn() },
        issues: { ...actual.api.apps.issues, create: vi.fn() },
      },
    },
  };
});
vi.mock('./IssuesTab.js', () => ({ IssuesTab: ({ owner }: { app: App; owner: string }) => <div data-testid="issues-stub" data-owner={owner} /> }));

import { ApiError, api, type GithubStatsView } from '../state/api.js';
import { useFeatures } from '../state/features.js';
import { useOtherBenchStore } from '../state/store.js';
import { useGitTab } from './git/gitTabState.js';
import { GitTab } from './GitTab.js';

const ORIGIN = { name: 'origin', url: 'https://git.example.com/me/swarf.git' };
const GITHUB = { name: 'github', url: 'git@github.com:o/swarf.git' };

const app = (over: Partial<App> = {}): App => ({
  id: 'a1', name: 'swarf', workspace: null, githubRepo: 'o/swarf', linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1,
  ...over,
});
const chat = (runsOn: string): Chat => ({
  id: 'c1', title: 'Chat', profileId: 'prof', headMessageId: null, workspace: null, runsOn, workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
  projectId: null, appId: 'a1', memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1,
});

const repoHere = (over: Partial<AppRepoState> = {}): AppRepoState => ({
  remotes: [ORIGIN, GITHUB],
  cloneRemote: 'origin',
  folder: { state: 'repo', root: 'E:\\Git\\swarf', remotes: [ORIGIN, GITHUB], differs: [] },
  cloning: false,
  ...over,
});
const STATUS: GitStatus = { branch: 'dev', detached: false, upstream: 'origin/dev', ahead: 0, behind: 0, files: [{ path: 'a.ts', index: ' ', worktree: 'M' }] };
const REMOTES: GitRemotesView = {
  branch: 'dev',
  upstream: 'origin/dev',
  lastFetchedAt: Date.now() - 60_000,
  remotes: [
    { ...ORIGIN, tracked: true, ahead: 0, behind: 0 },
    { ...GITHUB, tracked: true, ahead: 2, behind: 0 },
  ],
};
const STATS: GitLocalStats = { commits30d: 47, weekly: [1, 0, 2, 3, 4, 2, 0, 5, 7, 9, 6, 4], lastCommitAt: Math.floor(Date.now() / 1000) - 7200, branches: 6, unmerged: 2, defaultBranch: 'origin/main', latestTag: { name: 'v0.3.0', commitsSince: 14 }, lines30d: { added: 4210, removed: 1380 } };
const GH: GithubStatsView = { openIssues: 12, openPulls: 3, checks: 'passing', latestRelease: { tag: 'v0.3.0', publishedAt: '2026-11-01T00:00:00Z' }, discussionsEnabled: true, defaultBranch: 'main', commitsSinceRelease: 14 };

function mockAll(repo: AppRepoState = repoHere()): void {
  vi.mocked(api.apps.repo.get).mockResolvedValue(repo);
  vi.mocked(api.apps.git.status).mockResolvedValue(STATUS);
  vi.mocked(api.apps.git.remotes).mockResolvedValue(REMOTES);
  vi.mocked(api.apps.git.stats).mockResolvedValue(STATS);
  vi.mocked(api.apps.git.diff).mockResolvedValue({ diff: '' });
  vi.mocked(api.apps.git.branches).mockResolvedValue({ branches: [{ name: 'dev', current: true }] });
  vi.mocked(api.apps.git.log).mockResolvedValue({ commits: [{ sha: 'a'.repeat(40), short: 'aaaaaaa', subject: 'feat: units', author: 'T', at: 1_700_000_000, unpushed: true }], more: false });
  vi.mocked(api.apps.githubStats).mockResolvedValue(GH);
  vi.mocked(api.apps.prs.list).mockResolvedValue({ repo: 'o/swarf', pulls: [] });
  vi.mocked(api.apps.discussions.list).mockResolvedValue({ repo: 'o/swarf', enabled: true, discussions: [] });
  vi.mocked(api.apps.git.push).mockResolvedValue({ output: 'pushed' });
  vi.mocked(api.apps.git.fetch).mockResolvedValue({ output: '' });
  vi.mocked(api.apps.gitea.info).mockResolvedValue(null);
  vi.mocked(api.apps.gitea.issues).mockResolvedValue({ repo: 'me/swarf', issues: [] });
}

function renderTab(a: App = app(), c: Chat | null = null) {
  return render(<GitTab app={a} owner={c?.id ?? 'app:a1'} chat={c} />);
}

beforeEach(() => {
  window.localStorage.clear();
  useFeatures.setState({ github: true, nextcloud: true });
  useGitTab.setState({ views: {} });
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ machines: { self: { id: 'node-self', name: 'PC' }, peers: [] } as never });
  mockAll();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('GitTab', () => {
  it('shows each remote with where the branch stands, when it last fetched, and the stats', async () => {
    renderTab();
    const header = await screen.findByTestId('git-header');
    await waitFor(() => expect(within(header).getByText('2 to push')).toBeInTheDocument());
    expect(within(header).getByText('in step')).toBeInTheDocument();
    expect(within(header).getByText('git.example.com/me/swarf')).toBeInTheDocument();
    expect(within(header).getByText('github.com/o/swarf')).toBeInTheDocument();
    expect(screen.getByTestId('git-header-branch')).toHaveTextContent('dev');
    expect(screen.getByTestId('git-last-fetched')).toHaveTextContent(/As of the last fetch/);

    await waitFor(() => expect(screen.getByTestId('stat-commits')).toHaveTextContent('47'));
    expect(screen.getByTestId('stat-pulls')).toHaveTextContent('3');
    expect(screen.getByTestId('stat-issues')).toHaveTextContent('12');
    expect(screen.getByTestId('stat-checks')).toHaveTextContent('passing');
    const stats = screen.getByTestId('git-stats');
    expect(within(stats).getByText('v0.3.0, 14 commits since')).toBeInTheDocument();
    expect(within(stats).getByText('6 (2 not merged)')).toBeInTheDocument();
    expect(within(stats).getByRole('img', { name: /Commits per week over the last 12 weeks/ })).toBeInTheDocument();
  });

  it('has its views with their counts and switches between them', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByTestId('git-view-changes')).toHaveTextContent('Changes1'));
    await waitFor(() => expect(screen.getByTestId('git-view-issues')).toHaveTextContent('Issues12'));
    expect(screen.getByTestId('git-view-pulls')).toHaveTextContent('PRs3');
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual(['Changes', 'Commits', 'Branches', 'Issues', 'PRs', 'Checks', 'Releases', 'Discussions']);
    expect(await screen.findByTestId('git-panel')).toBeInTheDocument();

    await user.click(screen.getByTestId('git-view-commits'));
    expect(await screen.findByText('feat: units')).toBeInTheDocument();
    expect(screen.getByText('not pushed')).toBeInTheDocument();

    await user.click(screen.getByTestId('git-view-issues'));
    expect(screen.getByTestId('issues-stub')).toHaveAttribute('data-owner', 'app:a1');

    await user.click(screen.getByTestId('git-view-pulls'));
    expect(await screen.findByText('No open pull requests')).toBeInTheDocument();

    await user.click(screen.getByTestId('git-view-discussions'));
    expect(await screen.findByText('No discussions yet')).toBeInTheDocument();
  });

  it('an app with no GitHub repo shows its local parts and no GitHub numbers', async () => {
    renderTab(app({ githubRepo: null }));
    await waitFor(() => expect(screen.getByTestId('stat-commits')).toHaveTextContent('47'));
    expect(screen.queryByTestId('stat-pulls')).toBeNull();
    expect(screen.queryByTestId('stat-issues')).toBeNull();
    expect(screen.queryByTestId('stat-checks')).toBeNull();
    expect(screen.queryByTestId('git-view-discussions')).toBeNull();
    expect(api.apps.githubStats).not.toHaveBeenCalled();
    // With no release from GitHub, the folder's own latest tag is shown.
    expect(within(screen.getByTestId('git-stats')).getByText('v0.3.0, 14 commits since')).toBeInTheDocument();
  });

  it('an app on a Gitea server gets its issues and pull requests from there, and no GitHub views', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.gitea.info).mockResolvedValue({ host: 'git.example.com', owner: 'me', repo: 'swarf', hasToken: true, login: 'me' });
    renderTab(app({ githubRepo: null }));
    await waitFor(() => expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual(['Changes', 'Commits', 'Branches', 'Issues', 'PRs']));
    await user.click(screen.getByTestId('git-view-issues'));
    expect(await screen.findByTestId('gitea-signed-in')).toHaveTextContent('git.example.com · me/swarf · as me');
    expect(await screen.findByText('No open issues')).toBeInTheDocument();
    expect(api.apps.gitea.issues).toHaveBeenCalledWith('a1', 'open');
    // GitHub is never asked about it, and the GitHub actions aren't offered.
    expect(api.apps.githubStats).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'New issue…' })).toBeNull();
  });

  it('GitHub wins for an app that has both: the Gitea server is not asked', async () => {
    vi.mocked(api.apps.gitea.info).mockResolvedValue({ host: 'git.example.com', owner: 'me', repo: 'swarf', hasToken: true, login: 'me' });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('git-view-issues')).toHaveTextContent('12'));
    expect(api.apps.gitea.info).not.toHaveBeenCalled();
  });

  it('with GitHub turned off there are only the local views, and gh is never asked', async () => {
    useFeatures.setState({ github: false });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('stat-commits')).toBeInTheDocument());
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual(['Changes', 'Commits', 'Branches']);
    expect(api.apps.githubStats).not.toHaveBeenCalled();
  });

  it('leaves Discussions out once GitHub says the repo has them off', async () => {
    vi.mocked(api.apps.githubStats).mockResolvedValue({ ...GH, discussionsEnabled: false });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('git-view-issues')).toHaveTextContent('12'));
    expect(screen.queryByTestId('git-view-discussions')).toBeNull();
  });

  it('on a machine without the folder it offers the clone, asks git nothing, and GitHub still loads', async () => {
    const user = userEvent.setup();
    mockAll(repoHere({ folder: { state: 'empty', root: 'E:\\Git\\swarf' } }));
    const cloned = repoHere();
    vi.mocked(api.apps.repo.clone).mockResolvedValue({ output: '', app: app(), repo: cloned });
    renderTab();
    const card = await screen.findByTestId('repo-setup');
    expect(within(card).getByText("This app's folder isn't on this machine yet.")).toBeInTheDocument();
    expect(within(card).getByText(/Clones from origin, then adds github/)).toBeInTheDocument();
    expect(api.apps.git.status).not.toHaveBeenCalled();
    expect(api.apps.git.stats).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('stat-issues')).toHaveTextContent('12'));
    expect(screen.queryByTestId('stat-commits')).toBeNull();
    // The stored remotes still show, with nothing to compare them with.
    expect(within(screen.getByTestId('git-header')).getByText('github.com/o/swarf')).toBeInTheDocument();
    expect(screen.queryByTestId('git-last-fetched')).toBeNull();

    vi.mocked(api.apps.repo.get).mockResolvedValue(cloned);
    await user.click(within(card).getByRole('button', { name: 'Clone here' }));
    expect(api.apps.repo.clone).toHaveBeenCalledWith('a1', {});
    await waitFor(() => expect(api.apps.git.status).toHaveBeenCalled());
  });

  it('while it clones it shows git’s progress and a Cancel that stops it', async () => {
    const user = userEvent.setup();
    const empty = repoHere({ folder: { state: 'empty', root: 'E:\\Git\\swarf' } });
    mockAll(empty);
    let fail: (err: unknown) => void = () => {};
    vi.mocked(api.apps.repo.clone).mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    vi.mocked(api.apps.repo.cloneCancel).mockResolvedValue(undefined);
    renderTab();
    const card = await screen.findByTestId('repo-setup');
    await user.click(within(card).getByRole('button', { name: 'Clone here' }));
    expect(within(card).getByRole('button', { name: 'Cloning…' })).toBeDisabled();
    expect(within(card).getByTestId('clone-progress')).toHaveTextContent('Starting…');

    // The server's state carries git's latest line while the clone runs.
    vi.mocked(api.apps.repo.get).mockResolvedValue({ ...empty, cloning: true, cloneProgress: 'Receiving objects:  42% (420/1000)' });
    await waitFor(() => expect(within(card).getByTestId('clone-progress')).toHaveTextContent('Receiving objects: 42% (420/1000)'), { timeout: 4000 });

    await user.click(within(card).getByRole('button', { name: 'Cancel' }));
    expect(api.apps.repo.cloneCancel).toHaveBeenCalledWith('a1');
    expect(within(card).getByRole('button', { name: 'Cancelling…' })).toBeDisabled();

    // The clone's own request is what ends it, with git's "Cancelled."
    vi.mocked(api.apps.repo.get).mockResolvedValue(empty);
    fail(new ApiError(409, 'Cancelled.', undefined, { code: 'git-failed', stderr: '' }));
    expect(await screen.findByTestId('repo-setup-error')).toHaveTextContent('Cancelled.');
    await waitFor(() => expect(screen.queryByTestId('clone-progress')).toBeNull());
    expect(within(screen.getByTestId('repo-setup')).getByRole('button', { name: 'Clone here' })).toBeEnabled();
  }, 15_000);

  it('a folder bound to another machine needs a folder here before it clones', async () => {
    const user = userEvent.setup();
    mockAll(repoHere({ folder: { state: 'other-machine', machine: 'Laptop', path: 'D:\\Git\\swarf', folderName: 'swarf' } }));
    vi.mocked(api.apps.repo.clone).mockResolvedValue({ output: '', app: app(), repo: repoHere() });
    renderTab();
    const card = await screen.findByTestId('repo-setup');
    expect(within(card).getByText("This app's folder is on Laptop.")).toBeInTheDocument();
    const button = within(card).getByRole('button', { name: 'Clone here' });
    expect(button).toBeDisabled();
    await user.type(within(card).getByLabelText('Folder to clone under'), 'E:\\Git');
    await user.click(button);
    expect(api.apps.repo.clone).toHaveBeenCalledWith('a1', { parentPath: 'E:\\Git' });
  });

  it('says how the folder’s remotes differ and offers both ways to settle it', async () => {
    const user = userEvent.setup();
    const OLD = 'https://old.example.com/me/swarf.git';
    mockAll(
      repoHere({
        folder: {
          state: 'repo',
          root: 'E:\\Git\\swarf',
          remotes: [{ name: 'origin', url: OLD }],
          differs: [
            { name: 'origin', kind: 'url-differs', stored: ORIGIN.url, here: OLD },
            { name: 'github', kind: 'missing-here', stored: GITHUB.url, here: null },
          ],
        },
      })
    );
    vi.mocked(api.apps.repo.apply).mockResolvedValue({ added: ['github'], changed: ['origin'], repo: repoHere() });
    renderTab();
    const card = await screen.findByTestId('repo-setup');
    expect(within(card).getByText('github is not set in this folder')).toBeInTheDocument();
    // Both addresses in full before anything is replaced.
    expect(within(card).getByTestId('remote-change-origin')).toHaveTextContent(`this folder: ${OLD}`);
    expect(within(card).getByTestId('remote-change-origin')).toHaveTextContent(`fixing sets: ${ORIGIN.url}`);
    expect(within(card).getByText(`fixing adds: ${GITHUB.url}`)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: "Use this folder's remotes" })).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Fix this folder' }));
    // Only the address that was shown may be replaced, with the one that was shown.
    expect(api.apps.repo.apply).toHaveBeenCalledWith('a1', [{ name: 'origin', to: ORIGIN.url }]);
  });

  it('a clone that fails shows git’s own words', async () => {
    const user = userEvent.setup();
    mockAll(repoHere({ folder: { state: 'empty', root: 'E:\\Git\\swarf' } }));
    vi.mocked(api.apps.repo.clone).mockRejectedValue(new ApiError(409, 'fatal: Authentication failed', undefined, { code: 'git-failed', stderr: 'fatal: Authentication failed for https://git.example.com/me/swarf.git' }));
    renderTab();
    await user.click(within(await screen.findByTestId('repo-setup')).getByRole('button', { name: 'Clone here' }));
    expect(await screen.findByTestId('repo-setup-error')).toHaveTextContent('Authentication failed');
  });

  it('records the remotes once for an app that has none stored yet', async () => {
    mockAll(repoHere({ remotes: [], cloneRemote: null, folder: { state: 'repo', root: 'E:\\Git\\swarf', remotes: [ORIGIN], differs: [{ name: 'origin', kind: 'not-stored', stored: null, here: ORIGIN.url }] } }));
    vi.mocked(api.apps.repo.record).mockResolvedValue({ app: app({ remotes: [ORIGIN] }), repo: repoHere({ remotes: [ORIGIN] }), skipped: [] });
    renderTab();
    await waitFor(() => expect(api.apps.repo.record).toHaveBeenCalledWith('a1', { onlyIfNone: true }));
    await waitFor(() => expect(useOtherBenchStore.getState().apps.find((a) => a.id === 'a1')?.remotes).toEqual([ORIGIN]));
    expect(api.apps.repo.record).toHaveBeenCalledTimes(1);
    // Nothing to settle is shown for remotes that simply weren't stored yet.
    expect(screen.queryByTestId('repo-setup')).toBeNull();
  });

  describe('Push', () => {
    it('with two remotes asks which one, pushes there, and asks again next time', async () => {
      const user = userEvent.setup();
      renderTab();
      const push = await screen.findByTestId('git-push');
      await waitFor(() => expect(push).toBeEnabled());
      await user.click(push);
      const form = screen.getByTestId('push-form');
      expect(within(form).getByText('Push dev to which remote?')).toBeInTheDocument();
      expect(within(form).getByText('2 to push')).toBeInTheDocument();
      // The branch's own upstream is offered first.
      expect(within(form).getByRole('radio', { name: /origin/ })).toBeChecked();
      await user.click(within(form).getByRole('radio', { name: /github/ }));
      await user.click(within(form).getByRole('button', { name: 'Push to github' }));
      expect(api.apps.git.push).toHaveBeenCalledWith('a1', { remote: 'github' });
      await waitFor(() => expect(screen.getByTestId('git-output')).toHaveTextContent('pushed'));

      await user.click(screen.getByTestId('git-push'));
      expect(screen.getByTestId('push-form')).toBeInTheDocument();
      expect(api.apps.git.push).toHaveBeenCalledTimes(1);
    });

    it('"Don\'t ask again" saves the remote for this app, and "Push to…" can clear it', async () => {
      const user = userEvent.setup();
      renderTab();
      const push = await screen.findByTestId('git-push');
      await waitFor(() => expect(push).toBeEnabled());
      await user.click(push);
      await user.click(screen.getByRole('radio', { name: /github/ }));
      await user.click(screen.getByRole('checkbox', { name: "Don't ask again for this app" }));
      await user.click(screen.getByRole('button', { name: 'Push to github' }));
      await waitFor(() => expect(screen.getByTestId('git-push')).toHaveTextContent('Push to github'));
      expect(JSON.parse(window.localStorage.getItem('otherbench.pushRemote') ?? '{}')).toEqual({ a1: 'github' });

      // The saved remote is used without asking.
      await waitFor(() => expect(screen.getByTestId('git-push')).toBeEnabled());
      await user.click(screen.getByTestId('git-push'));
      expect(screen.queryByTestId('push-form')).toBeNull();
      expect(api.apps.git.push).toHaveBeenLastCalledWith('a1', { remote: 'github' });
      expect(api.apps.git.push).toHaveBeenCalledTimes(2);

      // "Push to…" asks again, and unticking clears the saved choice.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Push to…' })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: 'Push to…' }));
      expect(screen.getByRole('radio', { name: /github/ })).toBeChecked();
      await user.click(screen.getByRole('checkbox', { name: "Don't ask again for this app" }));
      await user.click(within(screen.getByTestId('push-form')).getByRole('button', { name: 'Push to github' }));
      await waitFor(() => expect(screen.getByTestId('git-push')).toHaveTextContent(/^Push$/));
      expect(JSON.parse(window.localStorage.getItem('otherbench.pushRemote') ?? '{}')).toEqual({});
    });

    it('with one remote just pushes, as the git bar does', async () => {
      const user = userEvent.setup();
      vi.mocked(api.apps.git.remotes).mockResolvedValue({ ...REMOTES, remotes: [REMOTES.remotes[0]!] });
      renderTab();
      const push = await screen.findByTestId('git-push');
      await waitFor(() => expect(push).toBeEnabled());
      expect(screen.queryByRole('button', { name: 'Push to…' })).toBeNull();
      await user.click(push);
      expect(api.apps.git.push).toHaveBeenCalledWith('a1');
      expect(screen.queryByTestId('push-form')).toBeNull();
    });

    it('with one remote and no upstream yet, pushes to that remote by name, whatever it is called', async () => {
      const user = userEvent.setup();
      vi.mocked(api.apps.git.status).mockResolvedValue({ ...STATUS, upstream: null });
      vi.mocked(api.apps.git.remotes).mockResolvedValue({ ...REMOTES, upstream: null, remotes: [{ name: 'gitea', url: ORIGIN.url, tracked: false, ahead: 3, behind: 0 }] });
      renderTab();
      const push = await screen.findByTestId('git-push');
      await waitFor(() => expect(push).toBeEnabled());
      await waitFor(() => expect(screen.getByTestId('git-view-changes')).toHaveTextContent('1'));
      await user.click(push);
      expect(api.apps.git.push).toHaveBeenCalledWith('a1', { remote: 'gitea' });
    });

    it('a rejected push shows git’s stderr as it is', async () => {
      const user = userEvent.setup();
      vi.mocked(api.apps.git.remotes).mockResolvedValue({ ...REMOTES, remotes: [REMOTES.remotes[0]!] });
      vi.mocked(api.apps.git.push).mockRejectedValue(new ApiError(409, '! [rejected] dev -> dev (fetch first)', undefined, { code: 'git-failed', stderr: '! [rejected] dev -> dev (fetch first)\nhint: Updates were rejected' }));
      renderTab();
      const push = await screen.findByTestId('git-push');
      await waitFor(() => expect(push).toBeEnabled());
      await user.click(push);
      expect(await screen.findByTestId('git-action-error')).toHaveTextContent('hint: Updates were rejected');
    });
  });

  it('a chat that runs on another machine turns the local and remote actions off and says so', async () => {
    renderTab(app(), chat('node-laptop'));
    expect(await screen.findByTestId('git-tab-elsewhere')).toHaveTextContent("this shows this machine's copy");
    await waitFor(() => expect(screen.getByTestId('git-header-branch')).toBeInTheDocument());
    expect(screen.getByTestId('git-push')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Fetch' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pull' })).toBeDisabled();
  });

  it('opens a new issue from the Issues view and lands on it', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.issues.create).mockResolvedValue({ number: 22, url: 'https://github.com/o/swarf/issues/22' });
    renderTab();
    await user.click(await screen.findByTestId('git-view-issues'));
    await user.click(screen.getByRole('button', { name: 'New issue…' }));
    const form = screen.getByTestId('issue-form');
    expect(within(form).getByRole('button', { name: 'Open issue' })).toBeDisabled();
    await user.type(within(form).getByLabelText('Title'), 'Feed table loses its sort');
    await user.type(within(form).getByLabelText('Description'), 'After an import.');
    await user.click(within(form).getByRole('button', { name: 'Open issue' }));
    expect(api.apps.issues.create).toHaveBeenCalledWith('a1', { title: 'Feed table loses its sort', body: 'After an import.' });
    await waitFor(() => expect(useOtherBenchStore.getState().issueViews['app:a1']).toMatchObject({ selected: 22 }));
    expect(screen.getByTestId('git-output')).toHaveTextContent('Opened issue #22.');
  });

  it('opens a pull request from the current branch into the repo’s default branch', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.prs.create).mockResolvedValue({ number: 15, url: 'https://github.com/o/swarf/pull/15' });
    vi.mocked(api.apps.prs.get).mockReturnValue(new Promise(() => {}));
    renderTab();
    await user.click(await screen.findByTestId('git-view-pulls'));
    const open = screen.getByRole('button', { name: 'Open a pull request…' });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    const form = screen.getByTestId('pull-form');
    expect(within(form).getByLabelText('Base branch')).toHaveValue('main');
    await user.type(within(form).getByLabelText('Title'), 'Add units');
    await user.click(within(form).getByRole('button', { name: 'Open pull request' }));
    expect(api.apps.prs.create).toHaveBeenCalledWith('a1', { title: 'Add units', body: '', head: 'dev', base: 'main', draft: false });
    await waitFor(() => expect(useGitTab.getState().views['app:a1']).toMatchObject({ view: 'pulls', pull: 15 }));
  });

  it('asked for Issues from elsewhere, it opens on its Issues view', async () => {
    const shown = vi.fn();
    render(<GitTab app={app()} owner="app:a1" chat={null} showIssues onShownIssues={shown} />);
    expect(await screen.findByTestId('issues-stub')).toBeInTheDocument();
    expect(shown).toHaveBeenCalled();
  });
});
