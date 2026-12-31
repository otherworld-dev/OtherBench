import { describe, expect, it } from 'vitest';
import { pickSession, SessionClaims, SessionRecord } from '../src/domain/engine-session.js';
import type { EngineSession } from '../src/ports/store/engine-sessions.js';
import { InMemoryStore } from '../src/testing/fakes.js';
import type { EngineId } from '../src/domain/engine-traits.js';
import type { CanonMessage } from '../src/types/messages.js';

const msg = (id: string, role: CanonMessage['role'], engine?: 'claude_code' | 'codex'): CanonMessage => ({
  id,
  chatId: 'c',
  parentId: null,
  role,
  parts: [{ type: 'text', text: `text of ${id}` }],
  status: 'complete',
  error: null,
  producedBy: null,
  createdAt: 1,
  ...(engine ? { engineMeta: { engine, sessionId: engine === 'codex' ? 'thread-1' : 'session-1', backend: 'b', cwd: 'E:/ws' } } : {}),
});

/** Codex replied, then Claude, and now the user has written again. */
const history = [msg('u1', 'user'), msg('x1', 'assistant', 'codex'), msg('u2', 'user'), msg('a1', 'assistant', 'claude_code'), msg('u3', 'user')];

function plan(engine: EngineId, row: Partial<EngineSession> = {}) {
  const held: EngineSession = { chatId: 'c', engine: 'codex', sessionId: 'thread-1', unsafe: false, caughtUp: false, messageIds: ['x1'], ...row };
  return pickSession({
    engine,
    history,
    backend: 'b',
    cwd: 'E:/ws',
    claims: new SessionClaims(),
    latestMessageForSession: (id) => (id === 'thread-1' ? 'x1' : 'a1'),
    returning: {
      chatId: 'c',
      sessions: { get: (asked, id) => (asked === 'codex' && id === 'thread-1' ? held : null) },
      branchIds: () => new Set(history.map((m) => m.id)),
      engineOf: (m) => (m.role === 'assistant' ? (m.engineMeta?.engine ?? null) : null),
    },
  });
}

