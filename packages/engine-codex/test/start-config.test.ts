import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import type { ResolvedFolder } from '@otherbench/core/types/workspace.js';
import type { AppServer } from '../src/app-server.js';
import { checkSandbox, startConfig, TOOLS_TOKEN_ENV, type StartConfigInput } from '../src/start-config.js';
import { readToml, type Toml } from './read-toml.js';

const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...over });

let base: string;
let work: string;
let scratch: string;
let data: string;
const folder = (...names: string[]): string => {
  const path = join(base, ...names);
  mkdirSync(path, { recursive: true });
  return path;
};
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ob-codex-config-')));
  work = folder('project');
  data = folder('data');
  scratch = folder('data', 'scratch');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function start(over: Partial<StartConfigInput> = {}) {
  const made = startConfig({
    policy: policy(),
    workspaceRoot: work,
    folders: [],
    scratch,
    secretFolders: [data],
    token: { command: 'C:\\node\\node.exe', args: ['C:\\ob\\helper.js', 'token'] },
    hook: { command: 'C:\\node\\node.exe', args: ['C:\\ob\\helper.js', 'hook'] },
    toolsUrl: 'http://127.0.0.1:5123/mcp',
    ...over,
  });
  const settings = readToml(made.config);
  const profile = (settings['permissions'] as Record<string, Toml>)['otherbench'] as { extends?: string; filesystem: Record<string, string | number>; network: unknown };
  const files = profile.filesystem;
  const writable = Object.keys(files).filter((path) => files[path] === 'write');
  return { ...made, settings, profile, files, writable };
}
const feature = (settings: Record<string, Toml>, name: string): unknown => (settings['features'] as Record<string, Toml>)[name];

/** Every profile that differs in what limits Codex. */
const EVERY = (['off', 'read', 'readwrite'] as const).flatMap((fs) =>
  [policy({ fs, shell: false }), policy({ fs, shell: true }), policy({ fs, shell: true, shellRuns: 'host' }), policy({ fs, shell: true, shellRuns: 'sandbox' })].flatMap((p) => [
    { policy: p, inFolder: true },
    { policy: p, inFolder: false },
  ])
);
const each = (check: (made: ReturnType<typeof start>) => void): void => {
  for (const { policy: p, inFolder } of EVERY) check(start({ policy: p, workspaceRoot: inFolder ? work : null, folders: [{ root: folder('extra'), access: 'readwrite' }] }));
};

describe('the profile as a sandbox', () => {
  it('files read & write, shell here: writes in the chat folders, network off, shell on', () => {
    const extra = folder('extra');
    const made = start({ folders: [{ root: extra, access: 'readwrite' }] });
    expect(made).toMatchObject({ cwd: work, shell: true });
    expect(made.profile.extends).toBe(':read-only');
    expect(made.files[work]).toBe('write');
    expect(made.files[extra]).toBe('write');
    expect(made.writable.every((path) => path.startsWith(work) || path.startsWith(extra))).toBe(true);
    expect(feature(made.settings, 'shell_tool')).toBe(true);
  });

  it('files read-only, shell here: nothing writable, shell on', () => {
    const made = start({ policy: policy({ fs: 'read' }), folders: [{ root: folder('extra'), access: 'readwrite' }] });
    expect(made).toMatchObject({ cwd: work, shell: true, writable: [] });
    expect(made.files[work]).toBe('read');
    expect(feature(made.settings, 'shell_tool')).toBe(true);
  });

  it.each([
    ['off', policy({ shell: false })],
    ["in OtherBench's sandbox", policy({ shellRuns: 'sandbox' })],
  ])('shell %s: nothing writable, only the chat folders readable, shell off', (_name, p) => {
    const made = start({ policy: p });
    expect(made).toMatchObject({ cwd: work, shell: false, writable: [] });
    expect(made.profile.extends).toBeUndefined();
    expect(made.files).toMatchObject({ ':minimal': 'read', [work]: 'read' });
    expect(feature(made.settings, 'shell_tool')).toBe(false);
  });

  it.each([
    ['files off', { policy: policy({ fs: 'off' }) }],
    ['no folder', { workspaceRoot: null }],
  ])('%s: the scratch folder, nothing writable, no chat folder readable, shell off', (_name, over) => {
    const extra = folder('extra');
    const made = start({ ...over, folders: [{ root: extra, access: 'readwrite' }] });
    expect(made).toMatchObject({ cwd: scratch, shell: false, writable: [] });
    expect(made.profile.extends).toBeUndefined();
    expect(made.files[scratch]).toBe('read');
    expect(Object.keys(made.files).some((path) => path.startsWith(work) || path.startsWith(extra))).toBe(false);
    expect(feature(made.settings, 'shell_tool')).toBe(false);
  });

  it('no combination yields full access or an unset sandbox', () => {
    each(({ config, settings, profile }) => {
      expect(settings['windows']).toEqual({ sandbox: 'mxc' });
      expect(settings['default_permissions']).toBe('otherbench');
      expect([':read-only', undefined]).toContain(profile.extends);
      expect(profile.network).toEqual({ enabled: false });
      expect(profile.filesystem[':tmpdir']).toBe('deny');
      expect(profile.filesystem['glob_scan_max_depth']).toBe(64);
      expect(config.join('\n')).not.toMatch(/danger|unelevated|bypass|sandbox_mode/i);
    });
  });
});

