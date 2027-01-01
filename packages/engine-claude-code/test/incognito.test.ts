import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolContext } from '@otherbench/core/ports/tool-provider.js';
import type { Connection, ResolvedProfile, ToolPolicy } from '@otherbench/core/types/config.js';
import { createGate } from '../src/approval.js';
import type { ClaudeCodeEngineDeps } from '../src/deps.js';
import { processOptions, SECRET_DENY_RULES } from '../src/process-options.js';
import { settingsRules } from '../src/settings-deny.js';
import { claudeGlobalFiles, claudeSkillFolders } from '../src/skill-folders.js';

/** An app's incognito chat on Claude Code (docs/features/incognito-chat.md). */
let dir: string;
let ws: string;
let config: string;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-ccincog-')));
  ws = join(dir, 'ws');
  config = join(dir, 'config');
  for (const d of [join(ws, '.claude', 'memory'), join(config, 'skills')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ws, '.claude', 'memory', 'MEMORY.md'), 'x');
  writeFileSync(join(config, 'CLAUDE.md'), 'x');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deny = (file: string, rules: unknown): void => writeFileSync(file, JSON.stringify({ permissions: { deny: rules }, hooks: { Stop: [] } }));
const collect = (): string[] => settingsRules({ configDir: config, workspaceRoot: ws }).deny;
const posix = (path: string): string => `/${path.replaceAll('\\', '/').replace(/^(\w):/, (_, d: string) => `/${d.toLowerCase()}`)}`.replace(/^\/{2,}/, '//');

