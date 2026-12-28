import { describe, expect, it, vi } from 'vitest';
import { TurnRunner } from '../src/domain/turn.js';
import { FakeChatEngine, FakeToolProvider, InMemoryStore } from '../src/testing/fakes.js';
import type { ResolvedProfile } from '../src/types/config.js';

const profile: ResolvedProfile = {
  id: 'p', name: 'P', description: null, colour: null, connectionId: 'conn', modelId: 'm', systemPrompt: null, params: {},
  toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' },
  isDefault: false, archivedAt: null,
  connection: { id: 'conn', name: 'C', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null },
  apiKey: null, model: null,
};

/** One reply, with what `settleSetup` gives; `order` is what happened, in order. */
async function reply(settleSetup: (messageId: string) => Promise<string | null> | null, order: string[] = []) {
  const store = new InMemoryStore();
  store.chats.create({ id: 'c', title: 'C', profileId: 'p', headMessageId: null, workspace: null, pinned: false, archivedAt: null });
  const engine = new FakeChatEngine([{ type: 'finish', usage: { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' }]);
  const runner = new TurnRunner(store, engine, { toolProvider: new FakeToolProvider(), settleSetup });
  runner.on((e) => void (e.type === 'status' && e.status !== 'streaming' && order.push(e.status)));
  const id = (await runner.run({ chatId: 'c', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [profile] })).assistantMessageIds[0]!;
  await vi.waitFor(() => expect(store.messages.get(id)!.status).not.toBe('streaming'));
  return { id, message: store.messages.get(id)! };
}

describe('the check of setup files at the end of a reply', () => {
  it('is over before the reply says it ended, and its notice is kept on the reply', async () => {
    const order: string[] = [];
    const settle = vi.fn(async (_id: string) => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('checked');
      return 'Not everything was checked.';
    });
    const { id, message } = await reply(settle, order);
    expect(settle).toHaveBeenCalledExactlyOnceWith(id);
    expect(order).toEqual(['checked', 'complete']);
    expect(message.parts).toContainEqual({ type: 'notice', text: 'Not everything was checked.' });
  });

  it('never keeps a reply from ending, nor adds anything when it has nothing to say', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    for (const settle of [() => null, async () => null, () => Promise.reject(new Error('disk'))]) {
      expect((await reply(settle)).message).toMatchObject({ status: 'complete', parts: [] });
    }
  });
});
