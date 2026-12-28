import { describe, expect, it, vi } from 'vitest';
import { cutAtContextLine } from '@otherbench/core/domain/context-lines.js';
import type { EngineSession } from '@otherbench/core/ports/store.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { CanonMessage, EngineMeta, Part } from '@otherbench/core/types/messages.js';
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
  const row: EngineSession | null = c.row === null ? null : { chatId: 'c', engine: 'claude_code', sessionId: 'S', messageIds: ['c1'], unsafe: false, ...c.row };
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
    ['no other engine replied in between', { engineOf: (m) => (m.role === 'assistant' ? 'claude_code' : null) }],
  ])('starts fresh: %s', (_n, change) => expect(pick({ ...base, ...change })).toEqual({ mode: 'fresh' }));

  it('does not look past the newest Claude reply', () => {
    const branch = [...base.branch.slice(0, 4), msg('u3', 'user'), msg('c2', 'assistant', { engineMeta: { ...claude('T'), backend: 'claude:second' } }), msg('u4', 'user'), msg('g2', 'assistant'), msg('u5', 'user')];
    expect(pick({ branch })).toEqual({ mode: 'fresh' });
  });
  it('leaves the session unclaimed when the catch-up is too long', () => {
    const claims = new SessionClaims();
    const history = base.branch.map((m) => (m.id === 'g1' ? { ...m, parts: text('x'.repeat(60_001)) } : m));
    const row: EngineSession = { chatId: 'c', engine: 'claude_code', sessionId: 'S', messageIds: ['c1'], unsafe: false };
    const plan = pickSession({ history, backend: 'claude', cwd: 'E:/ws', claims, latestMessageForSession: () => 'c1', returning: { chatId: 'c', sessions: { get: () => row }, branchIds: () => new Set(history.map((m) => m.id)) } });
    expect(plan).toEqual({ mode: 'fresh' });
    expect(claims.tryClaim('S')).toBe(true);
  });
  it('resumes across a /compact line', () => expect(pick(compactedThenSwitched).mode).toBe('continue'));
  it('starts fresh after /clear', () => expect(pick(clearedThenSwitched)).toEqual({ mode: 'fresh' }));
  it('two Claude replies in a row still need no row', () => expect(pick(twoInARowNoRow)).toEqual({ mode: 'continue', sessionId: 'S' }));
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
