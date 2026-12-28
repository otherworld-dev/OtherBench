import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { Connection, ConnectionKind } from '@otherbench/core/types/config.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';

vi.mock('../viewer/ViewerPanel.js', () => ({ ViewerPanel: () => null }));
vi.mock('../state/api.js', () => ({
  api: {
    claude: { planUsage: vi.fn(async () => ({ usage: null })), accounts: { list: vi.fn(async () => ({ accounts: [] })) } },
    turns: { setHead: vi.fn(), retry: vi.fn(), regenerate: vi.fn(), create: vi.fn(), cancel: vi.fn(async () => {}) },
    chats: { patch: vi.fn(), stop: vi.fn(async () => ({ stopped: [] })), stopComputer: vi.fn(async () => {}) },
    attachments: { upload: vi.fn(), list: vi.fn(), delete: vi.fn(), contentUrl: (id: string) => id, previewable: () => false },
    approvals: { resolve: vi.fn() },
    asks: { answer: vi.fn() },
    setupChanges: { forChat: vi.fn(async () => ({ changes: [] })), answer: vi.fn() },
  },
  ApiError: class ApiError extends Error {},
}));

import { Thread, THREAD_WINDOW } from '../panes/Thread.js';
import { useOtherBenchStore } from '../state/store.js';
import { takeovers } from './EngineChangeLine.js';

const conn = (id: string, kind: ConnectionKind, baseUrl: string | null = null): Connection => ({ id, name: id, kind, baseUrl, status: 'ok' }) as Connection;
const CONNECTIONS = [conn('cc', 'claude_code'), conn('cc-far', 'claude_code', 'https://api.example.com'), conn('goo', 'google'), conn('oll', 'ollama'), conn('oai', 'openai')];

let clock = 0;
beforeEach(() => {
  clock = 0;
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
});
afterEach(cleanup);

const user = (id: string, parentId: string | null): CanonMessage => ({ id, chatId: 'c1', parentId, role: 'user', parts: [{ type: 'text', text: `ask ${id}` }], status: 'complete', error: null, producedBy: null, createdAt: clock++ });
const reply = (id: string, parentId: string, connectionId: string, extra: Partial<CanonMessage> = {}): CanonMessage => ({
  id, chatId: 'c1', parentId, role: 'assistant', parts: [{ type: 'text', text: `answer ${id}` }], status: 'complete', error: null,
  producedBy: { profileId: `p-${connectionId}`, profileName: connectionId, connectionId, modelId: 'm' }, createdAt: clock++, ...extra,
});
/** A branch of turns, one reply each, by connection. */
const branch = (...by: string[]): CanonMessage[] => by.flatMap((c, i) => [user(`u${i}`, i === 0 ? null : `a${i - 1}`), reply(`a${i}`, `u${i}`, c)]);
const lines = (path: CanonMessage[], connections = CONNECTIONS): [string, string][] => [...takeovers(path, connections)];

function show(messages: CanonMessage[], headMessageId: string, connections = CONNECTIONS): void {
  const chat = { id: 'c1', title: 'Chat', profileId: 'p', headMessageId, workspace: null, runsOn: 'self', workspaceRoot: null, projectId: null, appId: null, archivedAt: null, createdAt: 1, updatedAt: 1 } as Chat;
  useOtherBenchStore.setState({ chats: [chat], connections, messages: Object.fromEntries(messages.map((m) => [m.id, m])) });
  render(<Thread chat={chat} />);
}
const shown = (): (string | null)[] => screen.queryAllByText(/took over from here/).map((e) => e.textContent);