describe('settingsRules', () => {
  it("joins the user's, the folder's and its local settings' deny rules, each once; none there gives none", () => {
    expect(collect()).toEqual([]);
    deny(join(config, 'settings.json'), ['Bash(git push --force:*)', 'Read(**/.env)']);
    deny(join(ws, '.claude', 'settings.json'), ['Read(./.env)', 'Read(**/.env)']);
    deny(join(ws, '.claude', 'settings.local.json'), ['WebFetch']);
    expect(collect()).toEqual(['Bash(git push --force:*)', 'Read(**/.env)', 'Read(./.env)', 'WebFetch']);
  });

  it('keeps a rule that starts from its settings folder meaning that folder, and changes no other', () => {
    deny(join(config, 'settings.json'), ['Read(/private/**)', 'Read(//c/x/**)', 'Read(~/y/**)', 'Bash(/bin/rm:*)']);
    deny(join(ws, '.claude', 'settings.json'), ['Edit(/dist/**)']);
    expect(collect()).toEqual([`Read(${posix(config)}/private/**)`, 'Read(//c/x/**)', 'Read(~/y/**)', 'Bash(/bin/rm:*)', `Edit(${posix(ws)}/dist/**)`]);
  });

  it('joins the rules that ask first in the same way', () => {
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(git push:*)', 'Edit(/x/**)'] } }));
    writeFileSync(join(ws, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: ['Bash(git push:*)'], deny: ['WebFetch'] } }));
    expect(settingsRules({ configDir: config, workspaceRoot: ws })).toEqual({ deny: ['WebFetch'], ask: ['Bash(git push:*)', `Edit(${posix(config)}/x/**)`] });
    writeFileSync(join(config, 'settings.json'), '{"permissions":{"ask":"Bash"}}');
    expect(collect).toThrow('settings.json');
  });

  it("refuses settings that turn on Claude Code's sandbox, which would be lost, and not ones that leave it off", () => {
    const file = join(ws, '.claude', 'settings.json');
    for (const sandbox of [{ enabled: true }, { enabled: 'yes' }, true]) {
      writeFileSync(file, JSON.stringify({ sandbox }));
      expect(collect, JSON.stringify(sandbox)).toThrow(file);
    }
    for (const sandbox of [{ enabled: false }, {}]) {
      writeFileSync(file, JSON.stringify({ sandbox }));
      expect(collect()).toEqual([]);
    }
  });

  it('refuses a file whose rules it can not read, naming it', () => {
    const file = join(ws, '.claude', 'settings.json');
    for (const text of ['{ "permissions": ', '[]', '{"permissions":[]}', '{"permissions":{"deny":"Bash"}}', '{"permissions":{"deny":[1]}}']) {
      writeFileSync(file, text);
      expect(collect, text).toThrow(file);
    }
    writeFileSync(file, '\uFEFF{"permissions":{"deny":["WebFetch"]}}');
    expect(collect()).toEqual(['WebFetch']);
  });
});

const conn: Connection = { id: 'c', name: 'CC', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null };
const policy: ToolPolicy = { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'always_ask', agentUserSettings: true };
const profile = (): ResolvedProfile => ({ id: 'p', name: 'P', description: null, colour: null, connectionId: 'c', modelId: 'sonnet', systemPrompt: 'PROFILE', params: {}, toolPolicy: policy, isDefault: false, archivedAt: null, connection: conn, apiKey: null, model: null });
const closed = (): string[] => [join(ws, '.claude', 'memory'), join(ws, '.agents', 'memory'), join(config, 'projects', 'x')];
const request = (o: Partial<EngineRequest> = {}): EngineRequest => ({ profile: profile(), messages: [], tools: [], signal: new AbortController().signal, chatId: 'chat', messageId: 'm1', workspaceRoot: ws, latestMessageForSession: () => null, ...o });
const deps = (): ClaudeCodeEngineDeps => ({ baseEnv: { CLAUDE_CONFIG_DIR: config } }) as unknown as ClaudeCodeEngineDeps;

describe("an app's incognito chat's process", () => {
  it('loads no settings, CLAUDE.md, MCP config or memory, whatever the profile says, and keeps what they deny', () => {
    deny(join(config, 'settings.json'), ['Bash(git push --force:*)']);
    writeFileSync(join(ws, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: ['Bash(npm publish:*)'] } }));
    const options = processOptions(deps(), request({ incognito: { closedFolders: closed() } }), ws, true, false);
    expect(options).toMatchObject({ cwd: ws, settingSources: [], strictMcpConfig: true, permissionMode: 'auto', settings: { autoMemoryEnabled: false }, systemPrompt: { preset: 'claude_code', append: expect.stringContaining('PROFILE') as string } });
    expect(options.env!['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
    expect(options.tools).toBeUndefined();
    const rules = (options.settings as { permissions: { deny: string[] } }).permissions.deny;
    expect((options.settings as { permissions: { ask?: string[] } }).permissions.ask).toEqual(['Bash(npm publish:*)']);
    expect(rules).toEqual(expect.arrayContaining([...SECRET_DENY_RULES, 'Bash(git push --force:*)', 'Read(**/.claude/memory/**)', 'Edit(**/.claude/memory/**)', 'Read(**/.agents/memory/**)']));
  });

  it("doesn't start when the rules can't be read", () => {
    writeFileSync(join(ws, '.claude', 'settings.local.json'), '{');
    expect(() => processOptions(deps(), request({ incognito: { closedFolders: [] } }), ws, false, false)).toThrow('settings.local.json');
  });

  it('while an ordinary chat loads them as before (the control)', () => {
    writeFileSync(join(ws, '.claude', 'settings.local.json'), '{');
    const options = processOptions(deps(), request(), ws, false, false);
    expect(options.settingSources).toEqual(['user', 'project', 'local']);
    expect(options.settings).not.toHaveProperty('autoMemoryEnabled');
  });
});

describe("an app's incognito chat's gate", () => {
  const gate = (over: Partial<ToolContext>, autoMode = false) => {
    const env = { CLAUDE_CONFIG_DIR: config };
    const requestApproval = vi.fn(async () => ({ allowed: true as const, grantedBy: 'policy' as const }));
    const ctx: ToolContext = { chatId: 'chat', messageId: 'm1', profileId: 'p', workspaceRoot: ws, signal: new AbortController().signal, ...over };
    return createGate({ approvals: { requestApproval } as never, policy, ctx, autoMode, claudeFolders: [...claudeSkillFolders(env, ws), ...claudeGlobalFiles(env, ws)] });
  };
  const memory = (): string => join(ws, '.claude', 'memory', 'MEMORY.md');
  const calls = (): [string, Record<string, unknown>][] => [
    ['Read', { file_path: memory() }],
    ['Edit', { file_path: memory(), old_string: 'x', new_string: 'y' }],
    ['Write', { file_path: join(ws, '.agents', 'memory', 'new.md'), content: 'x' }],
    ['Glob', { pattern: '*.md', path: join(ws, '.claude', 'memory') }],
    ['Glob', { pattern: '.claude/memory/*.md' }],
    ['Grep', { pattern: 'x', path: join(ws, '.claude', 'memory') }],
  ];

  it('refuses every file tool in the notes, with Auto on or off, and for a helper', async () => {
    for (const auto of [false, true]) {
      for (const extra of [{}, { shownSubagent: { callId: 'c', label: 'Helper', parentProfileId: 'p' } }]) {
        for (const [name, input] of calls()) {
          const signal = new AbortController().signal;
          expect(await gate({ closedNotes: closed(), ...extra }, auto)(name, input, signal), `${name} ${JSON.stringify(input)}`).toMatchObject({ allow: false, reason: expect.stringContaining('memory notes') as string });
        }
      }
    }
    // The control: an ordinary chat may, and so may this one beside them.
    expect(await gate({})('Read', { file_path: memory() }, new AbortController().signal)).toMatchObject({ allow: true });
    writeFileSync(join(ws, 'a.ts'), 'x');
    expect(await gate({ closedNotes: closed() })('Read', { file_path: join(ws, 'a.ts') }, new AbortController().signal)).toMatchObject({ allow: true });
  });

  it("keeps it from the user's CLAUDE.md and skills", async () => {
    for (const path of [join(config, 'CLAUDE.md'), join(config, 'skills', 'x', 'SKILL.md')]) {
      const read = (ctx: Partial<ToolContext>) => gate(ctx)('Read', { file_path: path }, new AbortController().signal);
      expect(await read({ closedNotes: [] }), path).toMatchObject({ allow: false, reason: expect.stringContaining('outside') as string });
      expect(await read({}), path).toMatchObject({ allow: true });
    }
  });
});
