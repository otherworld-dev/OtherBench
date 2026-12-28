import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cutAtContextLine } from '@otherbench/core/domain/context-lines.js';
import type { EngineEvent, EngineRequest, SelfStart } from '@otherbench/core/ports/chat-engine.js';
import type { EngineSession } from '@otherbench/core/ports/store.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { CanonMessage, EngineMeta, Part } from '@otherbench/core/types/messages.js';
import type { ResolvedProfile } from '@otherbench/core/types/config.js';
import { ClaudeCodeChatEngine, type QueryFn } from '../src/engine.js';
import { pickSession, SessionClaims, SessionRecord, type SessionPlan } from '../src/session.js';

const text = (t: string): Part[] => [{ type: 'text', text: t }];
const claude = (sessionId = 'S'): EngineMeta => ({ engine: 'claude_code', sessionId, backend: 'claude', cwd: 'E:/ws' });
const msg = (id: string, role: CanonMessage['role'], o: Partial<CanonMessage> = {}): CanonMessage => ({
  id, chatId: 'c', parentId: null, role, parts: text(`${id} text`), status: 'complete', error: null, producedBy: null, createdAt: 1, ...o,
});

interface Case {
  /** The whole branch, root to the new message. */
  branch: CanonMessage[];
  row?: Partial<EngineSession> | null;
  backend?: string;
  cwd?: string;
  g1?: string;
  claimed?: boolean;
  /** The newest reply of session S anywhere in the chat. */
  tip?: string;
  engineOf?: (m: CanonMessage) => 'claude_code' | 'api' | null;
}
const base: Case = {
  branch: [msg('u1', 'user'), msg('c1', 'assistant', { engineMeta: claude() }), msg('u2', 'user'), msg('g1', 'assistant'), msg('u3', 'user')],
};

function pick(c: Case): SessionPlan {
  const branch = c.g1 === undefined ? c.branch : c.branch.map((m) => (m.id === 'g1' ? { ...m, parts: text(c.g1!) } : m));
  const row: EngineSession | null = c.row === null ? null : { chatId: 'c', engine: 'claude_code', sessionId: 'S', messageIds: ['c1'], unsafe: false, caughtUp: false, ...c.row };
  const claims = new SessionClaims();
  if (c.claimed) claims.tryClaim('S');
  return pickSession({
    history: cutAtContextLine(branch),
    backend: c.backend ?? 'claude',
    cwd: c.cwd ?? 'E:/ws',
    claims,
    latestMessageForSession: () => c.tip ?? row?.messageIds.at(-1) ?? 'c1',
    returning: {
      chatId: 'c',
      sessions: { get: (engine, id) => (engine === 'claude_code' && id === 'S' ? row : null) },
      branchIds: () => new Set(branch.map((m) => m.id)),
      engineOf: c.engineOf ?? ((m) => (m.role !== 'assistant' ? null : (m.engineMeta?.engine ?? 'api'))),
    },
  });
}

const line = (kind: 'clear' | 'compact') => msg('line', 'user', { parts: [{ type: 'context', kind }] });
const compactedThenSwitched: Case = {
  branch: [
    ...base.branch.slice(0, 2),
    line('compact'),
    msg('k1', 'assistant', { engineMeta: claude(), parts: [{ type: 'context-summary', text: 'SUMMARY' }] }),
    ...base.branch.slice(2),
  ],
  row: { messageIds: ['c1', 'k1'] },
};
const clearedThenSwitched: Case = { branch: [...base.branch.slice(0, 2), line('clear'), ...base.branch.slice(2)] };
const twoInARowNoRow: Case = { branch: [...base.branch.slice(0, 2), msg('u2', 'user')], row: null };

