import { describe, expect, it, vi } from 'vitest';
import { FakeChatEngine } from '@otherbench/core/testing/fakes.js';
import type { ChatEngine, EngineBackgroundEvent, EngineEvent, EngineRequest, SelfStart } from '@otherbench/core/ports/chat-engine.js';
import type { Connection } from '@otherbench/core/types/config.js';
import { MAIN_ACCOUNT, type ClaudeAccountRef } from '@otherbench/core/types/claude-accounts.js';
import { codexUnavailable } from '../src/codex-unavailable.js';
import { endpointModelLister, RoutingChatEngine } from '../src/engine-router.js';

const conn = (kind: Connection['kind'], baseUrl: string | null = null): Connection => ({ id: 'c', name: 'n', kind, baseUrl, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });

/** The router's engines; Codex is one of its own unless given. */
const engines = (api: ChatEngine, claudeCode: ChatEngine, codex: ChatEngine = new FakeChatEngine([])) => ({ api, claude_code: claudeCode, codex });

describe('RoutingChatEngine', () => {
  it('routes codex to the Codex engine and never to another', async () => {
    const aisdk = new FakeChatEngine([{ type: 'text-delta', text: 'aisdk' }]);
    const cc = new FakeChatEngine([{ type: 'text-delta', text: 'cc' }]);
    const router = new RoutingChatEngine(engines(aisdk, cc, codexUnavailable), () => MAIN_ACCOUNT);
    const events: EngineEvent[] = [];
    for await (const e of router.stream({ profile: { connection: conn('codex') }, messages: [], tools: [], signal: new AbortController().signal, chatId: 'c', messageId: 'm', workspaceRoot: null } as unknown as EngineRequest)) events.push(e);
    expect(events).toEqual([{ type: 'error', error: { kind: 'unknown', message: 'Codex is not set up on this machine.', retryable: false } }]);
    expect(await router.listModels(conn('codex'), null)).toEqual([]);
    expect(await router.testConnection(conn('codex'), null)).toMatchObject({ ok: false, message: 'Codex is not set up on this machine.' });
    expect(await router.listCommands({ chatId: 'c', profile: { connection: conn('codex') } as never, workspaceRoot: null })).toEqual([]);
    expect(await router.planUsage(conn('codex'))).toBeNull();
    expect([...aisdk.requests, ...cc.requests]).toEqual([]);
  });
  it('routes claude_code to the Claude Code engine and everything else to the AI SDK engine', async () => {
    const aisdk = new FakeChatEngine([{ type: 'text-delta', text: 'aisdk' }]);
    const cc = new FakeChatEngine([{ type: 'text-delta', text: 'cc' }]);
    aisdk.models = [{ modelId: 'a', displayName: 'a', contextWindow: null, supportsVision: null, supportsTools: null }];
    cc.models = [{ modelId: 'sonnet', displayName: 'Sonnet', contextWindow: null, supportsVision: true, supportsTools: true }];
    const router = new RoutingChatEngine(engines(aisdk, cc));
    expect((await router.listModels(conn('claude_code'), null))[0]!.modelId).toBe('sonnet');
    expect((await router.listModels(conn('ollama'), null))[0]!.modelId).toBe('a');
  });
  it('lists commands from the Claude Code engine only, and none for other connections', async () => {
    const row = { name: 'deploy', description: 'd', argumentHint: '', aliases: [] };
    const asked: string[] = [];
    const cc: ChatEngine = new FakeChatEngine([]);
    cc.listCommands = async (i) => { asked.push(i.chatId); return [row]; };
    const router = new RoutingChatEngine(engines(new FakeChatEngine([]), cc));
    const profile = (kind: Connection['kind']) => ({ connection: conn(kind) }) as never;
    expect(await router.listCommands({ chatId: 'c1', profile: profile('claude_code'), workspaceRoot: null })).toEqual([row]);
    expect(await router.listCommands({ chatId: 'c2', profile: profile('ollama'), workspaceRoot: null })).toEqual([]);
    expect(asked).toEqual(['c1']);
  });
  it('hands notes to the Claude Code engine, and says no when no engine takes them', async () => {
    const cc = new FakeChatEngine([]);
    const sent: string[] = [];
    cc.sendToReply = async (messageId, note) => { sent.push(`${messageId}:${note.id}`); return true; };
    cc.withdrawNote = async (noteId) => noteId === 'n1';
    const router = new RoutingChatEngine(engines(new FakeChatEngine([]), cc));
    expect(await router.sendToReply('r1', { id: 'n1', text: 'hi', attachments: [] })).toBe(true);
    expect(sent).toEqual(['r1:n1']);
    expect(await router.withdrawNote('n1')).toBe(true);
    expect(await router.withdrawNote('n2')).toBe(false);
    // An engine that takes notes but can't say which it has is taken to have them.
    expect(router.knowsNote('n2')).toBe(true);
    cc.knowsNote = (noteId) => noteId === 'n1';
    expect([router.knowsNote('n1'), router.knowsNote('n2')]).toEqual([true, false]);

    const none = new RoutingChatEngine(engines(new FakeChatEngine([]), new FakeChatEngine([])));
    expect(await none.sendToReply('r1', { id: 'n1', text: 'hi', attachments: [] })).toBe(false);
    expect(await none.withdrawNote('n1')).toBe(false);
    expect(none.knowsNote('n1')).toBe(false);
  });
  describe('a folder with a setup change waiting', () => {
    const HELD = "An AI's command changed files that set up Claude Code in this folder. Keep or undo the changes first.";
    const request = (kind: Connection['kind'], extra: Partial<EngineRequest> = {}): EngineRequest =>
      ({ profile: { connection: conn(kind) }, messages: [], tools: [], signal: new AbortController().signal, chatId: 'c1', messageId: 'm1', workspaceRoot: '/app', ...extra }) as EngineRequest;
    const all = async (events: AsyncIterable<EngineEvent>) => {
      const out: EngineEvent[] = [];
      for await (const e of events) out.push(e);
      return out;
    };
    const refusal = [{ type: 'error', error: { kind: 'unknown', message: HELD, retryable: false } }];
    const routed = (held: (folder: string) => Promise<boolean> | null) => {
      const aisdk = new FakeChatEngine([{ type: 'text-delta', text: 'aisdk' }]);
      const cc: ChatEngine = new FakeChatEngine([{ type: 'text-delta', text: 'cc' }]);
      return { cc, router: new RoutingChatEngine(engines(aisdk, cc), () => MAIN_ACCOUNT, held) };
    };

    it('refuses Claude Code there, and nothing else', async () => {
      const { cc, router } = routed(async () => true);
      const started = vi.spyOn(cc, 'stream');
      expect(await all(router.stream(request('claude_code')))).toEqual(refusal);
      expect(await all(router.stream(request('claude_code', { claudeAccount: MAIN_ACCOUNT })))).toEqual(refusal);
      expect(started).not.toHaveBeenCalled();
      expect(await all(router.stream(request('ollama')))).toMatchObject([{ text: 'aisdk' }]);
      // Neither loads a project's setup: a side call runs elsewhere, a clean chat has no folder.
      expect(await all(router.stream(request('claude_code', { purpose: 'utility' })))).toMatchObject([{ text: 'cc' }]);
      expect(await all(router.stream(request('claude_code', { workspaceRoot: null })))).toMatchObject([{ text: 'cc' }]);
    });

    it('starts it when a check finds nothing, at once when there is nothing to check, and never when the check fails', async () => {
      expect(await all(routed(async () => false).router.stream(request('claude_code')))).toMatchObject([{ text: 'cc' }]);
      const { cc, router } = routed(() => null);
      const started = vi.spyOn(cc, 'stream');
      router.stream(request('claude_code'));
      expect(started).toHaveBeenCalledOnce();
      expect(await all(routed(() => Promise.reject(new Error('disk'))).router.stream(request('claude_code')))).toEqual(refusal);
    });

    it('declines a turn Claude Code started by itself', async () => {
      for (const held of [true, false]) {
        const { cc, router } = routed(async () => held);
        let report: (event: EngineBackgroundEvent) => void = () => {};
        cc.onBackground = (handler) => void (report = handler);
        const start = { chatId: 'c1', afterMessageId: 'm0', profileId: 'p', notice: '', unattended: false, run: vi.fn(() => cc.stream(request('claude_code'))), decline: vi.fn() };
        let given: SelfStart | undefined;
        router.onBackground((event) => {
          if (event.type === 'self-start') given = event.start;
        });
        report({ type: 'self-start', start });
        const events = await all(given!.run(request('claude_code')));
        if (held) expect(events).toEqual(refusal);
        else expect(events).toMatchObject([{ text: 'cc' }]);
        expect(start.run).toHaveBeenCalledTimes(held ? 0 : 1);
        expect(start.decline).toHaveBeenCalledTimes(held ? 1 : 0);
      }
    });
  });
  describe('the Claude account a request runs on', () => {
    const VH: ClaudeAccountRef = { slug: 'vh', name: 'VH', configDir: '/home/alex/.claude-vh' };
    const finished: EngineEvent = { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
    const request = (connection: Connection, extra: Partial<EngineRequest> = {}): EngineRequest =>
      ({ profile: { connection }, messages: [], tools: [], signal: new AbortController().signal, chatId: 'c1', messageId: 'm1', workspaceRoot: null, purpose: 'title', ...extra }) as EngineRequest;
    const drain = async (events: AsyncIterable<EngineEvent>) => {
      for await (const _ of events) void _;
    };

    it("gives a Claude-login request with no account the default account's ref", async () => {
      const cc = new FakeChatEngine([finished]);
      const router = new RoutingChatEngine(engines(new FakeChatEngine([]), cc), () => VH);
      await drain(router.stream(request(conn('claude_code'))));
      expect(cc.requests[0]!.claudeAccount).toBe(VH);
    });

    it('leaves an endpoint request, and one that already names an account, as they are', async () => {
      const cc = new FakeChatEngine([finished]);
      const router = new RoutingChatEngine(engines(new FakeChatEngine([]), cc), () => VH);
      await drain(router.stream(request(conn('claude_code', 'http://localhost:11434'))));
      await drain(router.stream(request(conn('claude_code'), { claudeAccount: MAIN_ACCOUNT })));
      expect(cc.requests.map((r) => r.claudeAccount)).toEqual([undefined, MAIN_ACCOUNT]);
      expect('claudeAccount' in cc.requests[0]!).toBe(false);
    });

    it("reads an account's plan usage through the Claude Code engine", async () => {
      const seen: (ClaudeAccountRef | undefined)[] = [];
      const cc = Object.assign(new FakeChatEngine([]), {
        planUsage: async (_conn: Connection, account?: ClaudeAccountRef) => {
          seen.push(account);
          return null;
        },
      });
      await new RoutingChatEngine(engines(new FakeChatEngine([]), cc)).planUsage(conn('claude_code'), VH);
      expect(seen).toEqual([VH]);
    });
  });

  it('lists endpoint models through the Ollama path with /v1 appended', async () => {
    const aisdk = new FakeChatEngine([]);
    const seen: Connection[] = [];
    aisdk.listModels = async (c) => { seen.push(c); return []; };
    await endpointModelLister(aisdk)(conn('claude_code', 'http://localhost:11434/'), null);
    expect(seen[0]).toMatchObject({ kind: 'ollama', baseUrl: 'http://localhost:11434/v1' });
  });
});
