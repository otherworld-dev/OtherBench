import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { useOtherBenchStore } from '../state/store.js';
import { THREAD_WINDOW, Thread } from './Thread.js';
import { useClaudeAccounts } from '../state/claudeAccounts.js';
import { useViewerStore, viewerFor } from '../viewer/state.js';
import { useToasts } from '../lib/toasts.js';

vi.mock('../viewer/ViewerPanel.js', () => ({ ViewerPanel: ({ browserUsed }: { browserUsed?: boolean }) => <aside aria-label="Viewer" data-browser-used={String(browserUsed)} /> }));

// The git bar has its own tests (code/GitBar.test.tsx); here only where it goes and what it is given.
vi.mock('../code/GitBar.js', () => ({
  GitBar: ({ chat, messages }: { chat: { id: string }; messages: { id: string }[] }) => (
    <div data-testid="git-bar" data-chat={chat.id} data-messages={messages.map((m) => m.id).sort().join(',')} />
  ),
}));

vi.mock('../state/api.js', () => ({
  api: {
    claude: { planUsage: vi.fn(async () => ({ usage: null })), accounts: { list: vi.fn(async () => ({ accounts: [] })) } },
    turns: {
      setHead: vi.fn(),
      retry: vi.fn(),
      regenerate: vi.fn(),
      create: vi.fn(),
      cancel: vi.fn(async () => {}),
    },
    chats: { patch: vi.fn(), stop: vi.fn(async () => ({ stopped: [] })), stopComputer: vi.fn(async () => {}) },
    attachments: { upload: vi.fn(), list: vi.fn(), delete: vi.fn(), contentUrl: (id: string) => id, previewable: () => false },
    approvals: { resolve: vi.fn() },
    asks: { answer: vi.fn() },
    library: { waiting: vi.fn(async () => ({ waiting: null })) },
    setupChanges: { forChat: vi.fn(async () => ({ changes: [] })), answer: vi.fn() },
  },
  ApiError: class ApiError extends Error {
    readonly status: number;
    readonly kind: string | undefined;
    constructor(status: number, message: string, kind?: string) {
      super(message);
      this.status = status;
      this.kind = kind;
    }
  },
}));

import { api, ApiError } from '../state/api.js';

const mockedSetHead = vi.mocked(api.turns.setHead);
const mockedRetry = vi.mocked(api.turns.retry);
const mockedRegenerate = vi.mocked(api.turns.regenerate);
const mockedCreate = vi.mocked(api.turns.create);

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: 'chat-1',
    title: 'Chat 1',
    profileId: 'p1',
    headMessageId: null,
    workspace: null,
    runsOn: 'node-self',
    workspaceRoot: null,
    pinned: false,
    projectPinned: false,
    unread: false,
    autoMode: false,
    projectId: null, appId: null,
    memoryCursor: null,
    memoryExcluded: false,
    sortOrder: 0,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeMessage(id: string, chatId: string, overrides: Partial<CanonMessage> = {}): CanonMessage {
  return {
    id,
    chatId,
    parentId: null,
    role: 'user',
    parts: [{ type: 'text', text: `text of ${id}` }],
    status: 'complete',
    error: null,
    producedBy: null,
    createdAt: 0,
    ...overrides,
  };
}

function variantMessage(id: string, parentId: string, overrides: Partial<CanonMessage> = {}): CanonMessage {
  return makeMessage(id, 'chat-1', {
    parentId,
    role: 'assistant',
    producedBy: { profileId: id, profileName: `Profile ${id}`, connectionId: 'c1', modelId: 'model-x' },
    ...overrides,
  });
}

function reset(): void {
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  mockedSetHead.mockReset();
  mockedRetry.mockReset();
  mockedRegenerate.mockReset();
  mockedCreate.mockReset();
  vi.mocked(api.turns.cancel).mockClear();
  vi.mocked(api.chats.stop).mockClear();
}

/**
 * Renders Thread wired to a chat pulled reactively out of the store (as
 * App.tsx does), rather than a static prop -- needed for the optimistic
 * update / revert tests below, where `setHeadMessageId` mutates the store
 * and the component must see that change flow back through as a new
 * `chat.headMessageId`.
 */
function ThreadForChat({ chatId }: { chatId: string }): ReturnType<typeof Thread> {
  const chat = useOtherBenchStore((s) => s.chats.find((c) => c.id === chatId) ?? null);
  return <Thread chat={chat} />;
}