describe('pickSession after another engine replied', () => {
  it('resumes with what it missed', () => expect(pick(base)).toMatchObject({ mode: 'continue', sessionId: 'S', catchUp: expect.stringContaining('g1 text') }));

  it('catches up on exactly what came after its last reply: not its own reply, the new message or a system prompt', () => {
    const plan = pick({ ...base, branch: [msg('sys', 'system'), ...base.branch.slice(0, 3), msg('sys2', 'system'), ...base.branch.slice(3)] });
    const catchUp = plan.mode === 'continue' ? plan.catchUp! : '';
    expect(catchUp).toContain('u2 text');
    expect(catchUp).toContain('g1 text');
    for (const absent of ['u1 text', 'c1 text', 'u3 text', 'sys text', 'sys2 text']) expect(catchUp).not.toContain(absent);
  });

  it.each<[string, Partial<Case>]>([
    ['no row (a session from before this table)', { row: null }],
    ['marked unsafe', { row: { unsafe: true } }],
    ['holds a reply from another branch', { row: { messageIds: ['c1', 'elsewhere'] }, tip: 'c1' }],
    ['held another branch before its last reply', { row: { messageIds: ['elsewhere', 'c1'] } }],
    ["the row's last reply is not the one found (a crash before it was recorded)", { row: { messageIds: ['u1'] }, tip: 'c1' }],
    ['a newer reply of the session was never recorded', { tip: 'elsewhere' }],
    ["another chat's row", { row: { chatId: 'other' } }],
    ['another account', { backend: 'claude-login:second' }],
    ['another folder', { cwd: 'E:/other' }],
    ['a catch-up over the limit', { g1: 'x'.repeat(60_001) }],
    ['a session another send has claimed', { claimed: true }],
    ['a missed reply is still being written', { branch: base.branch.map((m) => (m.id === 'g1' ? { ...m, status: 'streaming' as const } : m)) }],
    ['no other engine replied in between', { engineOf: (m) => (m.role === 'assistant' ? 'claude_code' : null) }],
  ])('starts fresh: %s', (_n, change) => expect(pick({ ...base, ...change })).toEqual({ mode: 'fresh' }));

  it('does not look past the newest Claude reply', () => {
    const branch = [...base.branch.slice(0, 4), msg('u3', 'user'), msg('c2', 'assistant', { engineMeta: { ...claude('T'), backend: 'claude:second' } }), msg('u4', 'user'), msg('g2', 'assistant'), msg('u5', 'user')];
    expect(pick({ branch })).toEqual({ mode: 'fresh' });
  });
  it('leaves the session unclaimed when the catch-up is too long', () => {
    const claims = new SessionClaims();
    const history = base.branch.map((m) => (m.id === 'g1' ? { ...m, parts: text('x'.repeat(60_001)) } : m));
    const row: EngineSession = { chatId: 'c', engine: 'claude_code', sessionId: 'S', messageIds: ['c1'], unsafe: false, caughtUp: false };
    const plan = pickSession({ history, backend: 'claude', cwd: 'E:/ws', claims, latestMessageForSession: () => 'c1', returning: { chatId: 'c', sessions: { get: () => row }, branchIds: () => new Set(history.map((m) => m.id)) } });
    expect(plan).toEqual({ mode: 'fresh' });
    expect(claims.tryClaim('S')).toBe(true);
  });
  it('resumes across a /compact line', () => expect(pick(compactedThenSwitched).mode).toBe('continue'));
  it('starts fresh after /clear', () => expect(pick(clearedThenSwitched)).toEqual({ mode: 'fresh' }));
  it('two Claude replies in a row still need no row', () => expect(pick(twoInARowNoRow)).toEqual({ mode: 'continue', sessionId: 'S' }));
  it('two Claude replies in a row start fresh when the session was sent a catch-up for a reply that is not on the branch', () => {
    const row = { messageIds: ['c1', 'stopped'], caughtUp: true };
    expect(pick({ ...twoInARowNoRow, row, tip: 'c1' })).toEqual({ mode: 'fresh' });
    expect(pick({ ...twoInARowNoRow, row: { ...row, caughtUp: false }, tip: 'c1' })).toEqual({ mode: 'continue', sessionId: 'S' });
    expect(pick({ ...twoInARowNoRow, row: { ...row, messageIds: ['c0', 'c1'] }, tip: 'c1' })).toEqual({ mode: 'continue', sessionId: 'S' });
  });
  it('two Claude replies in a row still start fresh off the tip, whatever the row says', () => expect(pick({ ...twoInARowNoRow, row: {}, tip: 'c9' })).toEqual({ mode: 'fresh' }));
});

