import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import { FakeChatEngine, FakeSecretStore, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import { HelperStopError, type BackgroundHelper, type ChatEngine, type EngineEvent, type SelfStart } from '@otherbench/core/ports/chat-engine.js';
import type { ConnectionKind } from '@otherbench/core/types/config.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { ClaudeCodeChatEngine, type QueryFn } from '@otherbench/engine-claude-code/engine.js';
import { createApp } from '../src/app.js';
import { handleBackground } from '../src/background.js';
import { anotherEngineRepliedAfter, BACKGROUND_RUNNING, backgroundBlocksSwitch, stopBackgroundWork } from '../src/background-switch.js';
import type { Container } from '../src/container.js';
import { NotesService } from '../src/notes/service.js';
import { resolveProfile } from '../src/profile-resolution.js';
import { StreamRegistry } from '../src/stream/registry.js';
import { TurnGate } from '../src/turn-gate.js';
import { startTurn } from '../src/turn-start.js';

const FINISH: EngineEvent = { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
const helper = (taskId: string): BackgroundHelper => ({ taskId, callId: null, kind: 'local_agent', label: taskId, startedAt: 1, lastActivity: null });
const REFUSED = { kind: 'background-running', error: BACKGROUND_RUNNING };
const CHAT = 'chat-1';

let store: InMemoryStore;
let engine: FakeChatEngine & Pick<ChatEngine, 'stopHelper'>;
let container: Container;

/** The chat's background tasks become these, as the engine reports it. */
const helpers = (...ids: string[]): void => handleBackground(container, { type: 'helpers', chatId: CHAT, helpers: ids.map(helper) });
const running = (): string[] => container.streamRegistry.chatState(CHAT).helpers.map((h) => h.taskId);
const profile = (id: string) => resolveProfile(container, id);
const messages = (): CanonMessage[] => store.messages.chatTree(CHAT);

/** A helper that stops as Claude Code's do: the call returns, and the list without it comes a little later. */
function stoppable(): ReturnType<typeof vi.fn> {
  const stop = vi.fn(async (_chat: string, taskId: string) => {
    setTimeout(() => helpers(...running().filter((id) => id !== taskId)), 5);
    return true;
  });
  engine.stopHelper = stop;
  return stop;
}

function message(id: string, parentId: string | null, by: 'user' | 'cc' | 'cc2' | 'api', over: Partial<CanonMessage> = {}): void {
  store.messages.create({
    id, chatId: CHAT, parentId, role: by === 'user' ? 'user' : 'assistant', parts: [{ type: 'text', text: id }], status: 'complete', error: null,
    producedBy: by === 'user' ? null : { profileId: by, profileName: by, connectionId: `conn-${by}`, modelId: 'm' },
    ...over,
  } as never);
}
const head = (id: string): unknown => store.chats.update(CHAT, { headMessageId: id });

function post(path: string, body: object): Promise<Response> {
  return Promise.resolve(createApp(container).request(`/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
}
const send = (profileIds: string[], over: object = {}): Promise<Response> => post(`/chats/${CHAT}/turns`, { parentId: 'c1', parts: [{ type: 'text', text: 'next' }], profileIds, ...over });

beforeEach(() => {
  store = new InMemoryStore();
  engine = new FakeChatEngine([{ type: 'text-delta', text: 'ok' }, FINISH]);
  const turnRunner = new TurnRunner(store, engine);
  container = {
    store, secrets: new FakeSecretStore(), engine, turnRunner, streamRegistry: new StreamRegistry(turnRunner, store),
    turnGate: new TurnGate((id) => turnRunner.runningIn(id).length > 0),
    registry: {}, toolProvider: {}, mcpManager: {}, blobStore: {}, close: () => {},
  } as unknown as Container;
  const add = (id: string, kind: ConnectionKind): void => {
    store.connections.create({ id: `conn-${id}`, name: id, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
    store.profiles.create({ id, name: id, description: null, colour: null, connectionId: `conn-${id}`, modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null });
  };
  add('cc', 'claude_code');
  add('cc2', 'claude_code');
  add('api', 'mock');
  store.chats.create({ id: CHAT, title: 'T', profileId: 'cc', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
  message('u1', null, 'user');
  message('c1', 'u1', 'cc');
  head('c1');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sending while Claude works in the background', () => {
  it('asks first: another engine is refused and nothing is written', async () => {
    helpers('k1');
    const stop = stoppable();
    const res = await send(['api']);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(REFUSED);
    expect(messages()).toHaveLength(2);
    expect(store.chats.get(CHAT)).toMatchObject({ headMessageId: 'c1', profileId: 'cc' });
    expect(stop).not.toHaveBeenCalled();
    expect(running()).toEqual(['k1']);
  });

  it('told to stop it, writes the message only once every task has stopped', async () => {
    helpers('k1', 'k2');
    const stop = stoppable();
    let atWrite: string[] | null = null;
    const create = store.messages.create.bind(store.messages);
    vi.spyOn(store.messages, 'create').mockImplementation((m) => {
      atWrite ??= running();
      return create(m);
    });
    const res = await send(['api'], { stopBackground: true });
    expect(res.status).toBe(202);
    expect(stop.mock.calls.map((c) => c[1])).toEqual(['k1', 'k2']);
    expect(atWrite).toEqual([]);
    expect(messages()).toHaveLength(4);
  });

  it("refuses, with nothing written, when a task can't be stopped", async () => {
    helpers('k1');
    engine.stopHelper = async () => {
      throw new HelperStopError('Too old.');
    };
    const res = await send(['api'], { stopBackground: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(REFUSED);
    expect(messages()).toHaveLength(2);
  });

  it('never holds up a send to Claude, on whichever profile', async () => {
    helpers('k1');
    const stop = stoppable();
    expect((await send(['cc'])).status).toBe(202);
    expect((await send(['cc2'], { stopBackground: true })).status).toBe(202);
    expect(stop).not.toHaveBeenCalled();
  });

  it('asks for a compare holding any other engine, and not for one of Claude profiles alone', async () => {
    helpers('k1');
    expect((await send(['cc', 'api'])).status).toBe(409);
    expect((await send(['cc', 'cc2'])).status).toBe(202);
  });

  it('sends as ever with nothing running', async () => {
    expect((await send(['api'])).status).toBe(202);
  });

  it('a second request while the first is stopping the work sends nothing', async () => {
    helpers('k1');
    stoppable();
    const answers = await Promise.all([send(['api'], { stopBackground: true }), send(['api'], { stopBackground: true })]);
    expect(answers.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(messages().filter((m) => m.role === 'user')).toHaveLength(2);
  });

  it('messages that began to wait while the work was stopping still go first', async () => {
    helpers('k1');
    const stop = stoppable();
    container.notes = { hasWaiting: () => stop.mock.calls.length > 0 } as never;
    const res = await send(['api'], { stopBackground: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ kind: 'notes-waiting' });
    expect(messages()).toHaveLength(2);
  });

  it('asks before a retry, and leaves the failed reply as it was', async () => {
    message('u2', 'c1', 'user');
    message('g1', 'u2', 'api', { status: 'error', error: { kind: 'unknown', message: 'boom', retryable: true } });
    head('g1');
    helpers('k1');
    stoppable();
    const refused = await post('/messages/g1/retry', {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(REFUSED);
    expect(store.messages.get('g1')).toMatchObject({ status: 'error', error: { message: 'boom' } });
    expect((await post('/messages/g1/retry', { stopBackground: true })).status).toBe(202);
    expect(running()).toEqual([]);
    await vi.waitFor(() => expect(store.messages.get('g1')!.status).toBe('complete'));
  });

  it('asks before a regenerate, by the profile that will write it', async () => {
    helpers('k1');
    stoppable();
    const regenerate = (body: object) => post(`/chats/${CHAT}/regenerate`, { messageId: 'c1', ...body });
    const refused = await regenerate({ profileId: 'api' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(REFUSED);
    expect(messages()).toHaveLength(2);
    expect((await regenerate({ profileId: 'api', stopBackground: true })).status).toBe(202);
    helpers('k2');
    expect((await regenerate({})).status).toBe(202);
  });

  it('holds for every other starter too: startTurn refuses, writing nothing', async () => {
    helpers('k1');
    const start = async (id: string) => startTurn(container, { chatId: CHAT, parentId: 'c1', userParts: [{ type: 'text', text: 'x' }], profiles: [await profile(id)] });
    await expect(start('api')).rejects.toThrow(BACKGROUND_RUNNING);
    expect(messages()).toHaveLength(2);
    await expect(start('cc')).resolves.toBeDefined();
  });

  it("messages waiting for Claude's reply to end, for another engine, go back to the box", async () => {
    const release: (() => void)[] = [];
    engine.stream = async function* () {
      await new Promise<void>((r) => release.push(r));
      yield FINISH;
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const notes = new NotesService({
      store, engine, turnRunner: container.turnRunner, streamRegistry: container.streamRegistry, gate: new TurnGate((id) => store.messages.listStreaming(id).length > 0),
      startTurn: (input, claim) => startTurn({ ...container, turnGate: undefined }, input, claim), resolveProfile: profile,
    });
    container.turnRunner.on((e) => {
      if (e.type === 'status' && e.status !== 'streaming') notes.replyEnded(e.messageId, e.status);
    });
    const { assistantMessageIds } = (await (await send(['cc'])).json()) as { assistantMessageIds: string[] };
    const note = await notes.send({ chatId: CHAT, text: 'and this', attachments: [], parentId: assistantMessageIds[0]!, profileIds: ['api'], clientId: 'w' });
    helpers('k1');
    await vi.waitFor(() => expect(release).toHaveLength(1));
    release[0]!();
    await vi.waitFor(() => expect(notes.helloState(CHAT).noteOutcomes).toEqual([{ noteId: note!.id, outcome: 'returned' }]));
    expect(messages()).toHaveLength(4);
  });
});

describe('backgroundBlocksSwitch', () => {
  it('needs a task running in that chat and a profile on another engine', async () => {
    const [cc, api] = [await profile('cc'), await profile('api')];
    expect(backgroundBlocksSwitch(container, CHAT, [api])).toBe(false);
    helpers('k1');
    expect(backgroundBlocksSwitch(container, CHAT, [api])).toBe(true);
    expect(backgroundBlocksSwitch(container, CHAT, [cc])).toBe(false);
    expect(backgroundBlocksSwitch(container, 'chat-2', [api])).toBe(false);
  });
});

describe('stopBackgroundWork', () => {
  it('stops a task that starts while the others are stopping', async () => {
    helpers('k1');
    engine.stopHelper = vi.fn(async (_chat: string, id: string) => {
      setTimeout(() => helpers(...(id === 'k1' ? ['k2'] : [])), 1);
      return true;
    });
    await expect(stopBackgroundWork(container, CHAT)).resolves.toBe(true);
    expect(engine.stopHelper).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['says it stopped but never goes', async () => true],
    ['never answers', () => new Promise<boolean>(() => {})],
  ])('gives up after 10 s on a task that %s', async (_n, stopHelper) => {
    vi.useFakeTimers();
    helpers('k1');
    engine.stopHelper = stopHelper;
    const done = vi.fn();
    void stopBackgroundWork(container, CHAT).then(done);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a task that ended by itself as it was being stopped counts as stopped', async () => {
    helpers('k1');
    engine.stopHelper = async () => {
      helpers();
      throw new Error('No such task.');
    };
    await expect(stopBackgroundWork(container, CHAT)).resolves.toBe(true);
  });
});

describe('anotherEngineRepliedAfter', () => {
  const after = (id: string): boolean => anotherEngineRepliedAfter(store, CHAT, id);

  it('is false while only Claude has replied, and true once another engine has, even while it writes', () => {
    expect(after('c1')).toBe(false);
    message('u2', 'c1', 'user');
    message('c2', 'u2', 'cc2');
    head('u2');
    expect(after('c1')).toBe(false);
    message('u3', 'c2', 'user');
    message('g1', 'u3', 'api', { status: 'streaming' });
    head('u3');
    expect(after('c1')).toBe(true);
    expect(after('c2')).toBe(true);
  });

  it('does not count a reply before it, or one on a branch the chat has left', () => {
    message('u2', 'c1', 'user');
    message('g1', 'u2', 'api');
    message('u3', 'g1', 'user');
    message('c2', 'u3', 'cc');
    head('c2');
    expect(after('c2')).toBe(false);
    message('u2b', 'c1', 'user');
    message('c3', 'u2b', 'cc');
    head('c3');
    expect(after('c1')).toBe(false);
  });

  it("counts another engine's reply that took the place of Claude's (a regenerate, an edited message)", () => {
    message('g1', 'u1', 'api', { producedBy: { profileId: 'api', profileName: 'api', connectionId: 'conn-api', modelId: 'm', regenerated: true } });
    head('g1');
    expect(after('c1')).toBe(true);
    message('e1', null, 'user');
    message('c9', 'e1', 'cc');
    head('c9');
    expect(after('c1')).toBe(false);
    message('e2', null, 'user');
    message('g2', 'e2', 'api');
    head('g2');
    expect(after('c1')).toBe(true);
  });

  it("does not count a reply nobody can say the engine of: its connection is gone and it never had a session", () => {
    message('u2', 'c1', 'user');
    message('c2', 'u2', 'cc', { status: 'error', error: { kind: 'auth', message: 'x', retryable: false }, producedBy: { profileId: 'old', profileName: 'Old', connectionId: 'gone', modelId: 'm' } });
    head('c2');
    expect(after('c1')).toBe(false);
  });

  it('reads no message whole', () => {
    message('u2', 'c1', 'user');
    message('g1', 'u2', 'api');
    head('u2');
    const whole = (['get', 'children', 'pathToRoot', 'chatTree'] as const).map((name) => vi.spyOn(store.messages, name));
    expect(after('c1')).toBe(true);
    for (const read of whole) expect(read).not.toHaveBeenCalled();
  });

  it('in a compare nobody has picked from, counts for an earlier reply and not for the one beside it', () => {
    message('u2', 'c1', 'user');
    message('c2', 'u2', 'cc');
    message('g2', 'u2', 'api');
    head('u2');
    expect(after('c1')).toBe(true);
    expect(after('c2')).toBe(false);
    store.messages.markKept('g2', 5);
    head('g2');
    expect(after('c2')).toBe(true);
  });
});

describe('a turn Claude starts by itself', () => {
  function selfStart(over: Partial<SelfStart> = {}): SelfStart & { decline: ReturnType<typeof vi.fn> } {
    return {
      chatId: CHAT, afterMessageId: 'c1', profileId: 'cc', notice: 'Carried on.', unattended: false, decline: vi.fn(),
      run: async function* (): AsyncGenerator<EngineEvent> {
        yield { type: 'text-delta', text: 'Reviewed.' };
        yield FINISH;
      },
      ...over,
    } as never;
  }
  const switched = (): void => {
    message('u2', 'c1', 'user');
    message('g1', 'u2', 'api');
    head('g1');
  };

  it('still runs with no other engine in the chat', async () => {
    const start = selfStart();
    handleBackground(container, { type: 'self-start', start });
    await vi.waitFor(() => expect(store.messages.children('c1')).toMatchObject([{ role: 'assistant', status: 'complete' }]));
    expect(start.decline).not.toHaveBeenCalled();
  });

  it('is declined once another engine has replied', () => {
    switched();
    const start = selfStart();
    handleBackground(container, { type: 'self-start', start });
    expect(start.decline).toHaveBeenCalledTimes(1);
    expect(messages()).toHaveLength(4);
  });

  it('is declined when another engine replies while its profile resolves', async () => {
    const start = selfStart();
    handleBackground(container, { type: 'self-start', start });
    switched();
    await vi.waitFor(() => expect(start.decline).toHaveBeenCalled());
    expect(messages()).toHaveLength(4);
  });

  it('is declined while a switch is stopping the work', async () => {
    helpers('k1');
    const start = selfStart();
    let declinedAtOnce = false;
    engine.stopHelper = async () => {
      handleBackground(container, { type: 'self-start', start });
      declinedAtOnce = start.decline.mock.calls.length === 1;
      expect(messages()).toHaveLength(2);
      helpers();
      return true;
    };
    expect((await send(['api'], { stopBackground: true })).status).toBe(202);
    expect(declinedAtOnce).toBe(true);
    expect(messages()).toHaveLength(4);
  });

  it('is declined between the message to another engine being written and its reply', async () => {
    const start = selfStart();
    const create = store.messages.create.bind(store.messages);
    vi.spyOn(store.messages, 'create').mockImplementationOnce((m) => {
      const row = create(m);
      handleBackground(container, { type: 'self-start', start });
      return row;
    });
    expect((await send(['api'])).status).toBe(202);
    expect(start.decline).toHaveBeenCalledTimes(1);
  });

  it('runs again after a switch that failed', async () => {
    helpers('k1');
    engine.stopHelper = async () => {
      throw new HelperStopError('Too old.');
    };
    await send(['api'], { stopBackground: true });
    const start = selfStart();
    handleBackground(container, { type: 'self-start', start });
    await vi.waitFor(() => expect(messages()).toHaveLength(3));
    expect(start.decline).not.toHaveBeenCalled();
  });

  it('with the messages the user sent mid-reply, gives them back instead', () => {
    switched();
    const notes = { followOn: vi.fn(), dropped: vi.fn(), hasWaiting: () => false };
    container.notes = notes as never;
    const start = selfStart({ noteIds: ['n1'] });
    handleBackground(container, { type: 'self-start', start });
    expect(start.decline).toHaveBeenCalledTimes(1);
    expect(notes.dropped).toHaveBeenCalledWith(CHAT, ['n1']);
    expect(notes.followOn).not.toHaveBeenCalled();
  });

  it("marks its session unsafe when it is declined, with Claude Code's own engine", async () => {
    const msg = (o: object): SDKMessage => o as unknown as SDKMessage;
    let carryOn!: () => void;
    const go = new Promise<void>((r) => (carryOn = r));
    const query: QueryFn = ({ prompt }) => {
      const input = prompt[Symbol.asyncIterator]();
      const script = async function* (): AsyncGenerator<SDKMessage> {
        const first = (await input.next()).value as SDKUserMessage & { uuid?: string };
        yield msg({ type: 'system', subtype: 'init', session_id: 'sess-1', permissionMode: 'default', tools: [], mcp_servers: [], slash_commands: [], model: 'sonnet' });
        const result = (uuids: (string | undefined)[]) => msg({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: uuids });
        yield result([first.uuid]);
        await go;
        yield msg({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'More.' } }, parent_tool_use_id: null });
        yield result([]);
        await input.next();
      };
      return Object.assign(script(), { interrupt: async () => undefined, stopTask: async () => undefined, supportedModels: async () => [], accountInfo: async () => ({}) }) as never;
    };
    const claude = new ClaudeCodeChatEngine({ query, approvals: { requestApproval: vi.fn(), recordAgentDenial: vi.fn() }, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, sessions: store.engineSessions });
    try {
      claude.onBackground((event) => handleBackground(container, event));
      message('u5', 'c1', 'user');
      message('c5', 'u5', 'cc');
      head('c5');
      for await (const _ of claude.stream({ chatId: CHAT, messageId: 'c5', profile: await profile('cc'), messages: [store.messages.get('u5')!], workspaceRoot: null, signal: new AbortController().signal } as never)) void _;
      expect(store.engineSessions.get('claude_code', 'sess-1')).toMatchObject({ unsafe: false });
      message('u6', 'c5', 'user');
      message('g6', 'u6', 'api');
      head('g6');
      carryOn();
      await vi.waitFor(() => expect(store.engineSessions.get('claude_code', 'sess-1')).toMatchObject({ unsafe: true }));
      expect(messages()).toHaveLength(6);
    } finally {
      claude.dispose();
    }
  });
});
