import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import { InspectorNotes, NOTES_SAVE_DELAY_MS } from './InspectorNotes.js';
import { ApiError, api } from '../state/api.js';
import { useOtherBenchStore } from '../state/store.js';
import { useToasts } from '../lib/toasts.js';

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return { ...actual, api: { chats: { patch: vi.fn() } } };
});

const mockedPatch = vi.mocked(api.chats.patch);

function makeChat(notes: string | null = null, id = 'chat-1'): Chat {
  return {
    id,
    title: 'A chat',
    profileId: 'profile-1',
    headMessageId: null,
    workspace: null,
    runsOn: 'node-1',
    pinned: false,
    projectPinned: false,
    unread: false,
    archivedAt: null,
    autoMode: false,
    projectId: null,
    memoryCursor: null,
    memoryExcluded: false,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    notes,
  } as Chat;
}

const box = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: 'My notes' });
const flush = async (): Promise<void> => {
  await act(async () => {});
};

beforeEach(() => {
  vi.useFakeTimers();
  mockedPatch.mockReset().mockImplementation(async (id, body) => makeChat((body as { notes: string | null }).notes, id));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useOtherBenchStore.setState({ chats: [] });
  useToasts.setState({ toasts: [] });
});

/** The chat as the store has it, as a sync or another window would leave it. */
function syncIn(chat: Chat): void {
  useOtherBenchStore.setState({ chats: [chat] });
}

describe('InspectorNotes', () => {
  it('shows the stored note', () => {
    render(<InspectorNotes chat={makeChat('left off at step 3')} />);
    expect(box()).toHaveValue('left off at step 3');
  });

  it(`saves ${NOTES_SAVE_DELAY_MS} ms after typing stops, as null when emptied`, async () => {
    expect(NOTES_SAVE_DELAY_MS).toBe(800);
    render(<InspectorNotes chat={makeChat()} />);
    fireEvent.change(box(), { target: { value: 'abc' } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(799)));
    expect(mockedPatch).not.toHaveBeenCalled();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(mockedPatch).toHaveBeenCalledWith('chat-1', { notes: 'abc' });
    await flush();

    fireEvent.change(box(), { target: { value: '' } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(800)));
    expect(mockedPatch).toHaveBeenLastCalledWith('chat-1', { notes: null });
    expect(mockedPatch).toHaveBeenCalledTimes(2);
  });

  it("doesn't save text that is already stored", async () => {
    render(<InspectorNotes chat={makeChat('same')} />);
    fireEvent.change(box(), { target: { value: 'same!' } });
    fireEvent.change(box(), { target: { value: 'same' } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(800)));
    fireEvent.blur(box());
    expect(mockedPatch).not.toHaveBeenCalled();
  });

  it('saves at once on blur and when the chat changes, to the chat it was typed in', async () => {
    const { unmount } = render(<InspectorNotes key="chat-1" chat={makeChat(null, 'chat-1')} />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: 'first' } });
    fireEvent.blur(box());
    expect(mockedPatch).toHaveBeenCalledWith('chat-1', { notes: 'first' });
    await flush();

    fireEvent.change(box(), { target: { value: 'second' } });
    unmount();
    expect(mockedPatch).toHaveBeenLastCalledWith('chat-1', { notes: 'second' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    expect(mockedPatch).toHaveBeenCalledTimes(2);
  });

  it('keeps what is being typed when a synced change arrives', async () => {
    const { rerender } = render(<InspectorNotes chat={makeChat()} />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: 'mine' } });
    rerender(<InspectorNotes chat={makeChat('theirs')} />);
    expect(box()).toHaveValue('mine');

    fireEvent.blur(box());
    await flush();
    rerender(<InspectorNotes chat={makeChat('later')} />);
    expect(box()).toHaveValue('later');
  });

  it('shows an error and keeps the text when the save fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockedPatch.mockRejectedValue(new ApiError(400, '"notes" can be at most 10,000 characters.'));
    render(<InspectorNotes chat={makeChat()} />);
    fireEvent.change(box(), { target: { value: 'too long' } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(800)));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t save the note: "notes" can be at most 10,000 characters.');
    expect(box()).toHaveValue('too long');
  });

  it('clears a note that arrived from elsewhere', async () => {
    syncIn(makeChat());
    const { rerender } = render(<InspectorNotes chat={makeChat()} />);
    syncIn(makeChat('B'));
    rerender(<InspectorNotes chat={makeChat('B')} />);
    expect(box()).toHaveValue('B');
    fireEvent.change(box(), { target: { value: '' } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(800)));
    expect(mockedPatch).toHaveBeenCalledWith('chat-1', { notes: null });
  });

  it('saves what was typed on blur when a change from elsewhere came in after the last save', async () => {
    syncIn(makeChat());
    const { rerender } = render(<InspectorNotes chat={makeChat()} />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: 'X' } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(800)));
    expect(mockedPatch).toHaveBeenCalledWith('chat-1', { notes: 'X' });
    syncIn(makeChat('B'));
    rerender(<InspectorNotes chat={makeChat('B')} />);
    expect(box()).toHaveValue('X');
    fireEvent.blur(box());
    expect(mockedPatch).toHaveBeenLastCalledWith('chat-1', { notes: 'X' });
    expect(mockedPatch).toHaveBeenCalledTimes(2);
  });

  it("doesn't save on focus and blur alone", () => {
    syncIn(makeChat('kept'));
    render(<InspectorNotes chat={makeChat('kept')} />);
    fireEvent.focus(box());
    fireEvent.blur(box());
    expect(mockedPatch).not.toHaveBeenCalled();
  });

  it('stops typing at 10,000 characters, the most the server takes', () => {
    render(<InspectorNotes chat={makeChat()} />);
    expect(box()).toHaveAttribute('maxlength', '10000');
  });

  it('says so in a toast when the save made on leaving the chat fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockedPatch.mockRejectedValue(new Error('offline'));
    syncIn(makeChat());
    const { unmount } = render(<InspectorNotes chat={makeChat()} />);
    fireEvent.change(box(), { target: { value: 'unsaved' } });
    unmount();
    await flush();
    expect(useToasts.getState().toasts).toEqual([expect.objectContaining({ tone: 'error', chatId: 'chat-1', text: "Couldn't save your note on A chat: offline" })]);
  });
});
