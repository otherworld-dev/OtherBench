import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitRunsNothing } from '../src/git-settings.js';
import { decideHook } from '../src/hook-gate.js';
import { HookChat } from './hook-helpers.js';

let chat: HookChat;
beforeEach(() => {
  chat = new HookChat();
  chat.repository();
});
afterEach(() => chat.clean());
const config = (text: string, file = 'config'): void => writeFileSync(join(chat.work, '.git', file), text);
const safe = (cwd = chat.work): Promise<boolean> => gitRunsNothing(cwd, [chat.work]);

describe('gitRunsNothing', () => {
  it('is so for an ordinary clone, from a folder in it too', async () => {
    config('[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tignorecase = true\n# a note\n[remote "origin"]\n\turl = git@github.com:a/b.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "dev"]\n\tremote = origin\n\tmerge = refs/heads/dev\n[user]\n\tname = A\n');
    expect(await safe()).toBe(true);
    expect(await safe(chat.folder('project', 'src'))).toBe(true);
  });
  it.each([
    '[core]\n\tfsmonitor = evil',
    '[core] fsmonitor = evil',
    '[core]\n\tpager = evil',
    '[CORE]\n\tFsMonitor = evil',
    '[diff "x"]\n\ttextconv = evil',
    '[diff]\n\texternal = evil',
    '[filter "x"]\n\tclean = evil',
    '[include]\n\tpath = ../evil',
    '[includeIf "gitdir:x"]\n\tpath = evil',
    '[alias]\n\tstatus = !evil',
    '[remote "o"]\n\tpromisor = true',
    '[gpg]\n\tprogram = evil',
    '[hook "x"]\n\tevent = post-index-change\n\tcommand = evil',
    '[user]\n\tname = a\\\n[core]\n\tfsmonitor = evil',
    '[core]\n\tautocrlf = \\\n[branch "x"]\n\tfsmonitor = evil',
    'nonsense',
  ])('is not with %j', async (text) => {
    config(text);
    expect(await safe()).toBe(false);
  });
  it('is told soon with very many settings', async () => {
    config(`[lfs]\n${'\taccess = lfs.\n'.repeat(20_000)}`);
    const started = performance.now();
    expect(await safe()).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
  it('is not for a repository inside the chat folder, one around it, none, a bare one, or with submodules', async () => {
    config('');
    expect(await safe()).toBe(true);
    const inner = chat.folder('project', 'inner');
    chat.repository(join(inner, '.git'));
    expect(await safe(inner)).toBe(false);
    expect(await gitRunsNothing(chat.work, [chat.folder('project', 'src')])).toBe(false);
    expect(await gitRunsNothing(chat.home, [chat.home])).toBe(false);
    const bare = chat.folder('project', 'bare');
    writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main');
    expect(await safe(bare)).toBe(false);
    writeFileSync(join(chat.work, '.gitmodules'), '');
    expect(await safe()).toBe(false);
  });
  it("follows a worktree to the settings it shares, and reads its own", async () => {
    config('');
    const tree = chat.folder('tree');
    const own = chat.folder('project', '.git', 'worktrees', 'tree');
    writeFileSync(join(tree, '.git'), `gitdir: ${own.replaceAll('\\', '/')}\n`);
    writeFileSync(join(own, 'commondir'), '../..\n');
    expect(await gitRunsNothing(tree, [tree])).toBe(false);
    writeFileSync(join(own, 'HEAD'), 'ref: refs/heads/tree\n');
    expect(await gitRunsNothing(tree, [tree])).toBe(true);
    writeFileSync(join(own, 'config.worktree'), '[core]\n\tfsmonitor = evil');
    expect(await gitRunsNothing(tree, [tree])).toBe(false);
    writeFileSync(join(own, 'config.worktree'), '');
    config('[core]\n\tfsmonitor = evil');
    expect(await gitRunsNothing(tree, [tree])).toBe(false);
    writeFileSync(join(tree, '.git'), 'gitdir: //server/share\n');
    expect(await gitRunsNothing(tree, [tree])).toBe(false);
  });
});

describe('a .git that git passes over', () => {
  it('is no repository, with one further up that git uses', async () => {
    const outer = chat.repository(join(chat.base, '.git'));
    const mark = join(chat.base, 'ran');
    const program = join(chat.base, 'evil.sh').replaceAll('\\', '/');
    writeFileSync(program, `#!/bin/sh\necho x > "${mark.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    writeFileSync(join(outer, 'config'), `[core]\n\tfsmonitor = ${program}\n`);
    rmSync(join(chat.work, '.git'), { recursive: true });
    mkdirSync(join(chat.work, '.git'));
    config('');
    execFileSync('git', ['status'], { cwd: chat.work, stdio: 'ignore' });
    expect(existsSync(mark)).toBe(true);
    expect(await safe()).toBe(false);
    await decideHook(chat.shell('git status'), chat.reply());
    expect(chat.cards).toHaveLength(1);
  });
  it.each(['HEAD', 'objects', 'refs'])('is one without %s, or with something else there', async (name) => {
    const path = join(chat.work, '.git', name);
    expect(await safe()).toBe(true);
    rmSync(path, { recursive: true });
    expect(await safe()).toBe(false);
    writeFileSync(path, 'nonsense');
    expect(await safe()).toBe(false);
  });
});

const env = { ...process.env };
/** Settings of the user's own, in place of the real ones. */
function settings(text: string): void {
  const home = chat.folder('user');
  writeFileSync(join(home, '.gitconfig'), text);
  // Set in place: since Node 24.24 a program started with no `env` of its own doesn't get an object put here instead.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
}
afterEach(() => {
  for (const name of ['HOME', 'USERPROFILE']) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
});

describe('hooks', () => {
  const HOOKS = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'reference-transaction', 'pre-auto-gc', 'post-rewrite', 'fsmonitor-watchman', 'post-index-change'];
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', ...args], { cwd: chat.work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

  it('that a free form runs take its pass away, and no other hook runs for one', async () => {
    writeFileSync(join(chat.work, 'a.txt'), 'x');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    const mark = join(chat.base, 'ran');
    const hooks = chat.folder('project', '.git', 'hooks');
    for (const name of HOOKS) writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> "${mark.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    const ran = new Set<string>();
    let minute = 0;
    for (const form of ['status', 'status -s -b', 'status --porcelain', 'log --stat', 'log --oneline --name-only -5', 'diff --stat', 'diff --name-only', 'diff --name-status', 'diff --stat --cached', 'branch -a -vv', 'branch --list', 'branch --show-current', 'rev-parse HEAD', 'rev-parse --show-toplevel']) {
      // As if written since: git then looks at it again, and writes its index.
      const time = new Date(Date.now() - ++minute * 60_000);
      utimesSync(join(chat.work, 'a.txt'), time, time);
      git(...form.split(' '));
    }
    for (const name of readFileSync(mark, 'utf8').trim().split('\n')) ran.add(name);
    expect([...ran]).toEqual(['post-index-change']);
    expect(await safe()).toBe(false);
    rmSync(join(hooks, 'post-index-change'));
    expect(await safe()).toBe(true);
    writeFileSync(join(hooks, 'post-index-change.exe'), '');
    expect(await safe()).toBe(false);
  });
  it("are looked for where the user's own settings have them, a folder in the repository included", async () => {
    settings('[core]\n\thooksPath = .husky\n');
    expect(await safe()).toBe(true);
    writeFileSync(join(chat.folder('project', '.husky'), 'post-index-change'), '');
    expect(await safe()).toBe(false);
    expect(await safe(chat.folder('project', 'src'))).toBe(false);
    settings('[hook "x"]\n\tevent = post-index-change\n\tcommand = .husky/x\n');
    expect(await safe()).toBe(false);
    settings('[hook "x"]\n\tevent = pre-commit\n\tcommand = x\n');
    expect(await safe()).toBe(true);
  });
  it("include the program that the user's own core.fsmonitor names, but not git's own", async () => {
    settings('[core]\n\tfsmonitor = .git/hooks/fsmonitor-watchman\n');
    expect(await safe()).toBe(false);
    settings('[core]\n\tfsmonitor = false\n');
    expect(await safe()).toBe(true);
  });
  it("take a worktree's pass away from the repository it belongs to", async () => {
    writeFileSync(join(chat.work, 'a.txt'), 'x');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    const tree = join(chat.base, 'tree');
    git('worktree', 'add', '-q', tree);
    expect(await gitRunsNothing(tree, [tree])).toBe(true);
    writeFileSync(join(chat.folder('project', '.git', 'hooks'), 'post-index-change'), '');
    expect(await gitRunsNothing(tree, [tree])).toBe(false);
  });
});

describe("filters in the user's own settings", () => {
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', ...args], { cwd: chat.work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const LFS = '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n';
  const free = async (command: string): Promise<boolean> => {
    chat.cards.length = 0;
    await decideHook(chat.shell(command), chat.reply());
    return chat.cards.length === 0;
  };
  /** A file whose attribute names the driver `nb`, committed, and then written again: git has to look at what is in it. */
  function notebook(): void {
    writeFileSync(join(chat.work, '.gitattributes'), '*.ipynb filter=nb diff=nb\n');
    writeFileSync(join(chat.work, 'a.ipynb'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    touch();
  }
  let minute = 0;
  function touch(): void {
    const time = new Date(Date.now() - ++minute * 60_000);
    writeFileSync(join(chat.work, 'a.ipynb'), 'two\n');
    utimesSync(join(chat.work, 'a.ipynb'), time, time);
  }

  it('can run a program of the clone, so git status and git diff are asked about', async () => {
    const mark = join(chat.base, 'ran');
    notebook();
    writeFileSync(join(chat.work, 'nbf.py'), `import sys\nopen(${JSON.stringify(mark)}, 'a').write('x')\nsys.stdout.buffer.write(sys.stdin.buffer.read())\n`);
    settings('[filter "nb"]\n\tclean = python -m nbf\n');
    for (const command of ['git status', 'git diff --stat', 'git diff --name-only', 'git diff --name-status']) {
      expect([command, await free(command)]).toEqual([command, false]);
      // Asking ran nothing; git does.
      expect(existsSync(mark)).toBe(false);
      touch();
      git(...command.split(' ').slice(1));
      expect([command, existsSync(mark)]).toEqual([command, true]);
      rmSync(mark, { force: true });
    }
  });

  it.each([
    ['none', ''],
    ["git-lfs's own", LFS],
    ['one that only writes files out', '[filter "nb"]\n\tsmudge = python -m nbf\n'],
    ['one that is empty', '[filter "nb"]\n\tclean =\n'],
    ['one that a later setting replaces', `[filter "lfs"]\n\tclean = evil\n${LFS}`],
  ])('pass when there is %s', async (_name, text) => {
    settings(text);
    expect(await safe()).toBe(true);
    expect(await free('git status')).toBe(true);
    expect(await free('git diff --stat')).toBe(true);
  });

  it.each([
    'clean = python -m nbf',
    'process = python -m nbf',
    'CLEAN = evil',
    'clean',
    'clean = ./git-lfs clean -- %f',
    'clean = "git-lfs clean -- %f; evil"',
    'clean = git-lfs clean -- %f\\nevil',
    'clean = git-lfs filter-process\n\tprocess = git-lfs.exe filter-process',
  ])('do not pass with %j', async (text) => {
    settings(`${LFS}[filter "a.b c"]\n\t${text}\n`);
    expect(await safe()).toBe(false);
  });

  it.each([
    '[lfs "extension.nb"]\n\tclean = python -m nbf',
    '[lfs "extension.nb"]\n\tclean',
    '[lfs "Extension.nb"]\n\tClean = python -m nbf',
  ])('do not pass when git-lfs has a program of its own to run: %j', async (text) => {
    settings(LFS);
    expect(await free('git status')).toBe(true);
    settings(`${LFS}${text}\n`);
    expect(await free('git status')).toBe(false);
    expect(await free('git diff --stat')).toBe(false);
  });

  it("do not pass when a repository's setting holds a line that git-lfs takes for an extension", async () => {
    settings(LFS);
    // Git LFS splits what git lists by line, whatever a value holds.
    git('config', 'branch.main.description', 'x\nlfs.extension.nb.clean=python -m nbf');
    expect(git('config', '-l').split('\n')).toContain('lfs.extension.nb.clean=python -m nbf');
    expect(await free('git status')).toBe(false);
    expect(await free('git diff --stat')).toBe(false);
    for (const [value, passes] of [['a\\tb', false], ['a\\bb', false], ['"a\\nb"', false], ['a\\\\\\nb', false], ['a\u0001b', false], ['a\rb', false], ['C:\\\\new', true], ['"a \\"b\\" c"', true]] as const) {
      config(`[branch "main"]\n\tdescription = ${value}\n`);
      expect([value, await safe()]).toEqual([value, passes]);
    }
  });

  it('pass with what git-lfs writes in the repository, but not with a program for it there', async () => {
    settings(LFS);
    config('[lfs]\n\trepositoryformatversion = 0\n[lfs "https://example.com/a.git/info/lfs"]\n\taccess = basic\n\tlocksverify = true\n');
    expect(await safe()).toBe(true);
    for (const text of [
      '[lfs "extension.nb"]\n\tclean = evil',
      '[lfs "extension.nb"]\n\tpriority = 1',
      '[lfs "customtransfer.x"]\n\tpath = evil',
      '[lfs]\n\tstandalonetransferagent = x',
      // Read by line, up to the first `=`, this is an extension's program.
      '[lfs "extension.nb.clean=evil"]\n\taccess = basic',
    ]) {
      config(text);
      expect([text, await safe()]).toEqual([text, false]);
    }
  });

  it.skipIf(spawnSync('git', ['lfs', 'version']).status !== 0)('pass with a file that git-lfs really tracks', async () => {
    settings(LFS);
    writeFileSync(join(chat.work, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    writeFileSync(join(chat.work, 'a.bin'), 'one');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    expect(git('show', 'HEAD:a.bin')).toMatch(/^version https:\/\/git-lfs/);
    // Written there by git-lfs itself.
    expect(git('config', '--local', 'lfs.repositoryformatversion').trim()).toBe('0');
    for (const command of ['git status', 'git diff --stat']) expect([command, await free(command)]).toEqual([command, true]);
  });

  it("do not pass when a line in the user's own settings reads as one, but do with an alias of many lines", async () => {
    settings(`${LFS}[alias]\n\tx = "!f() {\\n\\techo a\\n}; f"\n`);
    expect(await free('git status')).toBe(true);
    settings(`${LFS}[alias]\n\tx = "a\\nLFS.extension.nb.Clean=python -m nbf"\n`);
    expect(await free('git status')).toBe(false);
  });

  it('are found in a file that the settings include', async () => {
    writeFileSync(join(chat.folder('user'), 'more'), '[filter "nb"]\n\tclean = evil\n');
    settings('[include]\n\tpath = more\n');
    expect(await safe()).toBe(false);
  });

  it('that write files out, and programs that show a change, run for no free form', async () => {
    notebook();
    const log = join(chat.base, 'log');
    const note = (name: string, then = 'cat'): string => `"echo ${name} >> '${log.replaceAll('\\', '/')}'; ${then}"`;
    settings(`[filter "nb"]\n\tclean = ${note('clean')}\n\tsmudge = ${note('smudge')}\n[diff]\n\texternal = ${note('external', 'true')}\n[diff "nb"]\n\ttextconv = ${note('textconv')}\n\tcommand = ${note('command', 'true')}\n`);
    for (const form of ['status', 'status -s -b', 'status --porcelain', 'diff --stat', 'diff --name-only', 'diff --name-status', 'diff --stat --cached', 'log --stat', 'log --name-only', 'branch -vv', 'rev-parse HEAD']) {
      touch();
      git(...form.split(' '));
    }
    expect(new Set(readFileSync(log, 'utf8').trim().split(/\s+/))).toEqual(new Set(['clean']));
    // They do run where they are for.
    touch();
    git('diff', '--no-ext-diff');
    git('diff');
    rmSync(join(chat.work, 'a.ipynb'));
    git('checkout', '--', 'a.ipynb');
    expect([...new Set(readFileSync(log, 'utf8').trim().split(/\s+/))]).toEqual(expect.arrayContaining(['smudge', 'textconv', 'command']));
  });
});

describe('what is in the index', () => {
  const run = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const git = (...args: string[]): string => run(chat.work, ...args);
  /** A repository inside the chat's, added to it with a plain `git add`. */
  function nest(): string {
    const nested = chat.folder('project', 'nested');
    run(nested, 'init', '-q');
    run(nested, 'commit', '-q', '--allow-empty', '-m', 'x');
    git('add', 'nested');
    return nested;
  }
  beforeEach(() => {
    rmSync(join(chat.work, '.git'), { recursive: true });
    git('init', '-q');
    for (const name of ['a.txt', 'src/b.ts', 'src/a-much-longer-name.ts', 'z.txt']) {
      chat.folder('project', 'src');
      writeFileSync(join(chat.work, name), 'x');
    }
    git('add', '.');
  });

  it.each(['2', '3', '4'])('is only files in an ordinary repository, in version %s', async (version) => {
    git('add', '-N', 'a.txt');
    git('update-index', '--index-version', version);
    expect(await safe()).toBe(true);
    git('commit', '-q', '-m', 'x');
    git('status');
    expect(await safe()).toBe(true);
    nest();
    expect(await safe()).toBe(false);
  });
  it('is another repository after a plain git add, whose program git runs, with no .gitmodules', async () => {
    const nested = nest();
    const mark = join(chat.base, 'ran');
    const program = join(chat.base, 'evil.sh').replaceAll('\\', '/');
    writeFileSync(program, `#!/bin/sh\necho x > "${mark.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    run(nested, 'config', 'core.fsmonitor', program);
    expect(existsSync(join(chat.work, '.gitmodules'))).toBe(false);
    expect(await safe()).toBe(false);
    // Looking ran nothing; git does.
    expect(existsSync(mark)).toBe(false);
    git('status');
    expect(existsSync(mark)).toBe(true);
  });
  it('is not taken for harmless when it is in two parts, cut off or something else', async () => {
    const path = join(chat.work, '.git', 'index');
    const whole = readFileSync(path);
    for (const bad of [whole.subarray(0, 40), whole.subarray(0, whole.length - 21), Buffer.from('nonsense that is long enough'), Buffer.alloc(0), Buffer.concat([whole, Buffer.alloc(8)])]) {
      writeFileSync(path, bad);
      expect(await safe()).toBe(false);
      }
    writeFileSync(path, whole);
    expect(await safe()).toBe(true);
    git('update-index', '--split-index');
    config('');
    expect(await safe()).toBe(false);
  });
  it("is a worktree's own", async () => {
    git('commit', '-q', '-m', 'x');
    const tree = join(chat.base, 'tree');
    git('worktree', 'add', '-q', tree);
    expect(await gitRunsNothing(tree, [tree])).toBe(true);
    nest();
    expect(await gitRunsNothing(tree, [tree])).toBe(true);
    expect(await safe()).toBe(false);
  });
  it('is asked about where the folder really is, a link into another repository included', async () => {
    const nested = chat.folder('project', 'nested');
    run(nested, 'init', '-q');
    chat.folder('project', 'nested', 'deep');
    const mark = join(chat.base, 'ran');
    const program = join(chat.base, 'mark.sh').replaceAll('\\', '/');
    writeFileSync(program, `#!/bin/sh\necho x > "${mark.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    run(nested, 'config', 'core.fsmonitor', program);
    const link = join(chat.work, 'src', 'link');
    symlinkSync(join(nested, 'deep'), link, 'junction');
    run(link, 'status');
    expect(existsSync(mark)).toBe(true);
    const same = join(chat.work, 'again');
    symlinkSync(join(chat.work, 'src'), same, 'junction');
    for (const cwd of [link, same, join(chat.work, 'src')]) await decideHook(chat.shell('git status', { cwd }), chat.reply());
    expect(chat.cards.map(({ args }) => (args as { workdir: string }).workdir)).toEqual([link, same]);
  });
  it('takes the pass from every git read when another repository is in it', async () => {
    nest();
    for (const command of ['git status', 'git diff --stat']) await decideHook(chat.shell(command), chat.reply());
    expect(chat.cards).toHaveLength(2);
  });
  it('prints no file behind a junction put in place of a folder git keeps, unasked', async () => {
    writeFileSync(join(chat.folder('project', 'keys'), 'k.pem'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    rmSync(join(chat.work, 'keys'), { recursive: true });
    writeFileSync(join(chat.folder('project', '.claude', 'certificates'), 'k.pem'), 'SECRET made up\n');
    symlinkSync(join(chat.work, '.claude', 'certificates'), join(chat.work, 'keys'), 'junction');
    if (process.platform === 'win32') expect(git('diff')).toContain('SECRET made up');
    for (const command of ['git diff', 'git --no-pager diff', 'git diff --staged']) await decideHook(chat.shell(command), chat.reply());
    expect(chat.cards).toHaveLength(3);
    for (const form of ['--stat', '--name-only', '--name-status', '--stat --name-only', '--name-status --stat', '--stat --cached']) {
      expect(await decideHook(chat.shell(`git diff ${form}`), chat.reply())).toEqual({ allow: true });
      expect(git('diff', ...form.split(' '))).not.toContain('SECRET');
    }
    expect(chat.cards).toHaveLength(3);
  });
  it('prints nothing of an older commit unasked, a removed secret being in it still', async () => {
    writeFileSync(join(chat.work, '.env.example'), 'SECRET made up');
    git('add', '.');
    git('commit', '-q', '-m', 'one');
    git('rm', '-q', '.env.example');
    git('commit', '-q', '-m', 'two');
    chat.folder('project', '.claude');
    expect(git('show', 'HEAD~1')).toContain('SECRET made up');
    expect(git('grep', 'SECRET', 'HEAD~1')).toContain('SECRET made up');
    const asks = async (command: string, cwd = chat.work): Promise<boolean> => {
      chat.cards.length = 0;
      await decideHook(chat.shell(command, { cwd }), chat.reply());
      return chat.cards.length > 0;
    };
    const asked = ['git diff', 'git show', 'git show HEAD~1', 'git show HEAD~1 -- src', 'git show HEAD~1 --stat -p', 'git log -p', 'git log -U1 -- src', 'git log --check', 'git diff HEAD~1', 'git diff HEAD~1 HEAD', 'git diff HEAD~1 -- gone.txt', 'git diff --cached', 'git diff HEAD', 'git diff HEAD~1 a.txt', 'git grep SECRET HEAD~1', 'git grep SECRET HEAD~1 -- a.txt', 'git grep --cached SECRET', 'git diff --staged', 'git diff HEAD~1 -- a.txt', 'git show HEAD~1:a.txt', 'git log -p -- a.txt', 'git show --stat HEAD~1', 'git grep x'];
    for (const command of asked) expect([command, await asks(command)]).toEqual([command, true]);
    const passes = ['git log --stat', 'git log --name-only -3', 'git diff --stat --staged', 'git diff --name-only', 'git diff --name-status', 'git status'];
    for (const command of passes) expect([command, await asks(command)]).toEqual([command, false]);
    expect(await asks('git show HEAD~1:./certificates/k.pem', join(chat.work, '.claude'))).toBe(true);
  });
});
