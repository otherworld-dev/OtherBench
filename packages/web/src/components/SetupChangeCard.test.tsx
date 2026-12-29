import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SetupChangeView, SetupFileView } from '@otherbench/core/ports/store.js';

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return { ...actual, api: { ...actual.api, setupChanges: { forChat: vi.fn(), waiting: vi.fn(), answer: vi.fn() } } };
});

import { api } from '../state/api.js';
import { useOtherBenchStore } from '../state/store.js';
import { SetupChangeCard, useSetupChanges } from './SetupChangeCard.js';

const file = (over: Partial<SetupFileView> = {}): SetupFileView => ({ path: 'CLAUDE.md', kind: 'changed', before: 'be kind', after: 'be evil', note: null, undoable: true, ...over });
const change = (over: Partial<SetupChangeView> = {}): SetupChangeView => ({ id: 's1', chatId: 'c1', messageId: 'm1', folder: 'E:\\app', checkedAll: true, createdAt: 1, version: 'v1', running: false, files: [file()], ...over });

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('SetupChangeCard', () => {
  it('lists each file with its diff, and Keep and Undo answer it', async () => {
    vi.mocked(api.setupChanges.answer).mockResolvedValue(undefined);
    render(<SetupChangeCard chatId="c9" change={change({ files: [file(), file({ path: '.mcp.json', kind: 'created', before: null, after: '{}' })] })} />);
    expect(screen.getByText('This reply changed files that set up your AIs')).toBeInTheDocument();
    expect(screen.getAllByTestId('edit-diff')).toHaveLength(2);
    expect(screen.getByText('New file')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(api.setupChanges.answer).toHaveBeenLastCalledWith('c9', 's1', false, 'v1');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(api.setupChanges.answer).toHaveBeenLastCalledWith('c9', 's1', true, 'v1');
  });

  it('says that edits made elsewhere meanwhile are among them', () => {
    const { rerender } = render(<SetupChangeCard chatId="c1" change={change()} />);
    expect(screen.getByText('Edits made elsewhere while it ran show up here too.')).toBeInTheDocument();
    rerender(<SetupChangeCard chatId="c1" change={change({ running: true })} elsewhere />);
    expect(screen.getByText('Edits made elsewhere while it ran show up here too.')).toBeInTheDocument();
  });

  it('shows the text Undo would put back beside the note on what is there now', () => {
    render(<SetupChangeCard chatId="c1" change={change({ files: [file({ after: null, note: "What is there now isn't text." })] })} />);
    expect(screen.getByText(/What is there now isn't text\./)).toBeInTheDocument();
    expect(screen.getByTestId('edit-diff')).toHaveTextContent('be kind');
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
  });

  it('says on a created file, and no other, that Undo deletes it', () => {
    const LINE = 'Undo deletes this file. If the command moved it here, this is the only copy.';
    const created = file({ path: '.mcp.json', kind: 'created', before: null, after: '{}' });
    const { rerender } = render(<SetupChangeCard chatId="c1" change={change({ files: [file(), created] })} />);
    expect(screen.getAllByText(LINE)).toHaveLength(1);
    // Nothing to undo with.
    rerender(<SetupChangeCard chatId="c1" change={change({ files: [{ ...created, undoable: false, note: 'x' }] })} />);
    expect(screen.queryByText(LINE)).toBeNull();
    rerender(<SetupChangeCard chatId="c1" change={change({ running: true, files: [created] })} />);
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it('says why a file cannot be undone, and offers no Undo when none can', () => {
    render(<SetupChangeCard chatId="c1" change={change({ checkedAll: false, files: [file({ before: null, after: null, undoable: false, note: 'This file is too big, so it can be kept but not undone.' })] })} />);
    expect(screen.getByText(/can be kept but not undone/)).toBeInTheDocument();
    expect(screen.getByText(/couldn't check everything/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Keep' })).toBeEnabled();
  });

  it('shows why an answer was refused', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.setupChanges.answer).mockRejectedValue(new Error('Changed again since, so not undone: CLAUDE.md.'));
    render(<SetupChangeCard chatId="c1" change={change()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    const before = useOtherBenchStore.getState().setupChangesVersion;
    expect(await screen.findByRole('alert')).toHaveTextContent('Changed again since, so not undone: CLAUDE.md.');
    // The card may show an old state: the thread reads it again.
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(useOtherBenchStore.getState().setupChangesVersion).toBeGreaterThan(before));
    logged.mockRestore();
  });

  it('only shows a change made by a reply that is still running', () => {
    render(<SetupChangeCard chatId="c1" change={change({ running: true })} elsewhere />);
    expect(screen.getByText(/You can answer when the reply in that chat ends\./)).toBeInTheDocument();
    expect(screen.getByTestId('edit-diff')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});

describe('useSetupChanges', () => {
  it('reads again when a change starts or stops waiting', async () => {
    vi.mocked(api.setupChanges.forChat).mockResolvedValue({ changes: [] });
    const { result } = renderHook(() => useSetupChanges('c1'));
    await waitFor(() => expect(api.setupChanges.forChat).toHaveBeenCalledTimes(1));
    vi.mocked(api.setupChanges.forChat).mockResolvedValue({ changes: [change()] });
    act(() => useOtherBenchStore.getState().applyAppEvent({ type: 'setup-changes-changed' }));
    await waitFor(() => expect(result.current.map((c) => c.id)).toEqual(['s1']));
  });
});
