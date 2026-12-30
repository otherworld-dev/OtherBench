import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitRunsNothing } from '../src/git-settings.js';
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
