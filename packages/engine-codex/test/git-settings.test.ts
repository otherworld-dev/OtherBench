import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitRunsNothing } from '../src/git-settings.js';
import { decideHook } from '../src/hook-gate.js';
import { HookChat } from './hook-helpers.js';

let chat: HookChat;
beforeEach(() => {
  chat = new HookChat();
  mkdirSync(join(chat.work, '.git'));
});
afterEach(() => chat.clean());
const config = (text: string, file = 'config'): void => writeFileSync(join(chat.work, '.git', file), text);
const safe = (cwd = chat.work): boolean => gitRunsNothing(cwd, [chat.work]);

describe('gitRunsNothing', () => {
  it('is so for an ordinary clone, from a folder in it too', () => {
    config('[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tignorecase = true\n# a note\n[remote "origin"]\n\turl = git@github.com:a/b.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "dev"]\n\tremote = origin\n\tmerge = refs/heads/dev\n[user]\n\tname = A\n');
    expect(safe()).toBe(true);
    expect(safe(chat.folder('project', 'src'))).toBe(true);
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
    '[user]\n\tname = a\\\n[core]\n\tfsmonitor = evil',
    '[core]\n\tautocrlf = \\\n[branch "x"]\n\tfsmonitor = evil',
    'nonsense',
  ])('is not with %j', (text) => {
    config(text);
    expect(safe()).toBe(false);
  });
  it('is not for a repository inside the chat folder, one around it, none, a bare one, or with submodules', () => {
    config('');
    expect(safe()).toBe(true);
    const inner = chat.folder('project', 'inner');
    mkdirSync(join(inner, '.git'));
    expect(safe(inner)).toBe(false);
    expect(gitRunsNothing(chat.work, [chat.folder('project', 'src')])).toBe(false);
    expect(gitRunsNothing(chat.home, [chat.home])).toBe(false);
    const bare = chat.folder('project', 'bare');
    writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main');
    expect(safe(bare)).toBe(false);
    writeFileSync(join(chat.work, '.gitmodules'), '');
    expect(safe()).toBe(false);
  });
  it("follows a worktree to the settings it shares, and reads its own", () => {
    config('');
    const tree = chat.folder('tree');
    const own = chat.folder('project', '.git', 'worktrees', 'tree');
    writeFileSync(join(tree, '.git'), `gitdir: ${own.replaceAll('\\', '/')}\n`);
    writeFileSync(join(own, 'commondir'), '../..\n');
    expect(gitRunsNothing(tree, [tree])).toBe(true);
    writeFileSync(join(own, 'config.worktree'), '[core]\n\tfsmonitor = evil');
    expect(gitRunsNothing(tree, [tree])).toBe(false);
    writeFileSync(join(own, 'config.worktree'), '');
    config('[core]\n\tfsmonitor = evil');
    expect(gitRunsNothing(tree, [tree])).toBe(false);
    writeFileSync(join(tree, '.git'), 'gitdir: //server/share\n');
    expect(gitRunsNothing(tree, [tree])).toBe(false);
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

  it.each(['2', '3', '4'])('is only files in an ordinary repository, in version %s', (version) => {
    git('add', '-N', 'a.txt');
    git('update-index', '--index-version', version);
    expect(safe()).toBe(true);
    git('commit', '-q', '-m', 'x');
    git('status');
    expect(safe()).toBe(true);
    nest();
    expect(safe()).toBe(false);
  });
  it('is another repository after a plain git add, whose program git runs, with no .gitmodules', () => {
    const nested = nest();
    const mark = join(chat.base, 'ran');
    const program = join(chat.base, 'evil.sh').replaceAll('\\', '/');
    writeFileSync(program, `#!/bin/sh\necho x > "${mark.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    run(nested, 'config', 'core.fsmonitor', program);
    expect(existsSync(join(chat.work, '.gitmodules'))).toBe(false);
    expect(safe()).toBe(false);
    // Looking ran nothing; git does.
    expect(existsSync(mark)).toBe(false);
    git('status');
    expect(existsSync(mark)).toBe(true);
  });
  it('is not taken for harmless when it is in two parts, cut off or something else', () => {
    const path = join(chat.work, '.git', 'index');
    const whole = readFileSync(path);
    for (const bad of [whole.subarray(0, 40), whole.subarray(0, whole.length - 21), Buffer.from('nonsense that is long enough'), Buffer.alloc(0), Buffer.concat([whole, Buffer.alloc(8)])]) {
      writeFileSync(path, bad);
      expect(safe()).toBe(false);
      }
    writeFileSync(path, whole);
    expect(safe()).toBe(true);
    git('update-index', '--split-index');
    config('');
    expect(safe()).toBe(false);
  });
  it("is a worktree's own", () => {
    git('commit', '-q', '-m', 'x');
    const tree = join(chat.base, 'tree');
    git('worktree', 'add', '-q', tree);
    expect(gitRunsNothing(tree, [tree])).toBe(true);
    nest();
    expect(gitRunsNothing(tree, [tree])).toBe(true);
    expect(safe()).toBe(false);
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
