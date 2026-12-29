import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { containPath } from '@otherbench/core/domain/paths.js';
import { planMove, runMove } from '../../src/shared/move-to-agents.js';
import { notesHome } from '../../src/shared/notes-home.js';

/**
 * On Windows only looking at `\\host\share` signs in to that host. Every synchronous file call is watched here, and one
 * on the made-up host is noted and refused before it reaches the system: no share is ever touched.
 */
const touched = vi.hoisted((): string[] => []);
vi.mock('node:fs', async (original) => {
  const real = await original<Record<string, unknown>>();
  type Call = (...args: unknown[]) => unknown;
  const watch = (call: Call): Call => (...args) => {
    if (typeof args[0] === 'string' && args[0].includes('otherbench.invalid')) {
      touched.push(args[0]);
      throw Object.assign(new Error('watched'), { code: 'ENOENT' });
    }
    return call(...args);
  };
  const fs: Record<string, unknown> = { ...real };
  for (const [name, call] of Object.entries(real)) if (name.endsWith('Sync')) fs[name] = watch(call as Call);
  fs['realpathSync'] = Object.assign(watch(real['realpathSync'] as Call), { native: watch((real['realpathSync'] as { native: Call }).native) });
  return { ...fs, default: fs };
});

let tmp: string;
let repo: string;
let configDir: string;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-net-')));
  repo = join(tmp, 'repo');
  configDir = join(tmp, 'config');
  mkdirSync(repo);
  mkdirSync(configDir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  put(repo, 'CLAUDE.md', '# Rules\n');
  touched.length = 0;
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const setting = (root: string, file: string, dir: string): void => put(root, file, JSON.stringify({ autoMemoryDirectory: dir }));

describe.runIf(process.platform === 'win32')('a notes setting that names another machine', () => {
  const SHARES = ['//otherbench.invalid/share/notes', '\\\\otherbench.invalid\\share\\notes', '\\\\?\\UNC\\otherbench.invalid\\share\\notes', '/\\otherbench.invalid/share/notes', '\\??\\UNC\\otherbench.invalid\\share\\notes'];

  it('the watch sees what the shared path code looks at', () => {
    containPath(join(tmp, 'otherbench.invalid'), '.');
    expect(touched.length).toBeGreaterThan(0);
  });

  it.each(SHARES)('the mover refuses %s without looking at it', async (share) => {
    setting(repo, '.claude/settings.local.json', share);
    expect((await planMove(repo, { configDir })).problems.join('\n')).toMatch(/another machine/);
    await expect(runMove(repo, { configDir })).rejects.toThrow(/another machine/);
    rmSync(join(repo, '.claude'), { recursive: true });
    // Checked in, it has no effect: said, and not looked at.
    setting(repo, '.claude/settings.json', share);
    expect(await planMove(repo, { configDir })).toMatchObject({ problems: [], steps: expect.arrayContaining([expect.stringMatching(/settings\.json has no effect/)]) });
    rmSync(join(repo, '.claude'), { recursive: true });
    // The notes in use are the ones your own settings name.
    setting(configDir, 'settings.json', share);
    expect((await planMove(repo, { configDir })).problems.join('\n')).toMatch(/another machine/);
    expect(touched).toEqual([]);
  });

  it.each(SHARES)("the mover doesn't look at your own %s when the project's setting is one it won't use", async (share) => {
    mkdirSync(join(repo, '.claude', 'commands'), { recursive: true });
    setting(repo, '.claude/settings.local.json', join(repo, '.claude', 'commands'));
    setting(configDir, 'settings.json', share);
    expect((await planMove(repo, { configDir })).problems.join('\n')).toMatch(/won't use/);
    await expect(runMove(repo, { configDir })).rejects.toThrow(/won't use/);
    expect(touched).toEqual([]);
  });

  it.each(SHARES)("a project's setting to %s is ignored without looking at it", (share) => {
    setting(repo, '.claude/settings.local.json', share);
    setting(repo, '.claude/settings.json', share);
    expect(notesHome({ workspaceRoot: repo, configDir })).toBeNull();
    expect(touched).toEqual([]);
  });
});
