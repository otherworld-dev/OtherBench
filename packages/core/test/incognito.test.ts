import { describe, expect, it, vi } from 'vitest';
import { chatLockOf, INCOGNITO_APP_LOCK, INCOGNITO_LOCK, isAppIncognito, isIncognito, listedOnly, lockedChangeProblem, lockedTurnProblem } from '../src/domain/chat-lock.js';
import { runRecallCommand } from '../src/domain/recall.js';
import { TurnRunner } from '../src/domain/turn.js';
import type { EngineEvent } from '../src/ports/chat-engine.js';
import type { ToolSpec } from '../src/ports/tool-provider.js';
import { FakeChatEngine, FakeToolProvider, InMemoryStore } from '../src/testing/fakes.js';
import type { ResolvedProfile } from '../src/types/config.js';

const usage = { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 };
const finish: EngineEvent = { type: 'finish', usage, finishReason: 'stop' };

function profile(): ResolvedProfile {
  return {
    id: 'profile-1',
    name: 'P',
    description: null,
    colour: null,
    connectionId: 'conn-1',
    modelId: 'model-1',
    systemPrompt: 'PROFILE-PROMPT',
    params: {},
    toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' },
    isDefault: false,
    archivedAt: null,
    useGlobalMemory: true,
    connection: { id: 'conn-1', name: 'C', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null },
    apiKey: null,
    model: null,
  };
}

const tool = (name: string, source: ToolSpec['source']): ToolSpec => ({ name, description: '', parameters: { type: 'object', properties: {} }, risk: 'read', source, execute: async () => null });

/** A store full of what the user's other chats have built up. */
function knowingStore(): InMemoryStore {
  const store = new InMemoryStore();
  store.projects.create({ id: 'proj', name: 'SECRET-PROJECT', workspaceRoot: null, defaultProfileId: null, instructions: 'PROJECT-INSTRUCTIONS' });
  store.projectMemory.save('proj', '## Pinned\n\n## Goals\n\n## Decisions\n\n## Current focus\nFOCUS-LINE\n\n## Open questions\n', 'user', null);
  store.globalMemory.saveNote('GLOBAL-NOTE', 'user', null);
  store.globalMemory.saveAbout('ABOUT-YOU');
  return store;
}

async function runIn(store: InMemoryStore, locked: string | null, extra: Record<string, unknown> = {}): Promise<{ engine: FakeChatEngine; error: string | null }> {
  store.chats.create({ id: 'c', title: 'C', profileId: 'profile-1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, locked, memoryExcluded: locked !== null, ...extra });
  const engine = new FakeChatEngine([finish]);
  const runner = new TurnRunner(store, engine, { toolProvider: new FakeToolProvider({ tools: [tool('recall', 'recall'), tool('message_chats', 'chats'), tool('artifact', 'artifact')] }) });
  const { assistantMessageIds } = await runner.run({ chatId: 'c', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [profile()] });
  await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).not.toBe('streaming'));
  return { engine, error: store.messages.get(assistantMessageIds[0]!)!.error?.message ?? null };
}

describe('incognito lock (chat-lock.ts)', () => {
  it('reads the marker and says so', () => {
    expect(chatLockOf(INCOGNITO_LOCK)).toEqual({ kind: 'incognito' });
    expect(isIncognito({ locked: INCOGNITO_LOCK })).toBe(true);
    expect(isIncognito({ locked: null })).toBe(false);
    expect(isIncognito({ locked: 'job' })).toBe(false);
    expect(isIncognito(null)).toBe(false);
    // Nothing of an app or project is lent to it.
    expect(listedOnly({ locked: INCOGNITO_LOCK })).toBe(true);
  });

  const chat = { locked: INCOGNITO_LOCK, runsOn: 'pc', workspace: null, folders: [], appId: null, projectId: null, autoMode: false, planMode: false, memoryExcluded: true };

  it('refuses a folder, extra folders, an app, a project, and adding to memory', () => {
    for (const patch of [{ workspace: { kind: 'machine', nodeId: 'pc', root: 'E:\\x' } }, { folders: [{}] }, { appId: 'a' }, { projectId: 'p' }, { memoryExcluded: false }]) {
      expect(lockedChangeProblem(chat, patch as never), JSON.stringify(patch)).toMatch(/incognito chat/);
    }
  });

  it('lets it move machine, use Auto and Plan mode, and be renamed, pinned or archived', () => {
    for (const patch of [{ runsOn: 'laptop' }, { autoMode: true }, { planMode: true }, { title: 'x' }, { pinned: true }, { archivedAt: 1 }, { memoryExcluded: true }, { projectId: null }, { workspace: null }]) {
      expect(lockedChangeProblem(chat, patch as never), JSON.stringify(patch)).toBeNull();
    }
  });

  it('runs on any machine: it needs no local row', () => {
    expect(lockedTurnProblem({ kind: 'incognito' }, { jobFolder: null, guidedAddonId: null })).toBeNull();
  });
});

