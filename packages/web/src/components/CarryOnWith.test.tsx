import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { useToasts } from '../lib/toasts.js';
import { useFeatures } from '../state/features.js';
import { useOtherBenchStore } from '../state/store.js';

vi.mock('../state/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../state/api.js')>()),
  api: { chats: { carryOn: vi.fn() }, claude: { accounts: { list: vi.fn(async () => ({ accounts: [] })) } } },
}));

import { api, ApiError } from '../state/api.js';
import { Message } from './Message.js';

const failed = (extra: Partial<CanonMessage> = {}): CanonMessage => ({
  id: 'm1', chatId: 'c1', parentId: 'u1', role: 'assistant', parts: [], status: 'error',
  error: { kind: 'rate_limit', message: 'limit', retryable: true },
  producedBy: { profileId: 'cc', profileName: 'CC', connectionId: 'k-cc', modelId: 'x' }, createdAt: 0, ...extra,
});
const RUNNING = new ApiError(409, 'Claude is still working in the background in this chat.', 'background-running');

function setup(chat: Record<string, unknown> = {}, messages: CanonMessage[] = []): void {
  useOtherBenchStore.setState({
    chats: [{ id: 'c1', profileId: 'cc', runsOn: 'here', ...chat }] as never,
    machines: { self: { id: 'here', name: 'PC' }, peers: [] } as never,
    messages: Object.fromEntries(messages.map((m) => [m.id, m])),
    connections: [{ id: 'k-cc', kind: 'claude_code' }, { id: 'k-g', kind: 'google', status: 'ok' }, { id: 'k-m', kind: 'mock', status: 'ok' }] as never,
    profiles: [
      { id: 'misc', name: 'Misc', connectionId: 'k-m', archivedAt: null },
      { id: 'cc', name: 'CC', connectionId: 'k-cc', archivedAt: null },
      { id: 'flash', name: 'Flash', connectionId: 'k-g', archivedAt: null },
      { id: 'pro', name: 'Pro', connectionId: 'k-g', archivedAt: null },
    ] as never,
  });
}
const button = (): HTMLElement | null => screen.queryByRole('button', { name: 'Carry on with...' });

