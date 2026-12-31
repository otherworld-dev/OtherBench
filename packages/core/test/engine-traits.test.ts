import { describe, expect, it } from 'vitest';
import { ENGINE_GROUP_NAMES, engineGroup, engineOfMessage, engineProfiles, engineTraits, usesClaudeLogin } from '../src/domain/engine-traits.js';
import type { ConnectionKind, Profile } from '../src/types/config.js';
import type { CanonMessage } from '../src/types/messages.js';

const userMessage = (): CanonMessage => ({ id: 'u1', chatId: 'c', parentId: null, role: 'user', parts: [], status: 'complete', error: null, producedBy: null, createdAt: 1 });

function reply({ engineMeta, connectionId }: { engineMeta: CanonMessage['engineMeta']; connectionId: string }): CanonMessage {
  return {
    ...userMessage(),
    id: 'a1',
    role: 'assistant',
    status: 'error',
    producedBy: { profileId: 'p', profileName: 'P', connectionId, modelId: 'm' },
    ...(engineMeta ? { engineMeta } : {}),
  };
}

const API_KINDS = ['anthropic', 'openai', 'openai_compatible', 'google', 'ollama', 'lmstudio', 'mock'] as const;
const GENERATION = ['comfyui', 'a1111', 'openai_images'] as const;

describe('engineTraits', () => {
  it('gives every kind a row', () => {
    expect(engineTraits({ kind: 'claude_code' })).toMatchObject({ engine: 'claude_code', runsOwnTools: true, keepsSessions: true, compactsItself: true, readsProjectFiles: true });
    for (const kind of API_KINDS) expect(engineTraits({ kind })).toMatchObject({ engine: 'api', runsOwnTools: false, keepsSessions: false, offersAuto: false, compactsItself: false });
  });

  it('runs Codex on its own engine, taking the tools it is handed', () => {
    expect(engineTraits({ kind: 'codex' })).toEqual({
      engine: 'codex',
      runsOwnTools: true,
      keepsSessions: true,
      compactsItself: true,
      offersEffort: true,
      takesListedTools: true,
      takesMidReplyMessages: true,
      offersAuto: true,
      readsProjectFiles: false,
      mayRunJobs: false,
      mayRunGuidedChats: false,
      writesHandovers: true,
    });
    expect(engineGroup({ kind: 'codex', baseUrl: null })).toBe('codex');
  });

  it('hands listed tools to the API engines and Codex, not to Claude Code', () => {
    for (const kind of API_KINDS) expect(engineTraits({ kind }).takesListedTools).toBe(true);
    expect(engineTraits({ kind: 'claude_code' }).takesListedTools).toBe(false);
  });

  it('lets the engines that keep a session write a handover, and no model API', () => {
    expect(engineTraits({ kind: 'claude_code' }).writesHandovers).toBe(true);
    expect(engineTraits({ kind: 'codex' }).writesHandovers).toBe(true);
    for (const kind of API_KINDS) expect(engineTraits({ kind }).writesHandovers).toBe(false);
  });

  it('switches nothing on for a generation connection', () => {
    for (const kind of GENERATION) {
      const { engine, ...flags } = engineTraits({ kind });
      expect(engine).toBe('api');
      expect(Object.values(flags).every((v) => v === false)).toBe(true);
    }
  });

  // A connection synced from a paired machine running a newer version.
  it('switches nothing on for a kind it does not know', () => {
    for (const kind of ['something_new', 'toString']) {
      const { engine, ...flags } = engineTraits({ kind: kind as ConnectionKind });
      expect(engine).toBe('api');
      expect(Object.keys(flags)).toHaveLength(11);
      expect(Object.values(flags).every((v) => v === false)).toBe(true);
      expect(engineGroup({ kind: kind as ConnectionKind, baseUrl: null })).toBe('other');
      expect(engineGroup({ kind: kind as ConnectionKind, baseUrl: 'http://127.0.0.1:1234' })).toBe('other');
    }
  });
});

describe('engineProfiles', () => {
  it('leaves out a profile whose connection kind this build does not know', () => {
    const connection = (id: string, kind: string) => ({ id, name: id, kind: kind as ConnectionKind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown' as const, statusMessage: null, checkedAt: null });
    const profile = (id: string) => ({ id, connectionId: id, archivedAt: null }) as Profile;
    const listed = engineProfiles({ profiles: [profile('new'), profile('cx')], connections: [connection('new', 'something_new'), connection('cx', 'codex')], selfNodeId: 'n' });
    expect(listed.map((g) => [g.group, g.profiles.map((p) => p.id)])).toEqual([['codex', ['cx']]]);
  });
});

describe('usesClaudeLogin', () => {
  it('is Claude Code with no endpoint', () => {
    expect(usesClaudeLogin({ kind: 'claude_code', baseUrl: null })).toBe(true);
    expect(usesClaudeLogin({ kind: 'claude_code', baseUrl: '' })).toBe(true);
    expect(usesClaudeLogin({ kind: 'claude_code', baseUrl: 'http://127.0.0.1:1234' })).toBe(false);
    expect(usesClaudeLogin({ kind: 'anthropic', baseUrl: null })).toBe(false);
  });
});

describe('engineGroup', () => {
  const g = (kind: ConnectionKind, baseUrl: string | null = null) => engineGroup({ kind, baseUrl });

  it('groups by who runs it', () => {
    expect([g('claude_code'), g('anthropic'), g('google'), g('openai')]).toEqual(['claude', 'claude', 'gemini', 'openai']);
    expect([g('ollama'), g('lmstudio'), g('claude_code', 'http://127.0.0.1:1234'), g('openai_compatible', 'http://192.168.5.9:8080/v1')]).toEqual(['local', 'local', 'local', 'local']);
    expect([g('openai_compatible', 'https://openrouter.ai/api/v1'), g('claude_code', 'https://example.com'), g('mock')]).toEqual(['other', 'other', 'other']);
  });

  it('reads an IPv6 address by whether it is public', () => {
    expect(g('openai_compatible', 'http://[::1]:8080/v1')).toBe('local');
    expect(g('openai_compatible', 'http://[2606:4700:4700::1111]/v1')).toBe('other');
  });

  it('does not throw on a base URL that cannot be parsed', () => {
    expect(g('openai_compatible', 'not a url')).toBe('other');
    expect(g('claude_code', 'http://')).toBe('other');
  });

  it('never calls a generation connection local', () => {
    expect(g('comfyui', 'http://127.0.0.1:8188')).toBe('other');
  });

  it('names every group', () => {
    expect(ENGINE_GROUP_NAMES).toEqual({ claude: 'Claude', codex: 'Codex', gemini: 'Gemini', openai: 'OpenAI', local: 'Local', other: 'Other' });
  });
});

describe('engineOfMessage', () => {
  it('knows the engine of a reply that failed before its session began', () => {
    expect(engineOfMessage(reply({ engineMeta: undefined, connectionId: 'c1' }), () => 'claude_code')).toBe('claude_code');
    expect(engineOfMessage(reply({ engineMeta: undefined, connectionId: 'gone' }), () => null)).toBeNull();
    expect(engineOfMessage(userMessage(), () => 'claude_code')).toBeNull();
  });

  it('takes a session over what the connection is now', () => {
    const meta = { engine: 'claude_code' as const, sessionId: 's', backend: 'claude', cwd: '/w' };
    expect(engineOfMessage(reply({ engineMeta: meta, connectionId: 'c1' }), () => 'openai')).toBe('claude_code');
  });
});
