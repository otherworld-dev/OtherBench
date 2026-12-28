import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { ChatEngine, EngineEvent, EngineRequest } from '../src/ports/chat-engine.js';
import { TurnRunner } from '../src/domain/turn.js';
import { coveredHash } from '../src/domain/turn-history.js';
import { InMemoryStore } from '../src/testing/fakes.js';
import type { ConnectionKind, ResolvedProfile } from '../src/types/config.js';
import type { CanonMessage, Part } from '../src/types/messages.js';

describe('what a turn tells its engine about the chat', () => {
  it("gives every message's engine, and every id from the root even above a /clear line", async () => {
    const store = new InMemoryStore();
    const connection = store.connections.create({ id: 'conn', status: 'unknown', statusMessage: null, checkedAt: null, name: 'CC', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {} });
    const chat = store.chats.create({ id: 'chat', title: 't', profileId: 'p', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
    const base = { chatId: chat.id, status: 'complete' as const, error: null, producedBy: null };
    const u1 = store.messages.create({ ...base, id: 'u1', parentId: null, role: 'user', parts: [{ type: 'text', text: 'hi' }] });
    const a1 = store.messages.create({ ...base, id: 'a1', parentId: u1.id, role: 'assistant', parts: [{ type: 'text', text: 'yo' }], producedBy: { profileId: 'p', profileName: 'P', connectionId: connection.id, modelId: 'm' } });
    const line = store.messages.create({ ...base, id: 'line', parentId: a1.id, role: 'user', parts: [{ type: 'context', kind: 'clear' }] });

    let seen: EngineRequest | undefined;
    const engine: ChatEngine = {
      async *stream(req: EngineRequest) {
        seen = req;
        yield { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0 }, finishReason: 'stop' };
      },
    } as unknown as ChatEngine;
    const profile: ResolvedProfile = {
      id: 'p', name: 'P', description: null, colour: null, connectionId: connection.id, modelId: 'm', systemPrompt: null, params: {},
      toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null,
      connection, apiKey: null, model: null,
    };
    const runner = new TurnRunner(store, engine);
    const run = await runner.run({ chatId: chat.id, parentId: line.id, userParts: [{ type: 'text', text: 'again' }], profiles: [profile] });
    await vi.waitFor(() => expect(seen).toBeDefined());

    expect(seen!.messages.map((m) => m.id)).not.toContain(u1.id);
    expect([...seen!.branchIds!()]).toEqual([u1.id, a1.id, line.id, run.userMessageId]);
    expect(seen!.engineOf!(a1)).toBe('claude_code');
    expect(seen!.engineOf!(u1)).toBeNull();
    // A connection that is gone says nothing.
    expect(seen!.engineOf!({ ...a1, producedBy: { ...a1.producedBy!, connectionId: 'gone' } })).toBeNull();
  });
});

/**
 * The request for a new message on: question, answer, question, a reply holding
 * a summary of the first two, then `after`. `change` alters a stored message
 * once the summary is made.
 */
async function requestAfterSummary(kind: ConnectionKind, options: { change?: boolean; after?: Part[] } = {}): Promise<EngineRequest> {
  const store = new InMemoryStore();
  const connection = store.connections.create({ id: 'conn', name: 'C', kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  store.chats.create({ id: 'chat', title: 't', profileId: 'p', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
  const add = (id: string, parentId: string | null, role: CanonMessage['role'], parts: Part[]): CanonMessage =>
    store.messages.create({ id, chatId: 'chat', parentId, role, parts, status: 'complete', error: null, producedBy: null });
  const u1 = add('u1', null, 'user', [{ type: 'text', text: 'one' }]);
  const a1 = add('a1', 'u1', 'assistant', [{ type: 'text', text: 'two' }]);
  add('u2', 'a1', 'user', [{ type: 'text', text: 'three' }]);
  add('a2', 'u2', 'assistant', [
    { type: 'history-summary', uptoMessageId: 'a1', covered: coveredHash([u1, a1]), text: 'SUMMARY' },
    { type: 'text', text: 'four' },
  ]);
  if (options.change) store.messages.updateParts('a1', [{ type: 'text', text: 'retried' }]);
  let parent = 'a2';
  if (options.after) parent = add('line', 'a2', 'user', options.after).id;

  let seen: EngineRequest | undefined;
  const engine = {
    async *stream(req: EngineRequest) {
      seen = req;
      yield { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0 }, finishReason: 'stop' };
    },
  } as unknown as ChatEngine;
  const profile: ResolvedProfile = {
    id: 'p', name: 'P', description: null, colour: null, connectionId: connection.id, modelId: 'm', systemPrompt: null, params: {},
    toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null,
    connection, apiKey: null, model: null,
  };
  await new TurnRunner(store, engine).run({ chatId: 'chat', parentId: parent, userParts: [{ type: 'text', text: 'five' }], profiles: [profile] });
  await vi.waitFor(() => expect(seen).toBeDefined());
  return seen!;
}

describe('the stored summary a turn hands its engine', () => {
  it('is the one that still matches the stored messages it covers', async () => {
    expect((await requestAfterSummary('claude_code')).historySummary?.()).toEqual({ uptoMessageId: 'a1', text: 'SUMMARY' });
  });

  it('is left out once a message it covers has changed', async () => {
    expect((await requestAfterSummary('claude_code', { change: true })).historySummary?.()).toBeNull();
  });

  it('is never one from above a /clear line', async () => {
    expect((await requestAfterSummary('claude_code', { after: [{ type: 'context', kind: 'clear' }] })).historySummary).toBeUndefined();
  });

  it('is not worked out for an engine that keeps no session', async () => {
    expect((await requestAfterSummary('mock')).historySummary).toBeUndefined();
  });
});

describe('what a turn works out from the one read of its history', () => {
  const FAILED = { kind: 'unknown', message: 'x', retryable: true } as const;
  const FINISH = { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' } as const;

  /** Question, a failed reply, and the profile to go on with. */
  function chat(): { store: InMemoryStore; profile: ResolvedProfile } {
    const store = new InMemoryStore();
    const connection = store.connections.create({ id: 'conn', name: 'C', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
    store.chats.create({ id: 'chat', title: 't', profileId: 'p', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
    store.messages.create({ id: 'u1', chatId: 'chat', parentId: null, role: 'user', parts: [{ type: 'text', text: 'one' }], status: 'complete', error: null, producedBy: null });
    store.messages.create({ id: 'g1', chatId: 'chat', parentId: 'u1', role: 'assistant', parts: [{ type: 'text', text: 'half' }], status: 'error', error: FAILED, producedBy: null });
    const profile: ResolvedProfile = {
      id: 'p', name: 'P', description: null, colour: null, connectionId: connection.id, modelId: 'm', systemPrompt: null, params: {},
      toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null,
      connection, apiKey: null, model: null,
    };
    return { store, profile };
  }
  /** What a retry does to a failed reply: cleared, then failed again in other words. */
  const retried = (store: InMemoryStore): void => {
    store.messages.updateParts('g1', [{ type: 'text', text: 'other half' }]);
    store.messages.updateStatus('g1', 'error', FAILED);
  };
  const run = (store: InMemoryStore, profile: ResolvedProfile, stream: (req: EngineRequest) => AsyncIterable<EngineEvent>, options: ConstructorParameters<typeof TurnRunner>[2] = {}, image: Part[] = []) =>
    new TurnRunner(store, { stream } as unknown as ChatEngine, options).run({ chatId: 'chat', parentId: 'g1', userParts: [{ type: 'text', text: 'two' }, ...image], profiles: [profile] });

  it('sees a retry of a failed reply that lands straight after the history was read', async () => {
    const { store, profile } = chat();
    const read = store.messages.pathToRoot.bind(store.messages);
    vi.spyOn(store.messages, 'pathToRoot').mockImplementationOnce((id) => {
      const path = read(id);
      retried(store);
      return path;
    });
    let changed: boolean | undefined;
    await run(store, profile, async function* (req) {
      changed = req.failedRepliesChanged!();
      yield FINISH;
    });
    await vi.waitFor(() => expect(changed).toBe(true));
  });

  it('sees one that lands while the engine loads the new images', async () => {
    const { store, profile } = chat();
    store.attachments.create({ id: 'img', chatId: 'chat', messageId: null, blobHash: 'h', mime: 'image/png', filename: 'a.png', size: 1 } as never);
    const seen: boolean[] = [];
    const vision = { ...profile, model: { supportsVision: true, supportsTools: true } } as ResolvedProfile;
    await run(store, vision, async function* (req) {
      seen.push(req.failedRepliesChanged!());
      await req.loadAttachment!('img');
      seen.push(req.failedRepliesChanged!());
      yield FINISH;
    }, {
      loadAttachment: async () => {
        retried(store);
        return Buffer.from('x');
      },
    }, [{ type: 'image', attachmentId: 'img', mime: 'image/png' }]);
    await vi.waitFor(() => expect(seen).toEqual([false, true]));
  });

  it('gives a turn the engine started by itself neither, as it tells its session nothing', async () => {
    const { store, profile } = chat();
    const requests: EngineRequest[] = [];
    const { assistantMessageId } = await new TurnRunner(store, {} as ChatEngine).runSelfStarted({
      chatId: 'chat', parentId: 'g1', profile, notice: 'Carried on.', unattended: false, unattendedAuto: false, onEnd: () => {},
      stream: async function* (req) {
        requests.push(req);
        yield FINISH;
      },
    });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageId)).toMatchObject({ status: 'complete' }));
    expect(requests[0]!.failedRepliesChanged).toBeUndefined();
    expect(requests[0]!.historySummary).toBeUndefined();
  });

  it('keeps nothing of the history in the two questions an engine may hold on to', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const { store, profile } = chat();
    store.messages.create({ id: 'a1', chatId: 'chat', parentId: 'g1', role: 'assistant', parts: [{ type: 'history-summary', uptoMessageId: 'u1', covered: coveredHash([store.messages.get('u1')!]), text: 'SUMMARY' }], status: 'complete', error: null, producedBy: null });
    const held: Pick<EngineRequest, 'failedRepliesChanged' | 'historySummary'>[] = [];
    const messages: WeakRef<CanonMessage>[] = [];
    const { assistantMessageIds } = await new TurnRunner(store, {
      async *stream(req: EngineRequest) {
        held.push({ failedRepliesChanged: req.failedRepliesChanged!, historySummary: req.historySummary! });
        for (const m of req.messages) messages.push(new WeakRef(m));
        yield FINISH;
      },
    } as unknown as ChatEngine).run({ chatId: 'chat', parentId: 'a1', userParts: [{ type: 'text', text: 'two' }], profiles: [profile] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)).toMatchObject({ status: 'complete' }));
    await vi.waitFor(() => {
      gc();
      // Booleans: a failed `expect` would keep the message itself.
      expect(messages.map((m) => m.deref() !== undefined)).toEqual([false, false, false, false]);
    });
    expect(held[0]!.historySummary!()).toEqual({ uptoMessageId: 'u1', text: 'SUMMARY' });
    expect(held[0]!.failedRepliesChanged!()).toBe(false);
  });
});
