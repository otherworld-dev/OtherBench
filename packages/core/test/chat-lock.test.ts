import { describe, expect, it, vi } from 'vitest';
import { chatLockOf, guidedLock, JOB_LOCK, listedOnly, lockedChangeProblem, lockedTurnProblem, mergeChatLock } from '../src/domain/chat-lock.js';
import { TurnRunner } from '../src/domain/turn.js';
import type { GuidedTurn } from '../src/domain/turn-types.js';
import type { EngineEvent } from '../src/ports/chat-engine.js';
import { FakeChatEngine, InMemoryStore } from '../src/testing/fakes.js';
import type { ResolvedProfile } from '../src/types/config.js';

describe('chat locks (chat-lock.ts)', () => {
  it('reads the two known forms, and anything else as unknown', () => {
    expect(chatLockOf(null)).toBeNull();
    expect(chatLockOf(undefined)).toBeNull();
    expect(chatLockOf(JOB_LOCK)).toEqual({ kind: 'job' });
    expect(chatLockOf(guidedLock('helper'))).toEqual({ kind: 'guided', addonId: 'helper' });
    for (const odd of ['guided:', 'guided:Bad Id', 'guided:../x', 'JOB', 'sandboxed', '']) expect(chatLockOf(odd)).toMatchObject({ kind: 'unknown' });
  });

  it('merges so the first lock either side has wins, and none is ever cleared or changed', () => {
    expect(mergeChatLock(null, 'job')).toBe('job');
    expect(mergeChatLock('job', null)).toBe('job');
    expect(mergeChatLock('guided:a', 'guided:b')).toBe('guided:a');
    expect(mergeChatLock(null, null)).toBeNull();
  });

  const chat = (locked: string | null) => ({ locked, runsOn: 'pc', workspace: null, folders: [], appId: null, projectId: null, autoMode: false, planMode: false });

  it('refuses every change that would move or widen a guided chat, or one with a lock this build does not know', () => {
    for (const locked of [guidedLock('helper'), 'from-the-future']) {
      for (const patch of [{ runsOn: 'laptop' }, { workspace: { kind: 'machine', nodeId: 'pc', root: 'E:\\x' } }, { folders: [{}] }, { appId: 'a' }, { projectId: 'p' }, { autoMode: true }, { planMode: true }]) {
        expect(lockedChangeProblem(chat(locked), patch as never), `${locked} ${JSON.stringify(patch)}`).not.toBeNull();
      }
      for (const patch of [{ title: 'x' }, { pinned: true }, { archivedAt: 1 }, { runsOn: 'pc' }, { workspace: null }, { appId: null }, { autoMode: false }, { folders: [] }]) {
        expect(lockedChangeProblem(chat(locked), patch as never), JSON.stringify(patch)).toBeNull();
      }
    }
  });

  it('lets a guided chat listed under an app be taken out of it, and never put in another', () => {
    const filed = { ...chat(guidedLock('helper')), appId: 'a' };
    expect(lockedChangeProblem(filed, { appId: null })).toBeNull();
    for (const patch of [{ appId: 'b' }, { appId: null, projectId: 'p' }, { appId: null, workspace: { kind: 'machine', nodeId: 'pc', root: 'E:\\x' } }, { appId: null, runsOn: 'laptop' }]) expect(lockedChangeProblem(filed, patch as never), JSON.stringify(patch)).not.toBeNull();
    expect(lockedChangeProblem(chat(guidedLock('helper')), { appId: 'a' })).not.toBeNull();
  });

  it('says a guided chat (or one with an unknown lock) is only listed under its app, and a job or ordinary chat is not', () => {
    expect([guidedLock('helper'), 'from-the-future', JOB_LOCK, null, undefined].map((locked) => listedOnly({ locked } as never))).toEqual([true, true, false, false, false]);
    expect(listedOnly(null)).toBe(false);
  });

  it('refuses moving a job chat or changing its folders, and nothing else of it', () => {
    for (const patch of [{ runsOn: 'laptop' }, { workspace: { kind: 'machine', nodeId: 'pc', root: 'E:\\x' } }, { folders: [{}] }]) expect(lockedChangeProblem(chat(JOB_LOCK), patch as never)).not.toBeNull();
    expect(lockedChangeProblem(chat(JOB_LOCK), { title: 'x' })).toBeNull();
    expect(lockedChangeProblem(chat(null), { runsOn: 'laptop', autoMode: true })).toBeNull();
  });

  it('lets a turn run only on a machine holding the matching local row', () => {
    expect(lockedTurnProblem(null, { jobFolder: null, guidedAddonId: null })).toBeNull();
    expect(lockedTurnProblem({ kind: 'job' }, { jobFolder: 'E:\\jobs\\one', guidedAddonId: null })).toBeNull();
    expect(lockedTurnProblem({ kind: 'job' }, { jobFolder: null, guidedAddonId: null })).toMatch(/another machine/);
    expect(lockedTurnProblem({ kind: 'guided', addonId: 'helper' }, { jobFolder: null, guidedAddonId: 'helper' })).toBeNull();
    expect(lockedTurnProblem({ kind: 'guided', addonId: 'helper' }, { jobFolder: null, guidedAddonId: null })).toMatch(/another machine/);
    expect(lockedTurnProblem({ kind: 'guided', addonId: 'helper' }, { jobFolder: null, guidedAddonId: 'other' })).toMatch(/another machine/);
    expect(lockedTurnProblem({ kind: 'unknown', raw: 'x' }, { jobFolder: 'E:\\j', guidedAddonId: 'helper' })).toMatch(/does not know/);
  });
});