describe('what stays closed inside the chat folders', () => {
  it('secrets are denied in every chat folder, read-only ones included', () => {
    const extra = folder('extra');
    const { files } = start({ folders: [{ root: extra, access: 'read' }] });
    for (const root of [work, extra]) {
      expect(files[join(root, '**', '.env')]).toBe('deny');
      expect(files[join(root, '**', '.env.*')]).toBe('deny');
      expect(files[join(root, '.claude', 'certificates')]).toBe('deny');
      expect(files[join(root, '**', '.claude', 'certificates', '**')]).toBe('deny');
    }
  });

  it("an AI's setup files are read-only, bar its data folders", () => {
    const { files } = start();
    for (const name of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'CLAUDE.local.md', '.claude', '.codex', '.agents', '.mcp.json']) expect(files[join(work, name)]).toBe('read');
    for (const name of ['private', 'scratch', 'worktrees']) expect(files[join(work, '.claude', name)]).toBe('write');
    expect(files[join(work, '.codex', 'worktrees')]).toBe('write');
    expect(files[join(work, '.claude', 'memory')]).toBeUndefined();
  });

  it('git settings are read-only, since git runs programs they name', () => {
    expect(start().files[join(work, '.git')]).toBe('read');
  });

  it('a worktree inside .claude/worktrees is writable', () => {
    const tree = folder('project', '.claude', 'worktrees', 'one');
    const { files, cwd } = start({ workspaceRoot: tree });
    expect(cwd).toBe(tree);
    expect(files[tree]).toBe('write');
    expect(files[join(tree, '.claude')]).toBe('read');
  });

  it("OtherBench's data folder and the Codex home are denied", () => {
    const home = folder('codex-home');
    const { files } = start({ secretFolders: [data, home] });
    expect(files[data]).toBe('deny');
    expect(files[home]).toBe('deny');
  });
});

