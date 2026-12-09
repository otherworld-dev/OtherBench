import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@otherbench/core/ports/store.js';
import type { GitBranchInfo, GitBranchList } from '@otherbench/core/types/code.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return { ...actual, api: { ...actual.api, apps: { ...actual.api.apps, git: { ...actual.api.apps.git, branchList: vi.fn(), branchDelete: vi.fn(), checkout: vi.fn() } } } };
});

import { ApiError, api } from '../../state/api.js';
import { BranchesView, branchStanding } from './BranchesView.js';

const app: App = {
  id: 'a1', name: 'swarf', workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1,
};
const branch = (over: Partial<GitBranchInfo>): GitBranchInfo => ({ name: 'dev', current: false, short: 'abc1234', subject: 'a commit', at: 1_700_000_000, upstream: 'origin/dev', ahead: 0, behind: 0, merged: true, ...over });
const LIST: GitBranchList = {
  base: 'main',
  truncated: false,
  branches: [
    branch({ name: 'dev', current: true, ahead: 4, behind: 0, merged: false }),
    branch({ name: 'feat/import', ahead: 2, behind: 5, merged: false, upstream: null }),
    branch({ name: 'fix/done', merged: true }),
    branch({ name: 'main', upstream: 'origin/main' }),
  ],
};
const onChanged = vi.fn();

beforeEach(() => {
  vi.mocked(api.apps.git.branchList).mockResolvedValue(LIST);
  vi.mocked(api.apps.git.branchDelete).mockResolvedValue(undefined);
  vi.mocked(api.apps.git.checkout).mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('branchStanding', () => {
  it('says where a branch stands against the default one', () => {
    expect(branchStanding(branch({ name: 'main' }), 'main')).toBe('the default branch');
    expect(branchStanding(branch({ name: 'x', merged: true }), 'main')).toBe('merged into main');
    expect(branchStanding(branch({ name: 'x', merged: false, ahead: 2, behind: 5 }), 'main')).toBe('2 ahead, 5 behind of main');
    expect(branchStanding(branch({ name: 'x', merged: false, ahead: 3, behind: 0 }), 'main')).toBe('3 ahead of main');
    expect(branchStanding(branch({ name: 'x', ahead: null, behind: null, merged: null }), null)).toBe('');
  });
});

describe('BranchesView', () => {
  it('lists each branch with where it stands, and marks the current one', async () => {
    render(<BranchesView app={app} tick={0} readOnly={false} onChanged={onChanged} />);
    const list = await screen.findByRole('list', { name: 'Branches' });
    expect(screen.getByText('Compared with main.')).toBeInTheDocument();
    const dev = list.querySelector('[data-branch="dev"]') as HTMLElement;
    expect(dev).toHaveTextContent('current');
    expect(dev).toHaveTextContent('4 ahead of main');
    // The branch that is checked out has neither action.
    expect(within(dev).queryByRole('button')).toBeNull();
    const feat = list.querySelector('[data-branch="feat/import"]') as HTMLElement;
    expect(feat).toHaveTextContent('2 ahead, 5 behind of main');
    expect(feat).toHaveTextContent('not on a remote');
    expect(list.querySelector('[data-branch="fix/done"]')).toHaveTextContent('merged into main');
  });

  it('switches to a branch and tells the tab to refresh', async () => {
    const user = userEvent.setup();
    render(<BranchesView app={app} tick={0} readOnly={false} onChanged={onChanged} />);
    await user.click(await screen.findByRole('button', { name: 'Switch to feat/import' }));
    expect(api.apps.git.checkout).toHaveBeenCalledWith('a1', 'feat/import');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.apps.git.branchList).toHaveBeenCalledTimes(2);
  });

  it('deleting asks first, and says when git will probably refuse', async () => {
    const user = userEvent.setup();
    render(<BranchesView app={app} tick={0} readOnly={false} onChanged={onChanged} />);
    await user.click(await screen.findByRole('button', { name: 'Delete fix/done' }));
    const confirm = screen.getByTestId('branch-delete-confirm');
    expect(confirm).toHaveTextContent('Delete the branch fix/done from this folder?');
    expect(confirm).toHaveTextContent('Nothing on a remote is deleted.');
    expect(confirm).not.toHaveTextContent('not merged');
    expect(api.apps.git.branchDelete).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole('button', { name: 'Delete branch' }));
    expect(api.apps.git.branchDelete).toHaveBeenCalledWith('a1', 'fix/done');
    await waitFor(() => expect(screen.queryByTestId('branch-delete-confirm')).toBeNull());

    await user.click(screen.getByRole('button', { name: 'Delete feat/import' }));
    expect(screen.getByTestId('branch-delete-confirm')).toHaveTextContent('commits that are not merged');
    await user.click(within(screen.getByTestId('branch-delete-confirm')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('branch-delete-confirm')).toBeNull();
    expect(api.apps.git.branchDelete).toHaveBeenCalledTimes(1);
  });

  it('a delete git refuses shows git’s own words', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.git.branchDelete).mockRejectedValue(new ApiError(409, "error: the branch 'feat/import' is not fully merged", undefined, { code: 'git-failed', stderr: "error: the branch 'feat/import' is not fully merged\nhint: If you are sure you want to delete it, run 'git branch -D feat/import'" }));
    render(<BranchesView app={app} tick={0} readOnly={false} onChanged={onChanged} />);
    await user.click(await screen.findByRole('button', { name: 'Delete feat/import' }));
    await user.click(within(screen.getByTestId('branch-delete-confirm')).getByRole('button', { name: 'Delete branch' }));
    expect(await screen.findByTestId('branch-error')).toHaveTextContent('is not fully merged');
  });

  it('with a chat that runs elsewhere, the list shows and both actions are off', async () => {
    render(<BranchesView app={app} tick={0} readOnly onChanged={onChanged} />);
    expect(await screen.findByRole('button', { name: 'Switch to feat/import' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete feat/import' })).toBeDisabled();
    expect(screen.getByText(/switching and deleting branches are off here/)).toBeInTheDocument();
  });

  it('says when only the newest branches are listed', async () => {
    vi.mocked(api.apps.git.branchList).mockResolvedValue({ ...LIST, truncated: true });
    render(<BranchesView app={app} tick={0} readOnly={false} onChanged={onChanged} />);
    expect(await screen.findByText('Only the 4 branches with the newest commits are listed.')).toBeInTheDocument();
  });
});
