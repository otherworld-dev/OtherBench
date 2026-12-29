import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitRuleRefusal, type GitFacts } from '@otherbench/core/domain/git-rules.js';
import { JobGit, type JobGitOptions } from '../../src/jobs/git.js';

/** The git safety rules' questions, put to real repositories made here. No judged command is ever run. */
let tmp: string;
let repo: string;
let empty: string;
let facts: GitFacts;
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'otherbench-facts-'));
  repo = join(tmp, 'repo');
  empty = join(tmp, 'empty');
  for (const dir of [repo, empty]) mkdirSync(dir);
  git(empty, 'init', '-q', '-b', 'main');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Alex');
  git(repo, 'config', 'user.email', 'alex@example.invalid');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  mkdirSync(join(repo, 'sub'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'branch', 'dev');
  git(repo, 'branch', 'feat/x');
  git(repo, 'update-ref', 'refs/remotes/origin/theirs', 'HEAD');
  git(repo, 'worktree', 'add', '-q', join(repo, 'wt'), 'dev');
  git(repo, 'worktree', 'add', '-q', '--detach', join(tmp, 'detached'));
  facts = new JobGit({ root: join(tmp, 'own'), branchPrefix: 'job' }).branchFacts();
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('JobGit.branchFacts', () => {
  it('says which branch a folder is on, whether it has a commit, and where its work tree starts', async () => {
    expect(await facts.hasHead(join(repo, 'sub'))).toBe(true);
    expect(await facts.branch(join(repo, 'sub'))).toBe('main');
    expect(await facts.branch(join(repo, 'wt'))).toBe('dev');
    expect(await facts.branch(join(tmp, 'detached'))).toBeNull();
    expect(await facts.hasHead(empty)).toBe(false);
    expect(await facts.root!(join(repo, 'sub'))).toBe(await facts.root!(repo));
    expect(await facts.root!(join(repo, 'wt'))).not.toBe(await facts.root!(repo));
  });

  it('knows local and remote branches from files and folders of branches', async () => {
    for (const name of ['dev', 'feat/x', 'theirs']) expect(await facts.hasBranch!(repo, name), name).toBe(true);
    for (const name of ['feat', 'a.txt', 'x', '*', '--all', 'nope']) expect(await facts.hasBranch!(repo, name), name).toBe(false);
  });

  it('throws for a folder that is not there', async () => {
    await expect(facts.hasHead(join(tmp, 'missing'))).rejects.toThrow();
    await expect(facts.branch(join(tmp, 'missing'))).rejects.toThrow();
  });

  it("runs none of the repository's own commands", async () => {
    const marker = join(tmp, 'ran').replace(/\\/g, '/');
    git(repo, 'config', 'core.fsmonitor', `touch '${marker}'`);
    git(repo, 'config', 'alias.symbolic-ref', `!touch '${marker}'`);
    git(repo, 'config', 'core.pager', `touch '${marker}'`);
    await facts.hasHead(repo);
    await facts.branch(repo);
    await facts.root!(repo);
    await facts.hasBranch!(repo, 'dev');
    expect(existsSync(marker)).toBe(false);
  });

  it('answers the rules as the repositories stand', async () => {
    const judge = (command: string, cwd = repo): Promise<string | null> => gitRuleRefusal(command, cwd, facts, { shell: process.platform === 'win32' ? 'cmd' : 'posix' });
    expect(await judge('git commit -m x')).toContain("'main'");
    expect(await judge('cd wt && git commit -m x')).toBeNull();
    expect(await judge('git commit -m x', empty)).toBeNull();
    expect(await judge('git switch dev && cd sub && git commit -m x')).toBeNull();
    expect(await judge('git checkout a.txt && git commit -m x')).toContain("'main'");
    expect(await judge('git checkout theirs && git commit -m x')).toBeNull();
    expect(await judge('cd wt && git switch main && git commit -m x')).toContain("'main'");
    expect(await judge('cd wt && git switch -c y && cd .. && git commit -m x')).toContain("'main'");
    expect(await judge(`git --git-dir=${join(repo, '.git')} commit`, empty)).toContain("'main'");
    expect(await judge('cd missing && git commit')).toContain("couldn't check");
  });

  it("resolves the top of the repository to this machine's folder", async () => {
    const top = 'cd "$(git rev-parse --show-toplevel)" && git commit -m x';
    expect(await gitRuleRefusal(top, join(repo, 'sub'), facts)).toContain("'main'");
    expect(await gitRuleRefusal(top, join(repo, 'wt'), facts)).toBeNull();
    expect(await gitRuleRefusal(top, join(tmp, 'missing'), facts)).toContain("couldn't check");
  });

  it('passes the signal on to every git it starts', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const run: NonNullable<JobGitOptions['run']> = async (_command, _args, o) => (seen.push(o.signal), { code: 0, stdout: 'refs/heads/x', stderr: '', timedOut: false, truncated: false });
    const asked = new JobGit({ root: join(tmp, 'own2'), branchPrefix: 'job', run }).branchFacts();
    const { signal } = new AbortController();
    await asked.hasHead(repo, signal);
    await asked.branch(repo, signal);
    await asked.root!(repo, signal);
    await asked.hasBranch!(repo, 'x', signal);
    expect(seen).toEqual([signal, signal, signal, signal]);
  });
});
