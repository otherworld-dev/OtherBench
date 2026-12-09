import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppGiteaInfo, IssueDetail, IssueSummary, PullDetail, PullSummary } from '@otherbench/core/types/code.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      apps: { ...actual.api.apps, gitea: { info: vi.fn(), saveToken: vi.fn(), removeToken: vi.fn(), issues: vi.fn(), issue: vi.fn(), pulls: vi.fn(), pull: vi.fn(), comment: vi.fn() } },
    },
  };
});
vi.mock('../../components/MarkdownBody.js', () => ({ MarkdownBody: ({ text }: { text: string }) => <div>{text}</div> }));

import { ApiError, api } from '../../state/api.js';
import { GiteaItemsView } from './GiteaViews.js';

const app: App = {
  id: 'a1', name: 'swarf', workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1,
};
const info = (over: Partial<AppGiteaInfo> = {}): AppGiteaInfo => ({ host: 'git.example.com', owner: 'me', repo: 'swarf', hasToken: true, login: 'me', ...over });
const issue = (over: Partial<IssueSummary> = {}): IssueSummary => ({ number: 12, title: 'Feed table loses its sort', state: 'open', author: 'alex', labels: [], comments: 2, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', url: 'https://git.example.com/me/swarf/issues/12', ...over });
const issueDetail: IssueDetail = { ...issue(), body: 'After an import.', commentList: [{ author: 'sam', body: 'Same here.', createdAt: '2026-12-02T00:00:00Z' }] };
const pull: PullSummary = { number: 14, title: 'Import feeds from a CSV file', state: 'open', draft: false, author: 'alex', branch: 'feat/import', base: 'dev', checks: 'none', review: '', comments: 0, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', url: 'https://git.example.com/me/swarf/pulls/14' };
const pullDetail: PullDetail = { ...pull, body: 'Adds the importer.', mergeable: 'conflicting', commentList: [] };
const onSelect = vi.fn();
const onChanged = vi.fn();

beforeEach(() => {
  vi.mocked(api.apps.gitea.issues).mockResolvedValue({ repo: 'me/swarf', issues: [issue()] });
  vi.mocked(api.apps.gitea.issue).mockResolvedValue(issueDetail);
  vi.mocked(api.apps.gitea.pulls).mockResolvedValue({ repo: 'me/swarf', pulls: [pull] });
  vi.mocked(api.apps.gitea.pull).mockResolvedValue(pullDetail);
  vi.mocked(api.apps.gitea.comment).mockResolvedValue(undefined);
  vi.mocked(api.apps.gitea.saveToken).mockResolvedValue(info());
  vi.mocked(api.apps.gitea.removeToken).mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('GiteaItemsView', () => {
  it('without a token it asks for one, names the host it goes to, and asks the server nothing', async () => {
    const user = userEvent.setup();
    render(<GiteaItemsView app={app} info={info({ hasToken: false, login: null })} kind="issues" tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    const card = screen.getByTestId('gitea-token');
    expect(card).toHaveTextContent("This app's repository is on git.example.com.");
    expect(card).toHaveTextContent('only ever sent to git.example.com');
    expect(api.apps.gitea.issues).not.toHaveBeenCalled();
    const box = within(card).getByLabelText('Access token for git.example.com');
    expect(box).toHaveAttribute('type', 'password');
    expect(within(card).getByRole('button', { name: 'Save token' })).toBeDisabled();
    await user.type(box, '  tok_abc  ');
    await user.click(within(card).getByRole('button', { name: 'Save token' }));
    // With the host the card named, so the server can refuse if the app has moved since.
    expect(api.apps.gitea.saveToken).toHaveBeenCalledWith('a1', 'git.example.com', 'tok_abc');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    // The box is emptied once it is saved: the token isn't kept on the page.
    expect(box).toHaveValue('');
  });

  it('a token the server refuses says so and saves nothing', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.gitea.saveToken).mockRejectedValue(new ApiError(409, 'git.example.com refused the access token saved for it. Save a new one.', undefined, { code: 'gitea-auth' }));
    render(<GiteaItemsView app={app} info={info({ hasToken: false, login: null })} kind="issues" tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    await user.type(screen.getByLabelText('Access token for git.example.com'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Save token' }));
    expect(await screen.findByTestId('gitea-token-error')).toHaveTextContent('refused the access token');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('with a token it says whose it is, lists the issues, and can remove the token', async () => {
    const user = userEvent.setup();
    render(<GiteaItemsView app={app} info={info()} kind="issues" tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    expect(screen.getByTestId('gitea-signed-in')).toHaveTextContent('git.example.com · me/swarf · as me');
    const row = await screen.findByTestId('gitea-row-12');
    expect(row).toHaveTextContent('Feed table loses its sort');
    expect(row).toHaveTextContent('2 comments');
    await user.click(row);
    expect(onSelect).toHaveBeenCalledWith(12);
    await user.click(screen.getByRole('button', { name: 'Closed' }));
    await waitFor(() => expect(api.apps.gitea.issues).toHaveBeenLastCalledWith('a1', 'closed'));
    await user.click(screen.getByRole('button', { name: 'Remove token' }));
    expect(api.apps.gitea.removeToken).toHaveBeenCalledWith('a1');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('lists pull requests with their branches, and one says when it conflicts', async () => {
    const { unmount } = render(<GiteaItemsView app={app} info={info()} kind="pulls" tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    expect(await screen.findByTestId('gitea-row-14')).toHaveTextContent('feat/import → dev');
    unmount();
    render(<GiteaItemsView app={app} info={info()} kind="pulls" tick={0} selected={14} onSelect={onSelect} onChanged={onChanged} />);
    const view = await screen.findByTestId('gitea-detail');
    expect(view).toHaveTextContent('#14 Import feeds from a CSV file');
    expect(view).toHaveTextContent('This branch has conflicts with the base branch.');
    expect(view).toHaveTextContent('0 comments');
  });

  it('opens an issue with its conversation and posts a comment', async () => {
    const user = userEvent.setup();
    render(<GiteaItemsView app={app} info={info()} kind="issues" tick={0} selected={12} onSelect={onSelect} onChanged={onChanged} />);
    const view = await screen.findByTestId('gitea-detail');
    expect(view).toHaveTextContent('After an import.');
    expect(view).toHaveTextContent('Same here.');
    const box = screen.getByLabelText('Comment');
    expect(screen.getByRole('button', { name: 'Comment' })).toBeDisabled();
    await user.type(box, ' Fixed in dev. ');
    await user.click(screen.getByRole('button', { name: 'Comment' }));
    expect(api.apps.gitea.comment).toHaveBeenCalledWith('a1', 12, 'Fixed in dev.');
    await waitFor(() => expect(box).toHaveValue(''));
    expect(api.apps.gitea.issue).toHaveBeenCalledTimes(2);
  });

  it('a list the server will not give shows its own line', async () => {
    vi.mocked(api.apps.gitea.issues).mockRejectedValue(new ApiError(404, 'git.example.com has nothing at that address. The repository may be private to another account, or not on this server.', undefined, { code: 'gitea-not-found' }));
    render(<GiteaItemsView app={app} info={info()} kind="issues" tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    expect(await screen.findByTestId('gitea-list-error')).toHaveTextContent('has nothing at that address');
  });
});
