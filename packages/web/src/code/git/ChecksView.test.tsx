import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@otherbench/core/ports/store.js';
import type { WorkflowRun, WorkflowRunDetail } from '@otherbench/core/types/code.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return { ...actual, api: { ...actual.api, apps: { ...actual.api.apps, runs: { list: vi.fn(), get: vi.fn(), rerun: vi.fn() } } } };
});

import { ApiError, api } from '../../state/api.js';
import { ChecksView, jobDuration, runState } from './ChecksView.js';

const app: App = {
  id: 'a1', name: 'swarf', workspace: null, githubRepo: 'o/swarf', linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1,
};
const run = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 47977113787, title: 'Merge branch feat/git-tab into dev', workflow: 'ci', status: 'completed', conclusion: 'success', branch: 'dev', sha: 'dc73e940803ebdef', event: 'push',
  createdAt: '2026-12-08T03:13:32Z', updatedAt: '2026-12-08T03:47:48Z', url: 'https://github.com/o/swarf/actions/runs/47977113787',
  ...over,
});
const detail = (over: Partial<WorkflowRunDetail> = {}): WorkflowRunDetail => ({
  ...run(),
  jobs: [
    { name: 'test', status: 'completed', conclusion: 'success', startedAt: '2026-12-08T03:14:00Z', completedAt: '2026-12-08T03:16:05Z', url: 'https://github.com/o/swarf/actions/runs/1/job/1' },
    { name: 'e2e', status: 'completed', conclusion: 'failure', startedAt: '2026-12-08T03:14:00Z', completedAt: '2026-12-08T03:14:40Z', url: 'https://github.com/o/swarf/actions/runs/1/job/2' },
  ],
  ...over,
});
const onSelect = vi.fn();

