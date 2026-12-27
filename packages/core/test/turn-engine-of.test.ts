import { describe, expect, it, vi } from 'vitest';
import type { ChatEngine, EngineRequest } from '../src/ports/chat-engine.js';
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
    expect((await requestAfterSummary('claude_code')).historySummary).toEqual({ uptoMessageId: 'a1', text: 'SUMMARY' });
  });

  it('is left out once a message it covers has changed', async () => {
    expect((await requestAfterSummary('claude_code', { change: true })).historySummary).toBeUndefined();
  });

  it('is never one from above a /clear line', async () => {
    expect((await requestAfterSummary('claude_code', { after: [{ type: 'context', kind: 'clear' }] })).historySummary).toBeUndefined();
  });

  it('is not worked out for an engine that keeps no session', async () => {
    expect((await requestAfterSummary('mock')).historySummary).toBeUndefined();
  });
});
