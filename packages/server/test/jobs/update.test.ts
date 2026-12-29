import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isSandboxProtected, JobGit, SANDBOX_PROTECTED_PATHS, updateMergeCommand } from '../../src/jobs/git.js';
import { PROTECTED_PATHS } from '../../../sandbox/resources/agent-core.mjs';

/**
 * Bringing a continued job's branch up to date (docs/features/jobs.md, "Bringing a job's branch up to date"), with
 * real git: a local bare repository as the development remote, the app's own clone, and a job folder made by
 * `cloneForJob`. The sandbox is stood in for by bash run in the job folder, so the recipe itself is what is tested.
 */
let tmp: string;
let remote: string;
let app: string;
let other: string;
let folder: string;
let markers: string;
let jg: JobGit;
let tip: string;
let sandboxCalls: { chatId: string; folder: string; command: string }[];
let sandboxAnswer: 'run' | 'null';
const JOB = 'cmwupdate0000000001';
const NEXT = 'cmwupdate0000000002';
const BRANCH = `test/${JOB}`;
const CHAT = 'chat-1';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/nonexistent', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
const marker = (name: string): string => `node -e "require('fs').writeFileSync('${join(markers, name).replace(/\\/g, '/')}','x')"`;
/** A new commit on dev of the development repository, made in another clone (so the app's repository hasn't got it). */
const devCommit = (path: string, text: string, branch = 'dev'): string => {
  git(other, 'fetch', '-q', 'origin');
  const known = git(other, 'for-each-ref', '--format=%(refname)', `refs/remotes/origin/${branch}`) !== '';
  git(other, 'checkout', '-q', '-B', branch, known ? `origin/${branch}` : 'origin/dev');
  mkdirSync(join(other, path, '..'), { recursive: true });
  writeFileSync(join(other, path), text);
  git(other, 'add', '--', path);
  git(other, 'commit', '-q', '-m', `dev: ${path}`);
  git(other, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(other, 'rev-parse', 'HEAD');
};
const appState = (): Record<string, string> => ({
  head: git(app, 'rev-parse', 'HEAD'),
  branch: git(app, 'branch', '--show-current'),
  refs: git(app, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/remotes'),
  status: git(app, 'status', '--porcelain'),
  wip: readFileSync(join(app, 'wip.txt'), 'utf8'),
});
const ask = (commit: string, over: Partial<Parameters<JobGit['updateBranch']>[0]> = {}): Parameters<JobGit['updateBranch']>[0] => ({
  appRepo: app,
  remote: 'origin',
  sourceBranch: 'dev',
  commit,
  folder,
  jobId: NEXT,
  branchJobId: JOB,
  branch: BRANCH,
  chatId: CHAT,
  ...over,
});
const leftovers = (): string[] => [
  ...readdirSync(join(folder, '.git')).filter((n) => n.includes('otherbench-update')),
  ...(existsSync(join(tmp, 'ob', 'update-bundles')) ? readdirSync(join(tmp, 'ob', 'update-bundles')) : []),
  ...git(app, 'for-each-ref', '--format=%(refname)', 'refs/otherbench-update').split('\n').filter(Boolean),
];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'otherbench-update-'));
  remote = join(tmp, 'remote.git');
  app = join(tmp, 'app');
  other = join(tmp, 'other');
  markers = join(tmp, 'markers');
  mkdirSync(markers);
  mkdirSync(join(tmp, 'ob'));
  sandboxCalls = [];
  sandboxAnswer = 'run';
  jg = new JobGit({
    root: join(tmp, 'ob'),
    branchPrefix: 'test',
    // The sandbox, stood in for: the fixed command, run by bash in the job folder.
    sandboxRun: async (o) => {
      sandboxCalls.push({ chatId: o.chatId, folder: o.folder, command: o.command });
      if (sandboxAnswer === 'null') return null;
      const r = spawnSync('bash', ['-c', o.command], { cwd: o.folder, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
      return { exitCode: r.status, output: `${r.stdout}${r.stderr}`, timedOut: false };
    },
  });
  git(tmp, 'init', '-q', '--bare', '-b', 'dev', remote);
  git(tmp, 'clone', '-q', remote, app);
  writeFileSync(join(app, 'a.txt'), 'one\n');
  writeFileSync(join(app, 'b.txt'), 'bee\n');
  writeFileSync(join(app, 'CLAUDE.md'), '# rules\n');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'base');
  git(app, 'push', '-q', 'origin', 'dev');
  git(tmp, 'clone', '-q', remote, other);
  // The job: a clone of the app on its own branch, with a commit of its work on a.txt.
  folder = join(tmp, 'jobs', JOB);
  await jg.cloneForJob({ source: app, dest: folder, startCommit: git(app, 'rev-parse', 'HEAD'), branch: BRANCH });
  writeFileSync(join(folder, 'a.txt'), 'one\njob\n');
  git(folder, 'commit', '-q', '-am', 'job work');
  tip = git(folder, 'rev-parse', 'HEAD');
  // Bait: hooks in the app repository that would leave a marker. The user's own work in progress there.
  for (const hook of ['reference-transaction', 'post-checkout', 'post-merge', 'pre-auto-gc']) writeFileSync(join(app, '.git', 'hooks', hook), `#!/bin/sh\n${marker(`app-${hook}`)}\nexit 0\n`);
  git(app, 'checkout', '-q', '-b', 'my-feature');
  writeFileSync(join(app, 'wip.txt'), 'mine\n');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('bringing a job branch up to date', () => {
  it('merges exactly the commit, as a merge commit of the old tip and it, leaving nothing behind', async () => {
    const commit = devCommit('b.txt', 'bee\nfrom dev\n');
    const before = appState();
    const r = await jg.updateBranch(ask(commit));
    expect(r).toMatchObject({ ok: true, base: commit, merged: true, conflicts: [] });
    const head = git(folder, 'rev-parse', BRANCH);
    expect(git(folder, 'rev-list', '--parents', '--max-count=1', head).split(' ')).toEqual([head, tip, commit]);
    expect(git(folder, 'log', '-1', '--format=%s', head)).toBe(`Merge dev at ${commit.slice(0, 10)} into ${BRANCH}`);
    expect(readFileSync(join(folder, 'b.txt'), 'utf8')).toBe('bee\nfrom dev\n');
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('one\njob\n');
    expect(git(folder, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    // In the sandbox, for the job's chat and folder; the app's checkout, branches and work in progress untouched.
    expect(sandboxCalls).toEqual([{ chatId: CHAT, folder, command: expect.stringContaining('merge --no-ff') }]);
    expect(appState()).toEqual(before);
    expect(readdirSync(markers)).toEqual([]);
    expect(leftovers()).toEqual([]);
    // The job folder still has no remotes.
    expect(git(folder, 'remote')).toBe('');
  });

  it('leaves conflicts in the working tree, names them, and leaves the branch where it was', async () => {
    const commit = devCommit('a.txt', 'one\ndev\n');
    const r = await jg.updateBranch(ask(commit));
    expect(r).toMatchObject({ ok: true, base: commit, merged: true, conflicts: ['a.txt'] });
    expect(git(folder, 'rev-parse', BRANCH)).toBe(tip);
    expect(readFileSync(join(folder, '.git', 'MERGE_HEAD'), 'utf8').trim()).toBe(commit);
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    expect(leftovers()).toEqual([]);
    // The chat finishes it with an ordinary commit, which is the merge.
    writeFileSync(join(folder, 'a.txt'), 'one\njob\ndev\n');
    git(folder, 'add', 'a.txt');
    git(folder, 'commit', '-q', '--no-edit');
    expect(git(folder, 'rev-list', '--parents', '--max-count=1', 'HEAD').split(' ').slice(1)).toEqual([tip, commit]);
  });

  it('does nothing when the branch has the commit already', async () => {
    const commit = devCommit('b.txt', 'bee\nfrom dev\n');
    expect(await jg.updateBranch(ask(commit))).toMatchObject({ ok: true, merged: true });
    sandboxCalls = [];
    const head = git(folder, 'rev-parse', BRANCH);
    expect(await jg.updateBranch(ask(commit))).toEqual({ ok: true, base: commit, merged: false, conflicts: [], note: expect.stringMatching(/already has/) });
    expect(sandboxCalls).toEqual([]);
    expect(git(folder, 'rev-parse', BRANCH)).toBe(head);
  });

  it('refuses a commit that is not on that branch of the development remote, before the sandbox', async () => {
    const elsewhere = devCommit('b.txt', 'bee\nelsewhere\n', 'side');
    const r = await jg.updateBranch(ask(elsewhere));
    expect(r).toEqual({ ok: false, note: expect.stringMatching(/is not on dev in the development repository/) });
    expect(sandboxCalls).toEqual([]);
    expect(git(folder, 'rev-parse', BRANCH)).toBe(tip);
    expect(leftovers()).toEqual([]);
  });

  it('refuses a commit nobody has, and a branch the remote lacks', async () => {
    expect(await jg.updateBranch(ask('a'.repeat(40)))).toEqual({ ok: false, note: expect.stringMatching(/is not on dev/) });
    const commit = devCommit('b.txt', 'bee\n2\n');
    expect(await jg.updateBranch(ask(commit, { sourceBranch: 'nope' }))).toEqual({ ok: false, note: expect.stringMatching(/couldn't be fetched/) });
    expect(sandboxCalls).toEqual([]);
  });

  it.each(['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md'])('refuses a merge that would write a file the sandbox keeps a job off: %s', async (file) => {
    const commit = devCommit(file, '# new rules\n');
    const r = await jg.updateBranch(ask(commit));
    expect(r).toEqual({ ok: false, note: expect.stringContaining(`would change ${file}, which a job's sandbox can't write`) });
    expect(sandboxCalls).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  it('refuses a job folder with uncommitted changes to tracked files, changing nothing', async () => {
    const commit = devCommit('b.txt', 'bee\nfrom dev\n');
    writeFileSync(join(folder, 'a.txt'), 'half done\n');
    const r = await jg.updateBranch(ask(commit));
    expect(r).toEqual({ ok: false, note: expect.stringMatching(/uncommitted changes/) });
    expect(git(folder, 'rev-parse', BRANCH)).toBe(tip);
    expect(existsSync(join(folder, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('half done\n');
    expect(leftovers()).toEqual([]);
  });

  it('says when an untracked file is in the way, merging nothing', async () => {
    const commit = devCommit('c.txt', 'from dev\n');
    writeFileSync(join(folder, 'c.txt'), 'mine, untracked\n');
    const r = await jg.updateBranch(ask(commit));
    expect(r).toEqual({ ok: false, note: expect.stringMatching(/git couldn.t start the merge.*would be overwritten/) });
    expect(git(folder, 'rev-parse', BRANCH)).toBe(tip);
  });

  it('refuses a job folder that is not on its branch', async () => {
    const commit = devCommit('b.txt', 'bee\nfrom dev\n');
    git(folder, 'checkout', '-q', '--detach');
    expect(await jg.updateBranch(ask(commit))).toEqual({ ok: false, note: expect.stringMatching(/isn't on test\//) });
  });

  it('refuses names, folders and ids that are not the chain\'s own, before anything runs', async () => {
    const commit = devCommit('b.txt', 'bee\nfrom dev\n');
    const bad: Partial<Parameters<JobGit['updateBranch']>[0]>[] = [
      { branch: 'test/cmwother000000001' },
      { branchJobId: 'cmwother000000001' },
      { sourceBranch: `test/${JOB}` },
      { sourceBranch: '--upload-pack=x' },
      { remote: 'github' },
      { remote: '-x' },
      { commit: commit.slice(0, 10) },
      { jobId: 'BAD' },
    ];
    for (const over of bad) expect(await jg.updateBranch(ask(over.commit ?? commit, over)), JSON.stringify(over)).toMatchObject({ ok: false });
    expect(sandboxCalls).toEqual([]);
    expect(git(folder, 'rev-parse', BRANCH)).toBe(tip);
  });

  it('says so when the sandbox cannot be used, or there is none', async () => {
    const commit = devCommit('b.txt', 'bee\nfrom dev\n');
    sandboxAnswer = 'null';
    expect(await jg.updateBranch(ask(commit))).toEqual({ ok: false, note: expect.stringMatching(/sandbox couldn't be used/) });
    expect(leftovers()).toEqual([]);
    const none = new JobGit({ root: join(tmp, 'ob'), branchPrefix: 'test' });
    expect(await none.updateBranch(ask(commit))).toEqual({ ok: false, note: expect.stringMatching(/can't merge in a job's sandbox/) });
  });
});

describe('the update recipe', () => {
  it('builds only from plain values', () => {
    const ok = { branch: BRANCH, bundle: `otherbench-update-${'a'.repeat(24)}.bundle`, ref: 'refs/otherbench-update/test/cmwupdate0000000002/base', commit: 'b'.repeat(40), message: 'Merge dev at bbbbbbbbbb into x' };
    expect(updateMergeCommand(ok)).toContain(`'${'b'.repeat(40)}'`);
    for (const over of [{ branch: "x'; rm -rf /" }, { bundle: '../x.bundle' }, { ref: 'refs/heads/dev' }, { commit: 'HEAD' }, { message: "it's" }]) {
      expect(() => updateMergeCommand({ ...ok, ...over })).toThrow(/refused/);
    }
  });

  it('knows the same protected paths as the sandbox agent', () => {
    expect([...SANDBOX_PROTECTED_PATHS]).toEqual(PROTECTED_PATHS);
    expect(isSandboxProtected('CLAUDE.md')).toBe(true);
    expect(isSandboxProtected('claude.md')).toBe(true);
    expect(isSandboxProtected('agents.md')).toBe(true);
    expect(isSandboxProtected('AGENTS.override.md')).toBe(true);
    expect(isSandboxProtected('.vscode/settings.json')).toBe(true);
    expect(isSandboxProtected('.claude/CLAUDE.md')).toBe(false);
    expect(isSandboxProtected('docs/CLAUDE.md')).toBe(false);
  });
});
