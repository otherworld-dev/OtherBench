import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GitError, git } from '../../src/code/git.js';
import { parseLog, sumNumstat, weeklyCounts } from '../../src/code/git-parse.js';

/**
 * The git service's repo set-up and Git tab calls (spec 2026-12-08-git-tab-design), against real temp repos.
 * A clone here comes from a bare repo on disk, which a normal run refuses: `allowLocal` is the tests' own switch.
 */

const hasGit = spawnSync('git', ['--version']).status === 0;
const made: string[] = [];
const LOCAL = { allowLocal: true };

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ob-gitrepo-'));
  made.push(dir);
  return dir;
}
function g(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}
function identity(dir: string): void {
  g(dir, 'config', 'user.email', 't@example.com');
  g(dir, 'config', 'user.name', 'T');
  g(dir, 'config', 'commit.gpgsign', 'false');
}
function repo(): string {
  const dir = tmp();
  g(dir, 'init', '-q', '-b', 'main');
  identity(dir);
  return dir;
}
function commit(dir: string, file: string, text: string, message: string): void {
  writeFileSync(join(dir, file), text);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', message);
}
/** A bare repo holding one commit on main, to clone from and push to. */
function bare(): string {
  const src = repo();
  commit(src, 'a.txt', 'one\n', 'first');
  const dir = join(tmp(), 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', src, dir]);
  return dir;
}
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GitError) return e.code;
    throw e;
  }
  return 'resolved';
}

afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

describe('parsers', () => {
  it('parseLog reads records, marks the unpushed ones and keeps an odd subject whole', () => {
    const out = `aaa\0aa\0T\x001700000000\0fix: a | b "c"\x1e\nbbb\0bb\0U\x001600000000\0second\x1e\n`;
    expect(parseLog(out, new Set(['aaa']))).toEqual([
      { sha: 'aaa', short: 'aa', author: 'T', at: 1700000000, subject: 'fix: a | b "c"', unpushed: true },
      { sha: 'bbb', short: 'bb', author: 'U', at: 1600000000, subject: 'second', unpushed: false },
    ]);
    expect(parseLog('', new Set())).toEqual([]);
  });

  it('sumNumstat adds text changes and skips binary files', () => {
    expect(sumNumstat('3\t1\ta.txt\n-\t-\timg.png\n\n10\t0\tb.txt\n')).toEqual({ added: 13, removed: 1 });
  });

  it('weeklyCounts buckets by week ending now, oldest first, and drops what is out of range', () => {
    const now = 1_700_000_000;
    const day = 86_400;
    const out = [now - 1, now - 6 * day, now - 8 * day, now - 100 * day, now + 5].join('\n');
    expect(weeklyCounts(out, now, 4)).toEqual([0, 0, 1, 2]);
  });
});

