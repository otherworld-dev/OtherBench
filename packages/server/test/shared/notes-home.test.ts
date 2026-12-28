import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeProjectName } from '@otherbench/engine-claude-code/skill-folders.js';
import { NOTES_INDEX_LIMIT } from '@otherbench/core/domain/project-rules.js';
import { notesHome } from '../../src/shared/notes-home.js';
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
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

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

describe('notesHome', () => {
  it("picks .agents/memory, the local setting, the shared one, the user's, then Claude Code's own folder", () => {
    expect(home()).toBeNull();
    const own = folder(config, 'projects', claudeProjectName(ws), 'memory');
    expect(home()).toBe(own);
    const user = folder(tmp, 'elsewhere');
    setting(config, 'settings.json', user);
    expect(home()).toBe(user);
    const shared = folder(ws, 'notes-shared');
    setting(ws, '.claude/settings.json', shared);
    expect(home()).toBe(shared);
    const local = folder(ws, 'notes-local');
    setting(ws, '.claude/settings.local.json', local);
    expect(home()).toBe(local);
    const agents = folder(ws, '.agents', 'memory');
    expect(home()).toBe(agents);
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
    const file = '.claude/settings.json';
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
    const file = '.claude/settings.json';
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
  const load = (readsFiles = true) => loadProjectFiles({ workspaceRoot: ws, configDir: config, userRules: false, leaveOutAgentsMd: false, readsFiles });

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

  it('says so when the index is there but may not be read', () => {
    const dir = folder(ws, '.agents', 'memory');
    put(dir, 'MEMORY.md', Buffer.from([1, 0, 2]));
    const r = load()!;
    expect(r.notice).toBe("The notes index couldn't be read, so it was left out.");
    expect(r.prompt).not.toContain('There are no notes yet.');
  });
});
