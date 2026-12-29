import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitRuleRefusal, type GitFacts } from '@otherbench/core/domain/git-rules.js';
import { runProcess } from '../../src/code/process.js';
import { linkTarget } from '../../src/jobs/network-git.js';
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

  it('never lets git fetch what a partial clone lacks', async () => {
    const seen: Record<string, string>[] = [];
    const run: NonNullable<JobGitOptions['run']> = async (_command, args, o) => {
      if (!args.includes('config')) seen.push(o.env ?? {});
      return { code: 0, stdout: 'refs/heads/x', stderr: '', timedOut: false, truncated: false };
    };
    const asked = new JobGit({ root: join(tmp, 'own4'), branchPrefix: 'job', run }).branchFacts();
    await asked.hasHead(repo);
    await asked.branch(repo);
    await asked.root!(repo);
    await asked.hasBranch!(repo, 'x');
    expect(seen).toHaveLength(4);
    // No protocol is called "none", and unlike protocol.allow the repository's config can't outrank it.
    for (const env of seen) expect(env).toMatchObject({ GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' });
  });

  it("says in its own words that a folder isn't a repository, whatever git's language", async () => {
    const seen: Record<string, string>[] = [];
    const run: NonNullable<JobGitOptions['run']> = async (_command, _args, o) => {
      seen.push(o.env ?? {});
      return { code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git', timedOut: false, truncated: false };
    };
    await expect(new JobGit({ root: join(tmp, 'own5'), branchPrefix: 'job', run }).branchFacts().root!(tmp)).rejects.toMatchObject({ message: `${tmp} isn't a git repository.` });
    expect(seen.at(-1)).toMatchObject({ LC_ALL: 'C' });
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
    // One a question, and any that read a config file first.
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.every((s) => s === signal)).toBe(true);
  });
});

/**
 * The questions are asked before anyone approves the command, so nothing in a folder may lead git to another machine.
 * Every .git here is made up, and git is only started to read a config file, never in a folder: no share is ever touched.
 */