describe('Thread', () => {
  beforeEach(reset);
  afterEach(cleanup);

  it('tints a chat pinned to another Claude account and badges its name; a main or default chat has no tint', () => {
    const view = (slug: string, name: string, colour: string | null) => ({ slug, name, colour, configDir: null, main: slug === 'main', default: slug === 'main', limitedUntil: null, signedIn: true, email: null, subscriptionType: null, signingIn: false });
    useClaudeAccounts.setState({ accounts: [view('main', 'Main', null), view('vh', 'VH', '#e0a030')] });
    useOtherBenchStore.setState({ chats: [makeChat({ claudeAccount: 'vh' })] });
    const { unmount } = render(<ThreadForChat chatId="chat-1" />);
    const root = screen.getByRole('region', { name: 'Chat 1' });
    expect(root).toHaveAttribute('data-account', 'vh');
    expect(root.style.getPropertyValue('--account-colour')).toBe('#e0a030');
    expect(screen.getByLabelText('Claude account')).toHaveTextContent('VH');
    unmount();
    // A colourless account is still tinted (the accent), and a missing one is still badged by its slug.
    useClaudeAccounts.setState({ accounts: [view('main', 'Main', null), view('plain', 'Plain', null)] });
    useOtherBenchStore.setState({ chats: [makeChat({ claudeAccount: 'plain' })] });
    const plain = render(<ThreadForChat chatId="chat-1" />);
    expect(screen.getByRole('region', { name: 'Chat 1' })).toHaveAttribute('data-account', 'plain');
    expect(screen.getByRole('region', { name: 'Chat 1' }).style.getPropertyValue('--account-colour')).toBe('var(--accent)');
    plain.unmount();
    useOtherBenchStore.setState({ chats: [makeChat({ claudeAccount: 'gone' })] });
    const gone = render(<ThreadForChat chatId="chat-1" />);
    expect(screen.getByLabelText('Claude account')).toHaveTextContent('gone');
    gone.unmount();
    for (const claudeAccount of ['main', null]) {
      useOtherBenchStore.setState({ chats: [makeChat({ claudeAccount })] });
      const r = render(<ThreadForChat chatId="chat-1" />);
      expect(screen.getByRole('region', { name: 'Chat 1' })).not.toHaveAttribute('data-account');
      expect(screen.queryByLabelText('Claude account')).toBeNull();
      r.unmount();
    }
  });

  it('shows and hides the viewer beside the chat, remembered per chat', async () => {
    useViewerStore.setState({ viewers: {} });
    useOtherBenchStore.setState({ chats: [makeChat()] });
    render(<ThreadForChat chatId="chat-1" />);
    const user = userEvent.setup();
    expect(screen.queryByRole('complementary', { name: 'Viewer' })).toBeNull();
    // In the pane's header row, not floating over the thread.
    expect(within(screen.getByRole('region', { name: 'Conversation' })).getByRole('button', { name: 'Viewer' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Viewer' }));
    expect(screen.getByRole('complementary', { name: 'Viewer' })).toBeInTheDocument();
    expect(viewerFor(useViewerStore.getState().viewers, 'chat-1').open).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Viewer' }));
    expect(screen.queryByRole('complementary', { name: 'Viewer' })).toBeNull();
  });

  it("shows the git bar above an app chat's thread, given every message of the chat's tree, and never in a Chat mode chat", () => {
    useOtherBenchStore.setState({
      chats: [makeChat({ appId: 'a1', headMessageId: 'v1' }), makeChat({ id: 'chat-2' })],
      messages: {
        u1: makeMessage('u1', 'chat-1'),
        v1: variantMessage('v1', 'u1'),
        v2: variantMessage('v2', 'u1', { producedBy: { profileId: 'p', profileName: 'P', connectionId: 'c1', modelId: 'm', regenerated: true } }),
        other: makeMessage('other', 'chat-2'),
      },
    });
    const { unmount } = render(<ThreadForChat chatId="chat-1" />);
    const bar = screen.getByTestId('git-bar');
    expect(bar).toHaveAttribute('data-chat', 'chat-1');
    // Both branches, not only the one showing; never another chat's.
    expect(bar).toHaveAttribute('data-messages', 'u1,v1,v2');
    // Above the thread itself.
    expect(bar.compareDocumentPosition(screen.getByTestId('thread-scroll')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    unmount();
    const second = render(<ThreadForChat chatId="chat-2" />);
    expect(screen.queryByTestId('git-bar')).toBeNull();
    second.unmount();
    // A guided chat is only listed under its app.
    useOtherBenchStore.setState((s) => ({ chats: s.chats.map((c) => (c.id === 'chat-1' ? { ...c, guided: { addonId: 'helper', addonName: 'Helper', endedReason: null, here: true } } : c)) }));
    render(<ThreadForChat chatId="chat-1" />);
    expect(screen.queryByTestId('git-bar')).toBeNull();
    expect(screen.getAllByTestId('read-only-chip').length).toBeGreaterThan(0);
  });

  it('draws a line under the last message a model API is sent as a summary, with the summary behind it, and none on a branch without one', () => {
    const reply = (id: string, parentId: string, parts: CanonMessage['parts']): CanonMessage =>
      makeMessage(id, 'chat-1', { parentId, role: 'assistant', parts, producedBy: { profileId: 'p1', profileName: 'P', connectionId: 'c1', modelId: 'model-x' } });
    useOtherBenchStore.setState({
      chats: [makeChat({ headMessageId: 'r3' })],
      messages: {
        u1: makeMessage('u1', 'chat-1'),
        r1: reply('r1', 'u1', [{ type: 'text', text: 'reply one' }]),
        u2: makeMessage('u2', 'chat-1', { parentId: 'r1' }),
        r2: reply('r2', 'u2', [{ type: 'text', text: 'reply two' }]),
        u3: makeMessage('u3', 'chat-1', { parentId: 'r2' }),
        r3: reply('r3', 'u3', [{ type: 'history-summary', uptoMessageId: 'r1', covered: 'h', text: 'What the first exchange settled.' }, { type: 'text', text: 'reply three' }]),
        // An edit of the second question: a branch the summary's reply isn't on.
        u2b: makeMessage('u2b', 'chat-1', { parentId: 'r1', createdAt: 5 }),
      },
    });
    render(<ThreadForChat chatId="chat-1" />);
    const line = screen.getByText('Earlier messages are summarised for the model from here up').closest('[data-history-summary]')!;
    // Straight after the first reply, before the second question; every message is still drawn.
    expect(line.compareDocumentPosition(screen.getByText('reply one')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(line.compareDocumentPosition(screen.getByText('text of u2')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('text of u1')).toBeInTheDocument();
    expect(screen.queryByText('What the first exchange settled.')).toBeNull();
    fireEvent.click(within(line as HTMLElement).getByRole('button', { name: 'Show summary' }));
    expect(screen.getByText('What the first exchange settled.')).toBeInTheDocument();
    expect(screen.getByText('reply three')).toBeInTheDocument();

    cleanup();
    useOtherBenchStore.setState((s) => ({ chats: s.chats.map((c) => ({ ...c, headMessageId: 'u2b' })) }));
    render(<ThreadForChat chatId="chat-1" />);
    expect(within(screen.getByTestId('thread-scroll')).getByText('text of u2b')).toBeInTheDocument();
    expect(screen.queryByText('Earlier messages are summarised for the model from here up')).toBeNull();
  });

  it("keeps showing the conversation while its new head hasn't loaded yet, instead of blanking the thread", () => {
    useOtherBenchStore.setState({
      chats: [makeChat({ headMessageId: 'r1' })],
      messages: { u1: makeMessage('u1', 'chat-1'), r1: variantMessage('r1', 'u1', { parts: [{ type: 'text', text: 'the first reply' }] }) },
    });
    render(<ThreadForChat chatId="chat-1" />);
    const thread = (): ReturnType<typeof within> => within(screen.getByTestId('thread-scroll'));
    expect(thread().getByText('text of u1')).toBeInTheDocument();

    // A message sent while a reply ran goes out on the server: the chat's head moves to it before its messages arrive.
    act(() => useOtherBenchStore.setState((s) => ({ chats: s.chats.map((c) => ({ ...c, headMessageId: 'u2' })) })));
    expect(thread().getByText('text of u1')).toBeInTheDocument();
    expect(thread().getByText('the first reply')).toBeInTheDocument();

    // Once they arrive, the thread follows the new head.
    act(() =>
      useOtherBenchStore.setState((s) => ({
        messages: { ...s.messages, u2: makeMessage('u2', 'chat-1', { parentId: 'r1', parts: [{ type: 'text', text: 'the waiting message' }] }) },
      }))
    );
    expect(thread().getByText('the waiting message')).toBeInTheDocument();
    expect(thread().getByText('text of u1')).toBeInTheDocument();
  });

  it("shows Gwyn waiting while an opened chat's messages load, not the empty-chat line, then the conversation", () => {
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: 'u1' })], messages: {} });
    render(<ThreadForChat chatId="chat-1" />);
    // A live region, so a screen reader hears it.
    expect(screen.getByText('Opening the chat…').closest('[role="status"]')).not.toBeNull();
    expect(screen.getByTestId('gwyn')).toHaveAttribute('data-mood', 'loading');
    expect(screen.queryByText(/No messages yet/)).toBeNull();

    act(() => useOtherBenchStore.setState({ messages: { u1: makeMessage('u1', 'chat-1') } }));
    expect(within(screen.getByTestId('thread-scroll')).getByText('text of u1')).toBeInTheDocument();
    expect(screen.queryByText('Opening the chat…')).toBeNull();
    expect(screen.queryByTestId('gwyn')).toBeNull();
  });

  it("says so when an opened chat's messages didn't load, with a Retry that loads them again", async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: 'u1' })], messages: {}, chatLoadErrors: { 'chat-1': 'server unreachable' } });
    render(<ThreadForChat chatId="chat-1" />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't open this chat.");
    expect(alert).toHaveTextContent('server unreachable');
    expect(screen.queryByText('Opening the chat…')).toBeNull();

    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Retry' }));
    // Asked to load again (useChatSync does it), and back to opening meanwhile.
    expect(useOtherBenchStore.getState().chatReloads['chat-1']).toBe(1);
    expect(useOtherBenchStore.getState().chatLoadErrors).toEqual({});
    expect(screen.getByText('Opening the chat…')).toBeInTheDocument();
  });

  it("keeps showing a chat's messages when a later reload of them fails", () => {
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: 'u1' })], messages: { u1: makeMessage('u1', 'chat-1') }, chatLoadErrors: { 'chat-1': 'server unreachable' } });
    render(<ThreadForChat chatId="chat-1" />);
    expect(within(screen.getByTestId('thread-scroll')).getByText('text of u1')).toBeInTheDocument();
    expect(screen.queryByText("Couldn't open this chat.")).toBeNull();
  });

  it("a message that can't be drawn takes out only itself, and offers its raw content", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A part shape this build doesn't know how to draw (text that isn't text), as a newer paired machine might send.
    const odd = variantMessage('odd', 'u1', { parts: [{ type: 'text', text: { not: 'a string' } as unknown as string }] });
    useOtherBenchStore.setState({
      chats: [makeChat({ headMessageId: 'u2' })],
      messages: { u1: makeMessage('u1', 'chat-1'), odd, u2: makeMessage('u2', 'chat-1', { parentId: 'odd' }) },
    });
    render(<ThreadForChat chatId="chat-1" />);
    const thread = within(screen.getByTestId('thread-scroll'));
    expect(thread.getByText('text of u1')).toBeInTheDocument();
    expect(thread.getByText('text of u2')).toBeInTheDocument();
    const alert = thread.getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't show this message.");
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Show raw content' }));
    expect(alert).toHaveTextContent('"not": "a string"');
    // The message box is still there to carry on with.
    expect(screen.getByRole('textbox', { name: /message/i })).toBeInTheDocument();
    logged.mockRestore();
  });

  it('shows a setup change under the reply that made it, and one from elsewhere at the end', async () => {
    const change = (id: string, messageId: string) => ({ id, chatId: 'chat-1', messageId, folder: 'E:/app', checkedAll: true, createdAt: 1, version: 'v', running: false, files: [] });
    vi.mocked(api.setupChanges.forChat).mockResolvedValueOnce({ changes: [change('s1', 'a1'), change('s2', 'gone')] });
    useOtherBenchStore.setState({
      chats: [makeChat({ headMessageId: 'u2' })],
      messages: Object.fromEntries([makeMessage('u1', 'chat-1'), variantMessage('a1', 'u1'), makeMessage('u2', 'chat-1', { parentId: 'a1' })].map((m) => [m.id, m])),
    });
    render(<ThreadForChat chatId="chat-1" />);
    const own = await screen.findByText('This reply changed files that set up your AIs');
    const elsewhere = screen.getByText('A reply changed files that set up your AIs');
    const next = screen.getByText('text of u2', { selector: '[data-message-body]' });
    expect(own.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(elsewhere.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('has Gwyn wave in a chat with no messages yet', () => {
    useOtherBenchStore.setState({ chats: [makeChat()] });
    render(<ThreadForChat chatId="chat-1" />);
    expect(screen.getByText(/No messages yet/)).toBeInTheDocument();
    expect(screen.getByTestId('gwyn')).toHaveAttribute('data-mood', 'wave');
    expect(screen.queryByText('Opening the chat…')).toBeNull();
  });

  it('shows the computer-use banner above the composer only while this chat controls the computer', () => {
    useOtherBenchStore.setState({ chats: [makeChat()] });
    render(<ThreadForChat chatId="chat-1" />);
    expect(screen.queryByTestId('computer-banner')).toBeNull();
    act(() => useOtherBenchStore.getState().applyAppEvent({ type: 'computer-session', chatId: 'chat-1', active: true, lastAction: 'click at 1, 2' }));
    expect(screen.getByTestId('computer-banner')).toHaveTextContent('OtherBench is controlling this computer.');
    act(() => useOtherBenchStore.getState().applyAppEvent({ type: 'computer-session', chatId: 'chat-1', active: false }));
    expect(screen.queryByTestId('computer-banner')).toBeNull();
  });

  it("tells the viewer the model used the browser only from this chat's own messages", () => {
    useViewerStore.setState({ viewers: {} });
    useViewerStore.getState().setOpen('chat-1', true);
    const browserCall = (id: string, chatId: string) =>
      ({ id, chatId, parentId: null, role: 'assistant', parts: [{ type: 'tool-call', id: `t-${id}`, name: 'browser', args: {} }], status: 'complete', error: null, producedBy: null, createdAt: 1 }) as unknown as CanonMessage;
    useOtherBenchStore.setState({ chats: [makeChat(), makeChat({ id: 'chat-2' })], messages: { other: browserCall('other', 'chat-2') } });
    render(<ThreadForChat chatId="chat-1" />);
    expect(screen.getByRole('complementary', { name: 'Viewer' })).toHaveAttribute('data-browser-used', 'false');
    act(() => useOtherBenchStore.setState((s) => ({ messages: { ...s.messages, mine: browserCall('mine', 'chat-1') } })));
    expect(screen.getByRole('complementary', { name: 'Viewer' })).toHaveAttribute('data-browser-used', 'true');
  });

  // CRITICAL reproduction (task 19/20 brief): Thread must scope tree
  // computation to the active chat. Before the fix, Thread fed
  // `Object.values(messages)` -- the store's flat, cross-chat pool -- into
  // `siblingsOf`/`activePath`, so once two+ chats had been loaded in one
  // session, their unrelated root messages (all `parentId: null`) were
  // grouped as compare-turn siblings of one another. This test must FAIL
  // against the unfixed code.
  it('does not show a compare chip or tab strip on a chat whose root message merely shares parentId:null with other chats loaded in the same session', () => {
    const rootA = makeMessage('root-a', 'chat-a');
    const rootB = makeMessage('root-b', 'chat-b');
    const rootC = makeMessage('root-c', 'chat-c');

    useOtherBenchStore.getState().loadMessages('chat-a', [rootA], null);
    useOtherBenchStore.getState().loadMessages('chat-b', [rootB], null);
    useOtherBenchStore.getState().loadMessages('chat-c', [rootC], null);

    const chatA = makeChat({ id: 'chat-a', headMessageId: 'root-a' });

    render(<Thread chat={chatA} />);

    expect(within(screen.getByTestId('thread-scroll')).getByText('text of root-a')).toBeInTheDocument();
    expect(screen.queryByTestId('reopen-variants-chip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument();
  });

  it('renders an open tab strip for an unresolved compare turn (head still on the parent user message)', () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const variantA = variantMessage('variant-a', 'root', { createdAt: 1, parts: [{ type: 'text', text: 'reply A' }] });
    const variantB = variantMessage('variant-b', 'root', { createdAt: 2, parts: [{ type: 'text', text: 'reply B' }] });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, variantA, variantB], null);
    // Head is on the USER message -- nothing has been kept yet.
    const chat = makeChat({ headMessageId: 'root' });

    render(<Thread chat={chat} />);

    expect(screen.getByTestId('variant-tabs')).toBeInTheDocument();
    expect(screen.getByTestId('variant-tab-variant-a')).toBeInTheDocument();
    expect(screen.getByTestId('variant-tab-variant-b')).toBeInTheDocument();
    // Unresolved -- no chip anywhere, and no Collapse button (nothing to collapse back to).
    expect(screen.queryByTestId('reopen-variants-chip')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /collapse variants/i })).not.toBeInTheDocument();
  });

  it('a single-profile reply renders automatically even though head only advances to the user message', () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const reply = variantMessage('reply', 'root', { createdAt: 1, parts: [{ type: 'text', text: 'the only reply' }] });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, reply], null);
    const chat = makeChat({ headMessageId: 'root' });

    render(<Thread chat={chat} />);

    expect(screen.getByText('the only reply')).toBeInTheDocument();
    expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument();
  });

  it('a resolved compare turn (head already on one variant) renders as an ordinary message with a chip, which reopens the tab strip', async () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const variantA = variantMessage('variant-a', 'root', { createdAt: 1, parts: [{ type: 'text', text: 'reply A' }] });
    const variantB = variantMessage('variant-b', 'root', { createdAt: 2, parts: [{ type: 'text', text: 'reply B' }] });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, variantA, variantB], null);
    const chat = makeChat({ headMessageId: 'variant-b' });

    const user = userEvent.setup();
    render(<Thread chat={chat} />);

    expect(screen.getByText('reply B')).toBeInTheDocument();
    expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument();
    const chip = screen.getByTestId('reopen-variants-chip');
    expect(chip).toHaveTextContent('⤺ 1 other variant');

    await user.click(chip);

    const tabs = screen.getByTestId('variant-tabs');
    expect(within(tabs).getByTestId('variant-tab-variant-a')).toBeInTheDocument();
    expect(within(tabs).getByTestId('variant-tab-variant-b')).toBeInTheDocument();
    // Reopened (not fresh/unresolved) -- a Collapse button is offered.
    expect(screen.getByRole('button', { name: /collapse variants/i })).toBeInTheDocument();
  });

  it('Keep issues the head call and collapses the open tab strip back into an ordinary message', async () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const variantA = variantMessage('variant-a', 'root', { createdAt: 1, parts: [{ type: 'text', text: 'reply A' }] });
    const variantB = variantMessage('variant-b', 'root', { createdAt: 2, parts: [{ type: 'text', text: 'reply B' }] });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, variantA, variantB], null);
    useOtherBenchStore.getState().setChats([makeChat({ headMessageId: 'root' })]);
    mockedSetHead.mockResolvedValue(makeChat({ headMessageId: 'variant-b' }));

    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);

    expect(screen.getByTestId('variant-tabs')).toBeInTheDocument();
    await user.click(screen.getByTestId('variant-tab-variant-b'));
    await user.click(screen.getByRole('button', { name: /keep this one/i }));

    await waitFor(() => expect(mockedSetHead).toHaveBeenCalledWith('chat-1', 'variant-b'));
    // Collapsed: the tab strip is gone, replaced by the kept message + chip for the other variant.
    await waitFor(() => expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument());
    expect(screen.getByText('reply B')).toBeInTheDocument();
    expect(screen.getByTestId('reopen-variants-chip')).toHaveTextContent('⤺ 1 other variant');
  });

  it('reverts the optimistic Keep and surfaces an error when the server rejects setHead', async () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const variantA = variantMessage('variant-a', 'root', { createdAt: 1, parts: [{ type: 'text', text: 'reply A' }] });
    const variantB = variantMessage('variant-b', 'root', { createdAt: 2, parts: [{ type: 'text', text: 'reply B' }] });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, variantA, variantB], null);
    useOtherBenchStore.getState().setChats([makeChat({ headMessageId: 'variant-b' })]);
    mockedSetHead.mockRejectedValue(new Error('Bad Request'));

    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);

    await user.click(screen.getByTestId('reopen-variants-chip'));
    await user.click(screen.getByTestId('variant-tab-variant-a'));
    await user.click(screen.getByRole('button', { name: /keep this one/i }));

    await waitFor(() => expect(mockedSetHead).toHaveBeenCalledWith('chat-1', 'variant-a'));
    // Reverted back to variant-b once the server rejected the switch.
    await waitFor(() => expect(useOtherBenchStore.getState().chats[0]?.headMessageId).toBe('variant-b'));
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn't keep|failed to keep/i);
  });

  it('Retry asks first when Claude works in the background, and the failed reply is back meanwhile', async () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const failing = variantMessage('failing', 'root', { createdAt: 1, status: 'error', error: { kind: 'rate_limit', message: 'boom', retryable: true } });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, failing, variantMessage('other', 'root', { createdAt: 2 })], null);
    mockedRetry.mockRejectedValueOnce(new ApiError(409, 'Claude is still working in the background in this chat.', 'background-running')).mockResolvedValueOnce({ messageId: 'failing' });
    const user = userEvent.setup();
    render(<Thread chat={makeChat({ headMessageId: 'root' })} />);
    await user.click(screen.getByTestId('variant-tab-failing'));
    await user.click(screen.getByRole('button', { name: /retry profile failing/i }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Claude is still working' });
    expect(useOtherBenchStore.getState().messages['failing']).toEqual(failing);
    await user.click(within(dialog).getByRole('button', { name: 'Stop it and send' }));
    expect(mockedRetry).toHaveBeenLastCalledWith('failing', { stopBackground: true });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(useOtherBenchStore.getState().messages['failing']?.status).toBe('streaming');
  });

  it('a confirmed Retry leaves a reply alone that another window has retried meanwhile', async () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const failing = variantMessage('failing', 'root', { createdAt: 1, status: 'error', error: { kind: 'rate_limit', message: 'boom', retryable: true } });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, failing, variantMessage('other', 'root', { createdAt: 2 })], null);
    mockedRetry.mockRejectedValueOnce(new ApiError(409, 'Claude is still working in the background in this chat.', 'background-running'));
    const user = userEvent.setup();
    render(<Thread chat={makeChat({ headMessageId: 'root' })} />);
    await user.click(screen.getByTestId('variant-tab-failing'));
    await user.click(screen.getByRole('button', { name: /retry profile failing/i }));
    const dialog = await screen.findByRole('alertdialog');
    const answered = { ...failing, status: 'complete' as const, error: null, parts: [{ type: 'text' as const, text: 'here it is' }] };
    act(() => useOtherBenchStore.setState((s) => ({ messages: { ...s.messages, failing: answered } })));
    await user.click(within(dialog).getByRole('button', { name: 'Stop it and send' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That message has changed since. Cancel, and look at it again.');
    expect(mockedRetry).toHaveBeenCalledTimes(1);
    expect(useOtherBenchStore.getState().messages['failing']).toEqual(answered);
  });

  it('Retry calls the retry endpoint for that variant only and resets it locally, leaving its sibling untouched', async () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const failing = variantMessage('failing', 'root', {
      createdAt: 1,
      status: 'error',
      error: { kind: 'rate_limit', message: 'boom', retryable: true },
      parts: [{ type: 'text', text: 'partial before failing' }],
    });
    const healthy = variantMessage('healthy', 'root', { createdAt: 2, status: 'streaming', parts: [{ type: 'text', text: 'still going' }] });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, failing, healthy], null);
    mockedRetry.mockResolvedValue({ messageId: 'failing' });
    const chat = makeChat({ headMessageId: 'root' });

    const user = userEvent.setup();
    render(<Thread chat={chat} />);

    await user.click(screen.getByTestId('variant-tab-failing'));
    await user.click(screen.getByRole('button', { name: /retry profile failing/i }));

    expect(mockedRetry).toHaveBeenCalledWith('failing');
    // Reset locally: the failed attempt's stale content/error is cleared and status re-armed to streaming.
    await waitFor(() => expect(useOtherBenchStore.getState().messages['failing']?.status).toBe('streaming'));
    expect(useOtherBenchStore.getState().messages['failing']?.parts).toEqual([]);
    // The sibling is completely unaffected.
    expect(useOtherBenchStore.getState().messages['healthy']?.parts).toEqual([{ type: 'text', text: 'still going' }]);
  });

  it('a Retry the server refuses puts the failed reply back as it was and says why', async () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const failing = variantMessage('failing', 'root', {
      createdAt: 1,
      status: 'error',
      error: { kind: 'rate_limit', message: 'boom', retryable: true },
      parts: [{ type: 'text', text: 'partial before failing' }],
    });
    const other = variantMessage('other', 'root', { createdAt: 2 });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, failing, other], null);
    const usage = { tokensIn: 3, tokensOut: 4, tokensCached: 0, tokensReasoning: 0 };
    useOtherBenchStore.setState({ extras: { failing: { usage, pendingApprovals: [] } } });
    const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockedRetry.mockRejectedValue(new Error('the server is restarting'));

    const user = userEvent.setup();
    render(<Thread chat={makeChat({ headMessageId: 'root' })} />);
    await user.click(screen.getByTestId('variant-tab-failing'));
    await user.click(screen.getByRole('button', { name: /retry profile failing/i }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn't retry that reply: the server is restarting"));
    // Not left blank and "streaming" for ever: the reply, its error and its extras are back, and Retry is offered again.
    expect(useOtherBenchStore.getState().messages['failing']).toEqual(failing);
    expect(useOtherBenchStore.getState().extras['failing']).toEqual({ usage, pendingApprovals: [] });
    expect(screen.getByRole('button', { name: /retry profile failing/i })).toBeEnabled();
    failed.mockRestore();
  });
});

