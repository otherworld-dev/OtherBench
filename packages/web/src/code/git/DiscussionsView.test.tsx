import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@otherbench/core/ports/store.js';
import type { DiscussionDetail } from '@otherbench/core/types/code.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return { ...actual, api: { ...actual.api, apps: { ...actual.api.apps, discussions: { list: vi.fn(), get: vi.fn(), reply: vi.fn() } } } };
});
vi.mock('../../components/MarkdownBody.js', () => ({ MarkdownBody: ({ text }: { text: string }) => <div>{text}</div> }));

import { ApiError, api } from '../../state/api.js';
import { DiscussionsView } from './DiscussionsView.js';

const app: App = {
  id: 'a1', name: 'swarf', workspace: null, githubRepo: 'o/swarf', linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1,
};
const detail = (over: Partial<DiscussionDetail> = {}): DiscussionDetail => ({
  number: 7, title: 'How do I add my own tool library?', category: 'Q&A', author: 'alex', comments: 1, answered: false,
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', url: 'https://github.com/o/swarf/discussions/7',
  body: 'I have a CSV of tools.', commentList: [{ author: 'sam', body: 'Same question here.', createdAt: '2026-12-02T00:00:00Z' }],
  ...over,
});

beforeEach(() => {
  vi.mocked(api.apps.discussions.get).mockResolvedValue(detail());
  vi.mocked(api.apps.discussions.reply).mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DiscussionsView, replying', () => {
  it('posts a reply, clears the box and reads the discussion again', async () => {
    const user = userEvent.setup();
    render(<DiscussionsView app={app} tick={0} selected={7} onSelect={vi.fn()} />);
    await screen.findByTestId('discussion-detail');
    const box = screen.getByLabelText('Reply');
    expect(screen.getByRole('button', { name: 'Reply' })).toBeDisabled();
    await user.type(box, '  Import it from Settings.  ');
    vi.mocked(api.apps.discussions.get).mockResolvedValue(detail({ comments: 2, commentList: [...detail().commentList, { author: 'me', body: 'Import it from Settings.', createdAt: '2026-12-09T00:00:00Z' }] }));
    await user.click(screen.getByRole('button', { name: 'Reply' }));
    expect(api.apps.discussions.reply).toHaveBeenCalledWith('a1', 7, 'Import it from Settings.');
    await waitFor(() => expect(box).toHaveValue(''));
    expect(await screen.findByText('2 replies')).toBeInTheDocument();
    expect(api.apps.discussions.get).toHaveBeenCalledTimes(2);
  });

  it('a reply GitHub refuses keeps the text and shows its own words', async () => {
    const user = userEvent.setup();
    vi.mocked(api.apps.discussions.reply).mockRejectedValue(new ApiError(409, 'Discussion is locked', undefined, { code: 'gh-failed', stderr: 'gh: Discussion is locked' }));
    render(<DiscussionsView app={app} tick={0} selected={7} onSelect={vi.fn()} />);
    await screen.findByTestId('discussion-detail');
    await user.type(screen.getByLabelText('Reply'), 'Hello');
    await user.click(screen.getByRole('button', { name: 'Reply' }));
    expect(await screen.findByTestId('discussion-reply-error')).toHaveTextContent('Discussion is locked');
    expect(screen.getByLabelText('Reply')).toHaveValue('Hello');
  });
});
