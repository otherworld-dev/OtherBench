import { describe, expect, it } from 'vitest';
import { PermissionBroker } from '../src/domain/permissions.js';
import { createReplySkills } from '../src/domain/reply-skills.js';
import { createPlanGate } from '../src/domain/thread-tools.js';
import type { ToolContext, ToolSpec } from '../src/ports/tool-provider.js';
import { InMemoryStore } from '../src/testing/fakes.js';
import type { ToolPolicy } from '../src/types/config.js';

const LOAD: ToolSpec = { name: 'load_skill', description: '', parameters: {}, risk: 'read', source: 'skill', execute: async () => null };
const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...over });
const skills = createReplySkills({ names: ['a'], projectNames: [], off: [], tools: [], workspaceRoot: null, folders: [] });
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'c', messageId: 'm', profileId: 'p', workspaceRoot: null, skills, signal: new AbortController().signal, ...over });

describe('PermissionBroker and load_skill', () => {
  const decide = (p = policy(), c = ctx()) => new PermissionBroker(new InMemoryStore()).decide(LOAD, { name: 'a' }, p, c);

  it('needs no card in either approval mode, with no folder, or while planning', () => {
    for (const d of [decide(), decide(policy({ approvalMode: 'always_ask' })), decide(policy(), ctx({ plan: createPlanGate() })), decide(policy(), ctx({ unattended: true }))]) {
      expect(d).toEqual({ kind: 'allow', grantedBy: 'policy' });
    }
  });

  it('is refused where the reply has no skills: a job, a guided chat, a sub-agent, or a turn that was given none', () => {
    const tag = { callId: 'x', label: 'x', parentProfileId: 'p' };
    for (const over of [{ skills: undefined }, { job: true }, { guided: { tools: ['load_skill'] } }, { subagent: tag }, { shownSubagent: tag }] as Partial<ToolContext>[]) {
      expect(decide(policy(), ctx(over)).kind, JSON.stringify(Object.keys(over))).toBe('deny');
    }
  });
});