beforeEach(() => {
  vi.mocked(api.apps.runs.list).mockResolvedValue({ repo: 'o/swarf', runs: [run(), run({ id: 2, title: 'Fix the thing', conclusion: 'failure', sha: 'abcdef1234' })] });
  vi.mocked(api.apps.runs.get).mockResolvedValue(detail({ conclusion: 'failure' }));
  vi.mocked(api.apps.runs.rerun).mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('runState and jobDuration', () => {
  it('reads GitHub’s status and conclusion as one word', () => {
    expect(runState({ status: 'in_progress', conclusion: '' })).toBe('running');
    expect(runState({ status: 'queued', conclusion: '' })).toBe('running');
    expect(runState({ status: 'completed', conclusion: 'success' })).toBe('passing');
    expect(runState({ status: 'completed', conclusion: 'failure' })).toBe('failing');
    expect(runState({ status: 'completed', conclusion: 'timed_out' })).toBe('failing');
    expect(runState({ status: 'completed', conclusion: 'cancelled' })).toBe('cancelled');
    expect(runState({ status: 'completed', conclusion: 'skipped' })).toBe('skipped');
  });

  it('gives a job’s time, or nothing while it runs', () => {
    expect(jobDuration({ startedAt: '2026-12-08T03:14:00Z', completedAt: '2026-12-08T03:16:05Z' })).toBe('2m 5s');
    expect(jobDuration({ startedAt: '2026-12-08T03:14:00Z', completedAt: '2026-12-08T03:14:40Z' })).toBe('40s');
    expect(jobDuration({ startedAt: '2026-12-08T03:14:00Z', completedAt: '' })).toBe('');
  });
});

describe('ChecksView', () => {
  it('lists this branch’s runs with their result, and All asks for every branch', async () => {
    const user = userEvent.setup();
    render(<ChecksView app={app} tick={0} branch="dev" selected={null} onSelect={onSelect} />);
    const list = await screen.findByRole('list', { name: 'Workflow runs' });
    expect(api.apps.runs.list).toHaveBeenCalledWith('a1', 'dev');
    const rows = within(list).getAllByRole('button');
    expect(rows[0]).toHaveTextContent('Merge branch feat/git-tab into dev');
    expect(rows[0]).toHaveTextContent('passed');
    expect(rows[0]).toHaveTextContent('dc73e94');
    expect(rows[1]).toHaveTextContent('failed');
    await user.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(api.apps.runs.list).toHaveBeenLastCalledWith('a1', undefined));
    await user.click(within(screen.getByRole('list', { name: 'Workflow runs' })).getAllByRole('button')[1]!);
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it('with no branch here it lists every branch and offers no choice', async () => {
    render(<ChecksView app={app} tick={0} branch={null} selected={null} onSelect={onSelect} />);
    await screen.findByRole('list', { name: 'Workflow runs' });
    expect(api.apps.runs.list).toHaveBeenCalledWith('a1', undefined);
    expect(screen.queryByRole('group', { name: 'Which branches' })).toBeNull();
  });

  it('says so for an app with no GitHub repo, without asking gh', () => {
    render(<ChecksView app={{ ...app, githubRepo: null }} tick={0} branch="dev" selected={null} onSelect={onSelect} />);
    expect(screen.getByText('No GitHub repo set for this app')).toBeInTheDocument();
    expect(api.apps.runs.list).not.toHaveBeenCalled();
  });

  it('asks again while a run is still going, and stops once it has finished', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.apps.runs.list).mockResolvedValueOnce({ repo: 'o/swarf', runs: [run({ status: 'in_progress', conclusion: '' })] });
    render(<ChecksView app={app} tick={0} branch="dev" selected={null} onSelect={onSelect} />);
    await screen.findByText('running');
    expect(api.apps.runs.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await waitFor(() => expect(api.apps.runs.list).toHaveBeenCalledTimes(2));
    await screen.findByText('passed');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(api.apps.runs.list).toHaveBeenCalledTimes(2);
  });

  it('shows a run’s jobs with their time and a link to each log, and re-runs only the failed ones', async () => {
    const user = userEvent.setup();
    render(<ChecksView app={app} tick={0} branch="dev" selected={47977113787} onSelect={onSelect} />);
    const jobs = await screen.findByRole('list', { name: 'Jobs' });
    expect(screen.getByTestId('run-state')).toHaveTextContent('failed');
    expect(within(jobs).getAllByRole('listitem')[0]).toHaveTextContent('test');
    expect(within(jobs).getAllByRole('listitem')[0]).toHaveTextContent('2m 5s');
    expect(within(jobs).getAllByRole('listitem')[1]).toHaveTextContent('failed');
    expect(within(jobs).getByRole('button', { name: 'Open the log of e2e' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Re-run failed jobs' }));
    expect(api.apps.runs.rerun).toHaveBeenCalledWith('a1', 47977113787, true);
    expect(await screen.findByText('Asked GitHub to run the failed jobs again.')).toBeInTheDocument();
  });

  it('after a re-run it keeps asking for a while, even while GitHub still calls the run finished', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
    render(<ChecksView app={app} tick={0} branch="dev" selected={1} onSelect={onSelect} />);
    await user.click(await screen.findByRole('button', { name: 'Re-run all jobs' }));
    await screen.findByText('Asked GitHub to run it again.');
    const after = vi.mocked(api.apps.runs.get).mock.calls.length;
    // The run then shows as going, and from there the view follows it as any running one.
    vi.mocked(api.apps.runs.get).mockResolvedValue(detail({ status: 'in_progress', conclusion: '', jobs: [] }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await waitFor(() => expect(vi.mocked(api.apps.runs.get).mock.calls.length).toBeGreaterThan(after));
    expect(await screen.findByTestId('run-state')).toHaveTextContent('running');
  });

  it('stops asking once asking fails, rather than every 20 seconds for good', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.apps.runs.list).mockResolvedValueOnce({ repo: 'o/swarf', runs: [run({ status: 'in_progress', conclusion: '' })] });
    render(<ChecksView app={app} tick={0} branch="dev" selected={null} onSelect={onSelect} />);
    await screen.findByText('running');
    vi.mocked(api.apps.runs.list).mockRejectedValue(new ApiError(409, 'gh failed', undefined, { code: 'gh-failed', stderr: '' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await screen.findByRole('alert');
    const asked = vi.mocked(api.apps.runs.list).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(vi.mocked(api.apps.runs.list).mock.calls.length).toBe(asked);
  });

  it('a run that is still going offers no re-run, and one with nothing failed only the whole run', async () => {
    vi.mocked(api.apps.runs.get).mockResolvedValue(detail({ status: 'in_progress', conclusion: '', jobs: [] }));
    const { unmount } = render(<ChecksView app={app} tick={0} branch="dev" selected={1} onSelect={onSelect} />);
    await screen.findByText('No jobs yet');
    expect(screen.queryByRole('button', { name: 'Re-run all jobs' })).toBeNull();
    unmount();
    vi.mocked(api.apps.runs.get).mockResolvedValue(detail({ jobs: [detail().jobs[0]!] }));
    render(<ChecksView app={app} tick={0} branch="dev" selected={2} onSelect={onSelect} />);
    expect(await screen.findByRole('button', { name: 'Re-run all jobs' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-run failed jobs' })).toBeNull();
  });

  it('a re-run GitHub refuses shows its own words', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.runs.rerun).mockRejectedValue(new ApiError(409, 'run cannot be rerun', undefined, { code: 'gh-failed', stderr: 'run 1 cannot be rerun; its workflow file may be broken' }));
    render(<ChecksView app={app} tick={0} branch="dev" selected={1} onSelect={onSelect} />);
    await user.click(await screen.findByRole('button', { name: 'Re-run all jobs' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('run cannot be rerun');
  });
});
