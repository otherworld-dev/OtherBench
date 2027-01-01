import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectName } from '@otherbench/engine-claude-code/skill-folders.js';
import { NOTES_INDEX_LIMIT } from '@otherbench/core/domain/project-rules.js';
import { closedNotesCheck } from '@otherbench/core/domain/own-folders.js';
import { notesHome, notesPlaces } from '../../src/shared/notes-home.js';
import { loadProjectFiles } from '../../src/shared/rules-loader.js';

let tmp: string;
let ws: string;
let config: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'otherbench-notes-')));
  ws = join(tmp, 'ws');
  config = join(tmp, 'config');
  mkdirSync(ws);
  mkdirSync(config);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

function put(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const folder = (...parts: string[]): string => {
  const dir = join(...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const setting = (root: string, file: string, dir: unknown): void => put(root, file, JSON.stringify({ autoMemoryDirectory: dir }));
const home = (): string | null => notesHome({ workspaceRoot: ws, configDir: config });

describe('notesPlaces', () => {
  it('names every place notes on a folder may be kept, there or not, for each Claude account', () => {
    const other = folder(tmp, 'other-account');
    const places = (): string[] => notesPlaces(ws, [config, other]);
    const plain = [join(ws, '.agents', 'memory'), join(ws, '.claude', 'memory'), join(config, 'projects', claudeProjectName(ws)), join(other, 'projects', claudeProjectName(ws))];
    expect(places().sort()).toEqual([...plain].sort());
    setting(ws, '.claude/settings.local.json', join(ws, 'notes-local'));
    setting(config, 'settings.json', join(tmp, 'mine'));
    setting(other, 'settings.json', join(tmp, 'others'));
    expect(places().sort()).toEqual([...plain, join(ws, 'notes-local'), join(tmp, 'mine'), join(tmp, 'others')].sort());
  });

  it("leaves out a setting that names the chat's folder or one around it, which would close the code", () => {
    for (const dir of [ws, tmp]) {
      setting(config, 'settings.json', dir);
      expect(notesPlaces(ws, [config])).not.toContain(dir);
    }
  });
});

describe.runIf(process.platform === 'win32')('notesPlaces and other machines', () => {
  it("leaves out a network folder the project's setting names, as looking at one signs in to that machine", () => {
    for (const dir of ['\\\\host.invalid\\share', '//host.invalid/share', '\\\\?\\UNC\\host.invalid\\share', '\\??\\UNC\\host.invalid\\share']) {
      setting(ws, '.claude/settings.local.json', dir);
      expect(notesPlaces(ws, [config]).filter((path) => path.includes('host.invalid'))).toEqual([]);
    }
  });

  it("leaves out a folder on a drive or share that isn't there, whoever named it: nothing can be read in it, and it would close every file", () => {
    const drive = [...'QRSTUVWXYZ'].map((letter) => `${letter}:\\`).find((root) => !existsSync(root))!;
    for (const dir of [`${drive}notes`, '\\\\host.invalid\\share\\notes']) {
      setting(config, 'settings.json', dir);
      setting(ws, '.claude/settings.local.json', dir);
      const places = notesPlaces(ws, [config]);
      expect(places).not.toContain(dir);
      writeFileSync(join(ws, 'a.ts'), 'x');
      expect(closedNotesCheck(places)(join(ws, 'a.ts'))).toBeNull();
      expect(closedNotesCheck(places)(join(ws, '.claude', 'memory', 'a.md'))).toBe('notes');
    }
  });
});

describe('notesHome', () => {
  it("picks .agents/memory, the project's local setting, the user's, then Claude Code's own folder", () => {
    expect(home()).toBeNull();
    const own = folder(config, 'projects', claudeProjectName(ws), 'memory');
    expect(home()).toBe(own);
    const user = folder(tmp, 'elsewhere');
    setting(config, 'settings.json', user);
    expect(home()).toBe(user);
    // Checked in, so Claude Code ignores it there, and so does OtherBench.
    setting(ws, '.claude/settings.json', folder(ws, 'notes-shared'));
    expect(home()).toBe(user);
    const local = folder(ws, 'notes-local');
    setting(ws, '.claude/settings.local.json', local);
    expect(home()).toBe(local);
    const agents = folder(ws, '.agents', 'memory');
    expect(home()).toBe(agents);
  });

  it('takes ~/ in the local and the own setting for the home folder, and no other ~', () => {
    vi.stubEnv('USERPROFILE', tmp);
    vi.stubEnv('HOME', tmp);
    const mine = folder(tmp, 'mine', 'notes');
    setting(config, 'settings.json', '~/mine/notes');
    expect(home()).toBe(mine);
    const local = folder(ws, 'notes');
    setting(ws, '.claude/settings.local.json', '~/ws/notes');
    expect(home()).toBe(local);
    // A project's own still counts only inside its folder.
    setting(ws, '.claude/settings.local.json', '~/mine/notes');
    setting(config, 'settings.json', '');
    expect(home()).toBeNull();
    for (const dir of ['~', '~mine/notes', '~\\mine\\notes']) {
      setting(config, 'settings.json', dir);
      expect(home(), dir).toBeNull();
    }
  });

  it('ignores a relative or missing folder, a file, and settings that are not readable JSON', () => {
    const own = folder(config, 'projects', claudeProjectName(ws), 'memory');
    folder(ws, 'notes');
    put(ws, 'file.md', 'x');
    for (const dir of ['notes', './notes', '', 7, null, join(ws, 'gone'), join(ws, 'file.md')]) {
      setting(ws, '.claude/settings.local.json', dir);
      setting(config, 'settings.json', dir);
      expect(home()).toBe(own);
    }
    put(ws, '.claude/settings.local.json', '{ nope');
    put(ws, '.claude/settings.json', 'null');
    put(config, 'settings.json', '[]');
    expect(home()).toBe(own);
  });

  it("honours a project's setting only inside the chat's folder", () => {
    const outside = folder(tmp, 'outside');
    const file = '.claude/settings.local.json';
    for (const dir of [outside, tmp, ws, config, folder(config, 'skills'), folder(config, 'projects'), folder(config, 'projects', 'other', 'memory'), folder(config, 'projects', 'other'), '\\\\127.0.0.1\\none\\x', '//127.0.0.1/none/x']) {
      setting(ws, file, dir);
      expect(home(), dir).toBeNull();
    }
    // Written as a path inside, but leading out.
    symlinkSync(outside, join(ws, 'linked'), 'junction');
    setting(ws, file, join(ws, 'linked'));
    expect(home()).toBeNull();
    for (const secret of [folder(ws, '.claude', 'certificates'), folder(ws, '.claude', 'CERTIF~1')]) {
      setting(ws, file, secret);
      expect(home(), secret).toBeNull();
    }
  });

  it('refuses a folder where a note would be an agent-setup file', () => {
    const file = '.claude/settings.local.json';
    for (const dir of [folder(ws, '.claude', 'commands'), folder(ws, '.claude', 'agents'), folder(ws, '.claude', 'skills', 'x'), folder(ws, '.claude'), folder(ws, 'sub', '.claude', 'commands'), folder(ws, '.agents', 'skills', 'x'), folder(ws, '.codex')]) {
      setting(ws, file, dir);
      expect(home(), dir).toBeNull();
    }
    // The setup folder is a link to a harmless-looking one, named either way.
    symlinkSync(folder(ws, 'plain'), join(ws, '.claude', 'output-styles'), 'junction');
    setting(ws, file, join(ws, '.claude', 'output-styles'));
    expect(home()).toBeNull();
    const memory = folder(ws, '.claude', 'memory');
    setting(ws, file, memory);
    expect(home()).toBe(memory);
    expect(notesHome({ workspaceRoot: ws, configDir: join(tmp, 'none') })).toBe(memory);
    const agents = folder(ws, '.agents', 'memory');
    expect(home()).toBe(agents);
  });

  it("refuses an .agents/memory that is a link to the project's agent setup", () => {
    folder(ws, '.agents');
    symlinkSync(folder(ws, '.claude', 'commands'), join(ws, '.agents', 'memory'), 'junction');
    expect(home()).toBeNull();
  });

  it("refuses the user's own setting too when it names an agent-setup folder, and keeps Claude Code's own", () => {
    for (const dir of [folder(ws, '.claude', 'commands'), folder(config, 'commands'), folder(config, 'skills', 'x'), folder(tmp, 'elsewhere', '.claude', 'agents'), folder(tmp, 'elsewhere', '.agents', 'skills', 'x')]) {
      setting(config, 'settings.json', dir);
      expect(home(), dir).toBeNull();
    }
    for (const dir of [folder(config, 'projects', 'other', 'memory'), folder(tmp, 'elsewhere', '.claude', 'memory'), folder(tmp, 'elsewhere', '.agents', 'memory'), folder(tmp, 'SHORT~1', 'notes')]) {
      setting(config, 'settings.json', dir);
      expect(home(), dir).toBe(dir);
    }
    const own = folder(tmp, 'x', '.claude', 'projects', claudeProjectName(ws), 'memory');
    expect(notesHome({ workspaceRoot: ws, configDir: join(tmp, 'x', '.claude') })).toBe(own);
  });

  it('keeps .agents/memory in a workspace that is itself under the config folder', () => {
    const inside = folder(config, 'skills', 'mine');
    const dir = folder(inside, '.agents', 'memory');
    expect(notesHome({ workspaceRoot: inside, configDir: config })).toBe(dir);
  });

  it('ignores an .agents/memory that leads out of the folder', () => {
    folder(ws, '.agents');
    symlinkSync(folder(tmp, 'outside'), join(ws, '.agents', 'memory'), 'junction');
    expect(home()).toBeNull();
  });
});

describe('the notes in the prompt', () => {
  const load = (readsFiles = true, contextWindow: number | null = null) => loadProjectFiles({ workspaceRoot: ws, configDir: config, userRules: false, leaveOutAgentsMd: false, readsFiles, contextWindow });

  it('holds the index and the folder, after the rules', () => {
    const dir = folder(ws, '.agents', 'memory');
    put(ws, 'AGENTS.md', 'RULE');
    put(dir, 'MEMORY.md', '- [A](a.md) — about a\n');
    const r = load()!;
    expect(r.notesRoot).toBe(dir);
    expect(r.notice).toBeNull();
    expect(r.prompt).toMatch(/^# Project rules\n[\s\S]*RULE\n\n# Project notes\n/);
    expect(r.prompt).toContain(dir);
    expect(r.prompt).toContain('- [A](a.md) — about a');
  });

  it('leaves out how to read a note for a profile with no file reading', () => {
    put(folder(ws, '.agents', 'memory'), 'MEMORY.md', '- [A](a.md) — about a\n');
    expect(load()!.prompt).toContain('read that note first');
    const without = load(false)!.prompt;
    expect(without).not.toContain('read that note first');
    expect(without).toContain('- [A](a.md) — about a');
  });

  it('names the folder when there is no index yet', () => {
    const dir = folder(ws, '.agents', 'memory');
    const r = load()!;
    expect(r).toMatchObject({ notesRoot: dir, notice: null });
    expect(r.prompt).toContain('There are no notes yet.');
  });

  it('cuts the index at 25,000 characters, apart from the rules, and says so', () => {
    const dir = folder(ws, '.agents', 'memory');
    put(dir, 'MEMORY.md', 'x'.repeat(NOTES_INDEX_LIMIT));
    expect(load()!.notice).toBeNull();
    put(dir, 'MEMORY.md', `${'x'.repeat(NOTES_INDEX_LIMIT)}LOST`);
    put(ws, 'AGENTS.md', 'y'.repeat(100_001));
    const r = load()!;
    expect(r.prompt).toContain('x'.repeat(NOTES_INDEX_LIMIT));
    expect(r.prompt).not.toContain('LOST');
    expect(r.notice).toBe('The project rules were cut at 100,000 characters. The notes index was cut at 25,000 characters.');
  });

  // A quarter of the window, at three characters a token.
  it.each([[8192, 6144], [32_768, 24_576]])('keeps the rules and notes to a quarter of a %i-token window, the notes giving way first', (window, share) => {
    const dir = folder(ws, '.agents', 'memory');
    const half = share / 2;
    put(ws, 'AGENTS.md', 'r'.repeat(half));
    put(dir, 'MEMORY.md', 'n'.repeat(half));
    const notesCut = load(true, window)!;
    expect(notesCut.prompt.length).toBeLessThanOrEqual(share);
    expect(notesCut.prompt.length).toBeGreaterThan(share - 10);
    expect(notesCut.prompt).toContain('r'.repeat(half));
    const kept = /n{100,}/.exec(notesCut.prompt)![0].length;
    expect(notesCut.notice).toBe(`The notes index was cut at ${kept.toLocaleString('en-GB')} characters: rules, notes and skills share a quarter of this model's context window.`);

    put(ws, 'AGENTS.md', 'r'.repeat(share));
    const rulesCut = load(true, window)!;
    expect(rulesCut.prompt.length).toBeLessThanOrEqual(share);
    expect(rulesCut.prompt).toMatch(/r{1000}/);
    expect(rulesCut.prompt).not.toMatch(/# Project notes|There are no notes/);
    expect(rulesCut.notesRoot).toBe(dir);
    const limit = `${share.toLocaleString('en-GB')} characters: rules, notes and skills share a quarter of this model's context window.`;
    expect(rulesCut.notice).toBe(`The project rules were cut at ${limit} The project notes were left out: a quarter of this model's context window has no room for them beside the rules.`);

    // What fits is whole, with nothing to say.
    put(ws, 'AGENTS.md', 'RULE');
    put(dir, 'MEMORY.md', '- [A](a.md)');
    expect(load(true, window)).toMatchObject({ notice: null, prompt: load()!.prompt });
  });

  it('keeps to the quarter with many small imports too', () => {
    put(ws, 'AGENTS.md', Array.from({ length: 300 }, (_, i) => `@docs/a-file-with-a-long-name-${i}.md`).join(' ').slice(0, 5000));
    for (let i = 0; i < 300; i++) put(ws, `docs/a-file-with-a-long-name-${i}.md`, `x${i}`);
    const r = load(true, 8192)!;
    expect(r.prompt.length).toBeLessThanOrEqual(6144);
    expect(r.notice).toContain('cut at 6,144 characters');
  });

  it('never goes above the usual limits, and keeps to them when the window is not known', () => {
    const dir = folder(ws, '.agents', 'memory');
    put(dir, 'MEMORY.md', 'n'.repeat(NOTES_INDEX_LIMIT + 1));
    put(ws, 'AGENTS.md', 'r'.repeat(100_001));
    const usual = load()!;
    for (const window of [1_000_000, 0, -1, Number.NaN]) expect(load(true, window), String(window)).toEqual(usual);
    expect(usual.notice).toBe('The project rules were cut at 100,000 characters. The notes index was cut at 25,000 characters.');
  });

  it('says so when the index is there but may not be read', () => {
    const dir = folder(ws, '.agents', 'memory');
    put(dir, 'MEMORY.md', Buffer.from([1, 0, 2]));
    const r = load()!;
    expect(r.notice).toBe("The notes index couldn't be read, so it was left out.");
    expect(r.prompt).not.toContain('There are no notes yet.');
  });
});
