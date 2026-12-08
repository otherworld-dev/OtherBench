import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@otherbench/core/ports/store.js';
import type { PullDetail, PullSummary } from '@otherbench/core/types/code.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      chats: { ...actual.api.chats, create: vi.fn() },
      apps: { ...actual.api.apps, prs: { list: vi.fn(), get: vi.fn(), create: vi.fn(), comment: vi.fn(), close: vi.fn(), reopen: vi.fn(), merge: vi.fn() } },
    },
  };
});
vi.mock('../../components/MarkdownBody.js', () => ({ MarkdownBody: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock('../../state/showNewChat.js', () => ({ showNewChat: vi.fn() }));

import { ApiError, api } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';
import { PullsView } from './PullsView.js';
import { refDraft } from './startChatFromRef.js';

const app: App = {
  id: 'a1', name: 'swarf', workspace: null, githubRepo: 'o/swarf', linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1,
};
const summary = (over: Partial<PullSummary> = {}): PullSummary => ({
  number: 14, title: 'Import feeds from a CSV file', state: 'open', draft: false, author: 'alex', branch: 'feat/import', base: 'dev', checks: 'passing', review: 'approved', comments: 1,
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', url: 'https://github.com/o/swarf/pull/14',
  ...over,
});
const detail = (over: Partial<PullDetail> = {}): PullDetail => ({ ...summary(), body: 'Adds the importer.', mergeable: 'mergeable', commentList: [{ author: 'sam', body: 'Looks right.', createdAt: '2026-12-02T00:00:00Z' }], ...over });

const onSelect = vi.fn();
const onChanged = vi.fn();

beforeEach(() => {
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  vi.mocked(api.apps.prs.list).mockResolvedValue({ repo: 'o/swarf', pulls: [summary(), summary({ number: 12, title: 'Bump vite', checks: 'failing', review: '', draft: true })] });
  vi.mocked(api.apps.prs.get).mockResolvedValue(detail());
  vi.mocked(api.apps.prs.merge).mockResolvedValue(undefined);
  vi.mocked(api.apps.prs.comment).mockResolvedValue(undefined);
  vi.mocked(api.apps.prs.close).mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PullsView', () => {
  it('lists pull requests with their branches, checks and review, and opens one', async () => {
    const user = userEvent.setup();
    render(<PullsView app={app} tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    const first = await screen.findByTestId('pull-row-14');
    expect(first).toHaveTextContent('Import feeds from a CSV file');
    expect(first).toHaveTextContent('feat/import → dev');
    expect(first).toHaveTextContent('checks passing');
    expect(first).toHaveTextContent('approved');
    const second = screen.getByTestId('pull-row-12');
    expect(second).toHaveTextContent('draft');
    expect(second).toHaveTextContent('checks failing');
    await user.click(first);
    expect(onSelect).toHaveBeenCalledWith(14);
  });

  it('asks for the closed ones when switched', async () => {
    const user = userEvent.setup();
    render(<PullsView app={app} tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    await screen.findByTestId('pull-row-14');
    await user.click(screen.getByRole('button', { name: 'Closed' }));
    await waitFor(() => expect(api.apps.prs.list).toHaveBeenLastCalledWith('a1', 'closed'));
  });

  it('says so for an app with no GitHub repo, without asking gh', () => {
    render(<PullsView app={{ ...app, githubRepo: null }} tick={0} selected={null} onSelect={onSelect} onChanged={onChanged} />);
    expect(screen.getByText('No GitHub repo set for this app')).toBeInTheDocument();
    expect(api.apps.prs.list).not.toHaveBeenCalled();
  });

  it('merging asks first, naming the branches and the way, and only then merges', async () => {
    const user = userEvent.setup();
    render(<PullsView app={app} tick={0} selected={14} onSelect={onSelect} onChanged={onChanged} />);
    await screen.findByTestId('pull-detail');
    expect(screen.queryByTestId('merge-confirm')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Merge…' }));
    const confirm = screen.getByTestId('merge-confirm');
    expect(confirm).toHaveTextContent('Merge feat/import into dev on GitHub?');
    expect(api.apps.prs.merge).not.toHaveBeenCalled();
    await user.selectOptions(within(confirm).getByLabelText('How to merge'), 'squash');
    await user.click(within(confirm).getByRole('button', { name: 'Merge into dev' }));
    expect(api.apps.prs.merge).toHaveBeenCalledWith('a1', 14, 'squash');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('merge-confirm')).toBeNull());
  });

  it('with failing checks the merge button stays off until "Merge anyway" is ticked', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.prs.get).mockResolvedValue(detail({ checks: 'failing' }));
    render(<PullsView app={app} tick={0} selected={14} onSelect={onSelect} onChanged={onChanged} />);
    await screen.findByTestId('pull-detail');
    await user.click(screen.getByRole('button', { name: 'Merge…' }));
    const confirm = screen.getByTestId('merge-confirm');
    const merge = within(confirm).getByRole('button', { name: 'Merge into dev' });
    expect(merge).toBeDisabled();
    await user.click(within(confirm).getByRole('checkbox'));
    expect(merge).toBeEnabled();
  });

  it('a merge GitHub refuses shows its own words and keeps the question open', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.prs.merge).mockRejectedValue(new ApiError(409, 'Pull request is not mergeable', undefined, { code: 'gh-failed', stderr: 'X Pull request is not mergeable: the base branch policy prohibits the merge.' }));
    render(<PullsView app={app} tick={0} selected={14} onSelect={onSelect} onChanged={onChanged} />);
    await screen.findByTestId('pull-detail');
    await user.click(screen.getByRole('button', { name: 'Merge…' }));
    await user.click(within(screen.getByTestId('merge-confirm')).getByRole('button', { name: 'Merge into dev' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Pull request is not mergeable');
    expect(screen.getByTestId('merge-confirm')).toBeInTheDocument();
  });

  it('a merged pull request offers neither Merge nor Close', async () => {
    vi.mocked(api.apps.prs.get).mockResolvedValue(detail({ state: 'merged' }));
    render(<PullsView app={app} tick={0} selected={14} onSelect={onSelect} onChanged={onChanged} />);
    await screen.findByTestId('pull-detail');
    expect(screen.getByTestId('pull-state')).toHaveTextContent('Merged');
    expect(screen.queryByRole('button', { name: 'Merge…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
  });

  it('posts a comment and clears the box', async () => {
    const user = userEvent.setup();
    render(<PullsView app={app} tick={0} selected={14} onSelect={onSelect} onChanged={onChanged} />);
    await screen.findByTestId('pull-detail');
    const box = screen.getByLabelText('Comment');
    expect(screen.getByRole('button', { name: 'Comment' })).toBeDisabled();
    await user.type(box, '  Thanks  ');
    await user.click(screen.getByRole('button', { name: 'Comment' }));
    expect(api.apps.prs.comment).toHaveBeenCalledWith('a1', 14, 'Thanks');
    await waitFor(() => expect(box).toHaveValue(''));
  });

  it('starting a chat puts the pull request in the new chat’s box, unsent', async () => {
    const user = userEvent.setup();
    vi.mocked(api.chats.create).mockResolvedValue({ id: 'new-chat', title: '#14 Import feeds from a CSV file', appId: 'a1' } as never);
    render(<PullsView app={app} tick={0} selected={14} onSelect={onSelect} onChanged={onChanged} />);
    await screen.findByTestId('pull-detail');
    await user.click(screen.getByRole('button', { name: 'Start a chat on this' }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(null));
    expect(api.chats.create).toHaveBeenCalledWith({ appId: 'a1', title: '#14 Import feeds from a CSV file' });
    expect(refDraft({ label: '#14', title: 'T', url: 'https://x/14', body: 'B', branch: 'feat/import' })).toBe('#14 T\nhttps://x/14\nBranch: feat/import\n\nB');
    expect(refDraft({ label: 'Discussion #4', title: 'T', url: 'https://x/4', body: ' ' })).toBe('Discussion #4 T\nhttps://x/4');
  });
});