describe('Thread auto-scroll', () => {
  beforeEach(reset);
  afterEach(cleanup);

  /** jsdom has no layout: give the scroll container fixed metrics and a plain writable scrollTop. */
  function stubScroller(el: HTMLElement, scrollTop: number): void {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, writable: true, value: scrollTop });
  }

  function addReply(id: string, text: string): void {
    act(() => {
      useOtherBenchStore.getState().loadMessages('chat-1', [variantMessage(id, 'root', { parts: [{ type: 'text', text }] })], null);
    });
  }

  function setup(): HTMLElement {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    useOtherBenchStore.getState().loadMessages('chat-1', [root], null);
    render(<Thread chat={makeChat({ headMessageId: 'root' })} />);
    return screen.getByTestId('thread-scroll');
  }

  it('follows new content when the user is near the bottom', () => {
    const scroller = setup();
    stubScroller(scroller, 590); // 1000 - 590 - 400 = 10px from the bottom
    fireEvent.scroll(scroller);
    addReply('r1', 'hello');
    expect(scroller.scrollTop).toBe(1000);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).not.toBeInTheDocument();
  });

  it('does not yank the view when the user has scrolled up, and offers a Jump to latest button', async () => {
    const scroller = setup();
    stubScroller(scroller, 100);
    fireEvent.scroll(scroller);
    addReply('r1', 'hello');
    expect(scroller.scrollTop).toBe(100);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Jump to latest' }));
    expect(scroller.scrollTop).toBe(1000);
    // Following resumes: the scroll event the jump causes puts us back at the bottom.
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).not.toBeInTheDocument();
    addReply('r2', 'again');
    expect(scroller.scrollTop).toBe(1000);
  });

  it('keeps following when the thread shrinks under a scroll it caused, and stops only when the user scrolls up', () => {
    const scroller = setup();
    stubScroller(scroller, 600); // at the bottom
    fireEvent.scroll(scroller);
    // In one frame a streamed delta is pinned (scrollTop 669 for the old 400px view) and the message box grows,
    // shrinking the thread to 240px, so the pin's scroll event lands 160px short of the bottom.
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1069 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 240 });
    scroller.scrollTop = 669;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(1069);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).not.toBeInTheDocument();
    addReply('r1', 'more');
    expect(scroller.scrollTop).toBe(1069);

    scroller.scrollTop = 200; // the user scrolls up
    fireEvent.scroll(scroller);
    expect(screen.getByRole('button', { name: 'Jump to latest' })).toBeInTheDocument();
    addReply('r2', 'again');
    expect(scroller.scrollTop).toBe(200);
  });

  it('follows a streamed delta appended to an existing message while near the bottom', () => {
    const scroller = setup();
    addReply('r1', 'hel');
    stubScroller(scroller, 600); // at the bottom
    fireEvent.scroll(scroller);
    scroller.scrollTop = 600;
    act(() => {
      useOtherBenchStore.getState().loadMessages('chat-1', [variantMessage('r1', 'root', { status: 'streaming', parts: [{ type: 'text', text: 'hello world' }] })], null);
    });
    expect(scroller.scrollTop).toBe(1000);
  });

  it('follows when only extras change (a pending approval card appears) while near the bottom', () => {
    const scroller = setup();
    addReply('r1', 'running');
    stubScroller(scroller, 590);
    fireEvent.scroll(scroller);
    act(() => {
      useOtherBenchStore.setState((st) => ({
        extras: {
          ...st.extras,
          r1: {
            usage: null,
            ...st.extras['r1'],
            pendingApprovals: [{ id: 'req-1', chatId: 'chat-1', messageId: 'r1', toolName: 'run_command', risk: 'execute', source: 'shell', args: {}, summary: 'npm test' }],
          },
        },
      }));
    });
    expect(scroller.scrollTop).toBe(1000);
  });

  it('shows the backend step count on a running generation in an ordinary reply', () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const reply = variantMessage('reply', 'root', { status: 'streaming', parts: [{ type: 'tool-call', id: 'g1', name: 'generate_image', args: { prompt: 'a barn' } }] });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, reply], null);
    act(() => {
      useOtherBenchStore.getState().applyTurnEvent({ messageId: 'reply', type: 'tool-progress', callId: 'g1', progress: { stage: 'generating', step: 12, steps: 30 } });
    });
    render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
    expect(screen.getByText('Generating… step 12 of 30')).toBeInTheDocument();
  });

  describe('Escape stops the running reply', () => {
    const streamingReply = (): void => {
      const root = makeMessage('root', 'chat-1', { role: 'user' });
      const reply = variantMessage('reply', 'root', { status: 'streaming', parts: [{ type: 'text', text: 'working' }] });
      useOtherBenchStore.getState().loadMessages('chat-1', [root, reply], null);
    };

    it('from the message box', async () => {
      streamingReply();
      const user = userEvent.setup();
      render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
      await user.click(screen.getByRole('textbox', { name: /message/i }));
      await user.keyboard('{Escape}');
      expect(vi.mocked(api.chats.stop)).toHaveBeenCalledWith('chat-1');
    });

    it("says so when the reply couldn't be stopped", async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.mocked(api.chats.stop).mockRejectedValueOnce(new Error('HTTP 500'));
      useToasts.setState({ toasts: [] });
      streamingReply();
      const user = userEvent.setup();
      render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
      await user.click(screen.getByRole('textbox', { name: /message/i }));
      await user.keyboard('{Escape}');
      await waitFor(() => expect(useToasts.getState().toasts.at(-1)).toMatchObject({ text: "Couldn't stop the reply. Please try again.", tone: 'error' }));
      logged.mockRestore();
    });

    it('from the conversation', () => {
      streamingReply();
      render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
      fireEvent.keyDown(screen.getByTestId('thread-scroll'), { key: 'Escape' });
      expect(vi.mocked(api.chats.stop)).toHaveBeenCalledWith('chat-1');
    });

    it('from the conversation while a paired machine is replying in the chat, before its reply is on screen', () => {
      useOtherBenchStore.getState().loadMessages('chat-1', [makeMessage('root', 'chat-1')], null);
      useOtherBenchStore.getState().setMachines({
        self: { id: 'node-self', name: 'Laptop' },
        peers: [{ nodeId: 'node-pc', name: 'PC', fingerprint: 'f', addresses: [], platform: 'win32', lastSeenAt: null, lastSyncSeq: 0, pairedAt: 1, status: 'reachable', since: 0, lastSyncedAt: null, syncError: null, activeChats: ['chat-1'] }],
      } as never);
      render(<Thread chat={makeChat({ headMessageId: 'root' })} />);
      expect(screen.getByTestId('elsewhere-working')).toHaveTextContent('Replying on PC');
      fireEvent.keyDown(screen.getByTestId('thread-scroll'), { key: 'Escape' });
      expect(vi.mocked(api.chats.stop)).toHaveBeenCalledWith('chat-1');
    });

    it('does nothing when no reply is running, or when another text box has the Escape', () => {
      useOtherBenchStore.getState().loadMessages('chat-1', [makeMessage('root', 'chat-1')], null);
      const { unmount } = render(<Thread chat={makeChat({ headMessageId: 'root' })} />);
      fireEvent.keyDown(screen.getByTestId('thread-scroll'), { key: 'Escape' });
      expect(vi.mocked(api.chats.stop)).not.toHaveBeenCalled();
      unmount();

      streamingReply();
      render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
      const other = document.createElement('textarea');
      screen.getByTestId('thread-scroll').appendChild(other);
      fireEvent.keyDown(other, { key: 'Escape' });
      expect(vi.mocked(api.chats.stop)).not.toHaveBeenCalled();
    });

    it("does nothing when the chat itself has focus from a click on its text (Escape to drop a selection)", () => {
      streamingReply();
      render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
      const section = screen.getByTestId('thread-scroll').closest('section')!;
      section.focus();
      expect(document.activeElement).toBe(section);
      fireEvent.keyDown(section, { key: 'Escape' });
      expect(vi.mocked(api.chats.stop)).not.toHaveBeenCalled();
    });
  });

  it('opens a chat at the bottom', () => {
    const scrollHeight = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const tops = new WeakMap<Element, number>();
    const top = vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    const topSet = vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, v: number) {
      tops.set(this, v);
    });
    try {
      useOtherBenchStore.getState().loadMessages('chat-1', [makeMessage('root', 'chat-1')], null);
      render(<Thread chat={makeChat({ headMessageId: 'root' })} />);
      expect(screen.getByTestId('thread-scroll').scrollTop).toBe(1000);
    } finally {
      scrollHeight.mockRestore();
      top.mockRestore();
      topSet.mockRestore();
    }
  });
});

