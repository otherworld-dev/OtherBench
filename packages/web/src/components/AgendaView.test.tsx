import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { CanonMessage, Part } from '@otherbench/core/types/messages.js';

const fetched = vi.hoisted((): { byChat: Record<string, { messages: unknown[]; headMessageId: string | null }> } => ({ byChat: {} }));
vi.mock('../state/api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../state/api.js')>();
  return {
    ...real,
    api: { ...real.api, chats: { ...real.api.chats, messages: vi.fn(async (id: string) => fetched.byChat[id] ?? { messages: [], headMessageId: null, usage: {} }) } },
  };
});

import { useOtherBenchStore } from '../state/store.js';
import { AgendaView } from './AgendaView.js';

const chat = (id: string, headMessageId: string | null, title = `Chat ${id}`): Chat => ({
  id, title, profileId: 'prof', headMessageId, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
  projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1,
});
const msg = (id: string, chatId: string, parentId: string | null, role: 'user' | 'assistant', parts: Part[]): CanonMessage =>
  ({ id, chatId, parentId, role, parts, status: 'complete', error: null, producedBy: null, createdAt: Date.now() });
const agendaParts = (args: unknown, id = 't1'): Part[] => [
  { type: 'tool-call', id, name: 'set_chat_agenda', args },
  { type: 'tool-result', id, name: 'set_chat_agenda', result: 'Agenda set.', isError: false },
];
const AGENDA = {
  topic: 'Adding the agenda tab',
  items: [
    { text: 'Spec', state: 'done' },
    { text: 'Build it', state: 'now' },
    { text: 'e2e test', state: 'away', chatId: 'child' },
    { text: 'Settings switch', state: 'todo' },
  ],
};

function load(chats: Chat[], messages: CanonMessage[]): void {
  useOtherBenchStore.setState({ chats, messages: Object.fromEntries(messages.map((m) => [m.id, m])) });
}

beforeEach(() => {
  fetched.byChat = {};
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
});

afterEach(() => cleanup());

describe('AgendaView', () => {
  it('says so when there is no chat or no agenda yet', () => {
    const { unmount } = render(<AgendaView chatId={null} />);
    expect(screen.getByTestId('chat-agenda-empty')).toHaveTextContent('Open a chat');
    unmount();
    load([chat('c', 'u1')], [msg('u1', 'c', null, 'user', [{ type: 'text', text: 'hi' }])]);
    render(<AgendaView chatId="c" />);
    expect(screen.getByTestId('chat-agenda-empty')).toHaveTextContent('No agenda yet.');
  });

  it('shows the topic, crosses off done items, highlights the current one and links a handed-off one', () => {
    load(
      [chat('c', 'a1'), chat('child', null, 'Agenda e2e')],
      [msg('u1', 'c', null, 'user', [{ type: 'text', text: 'plan it' }]), msg('a1', 'c', 'u1', 'assistant', [...agendaParts(AGENDA), { type: 'text', text: 'Planned.' }])]
    );
    render(<AgendaView chatId="c" />);
    expect(screen.getByTestId('chat-agenda-topic')).toHaveTextContent('Adding the agenda tab');
    expect(screen.getByText('1 of 4 done')).toBeInTheDocument();
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-state'))).toEqual(['done', 'now', 'away', 'todo']);
    expect(items[0]!.className).toContain('line-through');
    expect(items[1]).toHaveAttribute('aria-current', 'step');
    expect(screen.getByRole('button', { name: 'Agenda e2e' })).toBeInTheDocument();
    expect(screen.getByText(/Updated by the agent just now/)).toBeInTheDocument();
  });

  it("puts a handed-off item's chat link on its own cut-short line under the text, so a long title can't squeeze the text", () => {
    const long = 'Heads-up from the Otherworld-Services chat about the rename that is far too long to fit';
    load(
      [chat('c', 'a1'), chat('child', null, long)],
      [msg('u1', 'c', null, 'user', [{ type: 'text', text: 'plan it' }]), msg('a1', 'c', 'u1', 'assistant', agendaParts(AGENDA))]
    );
    render(<AgendaView chatId="c" />);
    const link = screen.getByRole('button', { name: long });
    expect(link).toHaveAttribute('title', long);
    expect(link.className).toContain('truncate');
    const holder = screen.getByTestId('chat-agenda-away-link');
    expect(holder.parentElement).toHaveTextContent(/^e2e test/);
    expect(holder.parentElement!.tagName).toBe('SPAN');
  });

  it('reads the newest agenda on the shown branch only', () => {
    load(
      [chat('c', 'a1')],
      [
        msg('u1', 'c', null, 'user', [{ type: 'text', text: 'plan it' }]),
        msg('a1', 'c', 'u1', 'assistant', agendaParts({ topic: 'Shown branch', items: [] })),
        msg('a2', 'c', 'u1', 'assistant', agendaParts({ topic: 'Other branch', items: [] }, 't2')),
      ]
    );
    render(<AgendaView chatId="c" />);
    expect(screen.getByTestId('chat-agenda-topic')).toHaveTextContent('Shown branch');
  });

  it("shows only a note in a chat another chat's agent made", () => {
    const text = 'Message from another OtherBench chat, "Parent" (chat p).\nThat chat\'s agent sent it.\nWhen you finish, reply.\n\nWrite the e2e test\nmore detail';
    load(
      [chat('c', 'a1'), chat('p', null, 'Parent')],
      [
        msg('u1', 'c', null, 'user', [{ type: 'chat-link', kind: 'from', chats: [{ chatId: 'p', title: 'Parent' }], sendIds: ['s'] }, { type: 'text', text }]),
        msg('a1', 'c', 'u1', 'assistant', agendaParts(AGENDA)),
      ]
    );
    render(<AgendaView chatId="c" />);
    expect(screen.getByTestId('chat-agenda-origin')).toHaveTextContent('Started from Parent to do: “Write the e2e test”. Its plan lives there.');
    expect(screen.queryByTestId('chat-agenda')).toBeNull();
  });

  it("carries a handed-over chat's agenda from the old chat until it writes its own", async () => {
    fetched.byChat.old = {
      headMessageId: 'oa',
      messages: [msg('ou', 'old', null, 'user', [{ type: 'text', text: 'x' }]), msg('oa', 'old', 'ou', 'assistant', agendaParts(AGENDA))],
    };
    load([chat('c', 'h'), chat('old', 'oa', 'Old chat')], [msg('h', 'c', null, 'assistant', [{ type: 'handover', direction: 'from', chatId: 'old', title: 'Old chat' }, { type: 'text', text: 'summary' }])]);
    render(<AgendaView chatId="c" />);
    await waitFor(() => expect(screen.getByTestId('chat-agenda-topic')).toHaveTextContent('Adding the agenda tab'));
    expect(screen.getByText(/Carried over from/)).toHaveTextContent('Carried over from Old chat');
  });
});
