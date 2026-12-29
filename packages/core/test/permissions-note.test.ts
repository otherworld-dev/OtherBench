import { beforeEach, describe, expect, it } from 'vitest';
import { PermissionBroker } from '../src/domain/permissions.js';
import type { ToolContext, ToolSpec } from '../src/ports/tool-provider.js';
import type { ToolPolicy } from '../src/types/config.js';
import { createPlanGate } from '../src/domain/thread-tools.js';
import { InMemoryStore } from '../src/testing/fakes.js';

const SAVE: ToolSpec = { name: 'save_note', description: '', parameters: {}, risk: 'mutate', source: 'note', execute: async () => null };
/** As save_note's describeCall leaves them. */
const ARGS = { file: 'a.md', content: '# A', summary: 'about a', title: 'A', replaces: false };
const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'readwrite', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...over });
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'c', messageId: 'm', profileId: 'p', workspaceRoot: '/ws', notesRoot: '/notes', signal: new AbortController().signal, ...over });

describe('PermissionBroker and save_note', () => {
  let store: InMemoryStore;
  let broker: PermissionBroker;
  beforeEach(() => {
    store = new InMemoryStore();
    broker = new PermissionBroker(store);
  });

  it('asks in both approval modes, naming the note, its folder, its title and its summary', () => {
    for (const approvalMode of ['ask_on_mutate', 'always_ask'] as const) {
      const d = broker.decide(SAVE, ARGS, policy({ approvalMode }), ctx());
      if (d.kind !== 'ask') throw new Error(`expected ask, got ${d.kind}`);
      expect(d.request.summary).toBe('Save the note a.md in /notes as "A": about a');
    }
    const over = broker.decide(SAVE, { ...ARGS, replaces: true }, policy(), ctx());
    expect(over).toMatchObject({ request: { summary: 'Replace the note a.md in /notes as "A": about a' } });
    // By source, so a tool declared read-risk gets no pass either.
    expect(broker.decide({ ...SAVE, risk: 'read' }, ARGS, policy(), ctx()).kind).toBe('ask');
  });

  it('runs on a grant for the chat, or an always one with no constraint', () => {
    const ask = (c = ctx()): string => {
      const d = broker.decide(SAVE, ARGS, policy(), c);
      if (d.kind !== 'ask') throw new Error(`expected ask, got ${d.kind}`);
      return d.request.id;
    };
    broker.resolve(ask(), { choice: 'chat' });
    expect(broker.decide(SAVE, ARGS, policy(), ctx()).kind).toBe('allow');
    const other = ctx({ chatId: 'other' });
    expect(() => broker.resolve(ask(other), { choice: 'always', constraint: { pathPrefix: 'a.md' } })).toThrow(/no constraint/);
    broker.resolve(ask(other), { choice: 'always', constraint: null });
    expect(broker.decide(SAVE, ARGS, policy(), ctx({ chatId: 'third' })).kind).toBe('allow');
    // A grant lifts none of the refusals.
    expect(broker.decide(SAVE, ARGS, policy({ fs: 'read' }), ctx()).kind).toBe('deny');
    expect(broker.decide(SAVE, ARGS, policy(), ctx({ plan: createPlanGate() }))).toMatchObject({ kind: 'deny', plan: true });
  });

  it('refuses without write access, a folder, a notes folder, while planning, in a job or guided chat, and from a sub-agent', () => {
    const tag = { callId: 'x', label: 'x', parentProfileId: 'p' };
    const refused = [
      broker.decide(SAVE, ARGS, policy({ fs: 'read' }), ctx()),
      broker.decide(SAVE, ARGS, policy({ fs: 'off' }), ctx()),
      broker.decide(SAVE, ARGS, policy(), ctx({ workspaceRoot: null })),
      broker.decide(SAVE, ARGS, policy(), ctx({ notesRoot: undefined })),
      broker.decide(SAVE, ARGS, policy(), ctx({ plan: createPlanGate() })),
      broker.decide(SAVE, ARGS, policy(), ctx({ job: true })),
      broker.decide(SAVE, ARGS, policy(), ctx({ guided: { tools: ['save_note'] } })),
      broker.decide(SAVE, ARGS, policy(), ctx({ subagent: tag })),
      broker.decide(SAVE, ARGS, policy(), ctx({ shownSubagent: tag })),
    ];
    expect(refused.map((d) => d.kind)).toEqual(refused.map(() => 'deny'));
  });
});
