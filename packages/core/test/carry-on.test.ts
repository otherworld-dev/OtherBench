import { describe, expect, it } from 'vitest';
import { CARRY_ON_KINDS, carryOnPrompt, carryOnTargets, engineProfiles } from '../src/domain/engine-traits.js';
import type { Connection, ConnectionKind, Profile } from '../src/types/config.js';
import type { CanonMessage } from '../src/types/messages.js';

const conn = (id: string, kind: ConnectionKind, over: Partial<Connection> = {}): Connection => ({
  id, name: id, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null, ...over,
});
const prof = (id: string, connectionId: string, over: Partial<Profile> = {}): Profile => ({
  id, name: id, description: null, colour: null, connectionId, modelId: 'm', systemPrompt: null, params: {},
  toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null, ...over,
});
const failedOn = (connectionId: string, over: Partial<CanonMessage> = {}): CanonMessage => ({
  id: 'a1', chatId: 'c', parentId: 'u1', role: 'assistant', parts: [], status: 'error', error: { kind: 'rate_limit', message: 'x', retryable: true },
  producedBy: { profileId: 'p', profileName: 'P', connectionId, modelId: 'm' }, createdAt: 1, ...over,
});

const connections = [conn('mock', 'mock'), conn('cc', 'claude_code'), conn('gem', 'google'), conn('oa', 'openai'), conn('pc', 'ollama', { availability: 'here' })];
const profiles = [prof('misc', 'mock'), prof('claude', 'cc'), prof('flash', 'gem'), prof('pro', 'gem'), prof('gpt', 'oa'), prof('llama', 'pc')];
const targets = (over: Partial<Parameters<typeof carryOnTargets>[0]> = {}): string[] =>
  carryOnTargets({ failed: failedOn('cc'), profiles, connections, defaults: {}, selfNodeId: 'here', ...over }).map((t) => `${t.group}:${t.profile.id}`);

describe('carryOnTargets', () => {
  it("offers one profile for each AI but the failed reply's, the first of each, with Other last", () => {
    expect(targets()).toEqual(['gemini:flash', 'openai:gpt', 'local:llama', 'other:misc']);
    expect(targets({ failed: failedOn('gem') })).toEqual(['claude:claude', 'openai:gpt', 'local:llama', 'other:misc']);
  });

  it('uses the default set for a group', () => {
    expect(targets({ defaults: { gemini: 'pro' } })).toContain('gemini:pro');
  });

  it("falls back to the first profile when the default is gone, archived, unusable or another group's", () => {
    const bad = [...profiles, prof('old', 'gem', { archivedAt: 5 }), prof('broken', 'gem-bad'), prof('far', 'gem-far')];
    const conns = [...connections, conn('gem-bad', 'google', { status: 'error' }), conn('gem-far', 'google', { availability: 'elsewhere' })];
    for (const gemini of ['deleted', 'old', 'broken', 'far', 'gpt']) {
      expect(targets({ profiles: bad, connections: conns, defaults: { gemini } })).toEqual(targets());
    }
    // A damaged stored value.
    for (const defaults of [null, 'x', { gemini: 7 }]) expect(targets({ defaults: defaults as never })).toEqual(targets());
  });

  it("leaves out a connection that failed its test, isn't usable on this machine or is gone, and a group with nothing left", () => {
    const conns = connections.map((c) => (c.id === 'oa' ? { ...c, status: 'error' as const } : c)).filter((c) => c.id !== 'gem');
    expect(targets({ connections: conns, selfNodeId: 'other-pc' })).toEqual(['other:misc']);
  });

  it('never offers an image generator, or a kind this build does not know', () => {
    const conns = [conn('cc', 'claude_code'), conn('img', 'comfyui'), conn('new', 'something_new' as ConnectionKind)];
    expect(targets({ connections: conns, profiles: [prof('a', 'img'), prof('b', 'new')] })).toEqual([]);
  });

  it('knows a Claude login reply whose connection is gone, and offers every group for any other', () => {
    const meta = { engine: 'claude_code' as const, sessionId: 's', backend: 'claude:vh', cwd: '/w' };
    expect(targets({ failed: failedOn('gone', { engineMeta: meta }) })).not.toContain('claude:claude');
    expect(targets({ failed: failedOn('gone') })).toHaveLength(5);
  });
});

describe('engineProfiles', () => {
  it('groups the profiles usable on this machine, a connection that failed its test included', () => {
    const conns = connections.map((c) => (c.id === 'gem' ? { ...c, status: 'error' as const } : c));
    const groups = engineProfiles({ profiles, connections: conns, selfNodeId: 'other-pc' });
    expect(groups.map((g) => [g.group, g.profiles.map((p) => p.id)])).toEqual([['claude', ['claude']], ['gemini', ['flash', 'pro']], ['openai', ['gpt']], ['other', ['misc']]]);
  });
});

it('carries on after a limit, a sign-in problem, service trouble or a refusal', () => {
  expect([...CARRY_ON_KINDS]).toEqual(['rate_limit', 'auth', 'transient', 'content_filter']);
});

it('says what to carry on from, and as whom', () => {
  expect(carryOnPrompt('Claude', 'Gemini Pro')).toBe(
    "[OtherBench] Carry on from where this stopped. The last reply, by Claude, was cut off, and you're now answering as Gemini Pro. Don't start over: check what's already been done (files changed, commands run) first."
  );
});