describe('Thread composer per chat', () => {
  afterEach(cleanup);

  it('does not carry the Auto save state or profile selection from one chat to the next', async () => {
    useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
    const conn = { id: 'cc', name: 'cc', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'ok', statusMessage: null, checkedAt: null } as never;
    const oll = { id: 'oll', name: 'oll', kind: 'ollama', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'ok', statusMessage: null, checkedAt: null } as never;
    useOtherBenchStore.getState().setConnections([conn, oll]);
    const prof = (id: string, connectionId: string) => ({
      id, name: id, description: null, colour: null, connectionId, modelId: 'm', systemPrompt: null, params: {},
      toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null,
    }) as never;
    useOtherBenchStore.getState().setProfiles([prof('ccp', 'cc'), prof('ollp', 'oll')]);
    const a = makeChat({ id: 'a', profileId: 'ccp', workspaceRoot: '/ws' });
    const b = makeChat({ id: 'b', profileId: 'ccp', workspaceRoot: '/ws' });
    const c = makeChat({ id: 'c', profileId: 'ollp' });
    useOtherBenchStore.getState().setChats([a, b, c]);
    vi.mocked(api.chats.patch).mockReturnValue(new Promise<Chat>(() => {}));
    const view = render(<Thread chat={a} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Auto mode' }));
    expect(screen.getByRole('button', { name: 'Auto mode' })).toBeDisabled();
    view.rerender(<Thread chat={b} />);
    expect(screen.getByRole('button', { name: 'Auto mode' })).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    view.rerender(<Thread chat={c} />);
    expect(screen.queryByRole('button', { name: 'Auto mode' })).not.toBeInTheDocument();
  });

  it('renders the pane header above (outside) the scroller, before and after the first message', () => {
    const view = render(<Thread chat={makeChat({ id: 'chat-a', headMessageId: null })} />);
    expect(screen.getByRole('region', { name: 'Conversation' })).not.toHaveTextContent('prompt');
    useOtherBenchStore.getState().loadMessages('chat-a', [makeMessage('root-a', 'chat-a')], null);
    view.rerender(<Thread chat={makeChat({ id: 'chat-a', headMessageId: 'root-a' })} />);
    const strip = screen.getByRole('region', { name: 'Conversation' });
    const scroller = screen.getByTestId('thread-scroll');
    expect(scroller.contains(strip)).toBe(false);
    expect(strip.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('re-pins to the bottom when the scroller resizes while following, but not when scrolled up', () => {
    let trigger: () => void = () => undefined;
    class FakeRO {
      constructor(cb: () => void) { trigger = cb; }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeRO);
    try {
      useOtherBenchStore.getState().loadMessages('chat-a', [makeMessage('root-a', 'chat-a')], null);
      render(<Thread chat={makeChat({ id: 'chat-a', headMessageId: 'root-a' })} />);
      const scroller = screen.getByTestId('thread-scroll');
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 });
      scroller.scrollTop = 600; // at the bottom
      fireEvent.scroll(scroller);
      scroller.scrollTop = 500; // simulate the shrink leaving the view short of the bottom
      trigger();
      expect(scroller.scrollTop).toBe(1000);
      scroller.scrollTop = 100; // user scrolls up
      fireEvent.scroll(scroller);
      trigger();
      expect(scroller.scrollTop).toBe(100);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Thread approval prompts that were discarded server-side', () => {
  beforeEach(reset);
  afterEach(cleanup);

  function setup(): void {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const reply = variantMessage('reply', 'root', { status: 'streaming' });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, reply], null);
    useOtherBenchStore.getState().applyTurnEvent({
      messageId: 'reply',
      type: 'approval-request',
      request: { id: 'req-1', chatId: 'chat-1', messageId: 'reply', toolName: 'write_file', risk: 'mutate', source: 'fs', args: { path: 'a.txt' }, summary: 'write_file(a.txt)' },
    });
  }

  it('drops the prompt when the server says the request is gone (404), instead of leaving a dead card with a retry error', async () => {
    setup();
    vi.mocked(api.approvals.resolve).mockRejectedValue(new ApiError(404, 'unknown or already resolved'));
    render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
    expect(screen.getByTestId('approval-prompt-req-1')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('approval-deny'));

    await waitFor(() => expect(screen.queryByTestId('approval-prompt-req-1')).not.toBeInTheDocument());
  });

  it('keeps the prompt (and lets the user retry) on any other failure', async () => {
    setup();
    vi.mocked(api.approvals.resolve).mockRejectedValue(new ApiError(500, 'boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);

    await userEvent.click(screen.getByTestId('approval-deny'));

    await screen.findByText(/Could not send that decision/);
    expect(screen.getByTestId('approval-prompt-req-1')).toBeInTheDocument();
  });

  it('removes the prompt when the variant is cancelled (terminal status arrives)', () => {
    setup();
    render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);
    expect(screen.getByTestId('approval-prompt-req-1')).toBeInTheDocument();
    act(() => useOtherBenchStore.getState().applyTurnEvent({ messageId: 'reply', type: 'status', status: 'cancelled' }));
    expect(screen.queryByTestId('approval-prompt-req-1')).not.toBeInTheDocument();
  });
});

describe('Thread question and plan cards', () => {
  beforeEach(reset);
  afterEach(cleanup);

  function setup(): void {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const reply = variantMessage('reply', 'root', { status: 'streaming' });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, reply], null);
    useOtherBenchStore.getState().applyTurnEvent({
      messageId: 'reply',
      type: 'ask-request',
      ask: { kind: 'question', toolName: 'ask_user', id: 'ask-1', chatId: 'chat-1', messageId: 'reply', questions: [{ question: 'Which?', header: '', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }], multiSelect: false }] },
    });
  }

  it('sends the reply, and leaves the card for the ask-resolved event to remove', async () => {
    setup();
    vi.mocked(api.asks.answer).mockResolvedValue({ answered: true });
    render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);

    await userEvent.click(screen.getByRole('button', { name: 'Skip' }));

    expect(api.asks.answer).toHaveBeenCalledWith('ask-1', { declined: true });
    expect(screen.getByTestId('ask-card-ask-1')).toBeInTheDocument();
  });

  it('drops the card when the server says it is already settled (404), instead of leaving a dead card with a retry error', async () => {
    setup();
    vi.mocked(api.asks.answer).mockRejectedValue(new ApiError(404, 'unknown or already settled'));
    render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);

    await userEvent.click(screen.getByRole('button', { name: 'Skip' }));

    await waitFor(() => expect(screen.queryByTestId('ask-card-ask-1')).not.toBeInTheDocument());
    expect(screen.queryByText(/Could not send/)).not.toBeInTheDocument();
  });

  it("shows a question card, a plan card, a computer card and the computer banner together, each answered on its own (integration)", async () => {
    setup();
    useOtherBenchStore.getState().applyTurnEvent({
      messageId: 'reply',
      type: 'ask-request',
      ask: { kind: 'plan', toolName: 'propose_plan', id: 'plan-1', chatId: 'chat-1', messageId: 'reply', plan: '1. Open the sheet' },
    });
    const app = 'C:\\Program Files\\Fake App\\FakeApp.exe';
    useOtherBenchStore.getState().applyTurnEvent({
      messageId: 'reply',
      type: 'approval-request',
      request: {
        id: 'req-c', chatId: 'chat-1', messageId: 'reply', toolName: 'computer', risk: 'mutate', source: 'computer', summary: 'Use FakeApp.exe: click at 10, 20',
        args: { action: 'left_click', coordinate: [10, 20], app, appName: 'FakeApp.exe', appTitle: 'Fake', appRisk: 'normal', appShellView: false, appWindow: 'hwnd-1', appPid: 4242, appStarted: 't0' },
      },
    });
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: 'reply' })] });
    render(<ThreadForChat chatId="chat-1" />);
    act(() => useOtherBenchStore.getState().applyAppEvent({ type: 'computer-session', chatId: 'chat-1', active: true, lastAction: 'screenshot' }));

    expect(screen.getByTestId('ask-card-ask-1')).toBeInTheDocument();
    expect(screen.getByTestId('ask-card-plan-1')).toHaveAttribute('data-kind', 'plan');
    expect(screen.getByTestId('approval-prompt-req-c')).toBeInTheDocument();
    expect(screen.getByTestId('computer-headline')).toBeInTheDocument();
    expect(screen.getByTestId('computer-banner')).toBeInTheDocument();

    // The banner's Stop is the chat's own: the cards stay until their own events take them down.
    await userEvent.click(within(screen.getByTestId('computer-banner')).getByRole('button', { name: /Stop/ }));
    expect(api.chats.stopComputer).toHaveBeenCalledWith('chat-1');
    expect(screen.getByTestId('ask-card-ask-1')).toBeInTheDocument();
    expect(screen.getByTestId('approval-prompt-req-c')).toBeInTheDocument();
    // And the question card still answers its own question.
    vi.mocked(api.asks.answer).mockResolvedValue({ answered: true });
    await userEvent.click(within(screen.getByTestId('ask-card-ask-1')).getByRole('button', { name: 'Skip' }));
    expect(api.asks.answer).toHaveBeenCalledWith('ask-1', { declined: true });
  });

  it('keeps the card (and lets the user retry) on any other failure', async () => {
    setup();
    vi.mocked(api.asks.answer).mockRejectedValue(new ApiError(500, 'boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<Thread chat={makeChat({ headMessageId: 'reply' })} />);

    await userEvent.click(screen.getByRole('button', { name: 'Skip' }));

    await screen.findByText(/Could not send that answer/);
    expect(screen.getByTestId('ask-card-ask-1')).toBeInTheDocument();
  });
});