describe("an app's incognito chat's lock (chat-lock.ts)", () => {
  const chat = { locked: INCOGNITO_APP_LOCK, runsOn: 'pc', workspace: { kind: 'machine' as const, nodeId: 'pc', root: 'E:\\x' }, folders: [], appId: 'a', projectId: null, autoMode: false, planMode: false, memoryExcluded: true };

  it('is an incognito lock of its own, which an older build does not know', () => {
    expect(INCOGNITO_APP_LOCK).toBe('incognito-app');
    expect(chatLockOf(INCOGNITO_APP_LOCK)).toEqual({ kind: 'incognito', inApp: true });
    expect(isIncognito(chat)).toBe(true);
    expect(isAppIncognito(chat)).toBe(true);
    expect(isAppIncognito({ locked: INCOGNITO_LOCK })).toBe(false);
    expect(isAppIncognito(null)).toBe(false);
    expect(listedOnly(chat)).toBe(true);
    expect(lockedTurnProblem(chatLockOf(INCOGNITO_APP_LOCK), { jobFolder: null, guidedAddonId: null })).toBeNull();
  });

  it('refuses another app, a project, extra folders and adding to memory', () => {
    for (const patch of [{ appId: 'b' }, { projectId: 'p' }, { folders: [{}] }, { memoryExcluded: false }]) {
      expect(lockedChangeProblem(chat, patch as never), JSON.stringify(patch)).toMatch(/incognito chat/);
    }
  });

  it("may leave its app, follow its app's folder, move machine and use Auto or Plan mode", () => {
    for (const patch of [{ appId: null }, { workspace: { kind: 'machine', nodeId: 'pc', root: 'E:\\y' } }, { runsOn: 'laptop' }, { autoMode: true }, { planMode: true }, { title: 'x' }]) {
      expect(lockedChangeProblem(chat, patch as never), JSON.stringify(patch)).toBeNull();
    }
  });
});

describe('TurnRunner in an incognito chat', () => {
  it('sends the profile prompt alone: no About you, memory note or project list, and no recall or chat-to-chat tool', async () => {
    const { engine, error } = await runIn(knowingStore(), INCOGNITO_LOCK);
    expect(error).toBeNull();
    const req = engine.requests[0]!;
    const sent = JSON.stringify([req.profile.systemPrompt, req.messages]);
    expect(sent).toContain('PROFILE-PROMPT');
    for (const known of ['ABOUT-YOU', 'GLOBAL-NOTE', 'SECRET-PROJECT', 'FOCUS-LINE', 'PROJECT-INSTRUCTIONS', '# Looking things up']) expect(sent).not.toContain(known);
    expect(req.tools.map((t) => t.source)).toEqual(['artifact']);
    // Off on the profile too, so Claude Code's own server and the relay leave them out.
    expect(req.profile.toolPolicy.recall).toBe(false);
    expect(req.profile.toolPolicy.chatMessages).toBe(false);
  });

  it('gives an ordinary chat in the same store all of it (the control)', async () => {
    const { engine } = await runIn(knowingStore(), null);
    const sent = JSON.stringify(engine.requests[0]!.profile.systemPrompt);
    for (const known of ['ABOUT-YOU', 'GLOBAL-NOTE', 'SECRET-PROJECT']) expect(sent).toContain(known);
    expect(engine.requests[0]!.tools.map((t) => t.source)).toContain('recall');
  });

  it('refuses to run one that was somehow given a folder', async () => {
    const { engine, error } = await runIn(knowingStore(), INCOGNITO_LOCK, { workspace: { kind: 'machine', nodeId: new InMemoryStore().nodes.self().id, root: process.cwd() } });
    expect(engine.requests).toHaveLength(0);
    expect(error).toMatch(/incognito chat has no folder/);
  });
});

describe('recall and an incognito chat', () => {
  it('neither finds nor reads it, even if its memory switch were somehow off', async () => {
    const store = new InMemoryStore();
    store.chats.create({ id: 'asker', title: 'Asker', profileId: 'profile-1', headMessageId: null, workspace: null, pinned: false, archivedAt: null });
    store.chats.create({ id: 'secret', title: 'Secret', profileId: 'profile-1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, locked: INCOGNITO_LOCK, memoryExcluded: false });
    store.messages.create({ id: 'm1', chatId: 'secret', parentId: null, role: 'user', parts: [{ type: 'text', text: 'pineapple plans' }], status: 'complete', error: null, producedBy: null, createdAt: 1 });
    store.chats.update('secret', { headMessageId: 'm1' });
    // The control: an ordinary chat saying the same is found.
    store.chats.create({ id: 'open-chat', title: 'Open', profileId: 'profile-1', headMessageId: null, workspace: null, pinned: false, archivedAt: null });
    store.messages.create({ id: 'm2', chatId: 'open-chat', parentId: null, role: 'user', parts: [{ type: 'text', text: 'pineapple plans' }], status: 'complete', error: null, producedBy: null, createdAt: 2 });
    store.chats.update('open-chat', { headMessageId: 'm2' });
    const found = JSON.stringify(await runRecallCommand(store, { chatId: 'asker' }, { command: 'search', query: 'pineapple' }));
    expect(found).toContain('open-chat');
    expect(found).not.toContain('secret');
    const read = JSON.stringify(await runRecallCommand(store, { chatId: 'asker' }, { command: 'read', chatId: 'secret' }));
    expect(read).toContain('excluded');
    expect(read).not.toContain('pineapple');
    expect(JSON.stringify(await runRecallCommand(store, { chatId: 'asker' }, { command: 'read', chatId: 'open-chat' }))).toContain('pineapple');
  });
});
