import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { guidedPolicy, type GuidedChat } from '../src/domain/guided.js';
import { PLAN_TOOL } from '../src/domain/thread-tools.js';
import { toolContextFor } from '../src/domain/tool-context.js';
import { TurnRunner } from '../src/domain/turn.js';
import type { GuidedTurn } from '../src/domain/turn-types.js';
import type { EngineEvent, EngineRequest } from '../src/ports/chat-engine.js';
import type { ToolSpec } from '../src/ports/tool-provider.js';
import { FakeChatEngine, FakeToolProvider, InMemoryStore } from '../src/testing/fakes.js';
import type { ResolvedProfile } from '../src/types/config.js';

const usage = { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 };
const finish: EngineEvent = { type: 'finish', usage, finishReason: 'stop' };

/** A profile with everything a guided chat may never have switched on. */
function wideProfile(): ResolvedProfile {
  return {
    id: 'profile-1',
    name: 'Wide open',
    description: null,
    colour: null,
    connectionId: 'conn-1',
    modelId: 'model-1',
    systemPrompt: 'PROFILE-PROMPT',
    params: {},
    toolPolicy: { fs: 'readwrite', shell: true, shellRuns: 'host', mcpServerIds: ['github'], approvalMode: 'ask_on_mutate', browser: true, computer: true, subagents: true, sandboxHosts: ['github.com'], agentUserSettings: true },
    isDefault: false,
    archivedAt: null,
    useGlobalMemory: true,
    connection: { id: 'conn-1', name: 'C', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null },
    apiKey: null,
    model: null,
  };
}

let otherDir: string;
beforeEach(() => {
  otherDir = mkdtempSync(join(tmpdir(), 'otherbench-guidedturn-'));
});
afterEach(() => rmSync(otherDir, { recursive: true, force: true }));

function makeChat(store: InMemoryStore, extra: Record<string, unknown> = {}): void {
  store.chats.create({ id: 'g-chat', title: 'Guided', profileId: 'profile-1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, autoMode: true, planMode: true, ...extra });
}

const row = (over: Partial<GuidedChat> = {}): GuidedChat => ({
  chatId: 'g-chat',
  addonId: 'helper',
  addonName: 'Helper',
  instructions: 'ADDON-INSTRUCTIONS',
  unattended: false,
  data: [{ label: 'Steps', text: 'STEP-TEXT' }],
  tools: [{ name: 'mark_step', description: 'Mark a step.', parameters: { type: 'object', properties: {} } }],
  endedReason: null,
  createdAt: 1,
  ...over,
});

function turnFor(calls: unknown[], over: Partial<GuidedChat> = {}): GuidedTurn {
  const tool: ToolSpec = { name: 'mark_step', description: 'Mark a step.', parameters: { type: 'object', properties: {} }, risk: 'execute', source: 'addon', execute: async (args) => (calls.push(args), { ok: true }) };
  return { chat: row(over), tools: [tool] };
}

/** A store full of the user's own things a guided chat must never see. */
function knowingStore(): InMemoryStore {
  const store = new InMemoryStore();
  store.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null, instructions: 'PROJECT-INSTRUCTIONS' });
  store.projectMemory.save('proj', 'PROJECT-MEMORY', 'user', null);
  store.apps.create({ id: 'app-1', name: 'Shop', linkedProjectId: 'proj' });
  store.appNotes.save('app-1', '## Gotchas\n- APP-NOTE', null, 1);
  store.globalMemory.saveNote('GLOBAL-NOTE', 'user', null);
  store.globalMemory.saveAbout('ABOUT-YOU');
  makeChat(store, { appId: 'app-1' });
  return store;
}

describe('TurnRunner with a Codex profile', () => {
  const codexProfile = (): ResolvedProfile => {
    const p = wideProfile();
    return { ...p, connection: { ...p.connection, kind: 'codex' } };
  };
  const send = (runner: TurnRunner) => runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [codexProfile()] });
  const failure = async (store: InMemoryStore, engine: FakeChatEngine, runner: TurnRunner) => {
    const { assistantMessageIds } = await send(runner);
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
    return store.messages.get(assistantMessageIds[0]!)!.error?.message;
  };

  it('refuses a guided chat', async () => {
    const store = new InMemoryStore();
    makeChat(store, { planMode: false });
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { guidedFor: () => turnFor([]) });
    expect(await failure(store, engine, runner)).toBe("Codex can't run guided chats yet. Choose another profile.");
  });

  it('sends a closed plan with propose_plan and its note when Plan mode is on', async () => {
    const store = new InMemoryStore();
    makeChat(store, { autoMode: false });
    const engine = new FakeChatEngine([finish]);
    await send(new TurnRunner(store, engine, { toolProvider: new FakeToolProvider({ store, tools: [{ name: PLAN_TOOL, description: 'd', parameters: { type: 'object', properties: {} }, risk: 'read', source: 'thread', execute: async () => 'ok' }] }) }));
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    const [request] = engine.requests;
    expect(request!.plan?.approved).toBe(false);
    expect(request!.tools.map((tool) => tool.name)).toEqual([PLAN_TOOL]);
    expect(JSON.stringify(request!.messages.at(-1)!.parts)).toContain('Plan mode is on for this message');
  });

  it("sends the chat's Auto", async () => {
    const store = new InMemoryStore();
    makeChat(store, { planMode: false });
    const engine = new FakeChatEngine([finish]);
    await send(new TurnRunner(store, engine));
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    expect(engine.requests[0]!.autoMode).toBe(true);
  });
});

