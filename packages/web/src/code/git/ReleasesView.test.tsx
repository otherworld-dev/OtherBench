import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@otherbench/core/ports/store.js';
import type { ReleaseDetail, ReleaseSummary } from '@otherbench/core/types/code.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return { ...actual, api: { ...actual.api, apps: { ...actual.api.apps, releases: { list: vi.fn(), get: vi.fn() } } } };
});
vi.mock('../../components/MarkdownBody.js', () => ({ MarkdownBody: ({ text }: { text: string }) => <div>{text}</div> }));

import { api } from '../../state/api.js';
import { ReleasesView, fileSize } from './ReleasesView.js';

const app: App = {
  id: 'a1', name: 'swarf', workspace: null, githubRepo: 'o/swarf', linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1,
};
const summary = (over: Partial<ReleaseSummary> = {}): ReleaseSummary => ({ tag: 'v0.3.0', name: 'Swarf 0.3.0', draft: false, prerelease: false, latest: true, publishedAt: '2026-11-01T00:00:00Z', ...over });
const detail = (over: Partial<ReleaseDetail> = {}): ReleaseDetail => ({
  ...summary(),
  body: 'Adds inch units.',
  url: 'https://github.com/o/swarf/releases/tag/v0.3.0',
  assets: [{ name: 'swarf-setup.exe', size: 48_500_000, downloads: 1234, url: 'https://github.com/o/swarf/releases/download/v0.3.0/swarf-setup.exe' }],
  commitsSince: 14,
  ...over,
});
const onSelect = vi.fn();

beforeEach(() => {
  vi.mocked(api.apps.releases.list).mockResolvedValue({ repo: 'o/swarf', releases: [summary(), summary({ tag: 'v0.3.0-beta.2', name: '', latest: false, prerelease: true })] });
  vi.mocked(api.apps.releases.get).mockResolvedValue(detail());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('fileSize', () => {
  it('picks the nearest unit', () => {
    expect(fileSize(512)).toBe('512 B');
    expect(fileSize(2048)).toBe('2.0 KB');
    expect(fileSize(48_500_000)).toBe('46.3 MB');
    expect(fileSize(3 * 1024 ** 3)).toBe('3.0 GB');
    expect(fileSize(Number.NaN)).toBe('');
  });
});

describe('ReleasesView', () => {
  it('lists releases with what kind each is, and opens one by its tag', async () => {
    const user = userEvent.setup();
    render(<ReleasesView app={app} tick={0} selected={null} onSelect={onSelect} />);
    const list = await screen.findByRole('list', { name: 'Releases' });
    const rows = within(list).getAllByRole('button');
    expect(rows[0]).toHaveTextContent('Swarf 0.3.0');
    expect(rows[0]).toHaveTextContent('latest');
    // A release with no name of its own is shown by its tag.
    expect(rows[1]).toHaveTextContent('v0.3.0-beta.2');
    expect(rows[1]).toHaveTextContent('pre-release');
    await user.click(rows[1]!);
    expect(onSelect).toHaveBeenCalledWith('v0.3.0-beta.2');
  });

  it('shows one release with its notes, files and the commits since it', async () => {
    render(<ReleasesView app={app} tick={0} selected="v0.3.0" onSelect={onSelect} />);
    const view = await screen.findByTestId('release-detail');
    expect(api.apps.releases.get).toHaveBeenCalledWith('a1', 'v0.3.0');
    expect(view).toHaveTextContent('Adds inch units.');
    expect(screen.getByTestId('release-commits-since')).toHaveTextContent('This branch has 14 commits since it.');
    const files = within(view).getByRole('region', { name: 'Files' });
    expect(files).toHaveTextContent('1 file');
    expect(files).toHaveTextContent('46.3 MB');
    expect(files).toHaveTextContent('1,234 downloads');
    expect(within(files).getByRole('button', { name: 'Open swarf-setup.exe on GitHub' })).toBeEnabled();
    // Read-only: nothing here publishes, edits or deletes.
    expect(within(view).queryByRole('button', { name: /publish|delete|edit/i })).toBeNull();
  });

  it('leaves the commits line out when this machine cannot count them', async () => {
    vi.mocked(api.apps.releases.get).mockResolvedValue(detail({ commitsSince: null, body: '  ', assets: [] }));
    render(<ReleasesView app={app} tick={0} selected="v0.3.0" onSelect={onSelect} />);
    const view = await screen.findByTestId('release-detail');
    expect(screen.queryByTestId('release-commits-since')).toBeNull();
    expect(view).toHaveTextContent('No release notes.');
    expect(view).toHaveTextContent('0 files');
  });

  it('says so for a repo with no releases, and for an app with no GitHub repo without asking gh', async () => {
    vi.mocked(api.apps.releases.list).mockResolvedValue({ repo: 'o/swarf', releases: [] });
    const { unmount } = render(<ReleasesView app={app} tick={0} selected={null} onSelect={onSelect} />);
    expect(await screen.findByText('No releases yet')).toBeInTheDocument();
    unmount();
    vi.clearAllMocks();
    render(<ReleasesView app={{ ...app, githubRepo: null }} tick={0} selected={null} onSelect={onSelect} />);
    expect(screen.getByText('No GitHub repo set for this app')).toBeInTheDocument();
    expect(api.apps.releases.list).not.toHaveBeenCalled();
  });
});