describe('SessionRecord', () => {
  const setup = () => {
    const store = new InMemoryStore();
    store.chats.create({ id: 'c', title: 't', profileId: 'p1', headMessageId: null, workspaceRoot: '/ws', pinned: false, archivedAt: null });
    return { sessions: store.engineSessions, record: new SessionRecord(store.engineSessions), get: () => store.engineSessions.get('claude_code', 'S') };
  };

  it('lists every reply of a session from its first', () => {
    const { record, get } = setup();
    record.began('S', { chatId: 'c', messageId: 'c1' });
    record.continued('S', { chatId: 'c', messageId: 'c2' });
    expect(get()).toMatchObject({ messageIds: ['c1', 'c2'], unsafe: false });
  });
  it('marks a session it has no row for unsafe at once: its older replies are unknown', () => {
    const { record, get } = setup();
    record.continued('S', { chatId: 'c', messageId: 'c9' });
    record.continued('S', { chatId: 'c', messageId: 'c10' });
    expect(get()).toMatchObject({ messageIds: ['c9', 'c10'], unsafe: true });
  });
  it('holds the failed replies it was told about too, which a retry rewrites in place', () => {
    const { sessions, record, get } = setup();
    record.began('S', { chatId: 'c', messageId: 'c1', told: [msg('u0', 'user'), msg('g0', 'assistant'), msg('e0', 'assistant', { status: 'error' })] });
    expect(get()).toMatchObject({ messageIds: ['e0', 'c1'], unsafe: false });
    sessions.markUnsafeHolding('e0');
    expect(get()?.unsafe).toBe(true);
  });
  it('marks a session told a reply that was still being written unsafe', () => {
    const { record, get } = setup();
    record.began('S', { chatId: 'c', messageId: 'c1', told: [msg('g0', 'assistant', { status: 'streaming' })] });
    expect(get()).toMatchObject({ messageIds: ['c1'], unsafe: true });
  });
  it('never throws, and leaves a session it could not record unsafe', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { sessions, record, get } = setup();
      record.began('S', { chatId: 'c', messageId: 'c1' });
      vi.spyOn(sessions, 'hold').mockImplementation(() => { throw new Error('locked'); });
      record.continued('S', { chatId: 'c', messageId: 'c2' });
      expect(get()?.unsafe).toBe(true);
      vi.spyOn(sessions, 'markUnsafe').mockImplementation(() => { throw new Error('locked'); });
      expect(() => { record.began('T', { chatId: 'gone', messageId: 'x' }); record.unsafe('S'); }).not.toThrow();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

describe('the engine, when a chat changes engine', () => {
  let ws: string;
  beforeEach(() => { ws = mkdtempSync(join(tmpdir(), 'otherbench-return-')); });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  const profile: ResolvedProfile = {
    id: 'p', name: 'Sonnet', description: null, colour: null, connectionId: 'k', modelId: 'sonnet', systemPrompt: null, params: {}, isDefault: false, archivedAt: null, apiKey: null, model: null,
    toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' },
    connection: { id: 'k', name: 'CC', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null },
  };
  const sdk = (m: object) => m as unknown as SDKMessage;
  const init = (id: string) => sdk({ type: 'system', subtype: 'init', session_id: id, tools: [], mcp_servers: [], cwd: ws, model: 'sonnet', permissionMode: 'default' });
  const success = (o: object = {}) => sdk({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {}, ...o });

  /**
   * A fake Claude Code: each process answers every message with its init and a
   * result, except one saying "wait", which gives nothing until it is
   * interrupted. `after`: what the first process then writes by itself.
   */
  function setup(held: string[] = ['c1'], after: SDKMessage[] = []) {
    const starts: { resume: string | undefined; texts: string[] }[] = [];
    const query: QueryFn = ({ prompt, options }) => {
      const start = { resume: options.resume, texts: [] as string[] };
      starts.push(start);
      const session = options.resume ?? (starts.length === 1 ? 'S' : `S${starts.length}`);
      let interrupted!: () => void;
      const interrupt = new Promise<void>((resolve) => (interrupted = resolve));
      const own = starts.length === 1 ? after : [];
      const gen = (async function* () {
        for await (const m of prompt) {
          const said = (m.message as { content: { text?: string }[] }).content.map((c) => c.text ?? '').join('');
          start.texts.push(said);
          if (said.endsWith('wait')) await interrupt;
          else yield init(session);
          yield success();
          yield* own.splice(0);
        }
      })();
      return Object.assign(gen, { interrupt: async () => interrupted(), supportedModels: async () => [], accountInfo: async () => ({}) });
    };
    const store = new InMemoryStore();
    store.chats.create({ id: 'c', title: 't', profileId: 'p', headMessageId: null, workspaceRoot: ws, pinned: false, archivedAt: null });
    const sessions = store.engineSessions;
    for (const messageId of held) sessions.hold({ chatId: 'c', engine: 'claude_code', sessionId: 'S', messageId });
    const engine = new ClaudeCodeChatEngine({ query, approvals: { requestApproval: async () => ({ allowed: true, grantedBy: 'policy' }), recordAgentDenial: () => {} }, sessions, listEndpointModels: async () => [], baseEnv: {} });
    const send = (messageId: string, messages: CanonMessage[], o: Partial<EngineRequest> = {}): EngineRequest => ({
      profile, messages, messageId, tools: [], signal: new AbortController().signal, chatId: 'c', workspaceRoot: ws,
      latestMessageForSession: (id) => messages.findLast((m) => m.engineMeta?.sessionId === id)?.id ?? null,
      branchIds: () => new Set(messages.map((m) => m.id)),
      engineOf: (m) => (m.role === 'assistant' ? (m.engineMeta?.engine ?? 'api') : null),
      ...o,
    });
    return { engine, starts, send, row: (id = 'S') => sessions.get('claude_code', id) };
  }
  const reply = (id: string): CanonMessage => msg(id, 'assistant', { engineMeta: { ...claude(), cwd: ws } });
  const ask = (id: string, t = `${id} text`): CanonMessage => msg(id, 'user', { parts: text(t) });
  async function collect(events: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> { const out: EngineEvent[] = []; for await (const e of events) out.push(e); return out; }
  /** Sends a message whose reply is stopped before Claude Code's init. */
  async function stopped({ engine, starts }: ReturnType<typeof setup>, request: EngineRequest, ac: AbortController): Promise<void> {
    const events = collect(engine.stream(request));
    await vi.waitFor(() => expect(starts[0]?.texts).toHaveLength(1));
    ac.abort();
    expect(await events).toEqual([]);
  }

  it('does not carry on, on another branch, a session stopped before its init with a catch-up in it', async () => {
    const s = setup();
    const ac = new AbortController();
    await stopped(s, s.send('c2', [ask('u1'), reply('c1'), ask('u2'), msg('g1', 'assistant'), ask('u3', 'wait')], { signal: ac.signal }), ac);
    expect(s.starts[0]).toMatchObject({ resume: 'S', texts: [expect.stringContaining('g1 text')] });
    // g1 regenerated with Claude: the reply above is c1, still the newest one naming S.
    await collect(s.engine.stream(s.send('g1b', [ask('u1'), reply('c1'), ask('u2')])));
    expect(s.starts.map((p) => p.resume)).toEqual(['S', undefined]);
    s.engine.dispose();
  });

  it('carries a session on in place after a stop before its init when the chat never changed engine', async () => {
    const s = setup();
    const ac = new AbortController();
    await stopped(s, s.send('c2', [ask('u1'), reply('c1'), ask('u2', 'wait')], { signal: ac.signal }), ac);
    await collect(s.engine.stream(s.send('c3', [ask('u1'), reply('c1'), ask('u3')])));
    expect(s.starts.every((p) => p.resume === 'S')).toBe(true);
    expect(s.starts.flatMap((p) => p.texts)).toEqual(['wait', 'u3 text']);
    s.engine.dispose();
  });

  it.each([true, false])('a new session told a failed reply is unsafe if that reply was retried before its init: %s', async (changed) => {
    const s = setup([]);
    await collect(s.engine.stream(s.send('c1', [ask('u1'), msg('g1', 'assistant', { status: 'error' }), ask('u2')], { failedRepliesChanged: () => changed })));
    expect(s.row()).toMatchObject({ messageIds: ['g1', 'c1'], unsafe: changed });
    s.engine.dispose();
  });

  it('does not return to a session while a turn it began by itself, already over, waits to be run or declined', async () => {
    const own = [sdk({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'carrying on' } }, parent_tool_use_id: null }), success({ user_message_uuids: [], origin: { kind: 'task-notification' } })];
    const s = setup([], own);
    const begun: SelfStart[] = [];
    s.engine.onBackground((ev) => { if (ev.type === 'self-start') begun.push(ev.start); });
    await collect(s.engine.stream(s.send('c1', [ask('u1')])));
    await vi.waitFor(() => expect(begun).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await collect(s.engine.stream(s.send('c2', [ask('u1'), reply('c1'), ask('u2'), msg('g1', 'assistant'), ask('u3')])));
    expect(s.starts.map((p) => p.resume)).toEqual([undefined, undefined]);
    expect(s.starts[0]!.texts).toHaveLength(1);
    // Run as a reply it is on the branch, and the session can be returned to.
    await collect(begun[0]!.run(s.send('self', [ask('u1'), reply('c1')])));
    await collect(s.engine.stream(s.send('c3', [ask('u1'), reply('c1'), reply('self'), ask('u2'), msg('g1', 'assistant'), ask('u3')])));
    expect(s.starts).toHaveLength(2);
    expect(s.starts[0]!.texts).toHaveLength(2);
    s.engine.dispose();
  });
});
