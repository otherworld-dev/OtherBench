import { describe, expect, it } from 'vitest';
import {
  AGENDA_ITEM_MAX_CHARS,
  AGENDA_MAX_ITEMS,
  AGENDA_TOOL,
  AGENDA_TOPIC_MAX_CHARS,
  agendaOf,
  chatAgendaOf,
  chatOriginOf,
  failedAgendaCalls,
  parseAgenda,
  runAgendaCommand,
  SUBAGENT_AGENDA_REFUSAL,
} from '../src/domain/chat-agenda-tool.js';
import { deliveredText } from '../src/domain/chat-sends.js';
import { PermissionBroker } from '../src/domain/permissions.js';
import type { ToolContext, ToolSpec } from '../src/ports/tool-provider.js';
import type { ToolPolicy } from '../src/types/config.js';
import type { CanonMessage, Part } from '../src/types/messages.js';
import { InMemoryStore } from '../src/testing/fakes.js';

const call = (id: string, args: unknown): Part => ({ type: 'tool-call', id, name: AGENDA_TOOL, args });
const ok = (id: string): Part => ({ type: 'tool-result', id, name: AGENDA_TOOL, result: 'Agenda set.', isError: false });
const failed = (id: string): Part => ({ type: 'tool-result', id, name: AGENDA_TOOL, result: 'no', isError: true });
const AGENDA = { topic: 'Agenda tab', items: [{ text: 'Spec', state: 'done' }, { text: 'Build it', state: 'now' }, { text: 'Tests', state: 'todo' }] };

let n = 0;
const msg = (role: 'user' | 'assistant', parts: Part[], createdAt = ++n): CanonMessage =>
  ({ id: `m${createdAt}`, chatId: 'c', parentId: null, role, parts, status: 'complete', createdAt }) as CanonMessage;

describe('parseAgenda', () => {
  it('takes a topic and items, each line folded to one', () => {
    expect(parseAgenda({ topic: ' Agenda\n tab ', items: [{ text: 'Build\nit', state: 'now' }] })).toEqual({ topic: 'Agenda tab', items: [{ text: 'Build it', state: 'now' }] });
  });

  it('takes a topic with no items, and null items as none', () => {
    expect(parseAgenda({ topic: 'x', items: [] })).toEqual({ topic: 'x', items: [] });
    expect(parseAgenda({ topic: 'x', items: null })).toEqual({ topic: 'x', items: [] });
  });

  it('refuses a missing topic, a long topic and a long item', () => {
    expect('invalid' in parseAgenda({ topic: ' ', items: [] })).toBe(true);
    expect('invalid' in parseAgenda({ topic: 'x'.repeat(AGENDA_TOPIC_MAX_CHARS + 1), items: [] })).toBe(true);
    expect('invalid' in parseAgenda({ topic: 'x', items: [{ text: 'y'.repeat(AGENDA_ITEM_MAX_CHARS + 1), state: 'todo' }] })).toBe(true);
  });

  it('refuses too many items, an unknown state and two current items', () => {
    const many = Array.from({ length: AGENDA_MAX_ITEMS + 1 }, () => ({ text: 'a', state: 'todo' }));
    expect('invalid' in parseAgenda({ topic: 'x', items: many })).toBe(true);
    expect('invalid' in parseAgenda({ topic: 'x', items: [{ text: 'a', state: 'doing' }] })).toBe(true);
    expect(parseAgenda({ topic: 'x', items: [{ text: 'a', state: 'now' }, { text: 'b', state: 'now' }] })).toEqual({ invalid: 'Only one item can be "now".' });
  });

  it('takes a chat id only on an away item', () => {
    expect(parseAgenda({ topic: 'x', items: [{ text: 'e2e', state: 'away', chatId: 'chat-2' }] })).toEqual({ topic: 'x', items: [{ text: 'e2e', state: 'away', chatId: 'chat-2' }] });
    expect('invalid' in parseAgenda({ topic: 'x', items: [{ text: 'e2e', state: 'todo', chatId: 'chat-2' }] })).toBe(true);
    expect(parseAgenda({ topic: 'x', items: [{ text: 'e2e', state: 'todo', chatId: null }] })).toEqual({ topic: 'x', items: [{ text: 'e2e', state: 'todo' }] });
  });
});

