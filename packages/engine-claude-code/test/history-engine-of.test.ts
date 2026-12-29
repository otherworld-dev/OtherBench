import { describe, expect, it } from 'vitest';
import { OTHERS_WORKED_HERE } from '@otherbench/core/domain/history-block.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { CanonMessage, Part } from '@otherbench/core/types/messages.js';
import { leadOf, userContent } from '../src/user-content.js';

const m = (id: string, role: CanonMessage['role'], parts: Part[]): CanonMessage => ({ id, chatId: 'c', parentId: null, role, parts, status: 'complete', error: null, producedBy: null, createdAt: 0 });

const messages = [m('u1', 'user', [{ type: 'text', text: 'go' }]), m('a1', 'assistant', [{ type: 'text', text: 'done' }]), m('u2', 'user', [{ type: 'text', text: 'next' }])];

const seeded = (extra: Partial<EngineRequest>): string => {
  const req = { messages, ...extra } as EngineRequest;
  const [block] = userContent(req, leadOf(req, { mode: 'fresh' }), []);
  return block?.type === 'text' ? block.text : '';
};

describe('the history a fresh Claude Code session is given', () => {
  it("says when another engine worked in the chat, from the request's engineOf", () => {
    expect(seeded({ engineOf: (x) => (x.role === 'assistant' ? 'api' : null) })).toContain(OTHERS_WORKED_HERE);
  });

  it("puts the request's summary back in a history that was trimmed", () => {
    const long = [m('u0', 'user', [{ type: 'text', text: 'x'.repeat(70_000) }]), ...messages];
    const req = { messages: long, historySummary: () => ({ uptoMessageId: 'u0', text: 'SUMMARY TEXT' }) } as EngineRequest;
    const [block] = userContent(req, leadOf(req, { mode: 'fresh' }), []);
    expect(block?.type === 'text' ? block.text : '').toContain('SUMMARY TEXT');
  });

  it("sends a command of ours as its text, never as Claude's own command of that name", () => {
    const part: Part = { type: 'text', text: '[Command /release]\nRelease v1 now', command: { name: 'release', args: 'v1' } };
    const req = { messages: [m('u1', 'user', [part])] } as EngineRequest;
    expect(userContent(req, leadOf(req, { mode: 'fresh' }), [])).toEqual([{ type: 'text', text: part.text }]);
    const history = { messages: [m('u0', 'user', [part]), ...messages] } as EngineRequest;
    const [block] = userContent(history, leadOf(history, { mode: 'fresh' }), []);
    expect(block?.type === 'text' ? block.text : '').toContain('Release v1 now');
  });

  it('says nothing of it for a chat Claude Code alone worked in', () => {
    expect(seeded({ engineOf: (x) => (x.role === 'assistant' ? 'claude_code' : null) })).not.toContain(OTHERS_WORKED_HERE);
  });
});