const usage = { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 };
const finish: EngineEvent = { type: 'finish', usage, finishReason: 'stop' };
const profile = (): ResolvedProfile =>
  ({
    id: 'profile-1', name: 'P', description: null, colour: null, connectionId: 'conn-1', modelId: 'model-1', systemPrompt: null, params: {},
    toolPolicy: { fs: 'readwrite', shell: true, shellRuns: 'host', mcpServerIds: [], approvalMode: 'ask_on_mutate' }, isDefault: false, archivedAt: null, useGlobalMemory: true,
    connection: { id: 'conn-1', name: 'C', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null }, apiKey: null, model: null,
  });

const guidedTurn = (addonId: string): GuidedTurn => ({
  chat: { chatId: 'c', addonId, addonName: 'Helper', instructions: '', data: [], tools: [{ name: 'mark_step', description: 'd', parameters: { type: 'object' } }], unattended: false, endedReason: null, createdAt: 1 },
  tools: [{ name: 'mark_step', description: 'd', parameters: { type: 'object' }, risk: 'execute', source: 'addon', execute: async () => ({ ok: true }) }],
});

async function runIn(locked: string | null, opts: ConstructorParameters<typeof TurnRunner>[2] = {}): Promise<{ engine: FakeChatEngine; error: string | null }> {
  const store = new InMemoryStore();
  store.chats.create({ id: 'c', title: 'C', profileId: 'profile-1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, locked });
  const engine = new FakeChatEngine([finish]);
  const runner = new TurnRunner(store, engine, opts);
  const { assistantMessageIds } = await runner.run({ chatId: 'c', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [profile()] });
  await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).not.toBe('streaming'));
  return { engine, error: store.messages.get(assistantMessageIds[0]!)!.error?.message ?? null };
}

describe('TurnRunner and a locked chat', () => {
  it('refuses a guided chat whose row this machine does not hold (a paired machine), never running it as an ordinary chat', async () => {
    const { engine, error } = await runIn(guidedLock('helper'), { guidedFor: () => null });
    expect(engine.requests).toHaveLength(0);
    expect(error).toMatch(/guided chat from another machine/);
  });

  it("refuses one whose row is another add-on's", async () => {
    const { engine, error } = await runIn(guidedLock('helper'), { guidedFor: () => guidedTurn('other') });
    expect(engine.requests).toHaveLength(0);
    expect(error).toMatch(/guided chat from another machine/);
  });

  it('refuses a job chat whose row this machine does not hold', async () => {
    const { engine, error } = await runIn(JOB_LOCK, { jobFolderFor: () => null });
    expect(engine.requests).toHaveLength(0);
    expect(error).toMatch(/job chat from another machine/);
  });

  it('refuses a lock this build does not know, whatever rows it holds', async () => {
    const { engine, error } = await runIn('from-the-future', { guidedFor: () => guidedTurn('helper') });
    expect(engine.requests).toHaveLength(0);
    expect(error).toMatch(/does not know/);
  });

  it('runs a guided chat on the machine holding its row, under the guided rules', async () => {
    const { engine, error } = await runIn(guidedLock('helper'), { guidedFor: () => guidedTurn('helper') });
    expect(error).toBeNull();
    // No tool provider here, so no gated tools; still a guided turn on the guided policy.
    expect(engine.requests[0]!.guided).toBeDefined();
    expect(engine.requests[0]!.profile.toolPolicy.fs).toBe('off');
  });

  it('leaves an ordinary chat alone', async () => {
    const { engine, error } = await runIn(null, { guidedFor: () => null, jobFolderFor: () => null });
    expect(error).toBeNull();
    expect(engine.requests).toHaveLength(1);
  });
});
