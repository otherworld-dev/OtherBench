import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import type { ChatEngine, EngineEvent, SelfStart } from '@otherbench/core/ports/chat-engine.js';
import { FakeChatEngine, FakeSecretStore, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ConnectionKind } from '@otherbench/core/types/config.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { ClaudeCodeChatEngine, type QueryFn } from '@otherbench/engine-claude-code/engine.js';
import { handleBackground } from '../src/background.js';
import type { Container } from '../src/container.js';
import { resolveProfile } from '../src/profile-resolution.js';
import { StreamRegistry } from '../src/stream/registry.js';
import { startTurn } from '../src/turn-start.js';

/**
 * How often a turn reads its whole history: each read parses every message, and the server does nothing else
 * meanwhile (over 100 ms in a long chat). The limits are what each kind of turn needed before a chat could switch
 * between AIs, so a chat that never does pays nothing for it.
 */
const CHAT = 'chat-1';
const FINISH: EngineEvent = { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };

let store: InMemoryStore;
let reads: ReturnType<typeof vi.spyOn>;
let claude: ClaudeCodeChatEngine;

function container(engine: ChatEngine): Container {
  const turnRunner = new TurnRunner(store, engine);
  return { store, secrets: new FakeSecretStore(), engine, turnRunner, streamRegistry: new StreamRegistry(turnRunner, store) } as unknown as Container;
}

function message(id: string, parentId: string | null, by: 'user' | 'cc' | 'api', over: Partial<CanonMessage> = {}): void {
  store.messages.create({
    id, chatId: CHAT, parentId, role: by === 'user' ? 'user' : 'assistant', parts: [{ type: 'text', text: id }], status: 'complete', error: null,
    producedBy: by === 'user' ? null : { profileId: by, profileName: by, connectionId: `conn-${by}`, modelId: 'm' },
    ...over,
  });
}

/** A Claude Code that answers every message in one session. */
const query: QueryFn = ({ prompt }) => {
  const msg = (o: object): SDKMessage => o as unknown as SDKMessage;
  const input = prompt[Symbol.asyncIterator]();
  const script = async function* (): AsyncGenerator<SDKMessage> {
    for (let next = await input.next(); !next.done; next = await input.next()) {
      const { uuid } = next.value as SDKUserMessage & { uuid?: string };
      yield msg({ type: 'system', subtype: 'init', session_id: 'sess-1', permissionMode: 'default', tools: [], mcp_servers: [], slash_commands: [], model: 'sonnet' });
      yield msg({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: [uuid] });
    }
  };
  return Object.assign(script(), { interrupt: async () => undefined, stopTask: async () => undefined, supportedModels: async () => [], accountInfo: async () => ({}) }) as never;
};

/** Sends a message under `parentId` and returns the reply's id once it is written. */
async function send(c: Container, profileId: string, parentId: string): Promise<string> {
  const { assistantMessageIds } = await startTurn(c, { chatId: CHAT, parentId, userParts: [{ type: 'text', text: 'next' }], profiles: [await resolveProfile(c, profileId)] });
  await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)).toMatchObject({ status: 'complete' }));
  return assistantMessageIds[0]!;
}

beforeEach(() => {
  store = new InMemoryStore();
  claude = new ClaudeCodeChatEngine({ query, approvals: { requestApproval: vi.fn(), recordAgentDenial: vi.fn() }, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, sessions: store.engineSessions });
  const add = (id: string, kind: ConnectionKind): void => {
    store.connections.create({ id: `conn-${id}`, name: id, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
    store.profiles.create({ id, name: id, description: null, colour: null, connectionId: `conn-${id}`, modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null });
  };
  add('cc', 'claude_code');
  add('api', 'mock');
  store.chats.create({ id: CHAT, title: 'T', profileId: 'cc', headMessageId: 'c1', workspaceRoot: null, pinned: false, archivedAt: null });
  message('u1', null, 'user');
  message('c1', 'u1', 'cc');
  reads = vi.spyOn(store.messages, 'pathToRoot');
});

afterEach(() => {
  claude.dispose();
  vi.restoreAllMocks();
});

describe('how often a turn reads the whole history', () => {
  it('once for a message to Claude, with a new session or one carried on', async () => {
    const c = container(claude);
    const reply = await send(c, 'cc', 'c1');
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockClear();
    await send(c, 'cc', reply);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('once for a message to Claude in a new session, with a failed reply of its own above', async () => {
    message('u2', 'c1', 'user');
    message('c2', 'u2', 'cc', { status: 'error', error: { kind: 'unknown', message: 'x', retryable: true } });
    store.chats.update(CHAT, { headMessageId: 'c2' });
    await send(container(claude), 'cc', 'c2');
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('twice for a message to a model API: the request, and what a summary of it would cover', async () => {
    message('a2', 'u1', 'api');
    await send(container(new FakeChatEngine([{ type: 'text-delta', text: 'ok' }, FINISH])), 'api', 'a2');
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('three times for a turn Claude starts by itself: two looks for a /clear, and the request', async () => {
    const start = {
      chatId: CHAT, afterMessageId: 'c1', profileId: 'cc', notice: 'Carried on.', unattended: false, decline: vi.fn(),
      run: async function* (): AsyncGenerator<EngineEvent> {
        yield FINISH;
      },
    } as unknown as SelfStart;
    handleBackground(container(new FakeChatEngine([])), { type: 'self-start', start });
    await vi.waitFor(() => expect(store.messages.children('c1')).toMatchObject([{ status: 'complete' }]));
    expect(reads).toHaveBeenCalledTimes(3);
  });
});