describe('Thread error mid-step', () => {
  beforeEach(reset);
  afterEach(cleanup);

  it('keeps the approval card and the Stop button while the server is still streaming after an error event, and drops the card on the terminal status', () => {
    const root = makeMessage('root', 'chat-1', { role: 'user' });
    const reply = variantMessage('reply', 'root', { status: 'streaming' });
    useOtherBenchStore.getState().loadMessages('chat-1', [root, reply], null);
    const chat = makeChat({ headMessageId: 'reply' });
    render(<Thread chat={chat} />);
    act(() => {
      useOtherBenchStore.getState().applyTurnEvent({
        messageId: 'reply',
        type: 'approval-request',
        request: { id: 'req-1', chatId: 'chat-1', messageId: 'reply', toolName: 'write_file', risk: 'mutate', source: 'fs', args: {}, summary: 'write_file(a.txt)' },
      });
      useOtherBenchStore.getState().applyTurnEvent({ messageId: 'reply', type: 'error', error: { kind: 'rate_limit', message: 'overloaded', retryable: true } });
    });

    expect(screen.getByTestId('approval-prompt-req-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument();

    act(() => useOtherBenchStore.getState().applyTurnEvent({ messageId: 'reply', type: 'status', status: 'error' }));
    expect(screen.queryByTestId('approval-prompt-req-1')).not.toBeInTheDocument();
  });
});

describe('Thread regenerate, edit and branch switching', () => {
  beforeEach(reset);
  afterEach(cleanup);

  const asst = (id: string, parentId: string, createdAt: number, extra: Partial<CanonMessage> = {}): CanonMessage =>
    variantMessage(id, parentId, {
      createdAt,
      parts: [{ type: 'text', text: `reply ${id}` }],
      producedBy: { profileId: 'p1', profileName: 'Default', connectionId: 'c1', modelId: 'model-x', ...(extra.producedBy ?? {}) },
      ...extra,
    });
  const usr = (id: string, parentId: string | null, createdAt: number, text = `text of ${id}`): CanonMessage =>
    makeMessage(id, 'chat-1', { role: 'user', parentId, createdAt, parts: [{ type: 'text', text }] });
  const load = (...ms: CanonMessage[]): void => useOtherBenchStore.getState().loadMessages('chat-1', ms, null);
  const regen = { regenerated: true, profileId: 'p1', profileName: 'Default', connectionId: 'c1', modelId: 'model-x' };

  function seedProfile(): void {
    useOtherBenchStore.getState().setProfiles([
      {
        id: 'p1', name: 'Default', description: null, colour: null, connectionId: 'c1', modelId: 'model-x', systemPrompt: null,
        params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: true, archivedAt: null,
      },
    ]);
  }

  function mount(headMessageId: string) {
    useOtherBenchStore.getState().setChats([makeChat({ headMessageId })]);
    return render(<ThreadForChat chatId="chat-1" />);
  }

  it('Regenerate calls the endpoint for that reply, registers the new reply and makes it the active branch', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    mockedRegenerate.mockResolvedValue({ userMessageId: 'u1', assistantMessageId: 'a2' });
    mount('u1');

    await userEvent.setup().click(screen.getByRole('button', { name: 'Regenerate' }));

    await waitFor(() => expect(mockedRegenerate).toHaveBeenCalledWith('chat-1', 'a1'));
    await waitFor(() => expect(useOtherBenchStore.getState().chats[0]?.headMessageId).toBe('a2'));
    expect(useOtherBenchStore.getState().messages['a2']).toMatchObject({ parentId: 'u1', role: 'assistant', status: 'streaming' });
    expect(useOtherBenchStore.getState().messages['a2']?.producedBy).toMatchObject({ profileId: 'p1', regenerated: true });
    // No compare tab strip -- a regenerated pair is browsed with the switcher.
    expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument();
    expect(screen.getByTestId('branch-switcher')).toHaveTextContent('2 / 2');
  });

  it('Regenerate asks first when Claude works in the background, then stops it and goes', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    mockedRegenerate.mockRejectedValueOnce(new ApiError(409, 'Claude is still working in the background in this chat.', 'background-running')).mockResolvedValueOnce({ userMessageId: 'u1', assistantMessageId: 'a2' });
    mount('u1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Regenerate' }));
    await user.click(await screen.findByRole('button', { name: 'Stop it and send' }));
    expect(mockedRegenerate).toHaveBeenLastCalledWith('chat-1', 'a1', { stopBackground: true });
    await waitFor(() => expect(useOtherBenchStore.getState().chats[0]?.headMessageId).toBe('a2'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  const refusal = () => new ApiError(409, 'Claude is still working in the background in this chat.', 'background-running');
  const streamingOwnReply = () => asst('c2', 'a1', 3, { status: 'streaming', parts: [] });

  it('a confirmed Regenerate waits, as its button does, for a reply Claude has started meanwhile', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    mockedRegenerate.mockRejectedValueOnce(refusal()).mockResolvedValueOnce({ userMessageId: 'u1', assistantMessageId: 'a2' });
    mount('u1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Regenerate' }));
    const dialog = await screen.findByRole('alertdialog');
    act(() => useOtherBenchStore.getState().registerMessage(streamingOwnReply()));
    await user.click(within(dialog).getByRole('button', { name: 'Stop it and send' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A reply is being written in this chat now. Try again when it has finished.');
    expect(mockedRegenerate).toHaveBeenCalledTimes(1);

    act(() => useOtherBenchStore.getState().applyTurnEvent({ messageId: 'c2', type: 'status', status: 'complete' }));
    await user.click(within(dialog).getByRole('button', { name: 'Stop it and send' }));
    expect(mockedRegenerate).toHaveBeenLastCalledWith('chat-1', 'a1', { stopBackground: true });
  });

  it('a confirmed edit waits the same way, and stays open', async () => {
    seedProfile();
    load(usr('u1', null, 1, 'first'), asst('a1', 'u1', 2));
    mockedCreate.mockRejectedValueOnce(refusal());
    mount('u1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    const dialog = await screen.findByRole('alertdialog');
    act(() => useOtherBenchStore.getState().registerMessage(streamingOwnReply()));
    await user.click(within(dialog).getByRole('button', { name: 'Stop it and send' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A reply is being written in this chat now.');
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Edit message' })).toHaveValue('first');
  });

  it("says why a confirmed Regenerate didn't go in the words the message box uses", async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    mockedRegenerate.mockRejectedValueOnce(refusal()).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mount('u1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Regenerate' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Stop it and send' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent("Couldn't reach OtherBench's server.");
  });

  it('the question belongs to its chat: gone when the pane shows another, and not back with the first', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    const first = makeChat({ headMessageId: 'u1' });
    mockedRegenerate.mockRejectedValueOnce(refusal());
    const { rerender } = render(<Thread chat={first} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Regenerate' }));
    await screen.findByRole('alertdialog');
    rerender(<Thread chat={makeChat({ id: 'chat-2' })} />);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    rerender(<Thread chat={first} />);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it("a refusal that arrives after the pane has moved to another chat asks nothing there", async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    let refuse!: (err: unknown) => void;
    mockedRegenerate.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const { rerender } = render(<Thread chat={makeChat({ headMessageId: 'u1' })} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Regenerate' }));
    rerender(<Thread chat={makeChat({ id: 'chat-2' })} />);
    await act(async () => refuse(refusal()));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('an edited message asks first when Claude works in the background; Cancel keeps the edit open', async () => {
    seedProfile();
    load(usr('u1', null, 1, 'first'), asst('a1', 'u1', 2));
    mockedCreate.mockRejectedValueOnce(new ApiError(409, 'Claude is still working in the background in this chat.', 'background-running'));
    mount('u1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.type(screen.getByRole('textbox', { name: 'Edit message' }), ', reworded');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('textbox', { name: 'Edit message' })).toHaveValue('first, reworded');

    mockedCreate.mockRejectedValueOnce(new ApiError(409, 'Claude is still working in the background in this chat.', 'background-running')).mockResolvedValueOnce({ userMessageId: 'u1b', assistantMessageIds: ['a1b'] });
    mockedSetHead.mockResolvedValue(makeChat());
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    await user.click(await screen.findByRole('button', { name: 'Stop it and send' }));
    expect(mockedCreate).toHaveBeenLastCalledWith('chat-1', { parentId: null, parts: [{ type: 'text', text: 'first, reworded' }], profileIds: ['p1'], stopBackground: true });
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument());
  });

  it('shows the error and leaves the thread alone when regenerate is rejected', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    mockedRegenerate.mockRejectedValue(new Error('nope'));
    mount('u1');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Regenerate' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/regenerate/i);
    expect(useOtherBenchStore.getState().chats[0]?.headMessageId).toBe('u1');
  });

  it('switches branches: the thread shows that branch down to its tip and head moves there', async () => {
    // u1 -> a1 ; u1 -> a2 (regenerated) -> u2 -> a3
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a2', 'u1', 3, { producedBy: regen }), usr('u2', 'a2', 4), asst('a3', 'u2', 5));
    mockedSetHead.mockResolvedValue(makeChat());
    mount('a3');
    const user = userEvent.setup();
    expect(screen.getByText('reply a3')).toBeInTheDocument();
    expect(screen.queryByText('reply a1')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenCalledWith('chat-1', 'a1'));
    expect(screen.getByText('reply a1')).toBeInTheDocument();
    expect(screen.queryByText('reply a3')).not.toBeInTheDocument();
    expect(screen.queryByText('text of u2')).not.toBeInTheDocument();

    // And back: the tip of the regenerated branch is the last message below it.
    await user.click(screen.getByRole('button', { name: 'Next branch' }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenLastCalledWith('chat-1', 'a3'));
    expect(screen.getByText('reply a3')).toBeInTheDocument();
  });

  it('displays a branch whose head is still on its user message down through a regenerated pair without opening compare tabs', () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a2', 'u1', 3, { producedBy: regen }));
    mount('u1');
    expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument();
    expect(screen.getByText('reply a2')).toBeInTheDocument();
  });

  it('rolls the switch back when the server rejects the new head', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a2', 'u1', 3, { producedBy: regen }));
    mockedSetHead.mockRejectedValue(new Error('refused'));
    mount('a2');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(useOtherBenchStore.getState().chats[0]?.headMessageId).toBe('a2'));
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('Edit opens the message inline; saving posts a sibling user message under the same parent with the chat profile, and moves head to it', async () => {
    seedProfile();
    load(usr('u1', null, 1, 'first'), asst('a1', 'u1', 2), usr('u2', 'a1', 3, 'second'), asst('a2', 'u2', 4));
    useOtherBenchStore.getState().setChats([makeChat({ headMessageId: 'a2' })]);
    mockedCreate.mockResolvedValue({ userMessageId: 'u2b', assistantMessageIds: ['a2b'] });
    mockedSetHead.mockResolvedValue(makeChat());
    render(<ThreadForChat chatId="chat-1" />);
    const user = userEvent.setup();

    const editButtons = screen.getAllByRole('button', { name: 'Edit' });
    await user.click(editButtons[1]!); // the second user message
    const box = screen.getByRole('textbox', { name: 'Edit message' });
    expect(box).toHaveValue('second');
    await user.clear(box);
    await user.type(box, 'second, reworded');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));

    await waitFor(() =>
      expect(mockedCreate).toHaveBeenCalledWith('chat-1', { parentId: 'a1', parts: [{ type: 'text', text: 'second, reworded' }], profileIds: ['p1'] })
    );
    await waitFor(() => expect(useOtherBenchStore.getState().chats[0]?.headMessageId).toBe('u2b'));
    expect(useOtherBenchStore.getState().messages['u2b']).toMatchObject({ parentId: 'a1', role: 'user' });
    expect(useOtherBenchStore.getState().messages['a2b']).toMatchObject({ parentId: 'u2b', role: 'assistant' });
    // The original is still in the tree, reachable by the switcher on the edited message.
    expect(useOtherBenchStore.getState().messages['u2']).toBeDefined();
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument());
    expect(within(screen.getByTestId('thread-scroll')).getByText('second, reworded')).toBeInTheDocument();
    const switchers = screen.getAllByTestId('branch-switcher');
    expect(switchers[0]).toHaveTextContent('2 / 2');
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument();
  });

  it('says why an edit into a command was refused, and keeps the edit open', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    seedProfile();
    load(usr('u1', null, 1, 'first'), asst('a1', 'u1', 2));
    useOtherBenchStore.getState().setChats([makeChat({ headMessageId: 'a1' })]);
    mockedCreate.mockRejectedValue(new ApiError(409, "This project's /deploy isn't allowed yet.", 'command'));
    render(<ThreadForChat chatId="chat-1" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const box = screen.getByRole('textbox', { name: 'Edit message' });
    await user.clear(box);
    await user.type(box, '/deploy');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    expect(await screen.findByText("This project's /deploy isn't allowed yet.")).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Edit message' })).toHaveValue('/deploy');
  });

  it("says so when an edit was sent but the chat's place couldn't be saved", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    useToasts.setState({ toasts: [] });
    seedProfile();
    load(usr('u1', null, 1, 'first'), asst('a1', 'u1', 2));
    useOtherBenchStore.getState().setChats([makeChat({ headMessageId: 'a1' })]);
    mockedCreate.mockResolvedValue({ userMessageId: 'u1b', assistantMessageIds: ['a1b'] });
    mockedSetHead.mockRejectedValue(new Error('HTTP 500'));
    render(<ThreadForChat chatId="chat-1" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.type(screen.getByRole('textbox', { name: 'Edit message' }), ' again');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)).toMatchObject({ text: "Sent, but couldn't save which branch the chat is on. It may open on the earlier one next time.", tone: 'error', chatId: 'chat-1' })
    );
    // The edit itself went through and stays on show.
    expect(useOtherBenchStore.getState().chats[0]?.headMessageId).toBe('u1b');
    logged.mockRestore();
  });

  it('Cancel closes the editor without sending anything', async () => {
    seedProfile();
    load(usr('u1', null, 1), asst('a1', 'u1', 2));
    mount('a1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument();
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it('editing the FIRST message makes a sibling root, switchable', async () => {
    seedProfile();
    load(usr('u1', null, 1, 'hello'), asst('a1', 'u1', 2));
    mockedCreate.mockResolvedValue({ userMessageId: 'u1b', assistantMessageIds: ['a1b'] });
    mockedSetHead.mockResolvedValue(makeChat());
    mount('a1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.clear(screen.getByRole('textbox', { name: 'Edit message' }));
    await user.type(screen.getByRole('textbox', { name: 'Edit message' }), 'hello there');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith('chat-1', expect.objectContaining({ parentId: null })));
    await waitFor(() => expect(screen.getByTestId('branch-switcher')).toHaveTextContent('2 / 2'));
  });

  it('a message edited into /clear keeps a switcher back to the original', async () => {
    const line = makeMessage('c2', 'chat-1', { role: 'user', parentId: 'a1', createdAt: 5, parts: [{ type: 'context', kind: 'clear' }] });
    load(usr('u1', null, 1), asst('a1', 'u1', 2), usr('u2', 'a1', 3, 'original'), asst('a2', 'u2', 4), line);
    mockedSetHead.mockResolvedValue(makeChat());
    mount('c2');
    const scroll = within(screen.getByTestId('thread-scroll'));
    expect(within(document.getElementById('msg-c2')!).getByRole('separator')).toHaveTextContent('Context cleared');
    expect(screen.getByTestId('branch-switcher')).toHaveTextContent('2 / 2');
    expect(document.getElementById('msg-c2')).toContainElement(screen.getByTestId('branch-switcher'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenCalledWith('chat-1', 'a2'));
    expect(scroll.getByText('original')).toBeInTheDocument();
    expect(scroll.queryByText('Context cleared')).not.toBeInTheDocument();
  });

  it("offers no Regenerate on a compact's reply", () => {
    const line = makeMessage('k', 'chat-1', { role: 'user', parentId: 'a1', createdAt: 3, parts: [{ type: 'context', kind: 'compact' }] });
    load(usr('u1', null, 1), asst('a1', 'u1', 2), line, asst('s', 'k', 4, { parts: [{ type: 'context-summary', text: 'S' }] }));
    mount('s');
    // Only a1's: the compact's reply has none.
    expect(screen.getAllByRole('button', { name: 'Regenerate' })).toHaveLength(1);
    expect(within(document.getElementById('msg-s')!).queryByRole('button', { name: 'Regenerate' })).not.toBeInTheDocument();
  });

  it('disables Regenerate and Edit while any reply in the chat is streaming', () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2), usr('u2', 'a1', 3), asst('a2', 'u2', 4, { status: 'streaming', parts: [] }));
    mount('u2');
    for (const b of screen.getAllByRole('button', { name: 'Edit' })) expect(b).toBeDisabled();
    for (const b of screen.getAllByRole('button', { name: 'Regenerate' })) expect(b).toBeDisabled();
  });

  it('does not offer Regenerate or the branch switcher inside a compare turn, which keeps its tabs', () => {
    load(usr('u1', null, 1), asst('x', 'u1', 2), asst('y', 'u1', 2));
    mount('u1');
    expect(screen.getByTestId('variant-tabs')).toBeInTheDocument();
    expect(screen.queryByTestId('branch-switcher')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Regenerate' })).not.toBeInTheDocument();
  });

  it('a resolved compare turn still shows its chip, not a switcher or Regenerate', () => {
    load(usr('u1', null, 1), asst('x', 'u1', 2), asst('y', 'u1', 2));
    mount('x');
    expect(screen.getByTestId('reopen-variants-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('branch-switcher')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Regenerate' })).not.toBeInTheDocument();
  });

  const twoProfiles = (): void =>
    useOtherBenchStore.getState().setProfiles(
      ['p1', 'p2'].map((id) => ({
        id, name: `Profile ${id}`, description: null, colour: null, connectionId: 'c1', modelId: 'model-x', systemPrompt: null,
        params: {}, toolPolicy: { fs: 'off' as const, shell: false, mcpServerIds: [], approvalMode: 'always_ask' as const }, isDefault: false, archivedAt: null,
      }))
    );

  it('switching branches and then SENDING parents the new message on the switched branch tip, through a resolved compare turn', async () => {
    seedProfile();
    // u1 -> a1 ; u1 -> a1r (regenerated, newest).  a1 -> u2 -> {A, B(kept)} ; B -> u3 -> a3
    load(
      usr('u1', null, 1, 'k1'), asst('a1', 'u1', 2), asst('a1r', 'u1', 9, { producedBy: regen }),
      usr('u2', 'a1', 3, 'k2'), asst('A', 'u2', 4), asst('B', 'u2', 4), usr('u3', 'B', 5, 'k3'), asst('a3', 'u3', 6)
    );
    mockedSetHead.mockResolvedValue(makeChat());
    mockedCreate.mockResolvedValue({ userMessageId: 'u4', assistantMessageIds: ['a4'] });
    mount('a1r');
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenCalledWith('chat-1', 'a3'));
    const scroll = within(screen.getByTestId('thread-scroll'));
    expect(scroll.getByText('k3')).toBeInTheDocument();
    expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument();

    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'k4{Enter}');
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith('chat-1', expect.objectContaining({ parentId: 'a3' })));
  });

  it('switching to a branch ending in an unresolved compare turn leaves the tabs open', async () => {
    seedProfile();
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a1r', 'u1', 9, { producedBy: regen }), usr('u2', 'a1', 3), asst('A', 'u2', 4), asst('B', 'u2', 4));
    mockedSetHead.mockResolvedValue(makeChat());
    mount('a1r');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenCalledWith('chat-1', 'u2'));
    expect(screen.getByTestId('variant-tabs')).toBeInTheDocument();
  });

  it('Edit answers with the profile that answered the original reply, not chat.profileId, and says so', async () => {
    twoProfiles();
    load(usr('u1', null, 1), asst('a1', 'u1', 2, { producedBy: { profileId: 'p2', profileName: 'Profile p2', connectionId: 'c1', modelId: 'model-x' } }));
    mockedCreate.mockResolvedValue({ userMessageId: 'u1b', assistantMessageIds: ['a1b'] });
    mockedSetHead.mockResolvedValue(makeChat());
    mount('a1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('edit-profile-note')).toHaveTextContent('Profile p2');
    await user.type(screen.getByRole('textbox', { name: 'Edit message' }), ' more');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith('chat-1', expect.objectContaining({ profileIds: ['p2'] })));
  });

  it('Edit with no reply to go by uses the composer picker selection before chat.profileId', async () => {
    twoProfiles();
    load(usr('u1', null, 1));
    mockedCreate.mockResolvedValue({ userMessageId: 'u1b', assistantMessageIds: ['a1b'] });
    mockedSetHead.mockResolvedValue(makeChat());
    mount('u1');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Profile p1/ }));
    await user.click(screen.getByRole('option', { name: /Profile p2/ }));
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('edit-profile-note')).toHaveTextContent('Profile p2');
    await user.type(screen.getByRole('textbox', { name: 'Edit message' }), '!');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith('chat-1', expect.objectContaining({ profileIds: ['p2'] })));
  });

  it('editing a compare prompt says the edit goes to one profile only', async () => {
    seedProfile();
    load(usr('u1', null, 1), asst('x', 'u1', 2), asst('y', 'u1', 2));
    mount('x');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('edit-profile-note')).toHaveTextContent(/one profile/i);
  });

  it('disables the branch switcher while a reply streams', () => {
    seedProfile();
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a1r', 'u1', 3, { producedBy: regen }), usr('u2', 'a1r', 4), asst('a2', 'u2', 5, { status: 'streaming', parts: [] }));
    mount('u2');
    expect(screen.getByRole('button', { name: 'Previous branch' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next branch' })).toBeDisabled();
  });

  it('announces a branch switch politely', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a2', 'u1', 3, { producedBy: regen }));
    mockedSetHead.mockResolvedValue(makeChat());
    mount('a2');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Previous branch' }));
    const live = await screen.findByTestId('branch-announcer');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveTextContent('Branch 1 of 2');
  });

  it('editing a compare prompt after keeping B answers with the KEPT variant\'s profile', async () => {
    twoProfiles();
    const by = (id: string) => ({ profileId: id, profileName: `Profile ${id}`, connectionId: 'c1', modelId: 'model-x' });
    load(usr('u1', null, 1), asst('A', 'u1', 2, { producedBy: by('p1') }), asst('B', 'u1', 2, { producedBy: by('p2') }));
    mockedCreate.mockResolvedValue({ userMessageId: 'u1b', assistantMessageIds: ['a1b'] });
    mockedSetHead.mockResolvedValue(makeChat());
    mount('B'); // B is the kept variant
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('edit-profile-note')).toHaveTextContent('Profile p2');
    await user.type(screen.getByRole('textbox', { name: 'Edit message' }), '!');
    await user.click(screen.getByRole('button', { name: 'Save and send' }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith('chat-1', expect.objectContaining({ profileIds: ['p2'] })));
  });

  it('does not announce a branch switch the server refused', async () => {
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a2', 'u1', 3, { producedBy: regen }));
    mockedSetHead.mockRejectedValue(new Error('refused'));
    mount('a2');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Previous branch' }));
    await screen.findByRole('alert');
    expect(screen.getByTestId('branch-announcer')).toHaveTextContent('');
  });

  it('a repeated identical announcement still changes the live region content', async () => {
    // Two forks, both "2 / 2": switching each to "1 / 2" in a row announces the same words twice.
    load(
      usr('u1', null, 1), asst('a1', 'u1', 2), asst('a2', 'u1', 3, { producedBy: regen }),
      usr('u2', 'a2', 4), asst('a3', 'u2', 5), asst('a3r', 'u2', 6, { producedBy: regen })
    );
    mockedSetHead.mockResolvedValue(makeChat());
    mount('a3r');
    const user = userEvent.setup();
    const switchers = screen.getAllByTestId('branch-switcher'); // [fork at a2, fork at a3r]
    await user.click(within(switchers[1]!).getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(screen.getByTestId('branch-announcer')).toHaveTextContent('Branch 1 of 2'));
    const first = screen.getByTestId('branch-announcer').textContent;
    await user.click(within(screen.getAllByTestId('branch-switcher')[0]!).getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(screen.getByTestId('branch-announcer').textContent).not.toBe(first));
    expect(screen.getByTestId('branch-announcer')).toHaveTextContent('Branch 1 of 2');
  });

  const by = (name: string) => ({ producedBy: { profileId: 'p1', profileName: name, connectionId: 'c1', modelId: 'model-x' } });

  it('sending while compare tabs are open continues from the tab showing, and says so', async () => {
    seedProfile();
    load(usr('u1', null, 1), asst('A', 'u1', 2, by('Alpha')), asst('B', 'u1', 2, by('Beta')));
    mockedCreate.mockResolvedValue({ userMessageId: 'u2', assistantMessageIds: ['a2'] });
    mockedSetHead.mockResolvedValue(makeChat());
    mount('u1');
    const user = userEvent.setup();

    expect(screen.getByText(/continues from Alpha's reply/)).toBeInTheDocument();
    await user.click(screen.getByTestId('variant-tab-B'));
    expect(screen.getByText(/continues from Beta's reply/)).toBeInTheDocument();

    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'next{Enter}');
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith('chat-1', expect.objectContaining({ parentId: 'B' })));
  });

  it('shows no continue hint once a variant is kept', () => {
    seedProfile();
    load(usr('u1', null, 1), asst('A', 'u1', 2, by('Alpha')), asst('B', 'u1', 2, by('Beta')));
    mount('B');
    expect(screen.queryByText(/continues from/)).not.toBeInTheDocument();
  });

  it('a variant kept but never continued stays kept after switching branches away and back', async () => {
    seedProfile();
    // u1 -> {a1, a1r (regenerated)} ; a1 -> u2 -> {A, B}
    load(usr('u1', null, 1), asst('a1', 'u1', 2), asst('a1r', 'u1', 9, { producedBy: regen }), usr('u2', 'a1', 3), asst('A', 'u2', 4), asst('B', 'u2', 4));
    mockedSetHead.mockResolvedValue(makeChat());
    mount('u2');
    const user = userEvent.setup();

    await user.click(screen.getByTestId('variant-tab-B'));
    await user.click(screen.getByRole('button', { name: /keep this one/i }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenCalledWith('chat-1', 'B'));

    await user.click(screen.getByRole('button', { name: 'Next branch' }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenLastCalledWith('chat-1', 'a1r'));
    await user.click(screen.getByRole('button', { name: 'Previous branch' }));
    await waitFor(() => expect(mockedSetHead).toHaveBeenLastCalledWith('chat-1', 'B'));
    expect(screen.queryByTestId('variant-tabs')).not.toBeInTheDocument();
    expect(screen.getByTestId('reopen-variants-chip')).toBeInTheDocument();
  });

  it('Edit skips an answering profile that has since been archived', async () => {
    useOtherBenchStore.getState().setProfiles(
      ['p1', 'p2'].map((id) => ({
        id, name: `Profile ${id}`, description: null, colour: null, connectionId: 'c1', modelId: 'model-x', systemPrompt: null,
        params: {}, toolPolicy: { fs: 'off' as const, shell: false, mcpServerIds: [], approvalMode: 'always_ask' as const }, isDefault: false,
        archivedAt: id === 'p2' ? 5 : null,
      }))
    );
    load(usr('u1', null, 1), asst('a1', 'u1', 2, { producedBy: { profileId: 'p2', profileName: 'Profile p2', connectionId: 'c1', modelId: 'model-x' } }));
    mount('a1');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('edit-profile-note')).toHaveTextContent('Profile p1');
  });
});

describe('Thread in a long chat', () => {
  beforeEach(reset);
  afterEach(cleanup);

  /** A chat of `n` messages in one line, user and reply in turn, its head on the last. */
  function longChat(n: number): void {
    const chain = Array.from({ length: n }, (_, i) =>
      makeMessage(`m${i}`, 'chat-1', { parentId: i === 0 ? null : `m${i - 1}`, role: i % 2 === 0 ? 'user' : 'assistant', createdAt: i })
    );
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: `m${n - 1}` })] });
    useOtherBenchStore.getState().loadMessages('chat-1', chain, null);
  }
  const drawn = (): string[] => Array.from(screen.getByTestId('thread-scroll').querySelectorAll('[id^="msg-"]')).map((el) => el.id.slice(4));

  it('draws only the end of a long chat when it opens, and earlier messages on request', async () => {
    longChat(100);
    render(<ThreadForChat chatId="chat-1" />);
    expect(drawn()).toHaveLength(THREAD_WINDOW);
    expect(drawn().at(-1)).toBe('m99');
    await userEvent.setup().click(screen.getByRole('button', { name: `Show earlier messages (${100 - THREAD_WINDOW} more)` }));
    expect(drawn()).toHaveLength(THREAD_WINDOW * 2);
    expect(drawn()[0]).toBe(`m${100 - THREAD_WINDOW * 2}`);
  });

  it('draws a short chat whole, with no button', () => {
    longChat(12);
    render(<ThreadForChat chatId="chat-1" />);
    expect(drawn()).toHaveLength(12);
    expect(screen.queryByRole('button', { name: /Show earlier messages/ })).toBeNull();
  });

  it('draws earlier messages as the reader nears the top, keeping their place', () => {
    longChat(100);
    render(<ThreadForChat chatId="chat-1" />);
    const scroller = screen.getByTestId('thread-scroll');
    // jsdom has no layout: 100px a message, stacked from the top of the scroller.
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => drawn().length * 100 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 150 });
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = this.id.startsWith('msg-') ? drawn().indexOf(this.id.slice(4)) * 100 - scroller.scrollTop : 0;
      return { top, bottom: top + 100, left: 0, right: 0, width: 0, height: 100, x: 0, y: top, toJSON: () => ({}) };
    });
    try {
      fireEvent.scroll(scroller);
      expect(drawn()).toHaveLength(THREAD_WINDOW * 2);
      expect(scroller.scrollTop).toBe(150 + THREAD_WINDOW * 100);
    } finally {
      rect.mockRestore();
    }
  });

  it('keeps the messages it drew when new ones arrive at the end', () => {
    longChat(100);
    render(<ThreadForChat chatId="chat-1" />);
    const first = drawn()[0];
    act(() => {
      useOtherBenchStore.getState().loadMessages('chat-1', [makeMessage('m100', 'chat-1', { parentId: 'm99', role: 'user', createdAt: 100 })], null);
      useOtherBenchStore.getState().setHeadMessageId('chat-1', 'm100');
    });
    expect(drawn()[0]).toBe(first);
    expect(drawn().at(-1)).toBe('m100');
  });

  it('draws back to a prompt picked in the outline before going to it', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    longChat(100);
    render(<ThreadForChat chatId="chat-1" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Show conversation outline' }));
    await user.click(screen.getByTestId('outline-m2'));
    expect(drawn()).toContain('m2');
    expect(scrollIntoView).toHaveBeenCalled();
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(document.getElementById('msg-m2'));
  });

  // Nothing stops two panes holding one chat (a saved layout isn't checked for it), and each draws every message
  // under the same element id: a thread must find its own copy, not the first in the page.
  describe('with the same chat in another pane', () => {
    const twoPanes = (): { a: HTMLElement; b: HTMLElement } => {
      longChat(100);
      render(
        <>
          <div data-testid="pane-a">
            <ThreadForChat chatId="chat-1" />
          </div>
          <div data-testid="pane-b">
            <ThreadForChat chatId="chat-1" />
          </div>
        </>
      );
      return { a: screen.getByTestId('pane-a'), b: screen.getByTestId('pane-b') };
    };
    const drawnIn = (scroller: HTMLElement): string[] => Array.from(scroller.querySelectorAll('[id^="msg-"]')).map((el) => el.id.slice(4));

    it('goes to a prompt picked in the outline in its own pane', async () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      const { a, b } = twoPanes();
      const user = userEvent.setup();
      // The outline remembers being open (an earlier test may have left it so).
      const show = within(b).queryByRole('button', { name: 'Show conversation outline' });
      if (show) await user.click(show);
      // Drawn in both panes already.
      await user.click(within(b).getByTestId('outline-m98'));
      const own = within(b).getByTestId('thread-scroll').querySelector('[id="msg-m98"]');
      expect(own).not.toBeNull();
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(own);
      expect(scrollIntoView.mock.contexts).not.toContain(within(a).getByTestId('thread-scroll').querySelector('[id="msg-m98"]'));
    });

    it('keeps its own place when earlier messages are drawn', async () => {
      const { a, b } = twoPanes();
      const scroller = within(b).getByTestId('thread-scroll');
      const other = within(a).getByTestId('thread-scroll');
      Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 150 });
      // jsdom has no layout: in this pane 100px a message, stacked from the top; the other pane's sit still.
      const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const top = this.id.startsWith('msg-') && scroller.contains(this) ? drawnIn(scroller).indexOf(this.id.slice(4)) * 100 - scroller.scrollTop : 0;
        return { top, bottom: top + 100, left: 0, right: 0, width: 0, height: 100, x: 0, y: top, toJSON: () => ({}) };
      });
      try {
        await userEvent.setup().click(within(b).getByRole('button', { name: `Show earlier messages (${100 - THREAD_WINDOW} more)` }));
        expect(drawnIn(scroller)).toHaveLength(THREAD_WINDOW * 2);
        expect(drawnIn(other)).toHaveLength(THREAD_WINDOW);
        // Pushed down by the forty drawn above it, and moved by as much.
        expect(scroller.scrollTop).toBe(150 + THREAD_WINDOW * 100);
      } finally {
        rect.mockRestore();
      }
    });
  });
});

