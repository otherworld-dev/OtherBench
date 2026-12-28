import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { carryOnPrompt } from '@otherbench/core/domain/engine-traits.js';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import type { BackgroundHelper, ChatEngine, EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import type { NewChat } from '@otherbench/core/ports/store.js';
import { FakeChatEngine, FakeSecretStore, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Connection, ConnectionKind } from '@otherbench/core/types/config.js';
import type { CanonMessage, ErrorKind } from '@otherbench/core/types/messages.js';
import { createApp } from '../src/app.js';
import { handleBackground } from '../src/background.js';
import { BACKGROUND_RUNNING } from '../src/background-switch.js';
import { carryOn } from '../src/carry-on.js';
import { ClaudeAccountService } from '../src/claude-accounts/service.js';
import { continueOnAccount } from '../src/claude-accounts/switcher.js';
import type { Container } from '../src/container.js';
import { NOTES_WAITING } from '../src/routes/turns.js';
import { AppEventBus } from '../src/stream/events.js';
import { StreamRegistry } from '../src/stream/registry.js';
import { TurnGate } from '../src/turn-gate.js';

const home = process.platform === 'win32' ? 'C:\\h' : '/h';
const CHAT = 'chat-1';
const FINISH: EngineEvent = { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
const helper = (taskId: string): BackgroundHelper => ({ taskId, callId: null, kind: 'local_agent', label: taskId, startedAt: 1, lastActivity: null });

let store: InMemoryStore;
let engine: FakeChatEngine & Pick<ChatEngine, 'stopHelper'>;
let container: Container;

const helpers = (...ids: string[]): void => handleBackground(container, { type: 'helpers', chatId: CHAT, helpers: ids.map(helper) });
const running = (): string[] => container.streamRegistry.chatState(CHAT).helpers.map((h) => h.taskId);
const messages = (): CanonMessage[] => store.messages.chatTree(CHAT);
const below = (id: string): CanonMessage[] => store.messages.children(id);

function addProfile(id: string, kind: ConnectionKind, over: Partial<Connection> = {}): void {
  store.connections.create({ id: `conn-${id}`, name: id, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null, ...over });
  store.profiles.create({ id, name: `${id} name`, description: null, colour: null, connectionId: `conn-${id}`, modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null });
}

/** A chat whose reply `a1`, by `by`, failed under `u1`. */
function failedChat(over: { kind?: ErrorKind; by?: string; chat?: Partial<NewChat> } = {}): void {
  const by = over.by ?? 'cc';
  store.chats.create({ id: CHAT, title: 'T', profileId: by, headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null, ...over.chat });
  store.messages.create({ id: 'u1', chatId: CHAT, parentId: null, role: 'user', parts: [{ type: 'text', text: 'Do it' }], status: 'complete', error: null, producedBy: null });
  store.messages.create({
    id: 'a1', chatId: CHAT, parentId: 'u1', role: 'assistant', parts: [{ type: 'text', text: 'Half done' }], status: 'error',
    error: { kind: over.kind ?? 'rate_limit', message: 'limit', retryable: true },
    producedBy: { profileId: by, profileName: `${by} name`, connectionId: `conn-${by}`, modelId: 'm' },
    ...(by === 'cc' ? { engineMeta: { engine: 'claude_code' as const, sessionId: 's', backend: 'claude', cwd: '/w' } } : {}),
  });
  store.chats.update(CHAT, { headMessageId: 'u1' });
}

const post = (body: object, chatId = CHAT): Promise<Response> =>
  Promise.resolve(createApp(container).request(`/api/chats/${chatId}/carry-on`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
const press = (over: object = {}): Promise<Response> => post({ messageId: 'a1', profileId: 'gpt', ...over });

/** Everything a refused press must leave as it was. */
const state = (): string => JSON.stringify({ chat: store.chats.get(CHAT), messages: messages() });
async function refused(res: Promise<Response>, status: number, before: string): Promise<{ error: string; kind?: string }> {
  const r = await res;
  expect(r.status).toBe(status);
  expect(state()).toBe(before);
  return (await r.json()) as { error: string; kind?: string };
}

beforeEach(() => {
  store = new InMemoryStore();
  engine = new FakeChatEngine([{ type: 'text-delta', text: 'Carried on.' }, FINISH]);
  const events = new AppEventBus();
  const accounts = new ClaudeAccountService({ store, engine, events, home, baseEnv: {}, now: () => Date.now(), signedIn: () => null });
  accounts.add({ name: 'VH', colour: '#e0a030', configDir: join(home, '.claude-vh') });
  const turnRunner = new TurnRunner(store, engine);
  container = {
    store, secrets: new FakeSecretStore(), engine, turnRunner, events, claudeAccounts: accounts, streamRegistry: new StreamRegistry(turnRunner, store),
    turnGate: new TurnGate((id) => turnRunner.runningIn(id).length > 0),
    registry: {}, toolProvider: {}, mcpManager: {}, blobStore: {}, close: () => {},
  } as unknown as Container;
  addProfile('cc', 'claude_code');
  addProfile('gpt', 'openai');
  addProfile('gem', 'google');
});

afterEach(() => vi.restoreAllMocks());

describe('POST /api/chats/:id/carry-on', () => {
  it.each(['rate_limit', 'auth', 'transient', 'content_filter'] as const)('carries a reply failed with %s on as the profile asked for, under it, and leaves it as it was', async (kind) => {
    failedChat({ kind });
    const failed = store.messages.get('a1');
    const res = await press();
    expect(res.status).toBe(202);
    const body = (await res.json()) as { userMessageId: string; assistantMessageIds: string[] };
    expect(Object.keys(body).sort()).toEqual(['assistantMessageIds', 'userMessageId']);
    const next = store.messages.get(body.userMessageId)!;
    expect(next).toMatchObject({ parentId: 'a1', role: 'user', parts: [{ type: 'text', text: carryOnPrompt('cc name', 'gpt name') }] });
    expect(below(next.id).map((m) => m.producedBy?.profileId)).toEqual(['gpt']);
    expect(store.chats.get(CHAT)).toMatchObject({ profileId: 'gpt', headMessageId: next.id });
    expect(store.messages.get('a1')).toEqual(failed);
  });

  it('carries on to Claude from another AI', async () => {
    failedChat({ by: 'gem' });
    expect((await press({ profileId: 'cc' })).status).toBe(202);
    expect(store.chats.get(CHAT)!.profileId).toBe('cc');
  });

  it("refuses a reply that didn't fail that way, or isn't a reply", async () => {
    failedChat({ kind: 'context_overflow' });
    await refused(press(), 409, state());
    await refused(press({ messageId: 'u1' }), 409, state());
    store.messages.updateStatus('a1', 'complete', null);
    await refused(press(), 409, state());
  });

  it('carries on a reply the model declined, which is stored as complete, end to end', async () => {
    addProfile('gem2', 'google');
    store.chats.create({ id: CHAT, title: 'T', profileId: 'gem', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
    engine = new FakeChatEngine([{ type: 'text-delta', text: 'Half done' }, { ...FINISH, finishReason: 'content-filter' }]);
    const first = new TurnRunner(store, engine);
    const { resolveProfile } = await import('../src/profile-resolution.js');
    const { assistantMessageIds } = await first.run({ chatId: CHAT, parentId: null, userParts: [{ type: 'text', text: 'Do it' }], profiles: [await resolveProfile(container, 'gem')] });
    const id = assistantMessageIds[0]!;
    await vi.waitFor(() => expect(store.messages.get(id)!.status).toBe('complete'));
    await refused(press({ messageId: id, profileId: 'gem2' }), 409, state());

    expect((await press({ messageId: id })).status).toBe(202);
    const sent = (container.engine as FakeChatEngine).requests.at(-1)!.messages;
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(sent[1]!.parts.filter((p) => p.type === 'text')).toEqual([{ type: 'text', text: 'Half done' }]);
    expect(sent[2]!.parts).toEqual([{ type: 'text', text: carryOnPrompt('gem name', 'gpt name') }]);
  });

  it('refuses a failed compact', async () => {
    failedChat();
    store.messages.updateParts('u1', [{ type: 'context', kind: 'compact' }]);
    expect(await refused(press(), 409, state())).toMatchObject({ kind: 'compact' });
  });

  it('refuses what is missing or unknown, and a reply of another chat', async () => {
    failedChat();
    const before = state();
    await refused(post({ profileId: 'gpt' }), 400, before);
    await refused(post({ messageId: 'a1' }), 400, before);
    await refused(press({ messageId: 'nope' }), 404, before);
    await refused(press({ profileId: 'nope' }), 404, before);
    expect((await post({ messageId: 'a1', profileId: 'gpt' }, 'nope')).status).toBe(404);
    store.chats.create({ id: 'chat-2', title: 'T', profileId: 'cc', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
    await refused(post({ messageId: 'a1', profileId: 'gpt' }, 'chat-2'), 409, before);
  });

  it('refuses a profile that is archived, makes images, works only elsewhere, or is the same AI', async () => {
    failedChat();
    addProfile('img', 'openai_images');
    addProfile('far', 'google', { availability: 'other-node' });
    addProfile('claude-api', 'anthropic');
    store.profiles.update('gem', { archivedAt: 5 });
    const before = state();
    for (const profileId of ['gem', 'img', 'far', 'claude-api', 'cc']) await refused(press({ profileId }), 409, before);
  });

  it.each([
    ['runs on another machine', { runsOn: 'other-node' }, 'not_here'],
    ['is a job chat', { locked: 'job' }, 'job_chat'],
    ['is a guided chat', { locked: 'guided:helper' }, 'guided_chat'],
    ['has a lock this build does not know', { locked: 'something' }, 'guided_chat'],
  ])('refuses a chat that %s', async (_what, chat, kind) => {
    failedChat({ chat });
    expect(await refused(press(), 409, state())).toMatchObject({ kind });
  });

  it('refuses a job or guided chat known only by its local row', async () => {
    failedChat();
    store.jobChats.add(CHAT, '/jobs/a');
    expect(await refused(press(), 409, state())).toMatchObject({ kind: 'job_chat' });
    store.jobChats.remove(CHAT);
    vi.spyOn(store.guidedChats, 'get').mockReturnValue({} as never);
    expect(await refused(press(), 409, state())).toMatchObject({ kind: 'guided_chat' });
  });

  it('refuses a handover summary, and a chat being handed over', async () => {
    failedChat();
    container.handover = { isRunning: () => true } as never;
    expect(await refused(press(), 409, state())).toMatchObject({ kind: 'handover_running' });
    delete container.handover;
    store.messages.updateParts('u1', [{ type: 'handover-request' }]);
    expect(await refused(press(), 409, state())).toMatchObject({ kind: 'handover' });
  });

  it('carries on an incognito chat', async () => {
    failedChat({ chat: { locked: 'incognito' } });
    expect((await press()).status).toBe(202);
  });

  it('refuses while messages sent during the reply are still to go out', async () => {
    failedChat();
    container.notes = { hasWaiting: () => true } as never;
    expect(await refused(press(), 409, state())).toEqual({ kind: 'notes-waiting', error: NOTES_WAITING });
  });

  it("refuses when the chat's folder isn't on this machine", async () => {
    failedChat({ chat: { workspace: { kind: 'location', locationId: 'gone', subpath: 'x' } } });
    expect(await refused(press(), 409, state())).toMatchObject({ kind: 'workspace_unresolved', workspaceStatus: { status: 'unresolved' } });
  });
});

describe('one continuation for a reply', () => {
  it('refuses a second press, also when both come at once', async () => {
    failedChat();
    const both = await Promise.all([press(), press({ profileId: 'gem' })]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(below('a1')).toHaveLength(1);
    const before = state();
    expect(await refused(press(), 409, before)).toMatchObject({ error: 'That reply has been carried on already.' });
  });

  it('refuses one the account switcher continued, before or at the same moment, and the other way round', async () => {
    failedChat();
    const onAccount = (): Promise<unknown> => continueOnAccount(container, { chatId: CHAT, messageId: 'a1', account: 'vh', midReply: false });
    const results = await Promise.allSettled([onAccount(), carryOn(container, { chatId: CHAT, messageId: 'a1', profileId: 'gpt', stopBackground: false })]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((await press()).status).toBe(409);
    expect(below('a1')).toHaveLength(1);
  });

  it('keeps the account switcher from continuing one carried on here', async () => {
    failedChat();
    const here = carryOn(container, { chatId: CHAT, messageId: 'a1', profileId: 'gpt', stopBackground: false });
    await expect(continueOnAccount(container, { chatId: CHAT, messageId: 'a1', account: 'vh', midReply: false })).rejects.toMatchObject({ status: 409 });
    await here;
    expect(below('a1')).toHaveLength(1);
    expect(store.chats.get(CHAT)!.claudeAccount ?? null).toBeNull();
  });

  it('refuses one with a message under it already, as after a restart', async () => {
    failedChat();
    store.messages.create({ id: 'u2', chatId: CHAT, parentId: 'a1', role: 'user', parts: [{ type: 'text', text: 'go on' }], status: 'complete', error: null, producedBy: null });
    expect(await refused(press(), 409, state())).toMatchObject({ error: 'That reply has been carried on already.' });
  });

  it("changes nothing when the turn can't start, so it may be tried again", async () => {
    failedChat();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(container.turnRunner, 'run').mockRejectedValueOnce(new Error('boom'));
    await refused(press(), 500, state());
    expect((await press()).status).toBe(202);
  });
});

describe('while Claude works in the background', () => {
  function stoppable(): ReturnType<typeof vi.fn> {
    const stop = vi.fn(async (_chat: string, taskId: string) => {
      setTimeout(() => helpers(...running().filter((id) => id !== taskId)), 5);
      return true;
    });
    engine.stopHelper = stop;
    return stop;
  }

  it('asks first with nothing changed, then stops the work and carries on', async () => {
    failedChat();
    helpers('k1');
    const stop = stoppable();
    expect(await refused(press(), 409, state())).toEqual({ kind: 'background-running', error: BACKGROUND_RUNNING });
    expect(stop).not.toHaveBeenCalled();
    expect((await press({ stopBackground: true })).status).toBe(202);
    expect(stop).toHaveBeenCalledOnce();
    expect(below('a1')).toHaveLength(1);
  });

  it("refuses when the work can't be stopped, and may be tried again", async () => {
    failedChat();
    helpers('k1');
    engine.stopHelper = async () => {
      throw new Error('no');
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await refused(press({ stopBackground: true }), 409, state())).toMatchObject({ kind: 'background-running' });
    helpers();
    expect((await press()).status).toBe(202);
  });

  it.each([
    ['archived', () => store.profiles.update('gpt', { archivedAt: 5 })],
    ['moved to the AI that failed', () => store.connections.update('conn-gpt', { kind: 'claude_code' })],
  ])('looks at the profile again once the work has stopped: one %s meanwhile is refused', async (_what, change) => {
    failedChat();
    helpers('k1');
    engine.stopHelper = async () => {
      change();
      setTimeout(() => helpers(), 5);
      return true;
    };
    expect((await press({ stopBackground: true })).status).toBe(409);
    expect(below('a1')).toEqual([]);
    expect(store.chats.get(CHAT)!.profileId).toBe('cc');
  });

  it('looks at the reply again once the work has stopped', async () => {
    failedChat();
    helpers('k1');
    engine.stopHelper = async () => {
      // Retried from another window meanwhile.
      store.messages.updateStatus('a1', 'streaming', null);
      setTimeout(() => helpers(), 5);
      return true;
    };
    expect((await press({ stopBackground: true })).status).toBe(409);
    expect(below('a1')).toEqual([]);
    expect(store.chats.get(CHAT)!.profileId).toBe('cc');
  });
});