describe('TurnRunner in a guided chat', () => {
  it('runs as the guided profile with only its add-on tools, whatever profile and switches it was sent with', async () => {
    const store = knowingStore();
    const calls: unknown[] = [];
    const engine = new FakeChatEngine([finish]);
    const provider = new FakeToolProvider({ store });
    const listTools = vi.spyOn(provider, 'listTools');
    const runner = new TurnRunner(store, engine, { toolProvider: provider, guidedFor: (id) => (id === 'g-chat' ? turnFor(calls) : null) });

    await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()], unattended: true, unattendedAuto: true });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    const req = engine.requests[0]!;
    expect(listTools).not.toHaveBeenCalled();
    expect(req.profile.toolPolicy).toEqual(guidedPolicy());
    expect(req.profile.useGlobalMemory).toBe(false);
    expect(req.autoMode).toBe(false);
    expect(req.plan).toBeUndefined();
    expect(req.folders).toBeUndefined();
    expect(req.workspaceRoot).toBeNull();
    expect(req.job).toBeUndefined();
    expect(req.tools.map((t) => `${t.source}:${t.name}`)).toEqual(['addon:mark_step']);
    expect(req.guided?.tools).toEqual(['mark_step']);
    expect(req.guided?.relay.map((t) => t.name)).toEqual(['mark_step']);

    const sent = JSON.stringify([req.profile.systemPrompt, req.messages]);
    for (const own of ['ADDON-INSTRUCTIONS', 'STEP-TEXT']) expect(sent).toContain(own);
    for (const users of ['PROFILE-PROMPT', 'APP-NOTE', 'PROJECT-INSTRUCTIONS', 'PROJECT-MEMORY', 'GLOBAL-NOTE', 'ABOUT-YOU']) expect(sent).not.toContain(users);

    // The gated tool runs the add-on's handler through the broker's guided rule.
    const toolCtx = toolContextFor(req, new AbortController().signal);
    expect(toolCtx.guided).toEqual({ tools: ['mark_step'] });
    expect(toolCtx.unattendedAuto).toBeUndefined();
    await expect(req.tools[0]!.execute({ n: 1 }, toolCtx)).resolves.toEqual({ ok: true });
    expect(calls).toEqual([{ n: 1 }]);
  });

  it.each([['an API model', 'mock'], ['Claude Code', 'claude_code']] as const)('lends a chat listed under an app nothing of the app, on any turn, with %s', async (_n, kind) => {
    const store = knowingStore();
    store.projects.update('proj', { folders: [{ workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: otherDir }, access: 'readwrite' }] } as never);
    store.apps.update('app-1', { workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: otherDir } });
    const engine = new FakeChatEngine([finish]);
    const profile = { ...wideProfile(), connection: { ...wideProfile().connection, kind } } as ResolvedProfile;
    const runner = new TurnRunner(store, engine, { toolProvider: new FakeToolProvider({ store }), guidedFor: () => turnFor([]) });
    // A first turn, an unattended follow-up, a compare turn, a retry, a regenerate, and both kinds the agent starts itself.
    const first = await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'one' }], profiles: [profile] });
    await vi.waitFor(() => expect(store.messages.get(first.assistantMessageIds[0]!)!.status).toBe('complete'));
    const second = await runner.run({ chatId: 'g-chat', parentId: first.assistantMessageIds[0]!, userParts: [{ type: 'text', text: 'two' }], profiles: [profile], unattended: true, unattendedAuto: true });
    await vi.waitFor(() => expect(store.messages.get(second.assistantMessageIds[0]!)!.status).toBe('complete'));
    const again = await runner.run({ chatId: 'g-chat', parentId: first.assistantMessageIds[0]!, userParts: [{ type: 'text', text: 'two' }], profiles: [profile, profile] });
    await vi.waitFor(() => expect(again.assistantMessageIds.every((id) => store.messages.get(id)!.status === 'complete')).toBe(true));
    store.messages.updateStatus(second.assistantMessageIds[0]!, 'error', { name: 'E', message: 'x' } as never);
    await runner.retry('g-chat', second.assistantMessageIds[0]!, profile);
    await vi.waitFor(() => expect(store.messages.get(second.assistantMessageIds[0]!)!.status).toBe('complete'));
    const regenerated = await runner.regenerate({ chatId: 'g-chat', messageId: first.assistantMessageIds[0]!, profile });
    await vi.waitFor(() => expect(store.messages.get(regenerated.assistantMessageId)!.status).toBe('complete'));
    expect(engine.requests).toHaveLength(6);
    const own: EngineRequest[] = [];
    const stream = async function* (req: EngineRequest): AsyncGenerator<EngineEvent> {
      own.push(req);
      yield finish;
    };
    const self = await runner.runSelfStarted({ chatId: 'g-chat', parentId: first.assistantMessageIds[0]!, profile, notice: 'Carried on.', unattended: true, unattendedAuto: true, stream });
    await vi.waitFor(() => expect(store.messages.get(self.assistantMessageId)!.status).toBe('complete'));
    const follow = await runner.runFollowOn({ chatId: 'g-chat', parentId: self.assistantMessageId, userParts: [{ type: 'text', text: 'and' }], profile, stream });
    await vi.waitFor(() => expect(store.messages.get(follow.assistantMessageId)!.status).toBe('complete'));
    expect(own).toHaveLength(2);
    for (const req of [...engine.requests, ...own]) {
      expect(req.workspaceRoot).toBeNull();
      expect(req.folders).toBeUndefined();
      expect(req.autoMode).toBe(false);
      expect(req.plan).toBeUndefined();
      expect(req.profile.toolPolicy).toEqual(guidedPolicy());
      expect(req.tools.map((x) => `${x.source}:${x.name}`)).toEqual(['addon:mark_step']);
      const sent = JSON.stringify(req, (k, v: unknown) => (k === 'tools' || k === 'guided' ? undefined : v));
      for (const users of ['PROFILE-PROMPT', 'APP-NOTE', 'PROJECT-INSTRUCTIONS', 'PROJECT-MEMORY', 'GLOBAL-NOTE', 'ABOUT-YOU', 'app-1', otherDir.replaceAll('\\', '\\\\')]) expect(sent, users).not.toContain(users);
    }
  });

  it("refuses a gated guided tool called outside its chat's context", async () => {
    const store = knowingStore();
    const calls: unknown[] = [];
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { toolProvider: new FakeToolProvider({ store }), guidedFor: () => turnFor(calls) });
    await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    const req = engine.requests[0]!;
    const { guided: _drop, ...plain } = toolContextFor(req, new AbortController().signal);
    await expect(req.tools[0]!.execute({ n: 1 }, plain)).resolves.toMatchObject({ error: true, code: 'permission_denied' });
    expect(calls).toEqual([]);
  });

  it('refuses to run once the chat was given a folder', async () => {
    const store = new InMemoryStore();
    makeChat(store, { workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: otherDir } });
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { guidedFor: () => turnFor([]) });
    const { assistantMessageIds } = await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
    expect(store.messages.get(assistantMessageIds[0]!)!.error?.message).toMatch(/has no folder/);
  });

  it('refuses to run once its add-on ended it, saying why', async () => {
    const store = new InMemoryStore();
    makeChat(store);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { guidedFor: () => turnFor([], { endedReason: 'it was taken back.' }) });
    const { assistantMessageIds } = await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
    expect(store.messages.get(assistantMessageIds[0]!)!.error?.message).toMatch(/has ended: it was taken back/);
  });

  it('refuses a chat that is both a job and a guided chat', async () => {
    const store = new InMemoryStore();
    makeChat(store);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { guidedFor: () => turnFor([]), jobFolderFor: () => otherDir });
    const { assistantMessageIds } = await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
  });

  it('fails closed when the guided lookup throws', async () => {
    const store = new InMemoryStore();
    makeChat(store);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, {
      guidedFor: () => {
        throw new Error('database is locked');
      },
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { assistantMessageIds } = await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(store.messages.get(assistantMessageIds[0]!)!.status).toBe('error'));
    expect(engine.requests).toHaveLength(0);
    errors.mockRestore();
  });

  it('leaves every other chat alone', async () => {
    const store = new InMemoryStore();
    makeChat(store);
    const engine = new FakeChatEngine([finish]);
    const runner = new TurnRunner(store, engine, { guidedFor: () => null });
    await runner.run({ chatId: 'g-chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [wideProfile()] });
    await vi.waitFor(() => expect(engine.requests).toHaveLength(1));
    expect(engine.requests[0]!.guided).toBeUndefined();
    expect(engine.requests[0]!.profile.toolPolicy.mcpServerIds).toEqual(['github']);
    expect(engine.requests[0]!.autoMode).toBe(true);
  });
});