describe.skipIf(!hasGit)('git repo set-up', () => {
  it('folderState tells a missing folder, an empty one, a repo and plain files apart', async () => {
    const base = tmp();
    expect(await git.folderState(join(base, 'nope'))).toBe('missing');
    expect(await git.folderState(base)).toBe('empty');
    writeFileSync(join(base, 'x.txt'), 'x');
    expect(await git.folderState(base)).toBe('not-repo');
    expect(await git.folderState(join(base, 'x.txt'))).toBe('not-repo');
    expect(await git.folderState(repoWithCommit())).toBe('repo');
  });

  function repoWithCommit(): string {
    const dir = repo();
    commit(dir, 'a.txt', 'one\n', 'first');
    return dir;
  }

  it('clones into a folder that is not there, under the chosen remote name, and adds the other remotes', async () => {
    const origin = bare();
    const target = join(tmp(), 'nested', 'app');
    await git.clone(target, { name: 'origin', url: origin }, [{ name: 'github', url: 'git@github.com:o/n.git' }], LOCAL);
    expect(existsSync(join(target, 'a.txt'))).toBe(true);
    expect(await git.remotes(target)).toEqual([
      { name: 'github', url: 'git@github.com:o/n.git' },
      { name: 'origin', url: origin },
    ]);
  }, 30_000);

  it('clones into an empty folder', async () => {
    const target = tmp();
    await git.clone(target, { name: 'up', url: bare() }, [], LOCAL);
    expect((await git.remotes(target)).map((r) => r.name)).toEqual(['up']);
  }, 30_000);

  it('reports git’s progress while it clones', async () => {
    const lines: string[] = [];
    const target = join(tmp(), 'app');
    await git.clone(target, { name: 'origin', url: bare() }, [], { ...LOCAL, onProgress: (line) => lines.push(line) });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join(' ')).toMatch(/Cloning into|objects|done/i);
    // One line at a time, never a carriage return or a newline inside it.
    expect(lines.every((l) => !/[\r\n]/.test(l) && l.length <= 200)).toBe(true);
  }, 30_000);

  it('a cancelled clone fails as cancelled and leaves nothing behind', async () => {
    const stop = new AbortController();
    stop.abort();
    const target = join(tmp(), 'app');
    await expect(git.clone(target, { name: 'origin', url: bare() }, [], { ...LOCAL, signal: stop.signal })).rejects.toThrow('Cancelled.');
    expect(existsSync(target)).toBe(false);
  }, 30_000);

  it('a cancelled clone into a folder that was there, empty, leaves it there and empty', async () => {
    const stop = new AbortController();
    const target = tmp();
    let seen = 0;
    const cloning = git.clone(target, { name: 'origin', url: bare() }, [{ name: 'github', url: 'git@github.com:o/n.git' }], {
      ...LOCAL,
      signal: stop.signal,
      // Stopped once git has started writing, so there is something half-made to take away.
      onProgress: () => {
        if (++seen === 1) stop.abort();
      },
    });
    await expect(cloning).rejects.toThrow('Cancelled.');
    expect(existsSync(target)).toBe(true);
    expect(readdirSync(target)).toEqual([]);
    // So it still counts as empty, and the clone can be tried again.
    expect(await git.folderState(target)).toBe('empty');
    await git.clone(target, { name: 'origin', url: bare() }, [], LOCAL);
    expect(existsSync(join(target, 'a.txt'))).toBe(true);
  }, 60_000);

  it('refuses to clone over files, before git runs', async () => {
    const target = tmp();
    writeFileSync(join(target, 'keep.txt'), 'mine');
    await expect(git.clone(target, { name: 'origin', url: bare() }, [], LOCAL)).rejects.toThrow(/already has files/);
    expect(readdirSync(target)).toEqual(['keep.txt']);
  });

  it('a failed clone removes the folder it made and leaves an empty one that was already there', async () => {
    const base = tmp();
    const made1 = join(base, 'made');
    expect(await code(git.clone(made1, { name: 'origin', url: join(base, 'no-such-repo.git') }, [], LOCAL))).toBe('git-failed');
    expect(existsSync(made1)).toBe(false);
    const there = join(base, 'there');
    mkdirSync(there);
    expect(await code(git.clone(there, { name: 'origin', url: join(base, 'no-such-repo.git') }, [], LOCAL))).toBe('git-failed');
    expect(existsSync(there)).toBe(true);
  }, 30_000);

  it('refuses a local path, another scheme, a password and an option as a remote, without running git', async () => {
    const target = join(tmp(), 'app');
    const origin = bare();
    for (const url of [origin, `file://${origin}`, 'ext::sh -c x', 'https://me:pw@github.com/o/n.git', '--upload-pack=x']) {
      expect(await code(git.clone(target, { name: 'origin', url }, []))).toBe('bad-remote');
    }
    expect(await code(git.clone(target, { name: '--origin', url: origin }, [], LOCAL))).toBe('bad-remote');
    expect(await code(git.clone(target, { name: 'origin', url: origin }, [{ name: 'x', url: 'ext::sh' }], LOCAL))).toBe('bad-remote');
    expect(existsSync(target)).toBe(false);
  });

  it('init makes a repo of a folder with files and adds the remotes, committing nothing', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'x.txt'), 'x');
    await git.init(dir, [{ name: 'origin', url: 'https://git.example.com/me/x.git' }]);
    expect(await git.folderState(dir)).toBe('repo');
    expect(await git.remotes(dir)).toEqual([{ name: 'origin', url: 'https://git.example.com/me/x.git' }]);
    expect((await git.log(dir)).commits).toEqual([]);
    await expect(git.init(dir, [])).rejects.toThrow(/already a git repository/);
  });

  it('applyRemotes adds a missing remote, sets a changed URL and never removes one', async () => {
    const dir = repoWithCommit();
    g(dir, 'remote', 'add', 'origin', 'https://old.example.com/me/x.git');
    g(dir, 'remote', 'add', 'fork', 'https://git.example.com/fork/x.git');
    const wanted = [
      { name: 'origin', url: 'https://git.example.com/me/x.git' },
      { name: 'github', url: 'git@github.com:me/x.git' },
    ];
    // An address the folder already has is only replaced for a remote the caller names.
    expect(await git.applyRemotes(dir, wanted)).toEqual({ added: ['github'], changed: [] });
    expect(g(dir, 'remote', 'get-url', 'origin').trim()).toBe('https://old.example.com/me/x.git');
    const result = await git.applyRemotes(dir, wanted, { mayChange: new Set(['origin']) });
    expect(result).toEqual({ added: [], changed: ['origin'] });
    expect(await git.remotes(dir)).toEqual([
      { name: 'fork', url: 'https://git.example.com/fork/x.git' },
      { name: 'github', url: 'git@github.com:me/x.git' },
      { name: 'origin', url: 'https://git.example.com/me/x.git' },
    ]);
  });

  it('applyRemotes leaves a token in the folder’s own config alone, and a remote OtherBench would not store', async () => {
    const dir = repoWithCommit();
    g(dir, 'remote', 'add', 'origin', 'https://me:s3cret-token@git.example.com/me/x.git');
    g(dir, 'remote', 'add', 'legacy', 'http://old.example.com/me/x.git');
    const result = await git.applyRemotes(dir, [
      { name: 'origin', url: 'https://git.example.com/me/x.git' },
      { name: 'legacy', url: 'https://new.example.com/me/x.git' },
      { name: 'github', url: 'git@github.com:me/x.git' },
    ], { mayChange: new Set(['origin', 'legacy', 'github']) });
    expect(result).toEqual({ added: ['github'], changed: [] });
    const raw = await git.remotesRaw(dir);
    expect(raw.find((r) => r.name === 'origin')?.url).toBe('https://me:s3cret-token@git.example.com/me/x.git');
    expect(raw.find((r) => r.name === 'legacy')?.url).toBe('http://old.example.com/me/x.git');
  });

  it('a clone under another remote name still finds the default branch', async () => {
    const target = join(tmp(), 'app');
    await git.clone(target, { name: 'gitea', url: bare() }, [], LOCAL);
    expect((await git.stats(target)).defaultBranch).toBe('main');
  }, 30_000);

  it('remotesRaw keeps the user an ssh URL needs, where remotes redacts it', async () => {
    const dir = repoWithCommit();
    g(dir, 'remote', 'add', 'origin', 'ssh://git@git.example.com/me/x.git');
    expect(await git.remotesRaw(dir)).toEqual([{ name: 'origin', url: 'ssh://git@git.example.com/me/x.git' }]);
    expect(await git.remotes(dir)).toEqual([{ name: 'origin', url: 'ssh://git.example.com/me/x.git' }]);
  });
});