describe('runAgendaCommand', () => {
  it('says how much is done and not to repeat the reply', () => {
    expect(runAgendaCommand(AGENDA)).toMatch(/^Agenda set: 1 of 3 done\. .*don't repeat it/);
  });

  it('returns an input error for bad arguments', () => {
    expect(runAgendaCommand({ items: [] })).toMatchObject({ error: true });
  });
});

describe('agendaOf and chatAgendaOf', () => {
  it("takes the reply's last call that took", () => {
    const later = { ...AGENDA, topic: 'Later' };
    expect(agendaOf([call('a', AGENDA), ok('a'), call('b', later), ok('b')])?.topic).toBe('Later');
    expect(agendaOf([call('a', AGENDA), ok('a'), call('b', later), failed('b')])?.topic).toBe('Agenda tab');
  });

  it('ignores a call still waiting on its result, one whose arguments fail, and a helper call', () => {
    expect(agendaOf([call('a', AGENDA)])).toBeNull();
    expect(agendaOf([call('a', { topic: '' }), ok('a')])).toBeNull();
    const helper = { type: 'subagent', callId: 's', label: 'x', status: 'complete', parts: [call('a', AGENDA), ok('a')] } as unknown as Part;
    expect(agendaOf([helper])).toBeNull();
  });

  it('marks failed calls so the thread can show them', () => {
    expect([...failedAgendaCalls([call('a', AGENDA), failed('a'), call('b', AGENDA), ok('b')])]).toEqual(['a']);
  });

  it('reads the newest reply on the path that has one, skipping later replies without', () => {
    const first = msg('assistant', [call('a', AGENDA), ok('a')]);
    const path = [msg('user', [{ type: 'text', text: 'plan it' }]), first, msg('user', [{ type: 'text', text: 'go' }]), msg('assistant', [{ type: 'text', text: 'done' }])];
    expect(chatAgendaOf(path)).toEqual({ agenda: parseAgenda(AGENDA), messageId: first.id, at: first.createdAt });
    expect(chatAgendaOf([msg('user', [{ type: 'text', text: 'hi' }])])).toBeNull();
  });
});

describe('chatOriginOf', () => {
  it('names the old chat of a fresh-chat handover', () => {
    const path = [msg('assistant', [{ type: 'handover', direction: 'from', chatId: 'old', title: 'Old chat' }, { type: 'text', text: 'summary' }])];
    expect(chatOriginOf(path)).toEqual({ kind: 'handover', chatId: 'old', title: 'Old chat' });
  });

  it("names the sender of a chat another chat's agent made, with the request's first line", () => {
    const text = deliveredText({ title: 'Parent', chatId: 'p1', appName: 'OtherBench' }, 'Write the e2e test\nfor the agenda tab.');
    const path = [msg('user', [{ type: 'chat-link', kind: 'from', chats: [{ chatId: 'p1', title: 'Parent' }], sendIds: ['s1'] }, { type: 'text', text }])];
    expect(chatOriginOf(path)).toEqual({ kind: 'sent', chatId: 'p1', title: 'Parent', task: 'Write the e2e test' });
  });

  it("doesn't count a message from another chat arriving later", () => {
    const later = msg('user', [{ type: 'chat-link', kind: 'from', chats: [{ chatId: 'p1', title: 'Parent' }], sendIds: ['s1'] }, { type: 'text', text: 'x' }]);
    expect(chatOriginOf([msg('user', [{ type: 'text', text: 'hi' }]), msg('assistant', []), later])).toBeNull();
    expect(chatOriginOf([])).toBeNull();
  });
});

describe('the broker and set_chat_agenda', () => {
  const AGENDA_SPEC: ToolSpec = { name: AGENDA_TOOL, description: '', parameters: {}, risk: 'read', source: 'thread', execute: async () => null };
  const policy: ToolPolicy = { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' };
  const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'chat-1', messageId: 'msg-1', profileId: 'profile-1', workspaceRoot: null, signal: new AbortController().signal, ...over });
  const broker = new PermissionBroker(new InMemoryStore());

  it('allows the main agent without a card and refuses a Claude Code helper', () => {
    expect(broker.decide(AGENDA_SPEC, AGENDA, policy, ctx())).toMatchObject({ kind: 'allow' });
    const tag = { callId: 'c', label: 'x', parentProfileId: 'profile-1' };
    expect(broker.decide(AGENDA_SPEC, AGENDA, policy, ctx({ shownSubagent: tag }))).toEqual({ kind: 'deny', reason: SUBAGENT_AGENDA_REFUSAL });
  });
});