describe.runIf(process.platform === 'win32')('a repository that points at another machine', () => {
  const SHARE = '//otherbench.invalid/share/repo.git';
  let n = 0;
  let asked: string[][];
  let guarded: GitFacts;
  const own = (): string => {
    const dir = join(tmp, `made-${++n}`);
    mkdirSync(dir);
    return dir;
  };
  /** A folder that looks like a repository, on main. */
  const fakeRepo = (gitDir: string, config = ''): string => {
    for (const d of ['objects/info', 'refs/heads']) mkdirSync(join(gitDir, d), { recursive: true });
    writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(gitDir, 'config'), `[core]\n\trepositoryformatversion = 0\n${config}`);
    return gitDir;
  };
  const refusesAll = async (dir: string): Promise<void> => {
    asked = [];
    for (const ask of [() => guarded.hasHead(dir), () => guarded.branch(dir), () => guarded.root!(dir), () => guarded.hasBranch!(dir, 'dev')]) await expect(ask()).rejects.toThrow('another machine');
    expect(asked).toEqual([]);
    expect(await gitRuleRefusal('git commit -m x', dir, guarded)).toContain("couldn't check");
    expect(asked).toEqual([]);
  };
  const asksAll = async (dir: string): Promise<void> => {
    asked = [];
    await guarded.hasHead(dir);
    await guarded.branch(dir);
    expect(asked).toHaveLength(2);
  };
  /** Links to a share, by path. Windows lets only some accounts make a real one. */
  const links = new Map<string, string>();

  beforeAll(() => {
    const run: NonNullable<JobGitOptions['run']> = async (command, args, o) => {
      if (args.includes('config')) return runProcess(command, args, o);
      asked.push(args);
      return { code: 0, stdout: 'refs/heads/dev', stderr: '', timedOut: false, truncated: false };
    };
    guarded = new JobGit({ root: join(tmp, 'own3'), branchPrefix: 'job', run, linkTarget: (path) => links.get(path) ?? linkTarget(path) }).branchFacts();
  });

  it.each([SHARE, SHARE.replaceAll('/', '\\'), '\\\\?\\UNC\\otherbench.invalid\\share\\r', '//?/UNC/otherbench.invalid/share/r', '\\\\.\\UNC\\otherbench.invalid\\share\\r', '/\\otherbench.invalid/share/r', '///otherbench.invalid/share/r', '//otherbench.invalid'])(
    'a .git file with gitdir: %s',
    async (to) => {
      const dir = own();
      writeFileSync(join(dir, '.git'), `gitdir: ${to}\n`);
      await refusesAll(dir);
      mkdirSync(join(dir, 'a', 'b'), { recursive: true });
      await refusesAll(join(dir, 'a', 'b'));
    }
  );

  it.each(['\\??\\UNC\\otherbench.invalid\\share\\r', '\\??\\C:\\r', '/??/C:/r', '\\\\?\\GLOBALROOT\\Device\\Mup\\otherbench.invalid\\share', '\\\\.\\pipe\\x', '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\r', '\\\\?\\C:\\r\\..\\x', '\\\\.\\C:r', 'real.', 'real ', 'x /../real', 'real\\...\\y'])(
    'a .git file with a path Windows reads in its own way: %j',
    async (to) => {
      const dir = own();
      fakeRepo(join(dir, 'real'));
      writeFileSync(join(dir, '.git'), `gitdir: ${to}\n`);
      asked = [];
      for (const ask of [() => guarded.hasHead(dir), () => guarded.branch(dir)]) await expect(ask()).rejects.toThrow();
      expect(asked).toEqual([]);
      expect(await gitRuleRefusal('git commit -m x', dir, guarded)).toContain("couldn't check");
    }
  );

  it('a folder it names that is not there', async () => {
    const dir = own();
    writeFileSync(join(dir, '.git'), 'gitdir: gone\n');
    const other = own();
    fakeRepo(join(other, '.git'));
    writeFileSync(join(other, '.git', 'commondir'), 'gone\n');
    asked = [];
    for (const d of [dir, other]) await expect(guarded.branch(d)).rejects.toThrow('is not there');
    expect(asked).toEqual([]);
  });

  it("a HEAD git doesn't take for one, with a repository further up", async () => {
    const outer = own();
    writeFileSync(join(outer, '.git'), `gitdir: ${SHARE}\n`);
    fakeRepo(join(outer, 'inner', '.git'));
    // A no-break space is no white space to git, which looks further up then.
    writeFileSync(join(outer, 'inner', '.git', 'HEAD'), 'ref:\u00a0refs/heads/main\n');
    await refusesAll(join(outer, 'inner'));
    writeFileSync(join(outer, 'inner', '.git', 'HEAD'), 'ref: \t refs/heads/main\n');
    await asksAll(join(outer, 'inner'));
  });

  it('a commondir, in what a .git file or folder names, or beside a HEAD in the folder itself', async () => {
    const dir = own();
    fakeRepo(join(dir, 'real'));
    writeFileSync(join(dir, 'real', 'commondir'), `${SHARE}\n`);
    mkdirSync(join(dir, 'wt'));
    writeFileSync(join(dir, 'wt', '.git'), 'gitdir: ../real\n');
    await refusesAll(join(dir, 'wt'));
    await refusesAll(join(dir, 'real'));
    const other = own();
    fakeRepo(join(other, '.git'));
    writeFileSync(join(other, '.git', 'commondir'), SHARE);
    await refusesAll(other);
  });

  it.each([
    `[include]\n\tpath = ${SHARE}/config\n`,
    `[include] path = "${SHARE}/config"\n`,
    '[INCLUDE]\n\tPATH = \\\\\\\\otherbench.invalid\\\\share\\\\c\n',
    `[include]\n\tpath = /\\\n/otherbench.invalid/share/c\n`,
    `[includeIf "gitdir:~/x/"]\n\tpath = ${SHARE}/config\n`,
    `[core]\n\tworktree = ${SHARE}\n`,
    '[include]\n\tpath = more.inc\n',
  ])('a config with %j', async (config) => {
    const dir = own();
    fakeRepo(join(dir, '.git'), config);
    writeFileSync(join(dir, '.git', 'more.inc'), `[include]\n\tpath = ${SHARE}/config\n`);
    await refusesAll(dir);
  });

  it.each(['%(prefix)///otherbench.invalid/share/c', '%(prefix)/etc/x.inc', '%(prefix)', '~someone/x.inc', '~someone', '~someone//otherbench.invalid/share/c', ':(optional)//otherbench.invalid/share/c'])(
    'an include only git can expand: %s',
    async (path) => {
      for (const section of ['include', 'includeIf "gitdir:~/x/"', 'includeIf "onbranch:none"']) {
        const dir = own();
        fakeRepo(join(dir, '.git'), `[${section}]\n\tpath = "${path}"\n`);
        asked = [];
        for (const ask of [() => guarded.hasHead(dir), () => guarded.branch(dir)]) await expect(ask()).rejects.toThrow('includes a file');
        expect(asked).toEqual([]);
        expect(await gitRuleRefusal('git commit -m x', dir, guarded)).toContain("couldn't check");
      }
    }
  );

  it('a work tree with such a name, which git takes as it is written', async () => {
    for (const path of ['%(prefix)/x', '~someone/x', './~x']) {
      const dir = own();
      fakeRepo(join(dir, '.git'), `[core]\n\tworktree = "${path}"\n[include]\n\tpath = "./%(prefix)/x.inc"\n`);
      await asksAll(dir);
    }
  });

  it('refs kept in a folder the config names', async () => {
    const store = join(tmp, 'refs-elsewhere').replace(/\\/g, '/');
    for (const value of [`files://${store}`, `reftable://${store}`, store]) {
      for (const config of [`[extensions]\n\trefStorage = ${value}\n`, `[EXTENSIONS]\n\tREFSTORAGE = "${value}"\n`]) {
        for (const file of ['config', 'config.worktree', 'more.inc']) {
          const dir = own();
          fakeRepo(join(dir, '.git'), file === 'more.inc' ? '[include]\n\tpath = more.inc\n' : '');
          writeFileSync(join(dir, '.git', file), config, { flag: 'a' });
          asked = [];
          for (const ask of [() => guarded.hasHead(dir), () => guarded.branch(dir)]) await expect(ask()).rejects.toThrow('keeps its branches');
          expect(asked).toEqual([]);
          expect(await gitRuleRefusal('git commit -m x', dir, guarded)).toContain("couldn't check");
        }
      }
    }
    for (const value of ['files', 'reftable']) {
      const dir = own();
      fakeRepo(join(dir, '.git'), `[extensions]\n\trefStorage = ${value}\n`);
      await asksAll(dir);
    }
  });

  it("a work tree's own config, and the objects it borrows", async () => {
    const dir = own();
    fakeRepo(join(dir, '.git'));
    writeFileSync(join(dir, '.git', 'config.worktree'), `[core]\n\tworktree = ${SHARE}\n`);
    await refusesAll(dir);
    for (const line of [`${SHARE}/objects`, `"${SHARE}/objects"`, `# borrowed\n${SHARE}/objects`, '../../lender/objects']) {
      const borrower = own();
      fakeRepo(join(borrower, '.git'));
      writeFileSync(join(borrower, '.git', 'objects', 'info', 'alternates'), `${line}\n`);
      mkdirSync(join(borrower, 'lender', 'objects', 'info'), { recursive: true });
      writeFileSync(join(borrower, 'lender', 'objects', 'info', 'alternates'), `${SHARE}/objects\n`);
      await refusesAll(borrower);
    }
  });

  it.each(['\\\\otherbench.invalid\\share\\r', '\\\\?\\UNC\\otherbench.invalid\\share\\r'])('a link to %s on the way', async (share) => {
    const dir = own();
    mkdirSync(join(dir, 'sub'));
    links.set(join(dir, '.git'), share);
    await refusesAll(dir);
    await refusesAll(join(dir, 'sub'));
    const viaLink = own();
    links.set(join(viaLink, 'out'), share);
    writeFileSync(join(viaLink, '.git'), 'gitdir: out/x\n');
    await refusesAll(viaLink);
    // Through a local link first, and as the folder asked about.
    const twice = own();
    links.set(join(twice, 'hop'), '..\\' + basename(viaLink) + '\\out');
    writeFileSync(join(twice, '.git'), 'gitdir: hop/x\n');
    await refusesAll(twice);
    await refusesAll(join(twice, 'hop', 'x'));
    for (const name of ['HEAD', 'config', 'packed-refs', 'refs', 'refs\\heads', 'refs\\heads\\main', 'objects', 'objects\\info']) {
      const inside = own();
      fakeRepo(join(inside, '.git'));
      links.set(join(inside, '.git', name), share);
      await refusesAll(inside);
    }
  });

  it('gives up on links that go round in a circle', async () => {
    const dir = own();
    links.set(join(dir, '.git'), '.git');
    asked = [];
    await expect(guarded.branch(dir)).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  it('leaves everything local alone', async () => {
    const dir = own();
    fakeRepo(join(dir, '.git'), `[remote "origin"]\n\turl = ${SHARE}\n[include]\n\tpath = local.inc\n[include]\n\tpath = ~/otherbench-none.inc\n[extensions]\n\tworktreeConfig = true\n`);
    writeFileSync(join(dir, '.git', 'local.inc'), '[include]\n\tpath = local.inc\n');
    writeFileSync(join(dir, '.git', 'objects', 'info', 'alternates'), '# none\n../../../elsewhere/objects\n');
    await asksAll(dir);
    mkdirSync(join(dir, 'sub'));
    await asksAll(join(dir, 'sub'));
    // Nothing above the repository a folder is in is read.
    const outer = own();
    writeFileSync(join(outer, '.git'), `gitdir: ${SHARE}`);
    fakeRepo(join(outer, 'inner', '.git'));
    await asksAll(join(outer, 'inner'));
    // A device path to this machine's own drive, and a junction.
    const device = own();
    writeFileSync(join(device, '.git'), `gitdir: \\\\?\\${join(dir, '.git')}\n`);
    await asksAll(device);
    const joined = own();
    symlinkSync(join(dir, '.git'), join(joined, '.git'), 'junction');
    await asksAll(joined);
    symlinkSync(dir, join(joined, 'there'), 'junction');
    await asksAll(join(joined, 'there', 'sub'));
    await asksAll(own());
  });

  it('answers for a real work tree, a submodule and a work tree with its own config', async () => {
    const top = own();
    git(top, 'init', '-q', '-b', 'main');
    git(top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', repo, 'mod');
    git(join(top, 'mod'), 'checkout', '-q', '-b', 'in-mod');
    git(top, '-c', 'user.name=Alex', '-c', 'user.email=alex@example.invalid', 'commit', '-q', '-m', 'one');
    git(top, 'config', 'extensions.worktreeConfig', 'true');
    git(top, 'worktree', 'add', '-q', '-b', 'side', join(top, 'wt'));
    git(join(top, 'wt'), 'config', '--worktree', 'user.name', 'Sam');
    expect(await facts.branch(join(top, 'mod'))).toBe('in-mod');
    mkdirSync(join(top, 'mod', 'sub'));
    expect(await facts.branch(join(top, 'mod', 'sub'))).toBe('in-mod');
    expect(await facts.branch(join(top, 'wt'))).toBe('side');
    expect(await facts.branch(top)).toBe('main');
    expect(await facts.hasHead(join(top, 'mod'))).toBe(true);
  });
});
