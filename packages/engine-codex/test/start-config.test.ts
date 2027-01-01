import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import type { ResolvedFolder } from '@otherbench/core/types/workspace.js';
import { CodexRequestError, type AppServer } from '../src/app-server.js';
import { checkSandbox, startConfig, TOOLS_SERVER_NAME, TOOLS_TOKEN_ENV, type StartConfigInput } from '../src/start-config.js';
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
    closedFolders: [],
    token: { command: 'C:\\node\\node.exe', args: ['C:\\ob\\helper.js', 'token'] },
    hook: { command: 'C:\\node\\node.exe', args: ['C:\\ob\\helper.js', 'hook'] },
    toolsUrl: 'http://127.0.0.1:5123/mcp',
    web: false,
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

  it('no shell reads the user\'s profile scripts, and no skill of Codex\'s own is offered', () => {
    each(({ settings }) => {
      expect(settings['allow_login_shell']).toBe(false);
      expect(settings['skills']).toEqual({ include_instructions: false, bundled: { enabled: false } });
    });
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

describe("the folders an incognito chat keeps closed", () => {
  const ours = () => [join(work, '.claude', 'memory'), join(work, '.agents', 'memory'), join(base, 'claude', 'projects', 'work')];

  it('are closed to commands, there or not, with the rest of the chat folder as it was', () => {
    folder('project', '.claude', 'memory');
    const plain = start();
    const made = start({ closedFolders: ours() });
    for (const path of ours()) expect(made.files[path]).toBe('deny');
    expect(made.writable).toEqual(plain.writable);
    expect(Object.keys(made.files).filter((path) => !(path in plain.files)).sort()).toEqual(ours().sort());
  });

  it('are not opened again by the folders in .claude that hold no setup', () => {
    const notes = join(work, '.claude', 'private');
    expect(start().files[notes]).toBe('write');
    expect(start({ closedFolders: [notes] }).files[notes]).toBe('deny');
  });

  it('are closed where a link to one leads', () => {
    const real = folder('elsewhere', 'notes');
    const link = join(folder('project', '.agents'), 'memory');
    symlinkSync(real, link, 'junction');
    expect(start({ closedFolders: [link] }).files[real]).toBe('deny');
  });

  it("refuse to start when a rule can't name one, which would leave it open", () => {
    const odd = folder('notes [1]');
    for (const over of [{ closedFolders: [odd] }, { closedFolders: [join(base, 'not*there')] }, { secretFolders: [data, odd] }]) expect(() => start(over), JSON.stringify(over)).toThrow(/can't keep ".*" closed/);
    expect(() => start({ closedFolders: ['\\\\host.invalid\\share\\notes'] })).toThrow(/can't keep ".*" closed/);
  });

  it('change nothing else of how Codex starts', () => {
    const rest = ({ config }: { config: string[] }) => config.filter((entry) => !entry.startsWith('permissions'));
    expect(rest(start({ closedFolders: ours() }))).toEqual(rest(start()));
  });
});

describe('links and .claude folders', () => {
  const link = (target: string, ...names: string[]): string => {
    const path = join(work, ...names);
    symlinkSync(target, path, 'junction');
    return path;
  };

  it.each(['private', 'scratch', 'worktrees'])('a .claude/%s that is a link gets no write rule, nor does its target', (name) => {
    folder('project', '.claude');
    const outside = folder('outside');
    const data = link(outside, '.claude', name);
    const { files } = start();
    expect(files[data]).toBeUndefined();
    expect(files[outside]).toBeUndefined();
    expect(files[join(work, '.claude')]).toBe('read');
  });

  it('a link that leads nowhere gets no write rule', () => {
    folder('project', '.claude');
    const gone = folder('gone');
    const data = link(gone, '.claude', 'private');
    rmSync(gone, { recursive: true });
    expect(start().files[data]).toBeUndefined();
  });

  it('a data folder inside a secret or read-only folder gets no write rule', () => {
    const inner = folder('project', '.claude', 'worktrees');
    expect(start({ secretFolders: [data, join(work, '.claude')] }).writable).toEqual([work, join(work, '.codex', 'worktrees')]);
    expect(start({ folders: [{ root: join(work, '.claude'), access: 'read' }] }).files[inner]).toBeUndefined();
  });

  it('refuses a setup name that is a link, wherever it leads: a rule holds for the target, and a command can replace the link', () => {
    const gone = folder('gone');
    for (const [name, target] of [['.agents', folder('project', 'dotfiles')], ['.codex', folder('outside')], ['.claude', gone]] as const) {
      const path = link(target, name);
      if (target === gone) rmSync(gone, { recursive: true });
      expect(() => start()).toThrow(`"${path}" is a link`);
      expect(() => start({ policy: policy({ fs: 'read' }) })).not.toThrow();
      rmSync(path);
    }
    expect(() => start()).not.toThrow();
  });

  it('a chat folder that is a link inside a writable one is read-only: a command could have put it there', () => {
    const outside = folder('outside');
    const linked = { root: link(outside, 'mine'), access: 'readwrite' as const };
    expect(start({ folders: [linked] }).files[outside]).toBe('read');
    expect(start({ workspaceRoot: folder('elsewhere'), folders: [linked] }).files[outside]).toBe('write');
  });

  it("a folder given through the workspace's own link stays writable", () => {
    const linked = join(base, 'L');
    symlinkSync(work, linked, 'junction');
    const sub = folder('project', 'sub');
    const { files } = start({ workspaceRoot: linked, folders: [{ root: join(linked, 'sub'), access: 'readwrite' }] });
    expect(files[work]).toBe('write');
    expect(files[sub]).toBe('write');
  });

  it('a link at any step through a writable folder makes the folder it ends at read-only', () => {
    const outside = folder('outside');
    const deep = folder('outside', 'deep');
    link(outside, 'mine');
    const first = join(base, 'first');
    symlinkSync(join(work, 'mine'), first, 'junction');
    expect(start({ folders: [{ root: first, access: 'readwrite' }] }).files[outside]).toBe('read');
    expect(start({ folders: [{ root: join(first, 'deep'), access: 'readwrite' }] }).files[deep]).toBe('read');
    expect(start({ folders: [{ root: join(work, 'mine', 'deep'), access: 'readwrite' }] }).files[deep]).toBe('read');
    // The same links, but through nothing a command could change.
    expect(start({ workspaceRoot: folder('elsewhere'), folders: [{ root: first, access: 'readwrite' }] }).files[outside]).toBe('write');
  });

  it('follows a link to a drive that is not there', () => {
    folder('project', '.claude');
    link('B:\\nowhere\\at all', '.claude', 'certificates');
    expect(start().files['B:\\nowhere\\at all']).toBe('deny');
  });

  it("what a folder is counts by each step of its links, not only by where it ends", () => {
    const plain = folder('plain');
    folder('repo', '.claude', 'certificates');
    folder('repo', '.claude', 'skills');
    const asSetup = join(base, 'repo', '.claude', 'skills', 'x');
    symlinkSync(plain, asSetup, 'junction');
    expect(start({ folders: [{ root: asSetup, access: 'readwrite' }] }).files[plain]).toBe('read');
    const asSecret = join(base, 'repo', '.claude', 'certificates', 'x');
    symlinkSync(plain, asSecret, 'junction');
    expect(start({ folders: [{ root: asSecret, access: 'read' }] }).files[plain]).toBe('deny');
  });

  it.runIf(process.platform === 'win32')('a link given through a drive letter that stands for a folder is seen', () => {
    const outside = folder('outside');
    link(outside, 'mine');
    const drive = ['Q:', 'R:', 'U:', 'V:'].find((letter) => !existsSync(`${letter}\\`))!;
    expect(spawnSync('subst', [drive, work]).status).toBe(0);
    try {
      expect(start({ folders: [{ root: `${drive}\\mine`, access: 'readwrite' }] }).files[outside]).toBe('read');
    } finally {
      spawnSync('subst', [drive, '/D']);
    }
  });

  it('certificates are denied by the path as given, and where they really are', () => {
    const real = folder('store', 'one');
    const setup = folder('repo', '.claude');
    symlinkSync(real, join(setup, 'tree'), 'junction');
    const kept = folder('kept');
    symlinkSync(kept, join(setup, 'certificates'), 'junction');
    const { files } = start({ folders: [{ root: join(setup, 'tree'), access: 'read' }] });
    expect(files[real]).toBe('read');
    expect(files[join(setup, 'certificates')]).toBe('deny');
    expect(files[kept]).toBe('deny');
    const own = folder('own');
    folder('project', '.claude');
    link(own, '.claude', 'certificates');
    expect(start().files[own]).toBe('deny');
  });

  it('certificates are denied when the folder is a .claude, in any case', () => {
    for (const [repo, name] of [['a', '.claude'], ['b', '.CLAUDE']] as const) {
      const setup = folder(repo, name);
      for (const access of ['read', 'readwrite'] as const) expect(start({ folders: [{ root: setup, access }] }).files[join(setup, 'certificates')]).toBe('deny');
    }
  });

  it("a worktree chat can't read the certificates of the repository it is in", () => {
    const tree = folder('project', '.claude', 'worktrees', 'one');
    expect(start({ workspaceRoot: tree }).files[join(work, '.claude', 'certificates')]).toBe('deny');
  });
});

describe('a protected folder that a command could move by renaming one above it', () => {
  it('is refused, naming both folders and what to do', () => {
    const ro = folder('project', 'a', 'ro');
    expect(() => start({ folders: [{ root: ro, access: 'read' }] })).toThrow(
      `Codex can't keep "${ro}" read-only while "${work}" above it can be changed. Make "${ro}" writable, give Codex a smaller folder, or use a profile with files read-only.`
    );
    const secret = folder('project', 's', 'secret');
    expect(() => start({ secretFolders: [data, secret] })).toThrow(`Codex can't keep "${secret}" closed while "${work}" above it can be changed. Give Codex a smaller folder, or use a profile with files read-only.`);
    for (const over of [{ folders: [{ root: ro, access: 'read' as const }] }, { secretFolders: [secret] }]) expect(() => start({ ...over, policy: policy({ fs: 'read' }) })).not.toThrow();
  });

  it('is refused under a writable folder in a writable folder, however near', () => {
    const inner = folder('project', 'inner');
    const ro = folder('project', 'inner', 'ro');
    expect(() => start({ folders: [{ root: inner, access: 'readwrite' }, { root: ro, access: 'read' }] })).toThrow(/read-only while/);
  });

  it('names the folder to make read-only when that can be done: the workspace always may be written', () => {
    const extra = folder('extra');
    const ro = folder('extra', 'a', 'ro');
    expect(() => start({ folders: [{ root: extra, access: 'readwrite' }, { root: ro, access: 'read' }] })).toThrow(`or make "${extra}" read-only.`);
  });

  it('is refused for certificates that are there, in a folder a command could rename', () => {
    const inner = folder('project', 'a', 'inner');
    expect(() => start({ folders: [{ root: inner, access: 'readwrite' }] })).not.toThrow();
    folder('project', 'a', 'inner', '.claude', 'certificates');
    expect(() => start({ folders: [{ root: inner, access: 'readwrite' }] })).toThrow(/certificates" closed while/);
  });

  it('is refused when it is where a link to certificates leads', () => {
    const store = folder('project', 'x', 'store');
    folder('project', '.claude');
    symlinkSync(store, join(work, '.claude', 'certificates'), 'junction');
    expect(() => start()).toThrow(/x\\store" closed while/);
  });

  it('is fine directly under the writable folder, or where every folder between is read-only', () => {
    for (const ro of [folder('project', 'ro'), folder('project', '.claude', 'skills', 'x'), folder('project', '.claude', 'worktrees', 'one')]) {
      expect(start({ folders: [{ root: ro, access: 'read' }] }).files[ro]).toBe('read');
    }
    const outer = folder('project', 'vendor');
    const deep = folder('project', 'vendor', 'a', 'b');
    expect(() => start({ folders: [{ root: outer, access: 'read' }, { root: deep, access: 'read' }] })).not.toThrow();
  });

  it('a worktree chat, and the notes and skill folders OtherBench adds itself, are not refused', () => {
    const tree = folder('project', '.claude', 'worktrees', 'one');
    const added = [
      { root: folder('project', '.claude', 'memory'), access: 'read' as const, notes: true as const },
      { root: folder('data', 'library', 'skill'), access: 'read' as const, skill: true as const },
      { root: folder('project', 'docs', 'notes'), access: 'read' as const, notes: true as const },
      { root: folder('project', 'packages', '.claude', 'skills', 'y'), access: 'read' as const, skill: true as const },
    ];
    for (const workspaceRoot of [work, tree]) expect(() => start({ workspaceRoot, folders: added })).not.toThrow();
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
    expect(() => start({ token: { command: 'C:\\x', args: ['\ud800'] } })).toThrow();
  });

  it('refuses a folder Codex cannot limit itself to', () => {
    expect(() => start({ workspaceRoot: folder('a [b]') })).toThrow(/\[/);
    expect(() => start({ workspaceRoot: 'C:\\' })).toThrow(/whole drive/);
    expect(() => start({ workspaceRoot: '\\\\server\\share\\x' })).toThrow(/drive letter/);
    expect(() => start({ workspaceRoot: join(base, 'gone') })).toThrow(/could not be opened/);
  });

  it('refuses a writable folder that is, holds or is inside the one the checking program is in', () => {
    const program = folder('project', 'app');
    const inner = folder('project', 'app', 'inner');
    const hook = { command: 'C:\\node\\node.exe', args: [join(program, 'helper.js'), 'hook'] };
    for (const workspaceRoot of [work, program, inner]) {
      expect(() => start({ hook, workspaceRoot })).toThrow(/runs from/);
      expect(() => start({ hook, workspaceRoot, policy: policy({ fs: 'read' }) })).not.toThrow();
    }
    expect(() => start({ hook, workspaceRoot: folder('project', 'beside') })).not.toThrow();
    expect(() => start({ hook: { ...hook, command: join(work, 'node.exe') }, workspaceRoot: work })).toThrow(/runs from/);
  });

  it('refuses more folders than a command line can name', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ root: folder(`${'long'.repeat(10)}${i}`), access: 'readwrite' as const }));
    expect(() => start({ folders: many })).toThrow(/fewer or shorter folders/);
    expect(() => start({ folders: many.slice(0, 5) })).not.toThrow();
  });

  it('refuses to start without the folders to keep secret, or with a program not given by its full path', () => {
    expect(() => start({ secretFolders: [] })).toThrow(/secret/);
    for (const command of ['node', '.\\node.exe', '\\node.exe']) {
      expect(() => start({ hook: { command, args: [] } })).toThrow(/full path/);
      expect(() => start({ token: { command, args: [] } })).toThrow(/full path/);
    }
  });
});

describe('the other settings', () => {
  it('unified_exec_tty is false in every combination', () => {
    each(({ settings }) => expect(feature(settings, 'unified_exec_tty')).toBe(false));
  });

  it('puts a changed effort in the request, not in the history, where a ChatGPT plan refuses it', () => {
    each(({ settings }) => expect(feature(settings, 'reasoning_effort_override')).toBe(false));
  });

  it("gives a model in code mode OtherBench's tools as they are, and lets a script wait as long as a card can", () => {
    each(({ settings, config }) => {
      expect(feature(settings, 'code_mode')).toEqual({ direct_only_tool_namespaces: [`mcp__${TOOLS_SERVER_NAME}`], default_exec_yield_time_ms: 3_600_000 });
      expect(config.filter((entry) => entry.startsWith('features.code_mode'))).toHaveLength(1);
    });
  });

  it('everything OtherBench does itself, or does not check, is off', () => {
    each(({ settings }) => {
      for (const name of ['plugins', 'remote_plugin', 'apps', 'memories', 'multi_agent', 'multi_agent_v2', 'goals', 'sleep_tool', 'image_generation', 'browser_use', 'computer_use', 'daemon_auto_start', 'daemon_updates']) {
        expect(feature(settings, name), name).toBe(false);
      }
      expect(settings).toMatchObject({ web_search: 'disabled', project_doc_max_bytes: 0, check_for_update_on_startup: false, analytics: { enabled: false }, feedback: { enabled: false }, agents: { enabled: false } });
    });
  });

  it("Codex searches the web only where it may, with the tool that asks OtherBench's hook", () => {
    each(({ settings }) => expect(feature(settings, 'standalone_web_search')).toBe(false));
    const { settings } = start({ web: true });
    expect(settings).toMatchObject({ web_search: 'live' });
    // Without it OpenAI searches by itself, and the hook never hears of it.
    expect(feature(settings, 'standalone_web_search')).toBe(true);
    expect((settings['permissions'] as any).otherbench.network).toEqual({ enabled: false });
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

  const hookLine = (hook: StartConfigInput['hook']): string => {
    const groups = (start({ hook }).settings['hooks'] as { PreToolUse: { hooks: { command: string }[] }[] }).PreToolUse;
    return groups[0]!.hooks[0]!.command;
  };

  it('every call goes to the hook, which blocks when it fails', () => {
    const hook = { command: 'C:\\Program Files\\node.exe', args: ["C:\\it's\\helper.js", 'hook'] };
    const command = "$global:LASTEXITCODE = 2; & 'C:\\Program Files\\node.exe' 'C:\\it''s\\helper.js' 'hook'; exit $LASTEXITCODE";
    expect(start({ hook }).settings['hooks']).toEqual({ PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 3600, onFailure: 'block' }] }] });
    expect(hookLine({ command: 'C:\\n.exe', args: ['a\u2018b\u2019c\u201ad\u201be'] })).toContain("'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be'");
    for (const arg of ['a\nb', 'a\u0000', 'a\u007f', 'a"b']) expect(() => hookLine({ command: 'C:\\n.exe', args: [arg] })).toThrow();
  });

  it.runIf(process.platform === 'win32')('PowerShell runs the hook as written, and a program that is missing blocks', { timeout: 60_000 }, () => {
    const program = join(folder("a b's \u2019$x`%PATH%"), 'p.cjs');
    writeFileSync(program, 'console.log(process.argv[2]); process.exit(Number(process.argv[3]));');
    const run = (hook: StartConfigInput['hook']) => spawnSync('powershell', ['-NoProfile', '-Command', hookLine(hook)], { encoding: 'utf8' });
    expect(run({ command: process.execPath, args: [program, 'hook; $y', '0'] })).toMatchObject({ status: 0, stdout: expect.stringContaining('hook; $y') as string });
    expect(run({ command: process.execPath, args: [program, 'hook', '2'] }).status).toBe(2);
    expect(run({ command: 'C:\\not here\\node.exe', args: [program, 'hook', '0'] }).status).toBe(2);
  });

  it("OtherBench's tools are reached by the name of a variable, never its value", () => {
    expect(start().settings['mcp_servers']).toEqual({
      [TOOLS_SERVER_NAME]: { url: 'http://127.0.0.1:5123/mcp', bearer_token_env_var: TOOLS_TOKEN_ENV, tool_timeout_sec: 21_600, default_tools_approval_mode: 'approve' },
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

  it.each([[-32601, 'Method not found'], [-32600, 'Invalid request: unknown variant `windowsSandbox/readiness`, expected one of `initialize`, `thread/start`']])('a Codex that does not know the question is too old (%s)', async (code, message) => {
    const err = await checkSandbox(answering(() => Promise.reject(new CodexRequestError('windowsSandbox/readiness', code, message)))).catch((e: Error) => e.message);
    expect(err).toMatch(/too old[^]*Update Codex/);
    expect(err).not.toMatch(/readiness|variant/);
  });

  it('refuses an answer it cannot read, or none', async () => {
    await expect(checkSandbox(answering(async () => null))).rejects.toThrow(/sandbox/);
    await expect(checkSandbox(answering(() => Promise.reject(new Error('Codex stopped'))))).rejects.toThrow(/Codex stopped/);
  });
});