describe('Find in a chat', () => {
  let registry: Map<string, { ranges: Range[] }>;
  beforeEach(() => {
    reset();
    registry = new Map();
    vi.stubGlobal('CSS', { highlights: registry });
    vi.stubGlobal(
      'Highlight',
      class {
        ranges: Range[];
        constructor(...ranges: Range[]) {
          this.ranges = ranges;
        }
      }
    );
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  /** A chat of `n` messages, user and reply in turn; `text(i)` is message i's text. */
  function chatOf(n: number, text: (i: number) => string, chatId = 'chat-1'): void {
    const chain = Array.from({ length: n }, (_, i) =>
      makeMessage(`${chatId}-m${i}`, chatId, {
        parentId: i === 0 ? null : `${chatId}-m${i - 1}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        parts: [{ type: 'text', text: text(i) }],
        createdAt: i,
      })
    );
    useOtherBenchStore.setState((s) => ({ chats: [...s.chats, makeChat({ id: chatId, title: `Title ${chatId}`, headMessageId: `${chatId}-m${n - 1}` })] }));
    useOtherBenchStore.getState().loadMessages(chatId, chain, null);
  }
  const drawn = (): string[] => Array.from(screen.getByTestId('thread-scroll').querySelectorAll('[id^="msg-"]')).map((el) => el.id.slice(4));
  const highlighted = (): string[] => (registry.get('chat-find')?.ranges ?? []).map((r) => r.toString());
  const findBox = (): HTMLElement => screen.getByRole('textbox', { name: 'Find in this chat' });
  const ctrlF = (target: Element): boolean => fireEvent.keyDown(target, { key: 'f', code: 'KeyF', ctrlKey: true });

  it('opens on Ctrl+F in the chat, and closes on Escape without stopping a running reply', async () => {
    chatOf(4, (i) => `message ${i}`);
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    await user.click(within(screen.getByTestId('thread-scroll')).getByText('message 3'));
    await user.keyboard('{Control>}f{/Control}');
    expect(findBox()).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Find in this chat' })).toBeNull();
    expect(vi.mocked(api.turns.cancel)).not.toHaveBeenCalled();
  });

  it('opens from the message box too', async () => {
    chatOf(2, (i) => `message ${i}`);
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    await user.click(screen.getByRole('textbox', { name: /message/i }));
    await user.keyboard('{Control>}f{/Control}');
    expect(findBox()).toHaveFocus();
  });

  it('leaves Ctrl+F to the browser outside a chat', () => {
    chatOf(2, (i) => `message ${i}`);
    render(
      <>
        <button type="button">Elsewhere</button>
        <ThreadForChat chatId="chat-1" />
      </>
    );
    // fireEvent returns false when the default was prevented.
    expect(ctrlF(screen.getByRole('button', { name: 'Elsewhere' }))).toBe(true);
    expect(screen.queryByRole('textbox', { name: 'Find in this chat' })).toBeNull();
    expect(ctrlF(screen.getByTestId('thread-scroll'))).toBe(false);
    expect(findBox()).toBeInTheDocument();
  });

  it('finds a message that is not drawn, draws back to it and highlights the match', async () => {
    chatOf(100, (i) => (i === 2 ? 'the Zebracorn is here' : `message ${i}`));
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    expect(drawn()).not.toContain('chat-1-m2');
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'zebracorn');
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('1 of 1');
    expect(drawn()).toContain('chat-1-m2');
    expect(highlighted()).toEqual(['Zebracorn']);
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts.at(-1)).toBe(document.getElementById('msg-chat-1-m2'));
  });

  it('draws only the messages round a match far back, not everything from it to the end', async () => {
    chatOf(200, (i) => (i === 2 || i === 100 ? `the Zebracorn ${i}` : `message ${i}`));
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'zebracorn');
    const count = screen.getByRole('status', { name: 'Matches' });
    expect(count).toHaveTextContent('1 of 2');
    expect(drawn()).toContain('chat-1-m2');
    expect(drawn()).toHaveLength(THREAD_WINDOW);
    expect(drawn()).not.toContain('chat-1-m199');
    expect(highlighted()).toEqual(['Zebracorn']);
    expect(screen.getByRole('button', { name: /Show later messages \(158 more\)/ })).toBeInTheDocument();

    // The next match is far on: the window moves to it, still not drawing the rest.
    await user.keyboard('{Enter}');
    expect(count).toHaveTextContent('2 of 2');
    expect(drawn()).toContain('chat-1-m100');
    expect(drawn()).toHaveLength(THREAD_WINDOW);
    expect(highlighted()).toEqual(['Zebracorn']);

    // Show later draws on; Jump to latest goes back to the end of the chat, drawn as it was when the chat opened.
    await user.click(screen.getByRole('button', { name: /Show later messages/ }));
    expect(drawn()).toHaveLength(2 * THREAD_WINDOW);
    await user.click(screen.getByRole('button', { name: 'Jump to latest' }));
    expect(drawn()).toHaveLength(THREAD_WINDOW);
    expect(drawn().at(-1)).toBe('chat-1-m199');
    expect(screen.queryByRole('button', { name: /Show later messages/ })).toBeNull();
    // 200 messages in jsdom take a while to set up when the whole suite runs at once.
  }, 20_000);

  it('grows the drawn messages back to a match just before them', async () => {
    chatOf(60, (i) => (i === 10 ? 'the Zebracorn' : `message ${i}`));
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'zebracorn');
    expect(drawn()).toHaveLength(50);
    expect(drawn().at(-1)).toBe('chat-1-m59');
    expect(screen.queryByRole('button', { name: /Show later messages/ })).toBeNull();
  });

  it('searches only the branch on show, not the others', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: 'a2' })] });
    useOtherBenchStore.getState().loadMessages(
      'chat-1',
      [
        makeMessage('u1', 'chat-1', { parts: [{ type: 'text', text: 'ask' }] }),
        variantMessage('a1', 'u1', { parts: [{ type: 'text', text: 'the old needle' }], createdAt: 1 }),
        variantMessage('a2', 'u1', {
          parts: [{ type: 'text', text: 'a new reply' }],
          producedBy: { profileId: 'p', profileName: 'P', connectionId: 'c1', modelId: 'm', regenerated: true },
          createdAt: 2,
        }),
      ],
      null
    );
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'needle');
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('No matches');
    await user.clear(findBox());
    await user.type(findBox(), 'new reply');
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('1 of 1');
  });

  it('searches the reply on show in a compare turn waiting at the end, and only that one', async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: 'u1' })] });
    useOtherBenchStore.getState().loadMessages(
      'chat-1',
      [
        makeMessage('u1', 'chat-1', { parts: [{ type: 'text', text: 'compare these' }] }),
        variantMessage('va', 'u1', { parts: [{ type: 'text', text: 'alpha needle' }], createdAt: 1 }),
        variantMessage('vb', 'u1', { parts: [{ type: 'text', text: 'beta needle and needle' }], createdAt: 2 }),
      ],
      null
    );
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'needle');
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('1 of 1');
    expect(highlighted()).toEqual(['needle']);
    await user.click(screen.getByTestId('variant-tab-vb'));
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('2 matches');
    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('1 of 2');
    expect(highlighted()).toEqual(['needle']);
  });

  it('steps through the matches with Enter and Shift+Enter, wrapping round', async () => {
    chatOf(6, (i) => (i % 2 === 0 ? `needle ${i}` : `reply ${i}`));
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'needle');
    const count = screen.getByRole('status', { name: 'Matches' });
    expect(count).toHaveTextContent('1 of 3');
    expect(highlighted()).toEqual(['needle']);
    await user.keyboard('{Enter}');
    expect(count).toHaveTextContent('2 of 3');
    await user.keyboard('{Enter}{Enter}');
    expect(count).toHaveTextContent('1 of 3');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(count).toHaveTextContent('3 of 3');
    await user.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(count).toHaveTextContent('2 of 3');
    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(count).toHaveTextContent('3 of 3');
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts.at(-1)).toBe(document.getElementById('msg-chat-1-m4'));
  });

  it("says so when nothing matches, and searches a reply's text, not its tool calls", async () => {
    useOtherBenchStore.setState({ chats: [makeChat({ headMessageId: 'a1' })] });
    useOtherBenchStore.getState().loadMessages(
      'chat-1',
      [
        makeMessage('u1', 'chat-1', { parts: [{ type: 'text', text: 'read it' }] }),
        variantMessage('a1', 'u1', {
          parts: [
            { type: 'tool-call', id: 't1', name: 'read_file', args: { path: 'secret-needle.txt' } },
            { type: 'tool-result', id: 't1', name: 'read_file', result: '{"needle": 1}', isError: false },
            { type: 'text', text: 'Done, **all** read.' },
          ],
        }),
      ],
      null
    );
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'needle');
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('No matches');
    expect(highlighted()).toEqual([]);
    await user.clear(findBox());
    await user.type(findBox(), 'all read');
    expect(screen.getByRole('status', { name: 'Matches' })).toHaveTextContent('1 of 1');
    expect(highlighted()).toEqual(['all read']);
  });

  it('unfolds a long user message to show a match in its folded part', async () => {
    const long = [...Array.from({ length: 60 }, (_, i) => `line ${i}`), 'the hidden marmoset'].join('\n');
    chatOf(4, (i) => (i === 0 ? long : `message ${i}`));
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    expect(screen.getByTestId('thread-scroll')).not.toHaveTextContent('marmoset');
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'marmoset');
    expect(screen.getByTestId('thread-scroll')).toHaveTextContent('hidden marmoset');
    expect(highlighted()).toEqual(['marmoset']);
  });

  it('clears the highlight when it closes', async () => {
    chatOf(2, (i) => `message ${i}`);
    const user = userEvent.setup();
    render(<ThreadForChat chatId="chat-1" />);
    ctrlF(screen.getByTestId('thread-scroll'));
    await user.type(findBox(), 'message 1');
    expect(highlighted()).toEqual(['message 1']);
    await user.click(screen.getByRole('button', { name: 'Close find' }));
    expect(highlighted()).toEqual([]);
    expect(screen.queryByRole('textbox', { name: 'Find in this chat' })).toBeNull();
  });

  it('finds in the focused pane only, when two chats are side by side', async () => {
    chatOf(2, (i) => `left ${i}`, 'chat-a');
    chatOf(2, (i) => `right ${i}`, 'chat-b');
    const user = userEvent.setup();
    render(
      <>
        <ThreadForChat chatId="chat-a" />
        <ThreadForChat chatId="chat-b" />
      </>
    );
    const right = screen.getByRole('region', { name: 'Title chat-b' });
    await user.click(within(within(right).getByTestId('thread-scroll')).getByText('right 1'));
    await user.keyboard('{Control>}f{/Control}');
    expect(within(right).getByRole('textbox', { name: 'Find in this chat' })).toHaveFocus();
    expect(within(screen.getByRole('region', { name: 'Title chat-a' })).queryByRole('textbox', { name: 'Find in this chat' })).toBeNull();
    await user.keyboard('right');
    expect(within(right).getByRole('status', { name: 'Matches' })).toHaveTextContent('1 of 2');
  });
});
