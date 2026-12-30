import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitKeepsSecret, gitRunsNothing } from '../src/git-settings.js';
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
    expect(gitKeepsSecret(chat.work)).toBe(false);
    git('commit', '-q', '-m', 'x');
    git('status');
    expect(safe()).toBe(true);
    writeFileSync(join(chat.work, '.env.example'), 'made up');
    git('add', '.');
    expect(safe()).toBe(true);
    expect(gitKeepsSecret(chat.work)).toBe(true);
    git('rm', '-q', '-f', '--cached', '.env.example');
    expect(gitKeepsSecret(chat.work)).toBe(false);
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
    expect(gitKeepsSecret(chat.work)).toBe(true);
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
      expect(gitKeepsSecret(chat.work)).toBe(true);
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
  it('takes the pass from every git read, and from a search alone when it holds a secret', async () => {
    writeFileSync(join(chat.work, '.env.example'), 'made up');
    git('add', '.');
    for (const command of ['git status', 'git grep foo']) await decideHook(chat.shell(command), chat.reply());
    expect(chat.cards).toMatchObject([{ args: { command: 'git grep foo' } }]);
    nest();
    await decideHook(chat.shell('git status'), chat.reply());
    expect(chat.cards).toHaveLength(2);
  });
});