describe.skipIf(!hasGit)('git tab reads', () => {
  /** A clone of a bare origin with a second bare remote that has nothing yet. */
  async function cloned(): Promise<{ dir: string; origin: string; second: string }> {
    const origin = bare();
    const second = join(tmp(), 'second.git');
    execFileSync('git', ['init', '-q', '--bare', second]);
    const dir = join(tmp(), 'app');
    await git.clone(dir, { name: 'origin', url: origin }, [{ name: 'second', url: second }], LOCAL);
    identity(dir);
    return { dir, origin, second };
  }

  it('an empty repo answers an empty log and zero stats, not an error', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'a');
    expect(await git.log(dir)).toEqual({ commits: [], more: false });
    // With a commit but no remote at all, nothing is marked as not pushed: there is nowhere to push to.
    const lone = repo();
    commit(lone, 'a.txt', 'one\n', 'first');
    expect((await git.log(lone)).commits.map((c) => c.unpushed)).toEqual([false]);
    expect(await git.stats(dir)).toMatchObject({ commits30d: 0, lastCommitAt: null, branches: 0, latestTag: null, weekly: new Array<number>(12).fill(0) });
    expect((await git.remotesView(dir)).remotes).toEqual([]);
  });

  it('log pages newest first and marks what is on no remote', async () => {
    const { dir } = await cloned();
    commit(dir, 'b.txt', 'two\n', 'second');
    commit(dir, 'c.txt', 'three\n', 'third');
    const page = await git.log(dir, { limit: 2 });
    expect(page.commits.map((c) => [c.subject, c.unpushed])).toEqual([
      ['third', true],
      ['second', true],
    ]);
    expect(page.more).toBe(true);
    const rest = await git.log(dir, { skip: 2, limit: 2 });
    expect(rest.commits.map((c) => [c.subject, c.unpushed])).toEqual([['first', false]]);
    expect(rest.more).toBe(false);
  }, 30_000);

  it('show gives one commit with its diff and refuses what is not a hash', async () => {
    const { dir } = await cloned();
    commit(dir, 'b.txt', 'two\n', 'second');
    const head = (await git.log(dir, { limit: 1 })).commits[0]!;
    const shown = await git.show(dir, head.sha);
    expect(shown.commit.subject).toBe('second');
    expect(shown.diff).toContain('+++ b/b.txt');
    expect(shown.diff).toContain('+two');
    expect(await code(git.show(dir, '--output=/tmp/x'))).toBe('bad-commit');
    expect(await code(git.show(dir, 'HEAD'))).toBe('bad-commit');
    expect(await code(git.show(dir, 'deadbeefdeadbeef'))).toBe('bad-commit');
  }, 30_000);

  it('remotesView counts what each remote lacks, and push to a named remote leaves the upstream alone', async () => {
    const { dir } = await cloned();
    commit(dir, 'b.txt', 'two\n', 'second');
    let view = await git.remotesView(dir);
    expect(view.branch).toBe('main');
    expect(view.upstream).toBe('origin/main');
    expect(view.remotes).toEqual([
      expect.objectContaining({ name: 'origin', tracked: true, ahead: 1, behind: 0 }),
      expect.objectContaining({ name: 'second', tracked: false, ahead: 2 }),
    ]);

    await git.push(dir, { remote: 'second' });
    view = await git.remotesView(dir);
    expect(view.upstream).toBe('origin/main');
    expect(view.remotes[1]).toMatchObject({ name: 'second', tracked: true, ahead: 0, behind: 0 });
    expect(view.remotes[0]).toMatchObject({ name: 'origin', ahead: 1 });
    expect(view.lastFetchedAt === null || typeof view.lastFetchedAt === 'number').toBe(true);

    expect(await code(git.push(dir, { remote: 'nope' }))).toBe('bad-remote');
    expect(await code(git.push(dir, { remote: '--force' }))).toBe('bad-remote');
  }, 30_000);

  it('push to a named remote sets the upstream when the branch has none', async () => {
    const { dir } = await cloned();
    g(dir, 'switch', '-q', '-c', 'feature');
    commit(dir, 'f.txt', 'f\n', 'feature work');
    await git.push(dir, { remote: 'second' });
    expect((await git.remotesView(dir)).upstream).toBe('second/feature');
  }, 30_000);

  it('fetch brings the remote-tracking refs up to date and records when', async () => {
    const { dir, origin } = await cloned();
    const other = join(tmp(), 'other');
    execFileSync('git', ['clone', '-q', origin, other]);
    identity(other);
    commit(other, 'z.txt', 'z\n', 'from elsewhere');
    g(other, 'push', '-q', 'origin', 'HEAD');
    expect((await git.remotesView(dir)).remotes[0]).toMatchObject({ behind: 0 });
    await git.fetch(dir);
    const view = await git.remotesView(dir);
    expect(view.remotes[0]).toMatchObject({ name: 'origin', behind: 1 });
    expect(typeof view.lastFetchedAt).toBe('number');
  }, 30_000);

  it('stats count commits, branches, the latest tag and changed lines', async () => {
    const { dir } = await cloned();
    g(dir, 'tag', 'v1.0.0');
    commit(dir, 'b.txt', 'one\ntwo\n', 'second');
    g(dir, 'switch', '-q', '-c', 'side');
    commit(dir, 'c.txt', 'x\n', 'side work');
    g(dir, 'switch', '-q', 'main');
    const stats = await git.stats(dir);
    expect(stats.commits30d).toBe(2);
    expect(stats.weekly).toHaveLength(12);
    expect(stats.weekly.at(-1)).toBe(2);
    expect(stats.branches).toBe(2);
    expect(stats.defaultBranch).toBe('main');
    expect(stats.unmerged).toBe(2);
    expect(stats.latestTag).toEqual({ name: 'v1.0.0', commitsSince: 1 });
    expect(stats.lines30d).toEqual({ added: 3, removed: 0 });
    expect(typeof stats.lastCommitAt).toBe('number');
    expect(await git.commitsSinceTag(dir, 'v1.0.0')).toBe(1);
    expect(await git.commitsSinceTag(dir, 'v9')).toBeNull();
    expect(await git.commitsSinceTag(dir, '--all')).toBeNull();
  }, 30_000);

  it('branchList puts each branch against the default one, and deleteBranch only takes a merged one that is not checked out', async () => {
    const { dir } = await cloned();
    g(dir, 'switch', '-q', '-c', 'done');
    commit(dir, 'd.txt', 'd\n', 'done work');
    g(dir, 'switch', '-q', 'main');
    g(dir, 'merge', '-q', '--no-ff', '-m', 'merge done', 'done');
    g(dir, 'switch', '-q', '-c', 'wip');
    commit(dir, 'w.txt', 'w\n', 'work in progress');

    const list = await git.branchList(dir);
    expect(list.base).toBe('main');
    expect(list.truncated).toBe(false);
    const by = Object.fromEntries(list.branches.map((b) => [b.name, b]));
    expect(Object.keys(by).sort()).toEqual(['done', 'main', 'wip']);
    // origin/main is one commit (the clone's); local main is two ahead of it, and wip three.
    expect(by['wip']).toMatchObject({ current: true, merged: false, ahead: 3, behind: 0, upstream: null, subject: 'work in progress' });
    expect(by['main']).toMatchObject({ current: false, upstream: 'origin/main', merged: false, ahead: 2 });
    expect(by['done']).toMatchObject({ current: false, merged: false, ahead: 1 });

    // The branch that is checked out is never deleted, and one with unmerged commits is refused by git itself.
    await expect(git.deleteBranch(dir, 'wip')).rejects.toThrow(/the branch you are on/);
    g(dir, 'switch', '-q', 'main');
    expect(await code(git.deleteBranch(dir, 'wip'))).toBe('git-failed');
    expect((await git.branchList(dir)).branches.map((b) => b.name)).toContain('wip');
    // "done" is merged into main, which is checked out, so the safe delete takes it.
    await git.deleteBranch(dir, 'done');
    expect((await git.branchList(dir)).branches.map((b) => b.name).sort()).toEqual(['main', 'wip']);
    expect(await code(git.deleteBranch(dir, '--force'))).toBe('bad-branch');
    // A name git would expand to some other branch is refused before git sees it.
    expect(await code(git.deleteBranch(dir, '@{-1}'))).toBe('bad-branch');
    expect((await git.branchList(dir)).branches.map((b) => b.name).sort()).toEqual(['main', 'wip']);
    expect(await code(git.deleteBranch(dir, 'nope'))).toBe('git-failed');
  }, 30_000);

  it('branchList in a repo with no default branch leaves the comparison out', async () => {
    const dir = repo();
    g(dir, 'switch', '-q', '-c', 'topic');
    commit(dir, 'a.txt', 'a\n', 'first');
    const list = await git.branchList(dir);
    expect(list.base).toBeNull();
    expect(list.branches).toEqual([expect.objectContaining({ name: 'topic', current: true, ahead: null, behind: null, merged: null })]);
  });
});