describe('extra folders', () => {
  const only = (f: ResolvedFolder, over: Partial<StartConfigInput> = {}) => start({ folders: [f], ...over });

  it('a read-only extra folder is never writable', () => {
    const extra = folder('project', 'vendor');
    for (const folders of [
      [{ root: extra, access: 'read' as const }],
      [{ root: extra, access: 'read' as const }, { root: extra, access: 'readwrite' as const }],
      [{ root: extra.toUpperCase(), access: 'readwrite' as const }, { root: extra, access: 'read' as const }],
    ]) {
      const { files, writable } = start({ folders });
      expect(files[extra]).toBe('read');
      expect(writable.some((path) => path.toLowerCase().startsWith(extra.toLowerCase()))).toBe(false);
    }
    expect(only({ root: work, access: 'read' }).files[work]).toBe('read');
  });

  it('a notes or skill folder is never writable', () => {
    const notes = folder('notes');
    expect(only({ root: notes, access: 'readwrite', notes: true }).files[notes]).toBe('read');
    expect(only({ root: notes, access: 'readwrite', skill: true }).files[notes]).toBe('read');
  });

  it("a folder that is part of an AI's setup is never writable, a link to one included", () => {
    const skill = folder('other', '.claude', 'skills', 'x');
    expect(only({ root: skill, access: 'readwrite' }).files[skill]).toBe('read');
    const link = join(base, 'link');
    symlinkSync(skill, link, 'junction');
    const made = only({ root: link, access: 'readwrite' });
    expect(made.files[skill]).toBe('read');
    expect(made.files[link]).toBeUndefined();
  });

  it('a git folder is never writable', () => {
    const git = folder('other', '.git');
    expect(only({ root: git, access: 'readwrite' }).files[git]).toBe('read');
  });

  it('of two rules for one folder the stricter is kept', () => {
    const kept = folder('project', '.claude', 'scratch');
    expect(start({ secretFolders: [data, kept] }).files[kept]).toBe('deny');
  });

  it('a certificates folder is denied even when it is the folder', () => {
    const certificates = folder('other', '.claude', 'certificates');
    expect(only({ root: certificates, access: 'readwrite' }).files[certificates]).toBe('deny');
  });

  it("a folder inside OtherBench's own is readable, never writable; its own folder is refused", () => {
    const inside = folder('data', 'library', 'skill');
    expect(only({ root: inside, access: 'readwrite' }).files[inside]).toBe('read');
    expect(() => only({ root: data, access: 'read' })).toThrow(/OtherBench's own/);
  });
});

describe('folder names', () => {
  it('a folder name with quotes, spaces or an equals sign is escaped', () => {
    const odd = folder("it's a = b, #1 {x}");
    const { files, cwd, config } = start({ workspaceRoot: odd });
    expect(cwd).toBe(odd);
    expect(files[odd]).toBe('write');
    // In a pattern, braces mean alternatives.
    expect(files[join(base, "it's a = b, #1 [{]x[}]", '**', '.env')]).toBe('deny');
    // Codex splits a -c at its first `=`, and the name before it at every dot.
    for (const entry of config) expect(entry.split('=')[0]).toMatch(/^[A-Za-z0-9_.]+$/);
  });

  it('text is escaped as TOML', () => {
    const { settings } = start({ token: { command: 'C:\\a "b"\\n.exe', args: ['tab\there', 'del\u007f', 'line\nend', 'é'] } });
    const provider = (settings['model_providers'] as Record<string, Record<string, Toml>>)['openai_chatgpt_plan'];
    expect(provider?.['auth']).toMatchObject({ command: 'C:\\a "b"\\n.exe', args: ['tab\there', 'del\u007f', 'line\nend', 'é'] });
    expect(() => start({ token: { command: 'x', args: ['\ud800'] } })).toThrow();
  });

  it('refuses a folder Codex cannot limit itself to', () => {
    expect(() => start({ workspaceRoot: folder('a [b]') })).toThrow(/\[/);
    expect(() => start({ workspaceRoot: 'C:\\' })).toThrow(/whole drive/);
    expect(() => start({ workspaceRoot: '\\\\server\\share\\x' })).toThrow(/drive letter/);
    expect(() => start({ workspaceRoot: join(base, 'gone') })).toThrow(/could not be opened/);
  });

  it('refuses a writable folder that holds the program checking Codex', () => {
    const hook = { command: 'C:\\node\\node.exe', args: [join(work, 'dist', 'helper.js'), 'hook'] };
    expect(() => start({ hook })).toThrow(/runs from/);
    expect(() => start({ hook, policy: policy({ fs: 'read' }) })).not.toThrow();
  });
});

describe('the other settings', () => {
  it('unified_exec_tty is false in every combination', () => {
    each(({ settings }) => expect(feature(settings, 'unified_exec_tty')).toBe(false));
  });

  it('everything OtherBench does itself, or does not check, is off', () => {
    each(({ settings }) => {
      for (const name of ['plugins', 'remote_plugin', 'apps', 'memories', 'multi_agent', 'multi_agent_v2', 'goals', 'sleep_tool', 'image_generation', 'browser_use', 'computer_use', 'daemon_auto_start', 'daemon_updates']) {
        expect(feature(settings, name), name).toBe(false);
      }
      expect(settings).toMatchObject({ web_search: 'disabled', project_doc_max_bytes: 0, check_for_update_on_startup: false, analytics: { enabled: false }, feedback: { enabled: false }, agents: { enabled: false } });
    });
  });

  it("the folder's own .codex settings are never loaded", () => {
    const { settings } = start();
    expect(settings['projects']).toEqual({ [work]: { trust_level: 'untrusted' }, [work.toLowerCase()]: { trust_level: 'untrusted' } });
    expect(settings['project_root_markers']).toEqual([]);
  });

  it('shell_environment_policy passes no OtherBench, OpenAI or token name to commands', () => {
    const { settings } = start();
    const { exclude, ignore_default_excludes } = settings['shell_environment_policy'] as { exclude: string[]; ignore_default_excludes: boolean };
    expect(ignore_default_excludes).toBe(false);
    const hidden = (name: string): boolean => exclude.some((glob) => new RegExp(`^${glob.replaceAll('*', '.*')}$`, 'i').test(name));
    for (const name of [TOOLS_TOKEN_ENV, 'OTHERBENCH_HOOK', 'OPENAI_API_KEY', 'openai_x', 'CODEX_HOME', 'ACCESS_TOKEN', 'My_Secret', 'HTTPS_PROXY', 'ANTHROPIC_API_KEY', 'CLAUDE_X']) expect(hidden(name), name).toBe(true);
    for (const name of ['PATH', 'SystemRoot', 'TEMP', 'USERPROFILE']) expect(hidden(name), name).toBe(false);
  });

  it('the token comes from the helper and goes to OpenAI only', () => {
    const { settings } = start();
    expect(settings['model_provider']).toBe('openai_chatgpt_plan');
    expect(settings['model_providers']).toEqual({
      openai_chatgpt_plan: {
        name: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        wire_api: 'responses',
        requires_openai_auth: false,
        supports_websockets: false,
        auth: { command: 'C:\\node\\node.exe', args: ['C:\\ob\\helper.js', 'token'], timeout_ms: 10_000, refresh_interval_ms: 300_000 },
      },
    });
  });

  it('every call goes to the hook, which blocks when it fails', () => {
    const { settings } = start({ hook: { command: 'C:\\Program Files\\node.exe', args: ['C:\\ob\\helper.js', 'hook'] } });
    expect(settings['hooks']).toEqual({ PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '"C:/Program Files/node.exe" C:/ob/helper.js hook', timeout: 3600, onFailure: 'block' }] }] });
    expect(() => start({ hook: { command: 'C:\\100%\\node.exe', args: [] } })).toThrow();
  });

  it("OtherBench's tools are reached by the name of a variable, never its value", () => {
    expect(start().settings['mcp_servers']).toEqual({
      otherbench: { url: 'http://127.0.0.1:5123/mcp', bearer_token_env_var: TOOLS_TOKEN_ENV, tool_timeout_sec: 21_600, default_tools_approval_mode: 'approve' },
    });
  });
});

describe('checkSandbox', () => {
  const answering = (answer: () => Promise<unknown>) => ({ request: answer }) as unknown as AppServer;

  it('passes when ready', async () => {
    await expect(checkSandbox(answering(async () => ({ status: 'ready' })))).resolves.toBeUndefined();
  });

  it.each([
    ['notConfigured', /isn't set up/],
    ['updateRequired', /Windows Update/],
    ['somethingNew', /somethingNew/],
  ])('%s refuses with a reason', async (status, reason) => {
    await expect(checkSandbox(answering(async () => ({ status })))).rejects.toThrow(reason);
  });

  it('refuses an answer it cannot read, or none', async () => {
    await expect(checkSandbox(answering(async () => null))).rejects.toThrow(/sandbox/);
    await expect(checkSandbox(answering(() => Promise.reject(new Error('Codex stopped'))))).rejects.toThrow(/Codex stopped/);
  });
});
