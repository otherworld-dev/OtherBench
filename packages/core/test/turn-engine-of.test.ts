import { describe, expect, it, vi } from 'vitest';
import type { ChatEngine, EngineRequest } from '../src/ports/chat-engine.js';
import { TurnRunner } from '../src/domain/turn.js';
import { InMemoryStore } from '../src/testing/fakes.js';
import type { ResolvedProfile } from '../src/types/config.js';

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
