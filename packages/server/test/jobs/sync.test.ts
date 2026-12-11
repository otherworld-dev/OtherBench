import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProcess } from '../../src/code/process.js';
import { JobGit } from '../../src/jobs/git.js';

/**
 * Pushing an app's working branch to its public copy (docs/features/jobs.md, "Syncing to the public copy"), with real
 * git and two local bare repositories: `gitea.git` as the development repository (`origin`) and `github.git` as the
 * public copy (`github`).
 */
let tmp: string;
let gitea: string;
let github: string;
let app: string;
let other: string;
let markers: string;
let jg: JobGit;
let base: string;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/nonexistent', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
const marker = (name: string): string => `node -e "require('fs').writeFileSync('${join(markers, name).replace(/\\/g, '/')}','x')"`;
const refOf = (bare: string, ref: string): string | null => {
  try {
    return git(tmp, `--git-dir=${bare}`, 'rev-parse', '--verify', '--quiet', ref);
  } catch {
    return null;
  }
};
const refsOf = (bare: string): string => git(tmp, `--git-dir=${bare}`, 'for-each-ref', '--format=%(refname) %(objectname)');
/** A new commit on `branch` of the remote, made in the other clone (so the app's repository hasn't got it). */
const commitTo = (remote: 'origin' | 'github', branch: string, text: string): string => {
  git(other, 'fetch', '-q', remote);
  const start = refOf(remote === 'origin' ? gitea : github, `refs/heads/${branch}`) ?? base;
  git(other, 'checkout', '-q', '-B', branch, start);
  writeFileSync(join(other, 'a.txt'), text);
  git(other, 'commit', '-q', '-am', text.trim());
  git(other, 'push', '-q', remote, `HEAD:refs/heads/${branch}`);
  return git(other, 'rev-parse', 'HEAD');
};
/** Everything of the app's checkout a sync must leave alone. */
const appState = (): Record<string, string> => ({
  head: git(app, 'rev-parse', 'HEAD'),
  branch: git(app, 'branch', '--show-current'),
  branches: git(app, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags'),
  // git's own bookkeeping after any push moves refs/remotes/github/<branch>; nothing else of the remotes' refs.
  tracking: git(app, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes', '--exclude=refs/remotes/github/dev'),
  index: git(app, 'diff', '--cached', '--name-status'),
  status: git(app, 'status', '--porcelain'),
  wip: readFileSync(join(app, 'wip.txt'), 'utf8'),
});
const ask = (over: Partial<Parameters<JobGit['syncBranch']>[0]> = {}, headCommit = ''): Parameters<JobGit['syncBranch']>[0] => ({ appRepo: app, from: 'origin', to: 'github', branch: 'dev', headCommit, ...over });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'otherbench-sync-'));
  gitea = join(tmp, 'gitea.git');
  github = join(tmp, 'github.git');
  app = join(tmp, 'app');
  other = join(tmp, 'other');
  markers = join(tmp, 'markers');
  mkdirSync(markers);
  mkdirSync(join(tmp, 'ob'));
  jg = new JobGit({ root: join(tmp, 'ob'), branchPrefix: 'addon' });
  git(tmp, 'init', '-q', '--bare', '-b', 'dev', gitea);
  git(tmp, 'init', '-q', '--bare', '-b', 'dev', github);
  git(tmp, 'clone', '-q', gitea, app);
  git(app, 'remote', 'add', 'github', github);
  writeFileSync(join(app, 'a.txt'), 'one\n');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'base');
  base = git(app, 'rev-parse', 'HEAD');
  for (const r of ['origin', 'github']) {
    git(app, 'push', '-q', r, 'dev');
    git(app, 'push', '-q', r, 'dev:refs/heads/main');
  }
  git(tmp, 'clone', '-q', gitea, other);
  git(other, 'remote', 'add', 'github', github);
  // On Gitea only: a job branch and a tag, neither of which may ever reach the public copy.
  git(other, 'push', '-q', 'origin', `${base}:refs/heads/addon/cmwjob0000000001`);
  git(other, 'tag', 'v9.9.9', base);
  git(other, 'push', '-q', 'origin', 'v9.9.9');
  // The user's checkout: on another branch, with work in progress, and hooks that would leave a marker.
  git(app, 'checkout', '-q', '-b', 'my-feature');
  writeFileSync(join(app, 'wip.txt'), 'mine\n');
  writeFileSync(join(app, 'a.txt'), 'changed but not committed\n');
  for (const hook of ['pre-push', 'reference-transaction', 'post-checkout', 'post-merge']) writeFileSync(join(app, '.git', 'hooks', hook), `#!/bin/sh\n${marker(`app-${hook}`)}\nexit 0\n`);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('syncing the working branch to the public copy', () => {
  it('pushes exactly the commit as a fast-forward, only that branch, leaving the checkout as it was and running no hook', async () => {
    const merged = commitTo('origin', 'dev', 'two\n');
    const before = appState();
    const githubBefore = refsOf(github);
    const r = await jg.syncBranch(ask({}, merged));
    expect(r).toMatchObject({ outcome: 'pushed', already: false });
    expect(refOf(github, 'refs/heads/dev')).toBe(merged);
    // Only dev moved: main, no tag, no job branch.
    expect(refsOf(github)).toBe(githubBefore.replace(`refs/heads/dev ${base}`, `refs/heads/dev ${merged}`));
    expect(refOf(github, 'refs/tags/v9.9.9')).toBeNull();
    expect(appState()).toEqual(before);
    expect(git(app, 'rev-parse', 'refs/remotes/github/dev')).toBe(merged);
    expect(readdirSync(markers)).toEqual([]);
    // The note is fixed words and short ids: no path, no URL.
    expect(r.note).not.toContain(tmp);
    expect(r.note.length).toBeLessThanOrEqual(300);
  });

  it('is "already there" the second time, so a repeat after a crash is safe', async () => {
    const merged = commitTo('origin', 'dev', 'two\n');
    await jg.syncBranch(ask({}, merged));
    expect(await jg.syncBranch(ask({}, merged))).toMatchObject({ outcome: 'pushed', already: true });
    expect(refOf(github, 'refs/heads/dev')).toBe(merged);
  });

  it('pushes an earlier commit of the branch when the development repository has moved on since', async () => {
    const first = commitTo('origin', 'dev', 'two\n');
    const second = commitTo('origin', 'dev', 'three\n');
    expect(await jg.syncBranch(ask({}, first))).toMatchObject({ outcome: 'pushed', already: false });
    expect(refOf(github, 'refs/heads/dev')).toBe(first);
    expect(await jg.syncBranch(ask({}, second))).toMatchObject({ outcome: 'pushed', already: false });
    expect(refOf(github, 'refs/heads/dev')).toBe(second);
  });

  it('refuses a commit that is on the branch on neither side, and pushes nothing', async () => {
    const elsewhere = commitTo('origin', 'feature-x', 'not merged\n');
    const r = await jg.syncBranch(ask({}, elsewhere));
    expect(r).toMatchObject({ outcome: 'failed', note: expect.stringMatching(/is on dev in neither the development repository nor github/) });
    expect(refOf(github, 'refs/heads/dev')).toBe(base);
    expect(refOf(github, 'refs/heads/feature-x')).toBeNull();
  });

  it('reports diverged and changes nothing when the public copy has commits the development repository lacks', async () => {
    const theirs = commitTo('github', 'dev', 'translation merged on GitHub\n');
    const merged = commitTo('origin', 'dev', 'two\n');
    const githubBefore = refsOf(github);
    const r = await jg.syncBranch(ask({}, merged));
    expect(r).toMatchObject({ outcome: 'diverged', already: false, note: expect.stringMatching(/github's dev .* has commits the other side lacks/) });
    expect(refsOf(github)).toBe(githubBefore);
    expect(refOf(github, 'refs/heads/dev')).toBe(theirs);
  });

  it('counts a public copy that already holds the commit further on as pushed, and changes nothing', async () => {
    const merged = commitTo('origin', 'dev', 'two\n');
    git(other, 'push', '-q', 'github', `${merged}:refs/heads/dev`);
    const later = commitTo('github', 'dev', 'three\n');
    expect(await jg.syncBranch(ask({}, merged))).toMatchObject({ outcome: 'pushed', already: true });
    expect(refOf(github, 'refs/heads/dev')).toBe(later);
  });

  it('brings a merge made on the public copy into the development repository as a fast-forward, when only that side moved', async () => {
    const theirs = commitTo('github', 'dev', 'translation merged on GitHub\n');
    const before = appState();
    const githubBefore = refsOf(github);
    const r = await jg.syncBranch(ask({}, theirs));
    expect(r).toMatchObject({ outcome: 'pushed', already: false, note: expect.stringMatching(/into the development repository/) });
    expect(refOf(gitea, 'refs/heads/dev')).toBe(theirs);
    // The public copy is untouched, and only dev moved on Gitea: main, the job branch and the tag stay.
    expect(refsOf(github)).toBe(githubBefore);
    expect(refOf(gitea, 'refs/heads/main')).toBe(base);
    expect(refOf(gitea, 'refs/heads/addon/cmwjob0000000001')).toBe(base);
    expect(appState().branches).toBe(before.branches);
    expect(readdirSync(markers)).toEqual([]);
    expect(await jg.syncBranch(ask({}, theirs))).toMatchObject({ outcome: 'pushed', already: true });
  });

  it('reports diverged, and brings nothing in, when both sides moved', async () => {
    const theirs = commitTo('github', 'dev', 'translation merged on GitHub\n');
    const ours = commitTo('origin', 'dev', 'merged on Gitea\n');
    const giteaBefore = refsOf(gitea);
    const githubBefore = refsOf(github);
    expect(await jg.syncBranch(ask({}, theirs))).toMatchObject({ outcome: 'diverged', note: expect.stringMatching(/the development repository's dev .* has commits the other side lacks/) });
    expect(refsOf(gitea)).toBe(giteaBefore);
    expect(refsOf(github)).toBe(githubBefore);
    expect(refOf(gitea, 'refs/heads/dev')).toBe(ours);
  });

  it('says a failure to reach a remote may be tried again, and a refusal may not', async () => {
    const merged = commitTo('origin', 'dev', 'two\n');
    git(app, 'remote', 'set-url', 'github', join(tmp, 'gone.git'));
    expect(await jg.syncBranch(ask({}, merged))).toMatchObject({ outcome: 'failed', retryable: true });
    git(app, 'remote', 'set-url', 'github', github);
    const elsewhere = commitTo('origin', 'feature-y', 'not merged\n');
    expect(await jg.syncBranch(ask({}, elsewhere))).toMatchObject({ outcome: 'failed', retryable: false });
  });

  it('never makes the branch on the public copy', async () => {
    const merged = commitTo('origin', 'next', 'two\n');
    expect(await jg.syncBranch(ask({ branch: 'next' }, merged))).toMatchObject({ outcome: 'failed', note: expect.stringMatching(/has no branch next/) });
    expect(refOf(github, 'refs/heads/next')).toBeNull();
  });

  it('pushes nothing when the public copy moves between the read and the push (the lease)', async () => {
    const merged = commitTo('origin', 'dev', 'two\n');
    let racer: string | null = null;
    const racing = new JobGit({
      root: join(tmp, 'ob'),
      branchPrefix: 'addon',
      run: (cmd, args, o) => {
        // Someone pushes a fast-forward to GitHub just before OtherBench's push.
        if (args.includes('push') && racer === null) racer = commitTo('github', 'dev', 'racer\n');
        return runProcess(cmd, args, o);
      },
    });
    const r = await racing.syncBranch(ask({}, merged));
    expect(r).toMatchObject({ outcome: 'failed', note: expect.stringMatching(/nothing was forced/) });
    expect(racer).not.toBeNull();
    expect(refOf(github, 'refs/heads/dev')).toBe(racer);
  });

  it('refuses a job branch, an odd branch, a short commit and odd or equal remotes before any git runs', async () => {
    const run = vi.fn();
    const guarded = new JobGit({ root: join(tmp, 'ob'), branchPrefix: 'addon', run });
    const full = 'a'.repeat(40);
    const cases: Partial<Parameters<JobGit['syncBranch']>[0]>[] = [
      { branch: 'addon/cmwjob0000000001' },
      { branch: 'job/cmwjob0000000001' },
      { branch: '--force' },
      { branch: 'dev:main' },
      { branch: '+dev' },
      { branch: '../main' },
      { headCommit: base.slice(0, 7) },
      { headCommit: 'HEAD' },
      { from: '-oProxyCommand' },
      { to: 'https://example.com/x.git' },
      { to: 'origin' },
    ];
    for (const over of cases) expect(await guarded.syncBranch(ask(over, full)), JSON.stringify(over)).toMatchObject({ outcome: 'failed' });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a remote the app repository does not have', async () => {
    const merged = commitTo('origin', 'dev', 'two\n');
    expect(await jg.syncBranch(ask({ to: 'public' }, merged))).toMatchObject({ outcome: 'failed', note: expect.stringMatching(/missing one of the two remotes/) });
    expect(refOf(github, 'refs/heads/dev')).toBe(base);
  });

  it('plants bait that plain git does run (the control)', () => {
    git(app, '-c', 'core.hooksPath=.git/hooks', 'push', '-q', 'github', 'dev:refs/heads/control');
    expect(readdirSync(markers)).toEqual(expect.arrayContaining(['app-pre-push']));
  });
});