describe('Carry on with...', () => {
  const carryOn = vi.mocked(api.chats.carryOn);
  beforeEach(() => {
    useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
    useToasts.setState({ toasts: [] });
    useFeatures.setState({ engineDefaults: {} });
    carryOn.mockReset().mockResolvedValue({ userMessageId: 'u2', assistantMessageIds: ['m2'] });
    setup();
  });
  afterEach(cleanup);

  it('lists the other AIs, one line each, and carries on with the one chosen', async () => {
    useFeatures.setState({ engineDefaults: { gemini: 'pro' } });
    render(<Message message={failed()} />);
    await userEvent.click(button()!);
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Gemini · Pro', 'Other · Misc']);
    expect(carryOn).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Gemini · Pro' }));
    expect(carryOn).toHaveBeenCalledExactlyOnceWith('c1', { messageId: 'm1', profileId: 'pro' });
    // The message box of this chat goes to that profile too.
    await waitFor(() => expect(useOtherBenchStore.getState().composerProfilePick).toMatchObject({ chatId: 'c1', profileId: 'pro' }));
  });

  it.each(['rate_limit', 'auth', 'transient', 'content_filter'] as const)('shows for a reply failed with %s', (kind) => {
    render(<Message message={failed({ error: { kind, message: 'x', retryable: false } })} />);
    expect(button()).toBeInTheDocument();
  });

  it('shows for a reply the model declined, though it is stored as complete, and for no other complete reply', () => {
    const text = 'The model declined to go on with this.';
    const { unmount } = render(<Message message={failed({ status: 'complete', error: null, parts: [{ type: 'notice', text, refused: true }] })} />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(button()).toBeInTheDocument();
    unmount();
    render(<Message message={failed({ status: 'complete', error: null, parts: [{ type: 'notice', text }] })} />);
    expect(button()).toBeNull();
  });

  it('is absent for any other failure, and for a reply that did not fail', () => {
    for (const m of [failed({ error: { kind: 'context_overflow', message: 'x', retryable: false } }), failed({ status: 'cancelled' }), failed({ status: 'complete', error: null })]) {
      const { unmount } = render(<Message message={m} />);
      expect(button()).toBeNull();
      unmount();
    }
  });

  it.each([
    ['job', { locked: 'job' }],
    ['guided', { locked: 'guided:helper' }],
    ["guided, by its server's word", { guided: { addonId: 'helper', addonName: 'Helper', endedReason: null, here: true } }],
    ['locked in an unknown way', { locked: 'new-thing' }],
    ['run by another machine', { runsOn: 'laptop' }],
  ])('is absent in a chat that is %s', (_what, chat) => {
    setup(chat);
    render(<Message message={failed()} />);
    expect(button()).toBeNull();
  });

  it('is absent on a handover summary, and once something follows the reply', () => {
    const user = (id: string, parentId: string | null, parts: CanonMessage['parts']): CanonMessage => ({ ...failed(), id, parentId, role: 'user', parts, status: 'complete', error: null, producedBy: null });
    setup({}, [user('u1', null, [{ type: 'handover-request' }])]);
    const { unmount } = render(<Message message={failed()} />);
    expect(button()).toBeNull();
    unmount();
    setup({}, [user('u2', 'm1', [{ type: 'text', text: 'go on' }])]);
    render(<Message message={failed()} />);
    expect(button()).toBeNull();
  });

  it('is absent on a failed compact', () => {
    setup({}, [{ ...failed(), id: 'u1', parentId: null, role: 'user', parts: [{ type: 'context', kind: 'compact' }], status: 'complete', error: null, producedBy: null }]);
    render(<Message message={failed()} />);
    expect(button()).toBeNull();
  });

  it('is absent with no other AI to offer', () => {
    useOtherBenchStore.setState((s) => ({ profiles: s.profiles.filter((p) => p.id === 'cc') }));
    render(<Message message={failed()} />);
    expect(button()).toBeNull();
  });

  it('asks when Claude works in the background, and stops it only on a yes', async () => {
    carryOn.mockRejectedValueOnce(RUNNING);
    render(<Message message={failed()} />);
    await userEvent.click(button()!);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Gemini · Flash' }));
    expect(await screen.findByRole('alertdialog', { name: 'Claude is still working' })).toHaveTextContent('Flash');
    expect(carryOn).toHaveBeenCalledOnce();
    expect(useToasts.getState().toasts).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Stop it and send' }));
    expect(carryOn).toHaveBeenLastCalledWith('c1', { messageId: 'm1', profileId: 'flash', stopBackground: true });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it("keeps the question open when Claude replies by itself meanwhile, and shows the server's refusal in it", async () => {
    carryOn.mockRejectedValueOnce(RUNNING).mockRejectedValueOnce(new ApiError(409, 'That reply has been carried on already.'));
    render(<Message message={failed()} />);
    await userEvent.click(button()!);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Gemini · Flash' }));
    await screen.findByRole('alertdialog');
    act(() => useOtherBenchStore.setState({ messages: { m9: { ...failed(), id: 'm9', parentId: 'm1' } } }));
    expect(button()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Stop it and send' }));
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('That reply has been carried on already.'));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it("keeps the question's answer when Claude replies while the send is under way", async () => {
    let refuse!: (err: Error) => void;
    carryOn.mockRejectedValueOnce(RUNNING).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
    render(<Message message={failed()} />);
    await userEvent.click(button()!);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Gemini · Flash' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Stop it and send' }));
    act(() => useOtherBenchStore.setState({ messages: { m9: { ...failed(), id: 'm9', parentId: 'm1' } } }));
    act(() => refuse(new ApiError(409, 'That reply has been carried on already.')));
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('That reply has been carried on already.'));
  });

  it('says why it was refused', async () => {
    carryOn.mockRejectedValue(new ApiError(409, 'That reply has been carried on already.'));
    render(<Message message={failed()} />);
    await userEvent.click(button()!);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Gemini · Flash' }));
    await waitFor(() => expect(useToasts.getState().toasts[0]?.text).toBe('That reply has been carried on already.'));
    expect(useOtherBenchStore.getState().composerProfilePick).toBeNull();
  });
});