describe('pickSession for Codex', () => {
  it('returns to its own session with what Claude did since', () => {
    const chosen = plan('codex');
    expect(chosen).toMatchObject({ mode: 'continue', sessionId: 'thread-1' });
    expect(chosen.mode === 'continue' && chosen.catchUp).toContain('text of a1');
    expect(chosen.mode === 'continue' && chosen.catchUp).not.toContain('text of x1');
  });

  it('starts fresh when its session may hold more than the chat does', () => {
    for (const row of [{ unsafe: true }, { chatId: 'other' }, { messageIds: ['x1', 'x9'] }, { messageIds: ['x9', 'x1'] }]) expect(plan('codex', row)).toEqual({ mode: 'fresh' });
  });

  it("Claude's own reply just above is carried on, whatever Codex holds", () => {
    expect(plan('claude_code')).toEqual({ mode: 'continue', sessionId: 'session-1' });
  });

  it('Claude returns to its session after Codex, by its own row', () => {
    const turns = [msg('u1', 'user'), msg('a1', 'assistant', 'claude_code'), msg('u2', 'user'), msg('x1', 'assistant', 'codex'), msg('u3', 'user')];
    const pick = (engine: EngineId, rows: EngineId[]) =>
      pickSession({
        engine, history: turns, backend: 'b', cwd: 'E:/ws', claims: new SessionClaims(),
        latestMessageForSession: (id) => (id === 'thread-1' ? 'x1' : 'a1'),
        returning: {
          chatId: 'c',
          sessions: { get: (asked, id) => (rows.includes(asked) ? { chatId: 'c', engine: asked, sessionId: id, unsafe: false, caughtUp: false, messageIds: [asked === 'codex' ? 'x1' : 'a1'] } : null) },
          branchIds: () => new Set(turns.map((m) => m.id)),
          engineOf: (m) => (m.role === 'assistant' ? (m.engineMeta?.engine ?? null) : null),
        },
      });
    const back = pick('claude_code', ['claude_code', 'codex']);
    expect(back).toMatchObject({ mode: 'continue', sessionId: 'session-1' });
    expect(back.mode === 'continue' && back.catchUp).toContain('text of x1');
    expect(pick('claude_code', ['codex'])).toEqual({ mode: 'fresh' });
    expect(pick('codex', ['claude_code', 'codex'])).toEqual({ mode: 'continue', sessionId: 'thread-1' });
  });

  it("goes on in its own thread only while that ends with the reply above; Claude's session needs that only after a catch-up", () => {
    const pick = (engine: 'codex' | 'claude_code', row: Partial<EngineSession> | null) => {
      const turns = [msg('u1', 'user'), msg('r1', 'assistant', engine), msg('u2', 'user')];
      const held = row && { chatId: 'c', engine, sessionId: 's', unsafe: false, caughtUp: false, messageIds: ['r1'], ...row };
      return pickSession({
        engine, history: turns, backend: 'b', cwd: 'E:/ws', claims: new SessionClaims(), latestMessageForSession: () => 'r1',
        returning: { chatId: 'c', sessions: { get: () => held }, branchIds: () => new Set(turns.map((m) => m.id)) },
      }).mode;
    };
    // r2 was stopped, or failed, before it could name the session.
    const lost = { messageIds: ['r1', 'r2'] };
    expect([pick('codex', {}), pick('codex', { caughtUp: true }), pick('codex', null)]).toEqual(['continue', 'continue', 'continue']);
    expect([pick('codex', lost), pick('codex', { ...lost, caughtUp: true })]).toEqual(['fresh', 'fresh']);
    expect([pick('claude_code', {}), pick('claude_code', null), pick('claude_code', lost), pick('claude_code', { ...lost, caughtUp: true })]).toEqual(['continue', 'continue', 'continue', 'fresh']);
  });

  it('a handover goes on in a thread that holds only unfinished summaries after the reply above', () => {
    const pick = (messageIds: string[], latest = 'x1') =>
      pickSession({
        engine: 'codex', history: [msg('u1', 'user'), msg('x1', 'assistant', 'codex'), msg('h2', 'user')], backend: 'b', cwd: 'E:/ws', claims: new SessionClaims(),
        latestMessageForSession: () => latest, unfinishedHandovers: new Set(['s1', 's2']),
        returning: { chatId: 'c', sessions: { get: () => ({ chatId: 'c', engine: 'codex', sessionId: 'thread-1', unsafe: false, caughtUp: false, messageIds }) }, branchIds: () => new Set() },
      }).mode;
    expect([pick(['x1']), pick(['x1', 's1'], 's1'), pick(['x1', 's1', 's2', 's1'], 's2')]).toEqual(['continue', 'continue', 'continue']);
    expect([pick(['x1', 's1', 'x2'], 's1'), pick(['x1', 'x2', 's1'], 's1'), pick(['x1', 's1'], 'x2')]).toEqual(['fresh', 'fresh', 'fresh']);
  });

  it('never picks a Codex session for Claude', () => {
    const codexLast = history.slice(0, 2).concat(msg('u2', 'user'));
    const chosen = pickSession({ engine: 'claude_code', history: codexLast, backend: 'b', cwd: 'E:/ws', claims: new SessionClaims(), latestMessageForSession: () => 'x1' });
    expect(chosen).toEqual({ mode: 'fresh' });
    expect(pickSession({ engine: 'codex', history: codexLast, backend: 'b', cwd: 'E:/ws', claims: new SessionClaims(), latestMessageForSession: () => 'x1' })).toEqual({ mode: 'continue', sessionId: 'thread-1' });
  });
});

describe('SessionRecord', () => {
  it('records under the engine it was made for', () => {
    const store = new InMemoryStore();
    store.chats.create({ id: 'c', title: 't', profileId: 'p', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
    store.messages.create({ id: 'x1', chatId: 'c', parentId: null, role: 'assistant', parts: [], status: 'complete', error: null, producedBy: null });
    new SessionRecord('codex', store.engineSessions).began('thread-1', { chatId: 'c', messageId: 'x1' });
    expect(store.engineSessions.get('codex', 'thread-1')?.messageIds).toEqual(['x1']);
    expect(store.engineSessions.get('claude_code', 'thread-1')).toBeNull();
  });
});
