import { describe, expect, it } from 'vitest';
import { toolContextFor } from '../src/domain/tool-context.js';
import type { ResolvedFolder } from '../src/types/workspace.js';
import { createPlanGate } from '../src/domain/thread-tools.js';
import type { EngineRequest } from '../src/ports/chat-engine.js';
import type { SubagentHost, ToolContext } from '../src/ports/tool-provider.js';
import type { ResolvedProfile } from '../src/types/config.js';

function request(over: Partial<EngineRequest> = {}): EngineRequest {
  return {
    profile: { id: 'profile-1' } as ResolvedProfile,
    messages: [],
    tools: [],
    signal: new AbortController().signal,
    chatId: 'chat-1',
    messageId: 'reply-1',
    workspaceRoot: '/ws',
    ...over,
  };
}

describe('toolContextFor', () => {
  it('copies the ids, profile, workspace and signal, and leaves out what the request lacks', () => {
    const req = request();
    expect(toolContextFor(req)).toEqual({ chatId: 'chat-1', messageId: 'reply-1', profileId: 'profile-1', workspaceRoot: '/ws', signal: req.signal });
  });

  it('adds folders, the plan gate and unattended only when set, and takes a call signal', () => {
    const plan = createPlanGate();
    const folders = [{ path: '/other', access: 'read' }] as never;
    const call = new AbortController().signal;
    expect(toolContextFor(request({ folders, plan, unattended: true }), call)).toEqual({ chatId: 'chat-1', messageId: 'reply-1', profileId: 'profile-1', workspaceRoot: '/ws', folders, plan, unattended: true, signal: call });
    expect(toolContextFor(request({ unattended: false }))).not.toHaveProperty('unattended');
  });

  it('carries the call id, the sub-agent host and the sub-agent tag', () => {
    const host: SubagentHost = { run: async () => 'ok' };
    const other = new AbortController().signal;
    const ctx = toolContextFor(request({ subagents: host, subagent: { callId: 'c1', label: 'Helper', parentProfileId: 'profile-1' }, folders: [{ root: '/x', access: 'read' }] as never }), other, 'call-9');
    expect(ctx).toMatchObject({ toolCallId: 'call-9', subagents: host, subagent: { callId: 'c1', label: 'Helper', parentProfileId: 'profile-1' }, folders: [{ root: '/x', access: 'read' }], signal: other });
  });

  it("carries a guided chat's tool names, a copy, and never turns unattendedAuto on with them", () => {
    const names = ['mark_step'];
    const ctx = toolContextFor(request({ guided: { tools: names, relay: [] }, unattended: true, autoMode: true }));
    expect(ctx.guided).toEqual({ tools: ['mark_step'] });
    expect(ctx.guided!.tools).not.toBe(names);
    expect(ctx).not.toHaveProperty('unattendedAuto');
    expect(toolContextFor(request())).not.toHaveProperty('guided');
  });

  it("carries the notes folder, but never on a sub-agent's call", () => {
    expect(toolContextFor(request({ notesRoot: '/notes' })).notesRoot).toBe('/notes');
    expect(toolContextFor(request({ notesRoot: '/notes', subagent: { callId: 'c1', label: 'Helper', parentProfileId: 'profile-1' } }))).not.toHaveProperty('notesRoot');
  });

  it("scopes a sub-agent's calls to the parent reply's profile, not the one it runs as", () => {
    const ctx = toolContextFor(request({ profile: { id: 'profile-b' } as ResolvedProfile, subagent: { callId: 'c1', label: 'Helper', parentProfileId: 'profile-a', profileName: 'B' } }));
    expect(ctx.profileId).toBe('profile-a');
  });

  // Integration: thread cards and sub-agents each made this function. Every
  // field either needs is in one context, so a sub-agent's call can't lose the
  // plan gate or the unattended flag, nor a planned turn its sub-agent host.
  // `live`, `library`, `ownFolders` and `setupApproved` are left out: only OtherBenchToolProvider sets them. So is
  // `shownSubagent`: only the Claude Code engine's approval gate sets it, and `closedFolders` and `codexAuto`: only the Codex engine.
  it('carries every field at once: plan gate, unattended, folders, call id, sub-agent host and tag', () => {
    const plan = createPlanGate();
    const host: SubagentHost = { run: async () => 'ok' };
    const folders = [{ root: '/x', access: 'read' }] as never;
    const call = new AbortController().signal;
    const subagent = { callId: 'c1', label: 'Helper', parentProfileId: 'profile-a', profileName: 'B' };
    const req = request({ profile: { id: 'profile-b' } as ResolvedProfile, folders, plan, unattended: true, autoMode: true, subagents: host, subagent, incognito: { closedFolders: ['/ws/notes'] } });
    // `job` is left out too: it turns `unattendedAuto` off, so the two never come together (permissions-job.test.ts).
    // So is `guided`, for the same reason (its own test below), and `notesRoot` and `skills`, which a sub-agent's call never has.
    const expected: Required<Omit<ToolContext, 'live' | 'library' | 'setupApproved' | 'setupWrote' | 'shellCwd' | 'shownSubagent' | 'closedFolders' | 'ownFolders' | 'codexAuto' | 'job' | 'guided' | 'notesRoot' | 'skills'>> = {
      chatId: 'chat-1',
      messageId: 'reply-1',
      profileId: 'profile-a',
      workspaceRoot: '/ws',
      folders,
      plan,
      unattended: true,
      unattendedAuto: true,
      signal: call,
      toolCallId: 'call-9',
      subagents: host,
      subagent,
      closedNotes: ['/ws/notes'],
    };
    const ctx = toolContextFor(req, call, 'call-9');
    expect(ctx).toEqual(expected);
    // The same gate object, not a copy: approving the plan must reach every call made after it.
    expect(ctx.plan).toBe(plan);
    expect(ctx).not.toHaveProperty('live');
  });

  it("adds the folders of skills loaded so far, but never to a sub-agent's call", () => {
    const own = [{ root: '/x', access: 'read' as const }];
    const loaded: ResolvedFolder[] = [];
    const skills = { names: [], projectNames: new Set<string>(), off: new Set<string>(), tools: [], open: () => 'added' as const, folders: () => loaded };
    const req = request({ folders: own, skills });
    expect(toolContextFor(req).folders).toEqual(own);
    loaded.push({ root: '/lib/a', access: 'read', skill: true });
    expect(toolContextFor(req)).toMatchObject({ skills, folders: [...own, ...loaded] });
    const sub = toolContextFor({ ...req, subagent: { callId: 'c1', label: 'Helper', parentProfileId: 'profile-1' } });
    expect(sub.folders).toEqual(own);
    expect(sub).not.toHaveProperty('skills');
  });

  it('leaves out an empty folder list', () => {
    expect(toolContextFor(request({ folders: [] }))).not.toHaveProperty('folders');
  });
});
