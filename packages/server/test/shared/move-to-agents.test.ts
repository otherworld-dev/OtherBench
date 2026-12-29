import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectName } from '@otherbench/engine-claude-code/skill-folders.js';
import { main } from '../../src/cli.js';
import { planMove, runMove, setJsonKey } from '../../src/shared/move-to-agents.js';
import { notesHome } from '../../src/shared/notes-home.js';

const BACKUP = 'If you back up only .claude, AGENTS.md and .agents/memory are outside that backup.';
const RULES = '# Rules\r\n\r\nBe brief. Caf\u00e9.\r\n';

let tmp: string;
let repo: string;
let configDir: string;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-move-')));
  repo = join(tmp, 'repo');
  configDir = join(tmp, 'config');
  mkdirSync(repo);
  mkdirSync(configDir);
  // The machine's own git config (a global excludes file) has no say here.
  writeFileSync(join(tmp, 'gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n[core]\n\tautocrlf = false\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmp, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
  git('init', '-q', '-b', 'main');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function put(path: string, content: string | Buffer, root = repo): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const text = (path: string, root = repo): string => readFileSync(join(root, path), 'utf8');
const has = (path: string): boolean => existsSync(join(repo, path));
const lines = (path: string): string[] => (has(path) ? text(path).split(/\r?\n/) : []);
function ignored(path: string): boolean {
  try {
    git('check-ignore', '-q', '--', path);
    return true;
  } catch {
    return false;
  }
}
function commit(...paths: string[]): void {
  git('add', '-f', '--', ...paths);
  git('commit', '-q', '-m', 'x');
}
/** Every file under the project and the config folder with its text, so "nothing was written" can be checked whole. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, e.name);
      if (e.isDirectory()) {
        out[at] = 'folder';
        walk(at);
      } else if (!e.isSymbolicLink()) out[at] = readFileSync(at, 'latin1');
    }
  };
  walk(tmp);
  return out;
}
const opts = (o: { keepNotes?: boolean } = {}) => ({ configDir, ...o });
const plan = (o: { keepNotes?: boolean } = {}) => planMove(repo, opts(o));
const move = (o: { keepNotes?: boolean } = {}) => runMove(repo, opts(o));
/** The plan has a problem like `problem`, running it is refused, and neither writes anything. */
async function refused(problem: RegExp, o: { keepNotes?: boolean } = {}): Promise<void> {
  const before = snapshot();
  expect((await plan(o)).problems.join('\n')).toMatch(problem);
  await expect(move(o)).rejects.toThrow(problem);
  expect(snapshot()).toEqual(before);
}
const setNotes = (file: string, dir: string): void => put(file, JSON.stringify({ autoMemoryDirectory: dir }, null, 2));
const notesSetting = (file = '.claude/settings.local.json'): unknown => (JSON.parse(text(file)) as Record<string, unknown>)['autoMemoryDirectory'];
/** A private project as the maintainer's are: everything of the AI's ignored, notes in `.claude/memory`. */
function privateProject(): void {
  put('.gitignore', 'node_modules/\n/.claude/memory/\nCLAUDE.md\n.claude/settings.local.json\n');
  commit('.gitignore');
  put('CLAUDE.md', RULES);
  put('.claude/memory/MEMORY.md', '- [A](a.md)\n');
  put('.claude/memory/a.md', 'note a');
  put('.claude/memory/more/b.bin', Buffer.from([0, 1, 2, 255]));
  setNotes('.claude/settings.local.json', join(repo, '.claude', 'memory'));
}

describe('moving the rules', () => {
  it('moves the text unchanged and leaves a one-line pointer', async () => {
    put('CLAUDE.md', Buffer.from(`\ufeff${RULES}`));
    commit('CLAUDE.md');
    const before = snapshot();
    const { steps, problems } = await plan();
    expect(problems).toEqual([]);
    expect(steps).toContain(BACKUP);
    expect(snapshot()).toEqual(before);
    await move();
    expect(text('AGENTS.md')).toBe(`\ufeff${RULES}`);
    expect(text('CLAUDE.md')).toBe('@AGENTS.md');
    expect(has('.git/otherbench-move')).toBe(false);
  });

  it('points up from .claude/CLAUDE.md', async () => {
    put('.claude/CLAUDE.md', RULES);
    commit('.claude/CLAUDE.md');
    await move();
    expect(text('AGENTS.md')).toBe(RULES);
    expect(text('.claude/CLAUDE.md')).toBe('@../AGENTS.md');
  });

  it('adds no ignore line for a tracked file, commits nothing and says what is left to add', async () => {
    put('CLAUDE.md', RULES);
    commit('CLAUDE.md');
    const head = git('rev-parse', 'HEAD');
    const exclude = text('.git/info/exclude');
    expect((await plan()).steps.join('\n')).toMatch(/AGENTS\.md as a new file.*commit/);
    await move();
    expect(text('.git/info/exclude')).toBe(exclude);
    expect(has('.gitignore')).toBe(false);
    expect(git('status', '--porcelain')).toBe(' M CLAUDE.md\n?? AGENTS.md\n');
    expect(git('rev-parse', 'HEAD')).toBe(head);
  });

  it('says so when git ignores AGENTS.md though the old file is tracked', async () => {
    put('.gitignore', 'AGENTS.md\n');
    put('CLAUDE.md', RULES);
    commit('CLAUDE.md', '.gitignore');
    expect((await plan()).steps.join('\n')).toMatch(/git add -f AGENTS\.md/);
  });
});

describe('keeping AGENTS.md as private as the file was', () => {
  it('uses the .gitignore that named the old file, before AGENTS.md is written', async () => {
    put('.gitignore', 'node_modules/\r\n/CLAUDE.md');
    commit('.gitignore');
    put('CLAUDE.md', RULES);
    const { steps, problems } = await plan();
    expect(problems).toEqual([]);
    expect(steps[0]).toMatch(/\.gitignore/);
    expect(steps.join('\n')).toMatch(/\.gitignore.*commit/);
    await expect(runMove(repo, { configDir, onStep: (step) => {
      if (!/^Write AGENTS\.md/.test(step)) return;
      expect(has('AGENTS.md')).toBe(false);
      expect(ignored('AGENTS.md')).toBe(true);
      throw new Error('stop here');
    } })).rejects.toThrow(/stop here/);
    await move();
    expect(text('.gitignore')).toBe('node_modules/\r\n/CLAUDE.md\r\n/AGENTS.md\r\n');
    expect(ignored('AGENTS.md')).toBe(true);
    expect(git('status', '--porcelain')).toBe(' M .gitignore\n');
  });

  it('uses .git/info/exclude when that is what named it', async () => {
    writeFileSync(join(repo, '.git/info/exclude'), 'CLAUDE.md\n');
    put('CLAUDE.md', RULES);
    await move();
    expect(lines('.git/info/exclude')).toContain('/AGENTS.md');
    expect(git('status', '--porcelain')).toBe('');
  });

  it.each([
    ['a wider pattern', () => put('.gitignore', 'CLAUDE*\n')],
    ['a global excludes file', () => {
      writeFileSync(join(tmp, 'global-ignore'), 'CLAUDE.md\n');
      git('config', '--global', 'core.excludesFile', join(tmp, 'global-ignore').replaceAll('\\', '/'));
      put('.gitignore', 'dist/\n');
    }],
    ['a .gitignore with uncommitted changes', () => {
      put('.gitignore', 'dist/\n');
      commit('.gitignore');
      put('.gitignore', 'dist/\nCLAUDE.md\n');
    }],
  ])('uses .git/info/exclude for %s', async (_what, set) => {
    set();
    put('CLAUDE.md', RULES);
    const before = text('.gitignore');
    await move();
    expect(text('.gitignore')).toBe(before);
    expect(lines('.git/info/exclude')).toContain('/AGENTS.md');
    expect(ignored('AGENTS.md')).toBe(true);
  });

  it('treats a file that is neither tracked nor ignored as private, and says so', async () => {
    put('CLAUDE.md', RULES);
    expect((await plan()).steps.join('\n')).toMatch(/neither tracks nor ignores CLAUDE\.md/);
    await move();
    expect(ignored('AGENTS.md')).toBe(true);
  });

  it('writes no line when AGENTS.md is ignored already', async () => {
    put('.gitignore', '*.md\n');
    put('CLAUDE.md', RULES);
    const exclude = text('.git/info/exclude');
    await move({ keepNotes: true });
    expect(text('.git/info/exclude')).toBe(exclude);
    expect(text('.gitignore')).toBe('*.md\n');
  });

  it('refuses when a rule keeps AGENTS.md from being ignored', async () => {
    put('.gitignore', '!AGENTS.md\n');
    writeFileSync(join(repo, '.git/info/exclude'), 'CLAUDE.md\n');
    put('CLAUDE.md', RULES);
    await refused(/!AGENTS\.md/);
  });

  it('stops with only the line written when git still does not ignore it', async () => {
    writeFileSync(join(repo, '.git/info/exclude'), 'CLAUDE.md\n');
    put('CLAUDE.md', RULES);
    let first = true;
    await expect(runMove(repo, { configDir, onStep: () => {
      if (first) put('.gitignore', '!AGENTS.md\n');
      first = false;
    } })).rejects.toThrow(/still doesn't ignore AGENTS\.md/);
    expect(has('AGENTS.md')).toBe(false);
    expect(text('CLAUDE.md')).toBe(RULES);
  });
});

describe('problems, with nothing written', () => {
  it('an AGENTS.md with other text', async () => {
    put('CLAUDE.md', RULES);
    put('AGENTS.md', 'other');
    await refused(/already an AGENTS\.md/);
  });
  it('an AGENTS.md git tracks though it was deleted', async () => {
    put('AGENTS.md', 'x');
    commit('AGENTS.md');
    rmSync(join(repo, 'AGENTS.md'));
    put('CLAUDE.md', RULES);
    await refused(/tracks an AGENTS\.md/);
  });
  it.each([
    ['edited', () => put('CLAUDE.md', 'edited')],
    ['staged', () => { put('CLAUDE.md', 'edited'); git('add', 'CLAUDE.md'); }],
    ['removed from the index', () => git('rm', '-q', '--cached', 'CLAUDE.md')],
    ['hidden with assume-unchanged', () => { put('CLAUDE.md', 'edited'); git('update-index', '--assume-unchanged', 'CLAUDE.md'); }],
  ])('uncommitted changes to the rules file: %s', async (_what, change) => {
    put('CLAUDE.md', RULES);
    commit('CLAUDE.md');
    change();
    await refused(/uncommitted changes/);
  });
  it('a file added but never committed', async () => {
    put('CLAUDE.md', RULES);
    git('add', 'CLAUDE.md');
    await refused(/uncommitted changes/);
  });
  it('line endings git changed on checkout are not a change', async () => {
    put('CLAUDE.md', 'a\nb\n');
    commit('CLAUDE.md');
    put('CLAUDE.md', 'a\r\nb\r\n');
    expect((await plan()).problems).toEqual([]);
  });
  it('both CLAUDE.md files, or none', async () => {
    await refused(/no CLAUDE\.md/);
    put('CLAUDE.md', RULES);
    put('.claude/CLAUDE.md', RULES);
    await refused(/both/);
  });
  it.each([['CLAUDE.md', '@AGENTS.md'], ['CLAUDE.md', '@AGENTS.md\n'], ['.claude/CLAUDE.md', '@../AGENTS.md\r\n']])('%s is already a pointer', async (file, pointer) => {
    put(file, pointer);
    await refused(/already only points to AGENTS\.md/);
  });
  it('text that is not UTF-8, is binary or is empty', async () => {
    put('CLAUDE.md', Buffer.from([0x63, 0xe9, 0x0a]));
    await refused(/UTF-8/);
    put('CLAUDE.md', Buffer.from([0x63, 0, 0x0a]));
    await refused(/UTF-8/);
    put('CLAUDE.md', ' \n');
    await refused(/empty/);
  });
  it('a hard link', async () => {
    put('CLAUDE.md', RULES);
    linkSync(join(repo, 'CLAUDE.md'), join(repo, 'AGENTS.md'));
    await refused(/hard link/);
  });
  it('a .claude folder that is a link', async () => {
    mkdirSync(join(tmp, 'elsewhere'));
    writeFileSync(join(tmp, 'elsewhere', 'CLAUDE.md'), RULES);
    symlinkSync(join(tmp, 'elsewhere'), join(repo, '.claude'), 'junction');
    await refused(/\.claude is a link/);
  });
  it('a folder that is not a repository, not its top, missing, or a worktree', async () => {
    put('CLAUDE.md', RULES);
    put('sub/CLAUDE.md', RULES);
    commit('CLAUDE.md', 'sub/CLAUDE.md');
    expect((await planMove(join(repo, 'sub'), opts())).problems.join()).toMatch(/top folder/);
    expect((await planMove(configDir, opts())).problems.join()).toMatch(/top folder|isn't a git repository/);
    expect((await planMove(join(tmp, 'gone'), opts())).problems.join()).toMatch(/no folder/);
    git('worktree', 'add', '-q', join(tmp, 'wt'));
    expect((await planMove(join(tmp, 'wt'), opts())).problems.join()).toMatch(/worktree/);
    await expect(runMove(join(tmp, 'wt'), opts())).rejects.toThrow(/worktree/);
    expect(existsSync(join(tmp, 'wt', 'AGENTS.md'))).toBe(false);
  });
  it('an import that would name another file from the top folder', async () => {
    put('.claude/CLAUDE.md', 'See @notes.md, @~/mine.md and @adam. `@code.md`\n');
    expect((await plan()).problems).toEqual([]);
    put('.claude/CLAUDE.md', 'See @notes.md, @../docs/x.md, @~/mine.md and @adam. `@code.md`\n');
    put('.claude/notes.md', 'x');
    put('docs/x.md', 'x');
    await refused(/@notes\.md, @\.\.\/docs\/x\.md/);
  });
  it('imports in a CLAUDE.md already at the top are fine', async () => {
    put('docs/x.md', 'x');
    put('CLAUDE.md', '@docs/x.md\n');
    expect((await plan()).problems).toEqual([]);
  });
});

describe('moving the notes', () => {
  it('copies them, points Claude Code there and keeps the old folder as moved-', async () => {
    privateProject();
    await move();
    expect(text('.agents/memory/MEMORY.md')).toBe('- [A](a.md)\n');
    expect(readFileSync(join(repo, '.agents/memory/more/b.bin'))).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(lines('.git/info/exclude')).toContain('.agents/memory/');
    expect(notesSetting()).toBe(join(repo, '.agents', 'memory'));
    expect(has('.claude/memory')).toBe(false);
    expect(text('.claude/moved-memory/a.md')).toBe('note a');
    expect(notesHome({ workspaceRoot: repo, configDir })).toBe(join(repo, '.agents', 'memory'));
    // Nothing private became visible to `git add -A`: only the .gitignore line is left for the user.
    expect(git('status', '--porcelain')).toBe(' M .gitignore\n');
  });

  it('puts both ignore lines in before anything else is written', async () => {
    privateProject();
    const seen: string[] = [];
    await runMove(repo, { configDir, onStep: (step) => {
      seen.push(step);
      if (/^Copy the notes/.test(step)) {
        expect(ignored('.agents/memory/a.md')).toBe(true);
        expect(has('.agents')).toBe(false);
      }
    } });
    expect(seen.findIndex((s) => /^Copy the notes/.test(s))).toBeGreaterThan(seen.findIndex((s) => s.includes('.agents/memory/ to')));
  });

  it('leaves them alone with keepNotes', async () => {
    privateProject();
    const setting = text('.claude/settings.local.json');
    await move({ keepNotes: true });
    expect(text('CLAUDE.md')).toBe('@AGENTS.md');
    expect(has('.agents')).toBe(false);
    expect(text('.claude/memory/a.md')).toBe('note a');
    expect(text('.claude/settings.local.json')).toBe(setting);
  });

  it("leaves Claude Code's own folder as it is and makes the local settings file", async () => {
    put('CLAUDE.md', RULES);
    const own = join(configDir, 'projects', claudeProjectName(repo), 'memory');
    put('a.md', 'note', own);
    await move();
    expect(readdirSync(own)).toEqual(['a.md']);
    expect(text('.agents/memory/a.md')).toBe('note');
    expect(notesSetting()).toBe(join(repo, '.agents', 'memory'));
  });

  it("never edits the user's own settings", async () => {
    put('CLAUDE.md', RULES);
    put('a.md', 'note', join(tmp, 'mine'));
    put('settings.json', JSON.stringify({ autoMemoryDirectory: join(tmp, 'mine') }), configDir);
    const before = text('settings.json', configDir);
    await move();
    expect(text('settings.json', configDir)).toBe(before);
    expect(notesSetting()).toBe(join(repo, '.agents', 'memory'));
    expect(existsSync(join(tmp, 'mine', 'a.md'))).toBe(true);
  });

  it('edits the one value in the file that holds it, and says a tracked one will show', async () => {
    put('CLAUDE.md', RULES);
    put('notes/a.md', 'x');
    const old = JSON.stringify(join(repo, 'notes'));
    const settings = (value: string): string => `{\r\n\t"z": [1,  2],\r\n\t"autoMemoryDirectory" :  ${value},\r\n\t"a": {"autoMemoryDirectory": "x"}\r\n}`;
    put('.claude/settings.json', settings(old));
    commit('.claude/settings.json', 'CLAUDE.md');
    expect((await plan()).steps.join('\n')).toMatch(/settings\.json.*will show as a change/);
    await move();
    expect(text('.claude/settings.json')).toBe(settings(JSON.stringify(join(repo, '.agents', 'memory'))));
    expect(has('.claude/settings.local.json')).toBe(false);
    expect(text('moved-notes/a.md')).toBe('x');
    expect(ignored('moved-notes/a.md')).toBe(true);
  });

  it('has nothing to do when there are no notes', async () => {
    put('CLAUDE.md', RULES);
    await move();
    expect(has('.agents')).toBe(false);
    expect(has('.claude')).toBe(false);
  });

  it.each([
    ['settings with comments', () => put('.claude/settings.local.json', '{\n // hi\n "a": 1 }'), /settings\.local\.json isn't plain JSON/],
    ['a link in the notes', () => symlinkSync(configDir, join(repo, '.claude/memory/link'), 'junction'), /link/],
    ['a hard link in the notes', () => linkSync(join(repo, '.claude/memory/a.md'), join(tmp, 'other')), /hard link/],
    ['a secret in the notes', () => mkdirSync(join(repo, '.claude/memory/.env.d')), /secret/],
    ['a relative folder', () => setNotes('.claude/settings.local.json', 'notes'), /full path/],
    ['a folder outside the project', () => setNotes('.claude/settings.local.json', configDir), /won't use/],
    ['a network folder', () => setNotes('.claude/settings.local.json', '//host.invalid/share/notes'), /another machine|full path/],
    ['other notes already in .agents/memory', () => put('.agents/memory/a.md', 'different'), /different notes/],
    ['a file named .agents/memory', () => put('.agents/memory', 'x'), /isn't a folder/],
  ])('refuses %s', async (_what, set, problem) => {
    privateProject();
    set();
    await refused(problem);
    // The rules alone can still go.
    expect((await plan({ keepNotes: true })).problems).toEqual([]);
  });

  it('points Claude Code at an .agents/memory that is there already', async () => {
    put('CLAUDE.md', RULES);
    put('.agents/memory/a.md', 'x');
    await move();
    expect(notesSetting()).toBe(join(repo, '.agents', 'memory'));
    expect(ignored('.agents/memory/a.md')).toBe(true);
  });
});

describe('stopping halfway', () => {
  it('leaves the old files usable at every step, says what was done, and finishes when run again', async () => {
    privateProject();
    const count = (await plan()).steps.length;
    let stops = 0;
    for (let stopAt = 1; stopAt <= count; stopAt++) {
      rmSync(repo, { recursive: true, force: true });
      mkdirSync(repo);
      git('init', '-q', '-b', 'main');
      privateProject();
      let n = 0;
      const ran = await runMove(repo, { configDir, onStep: () => {
        if (++n === stopAt) throw new Error('power cut');
      } }).then(() => null, (err: unknown) => (err as Error).message);
      if (ran === null) break;
      stops++;
      expect(ran).toMatch(/power cut/);
      expect(ran).toMatch(stopAt === 1 ? /Nothing was changed/ : /Done before that:/);
      expect(ran).toMatch(/Not done:/);
      // The rules are whole in one file or the other, and never visible to git by accident.
      expect(text('CLAUDE.md') === RULES || text('AGENTS.md') === RULES).toBe(true);
      if (has('AGENTS.md')) expect(ignored('AGENTS.md')).toBe(true);
      // Whatever Claude Code is pointed at has every note.
      expect(readFileSync(join(notesSetting() as string, 'a.md'), 'utf8')).toBe('note a');
      expect(text('a.md', notesHome({ workspaceRoot: repo, configDir })!)).toBe('note a');
      expect((await plan()).problems).toEqual([]);
      await move();
      expect(text('AGENTS.md')).toBe(RULES);
      expect(text('CLAUDE.md')).toBe('@AGENTS.md');
      expect(notesSetting()).toBe(join(repo, '.agents', 'memory'));
      expect(has('.claude/memory')).toBe(false);
      expect(text('.claude/moved-memory/a.md')).toBe('note a');
      expect(has('.git/otherbench-move')).toBe(false);
      expect(git('status', '--porcelain')).toBe(' M .gitignore\n');
    }
    // Three ignore steps at least, the copy, the setting, the rename and the two rules files.
    expect(stops).toBeGreaterThanOrEqual(7);
    // Two moves a round, each a few dozen git calls.
  }, 120_000);

  it('clears half-written copies a killed run left', async () => {
    privateProject();
    put('.git/otherbench-move/tmp/notes/a.md', 'half');
    await move();
    expect(text('.agents/memory/a.md')).toBe('note a');
    expect(has('.git/otherbench-move')).toBe(false);
  });

  it('stops when the rules file changes under it', async () => {
    put('CLAUDE.md', RULES);
    await expect(runMove(repo, { configDir, onStep: (step) => {
      if (/^Replace/.test(step)) put('CLAUDE.md', 'edited meanwhile');
    } })).rejects.toThrow(/changed/);
    expect(text('CLAUDE.md')).toBe('edited meanwhile');
  });
});

describe('setJsonKey', () => {
  it.each([
    ['{"a":1}', '{"a":1,"k":"v"}'],
    ['{}', '{\n  "k": "v"\n}'],
    ['{\n    "a": "}{\\"",\n    "b": {"k": 1}\n}\n', '{\n    "a": "}{\\"",\n    "b": {"k": 1},\n    "k": "v"\n}\n'],
    ['{ "k" : null , "b":2}', '{ "k" : "v" , "b":2}'],
    ['{"\\u006b":{"x":[1,2]}}', '{"\\u006b":"v"}'],
    ['{"k":1,"k":2}', '{"k":1,"k":"v"}'],
  ])('%s', (before, after) => expect(setJsonKey(before, 'k', 'v')).toBe(after));
});

describe('otherbench move-rules', () => {
  async function run(...args: string[]): Promise<{ out: string; err: string; code: number }> {
    let out = '';
    let err = '';
    let code = 0;
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => { err += `${a.join(' ')}\n`; });
    try {
      await main(['move-rules', ...args], { stdout: { write: (s: string) => (out += s) }, exit: (c) => { code = c; } });
    } finally {
      spy.mockRestore();
    }
    return { out, err, code };
  }

  it('only prints the plan without --write', async () => {
    privateProject();
    const before = snapshot();
    const r = await run(repo);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('Write AGENTS.md');
    expect(r.out).toContain(BACKUP);
    expect(r.out).toContain('--write');
    expect(snapshot()).toEqual(before);
  });
  it('moves with --write, and --keep-notes leaves the notes', async () => {
    privateProject();
    expect(await run(repo, '--keep-notes', '--write')).toMatchObject({ code: 0 });
    expect(text('CLAUDE.md')).toBe('@AGENTS.md');
    expect(has('.claude/memory')).toBe(true);
  });
  it('exits 1 on problems, with or without --write, and on a wrong call', async () => {
    put('CLAUDE.md', RULES);
    put('AGENTS.md', 'other');
    for (const args of [[repo], [repo, '--write']]) {
      const r = await run(...args);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/already an AGENTS\.md/);
    }
    expect(text('AGENTS.md')).toBe('other');
    for (const args of [[], [repo, 'x'], [repo, '--wirte']]) expect(await run(...args)).toMatchObject({ code: 1, err: expect.stringMatching(/move-rules <folder>/) });
  });
});