describe('takeovers', () => {
  it("finds the replies whose AI isn't the one that wrote the reply before", () => {
    expect(lines(branch('cc', 'cc', 'goo', 'goo', 'oll', 'cc'))).toEqual([['a2', 'gemini'], ['a4', 'local'], ['a5', 'claude']]);
  });

  it('finds none in a chat that stays with one AI, nor at its first reply', () => {
    expect(lines(branch('goo'))).toEqual([]);
    expect(lines(branch('cc', 'cc', 'cc'))).toEqual([]);
  });

  it('counts a reply that failed before it had a session as its own AI', () => {
    const path = branch('cc', 'cc', 'goo');
    path[1] = { ...path[1]!, engineMeta: { engine: 'claude_code', sessionId: 's', backend: 'claude' } as never };
    path[3] = { ...path[3]!, status: 'error', error: { kind: 'rate_limit', message: 'limit', retryable: true }, parts: [] };
    expect(lines(path)).toEqual([['a2', 'gemini']]);
  });

  it('says nothing beside a reply whose connection is gone, before or after it', () => {
    const path = branch('cc', 'gone', 'goo', 'cc');
    // Even one that kept its session's name.
    path[3] = { ...path[3]!, engineMeta: { engine: 'claude_code', sessionId: 's', backend: 'claude' } as never };
    expect(lines(path)).toEqual([['a3', 'claude']]);
    expect(lines(branch('cc', 'goo'), [])).toEqual([]);
  });
});

describe('the line in the thread', () => {
  it('stands above the reply of the AI that took over', () => {
    show(branch('cc', 'oai'), 'a1');
    expect(shown()).toEqual(['OpenAI took over from here']);
    const line = screen.getByText('OpenAI took over from here');
    expect(line.compareDocumentPosition(screen.getByText('answer a1')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(within(screen.getByTestId('thread-scroll')).getByText('ask u1')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it.each([
    ['oll', 'A local model took over from here'],
    ['cc-far', 'Another AI took over from here'],
    ['cc', 'Claude took over from here'],
  ])('names who took over: %s', (connection, words) => {
    show(branch('oai', connection), 'a1');
    expect(shown()).toEqual([words]);
  });

  it('is there as soon as the reply starts, and still when it has finished or failed', () => {
    const [u0, a0, u1, a1] = branch('cc', 'goo');
    show([u0!, a0!, u1!, { ...a1!, status: 'streaming', parts: [] }], 'u1');
    expect(shown()).toEqual(['Gemini took over from here']);
    act(() => useOtherBenchStore.setState((s) => ({ messages: { ...s.messages, a1: a1! } })));
    expect(shown()).toEqual(['Gemini took over from here']);
    act(() => useOtherBenchStore.setState((s) => ({ messages: { ...s.messages, a1: { ...a1!, status: 'error', error: { kind: 'auth', message: 'no', retryable: false } } } })));
    expect(shown()).toEqual(['Gemini took over from here']);
  });

  it('is not shown in a chat that stays with one AI', () => {
    show(branch('cc', 'cc'), 'a1');
    expect(shown()).toEqual([]);
  });

  it('goes by the branch shown, not by replies on another', () => {
    const [u0, a0, u1, a1] = branch('cc', 'cc');
    show([u0!, a0!, u1!, a1!, user('other', 'a0'), reply('other-a', 'other', 'goo')], 'a1');
    expect(shown()).toEqual([]);
  });

  it('is not shown between compare variants, open or opened again, and shows once one is kept', async () => {
    const compare = [...branch('cc'), user('u1', 'a0'), reply('v1', 'u1', 'cc'), reply('v2', 'u1', 'goo')];
    show(compare, 'u1');
    expect(screen.getByRole('tablist', { name: 'Compare variants' })).toBeInTheDocument();
    expect(shown()).toEqual([]);
    cleanup();
    show(compare, 'v2');
    expect(shown()).toEqual(['Gemini took over from here']);
    await userEvent.click(screen.getByRole('button', { name: /other variant/ }));
    expect(screen.getByRole('tablist', { name: 'Compare variants' })).toBeInTheDocument();
    expect(shown()).toEqual([]);
  });

  it('looks back past where a long chat starts being drawn', () => {
    const by = Array.from({ length: THREAD_WINDOW / 2 + 1 }, (_, i) => (i === 0 ? 'cc' : 'goo'));
    const path = branch(...by);
    show(path, path.at(-1)!.id);
    expect(screen.queryByText('answer a0')).toBeNull();
    expect(shown()).toEqual(['Gemini took over from here']);
  });
});
