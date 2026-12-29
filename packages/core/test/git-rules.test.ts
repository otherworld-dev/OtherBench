import { describe, expect, it, vi } from 'vitest';
import { GIT_BRANCH_UNCHECKED, gitRuleRefusal, mayRunGit, type GitFacts, type GitRuleOptions } from '../src/domain/git-rules.js';

/** Repositories by folder: the branch each is on, null for a detached HEAD, '' for one with no commits. Any other folder throws, as a missing one does. */
function facts(repos: Record<string, string | null>, branches: string[] = ['main', 'master', 'dev', 'feat/x']): GitFacts {
  const at = (dir: string): string => {
    const key = Object.keys(repos)
      .filter((r) => dir === r || dir.startsWith(r + '/') || dir.startsWith(r + '\\'))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new Error(`no such folder: ${dir}`);
    return key;
  };
  return {
    hasHead: async (dir) => repos[at(dir)] !== '',
    branch: async (dir) => repos[at(dir)] ?? null,
    root: async (dir) => at(dir),
    hasBranch: async (dir, name) => at(dir) !== '' && branches.includes(name),
  };
}

const MAIN = facts({ '/repo': 'main', '/other': 'dev', '/repo/.wt/x': 'feat/x' });
const DEV = facts({ '/repo': 'dev', '/other': 'main' });
const PRIVATE = facts({ '/repo': 'private/plan' });
const judge = (command: string, f: GitFacts = MAIN, options: GitRuleOptions = {}, cwd: string | null = '/repo'): Promise<string | null> => gitRuleRefusal(command, cwd, f, options);

const refused = async (command: string, f: GitFacts = MAIN, options: GitRuleOptions = {}, cwd: string | null = '/repo'): Promise<string> => {
  const why = await judge(command, f, options, cwd);
  expect(why, command).not.toBeNull();
  return why ?? '';
};
const allowed = async (command: string, f: GitFacts = MAIN, options: GitRuleOptions = {}, cwd: string | null = '/repo'): Promise<void> => expect(await judge(command, f, options, cwd), command).toBeNull();

const COMMITS = ['git commit -m x', 'git -C . commit', 'FOO=1 git commit', 'git -c a=b cherry-pick x', 'git revert x', 'git am x', 'git merge --continue'];
const PUSHES = [
  'git push --force',
  'git push -f',
  'git push -uf origin x',
  'git push origin +dev',
  'git push --force-if-includes',
  'git push --force-with-lease',
  'git push --force-with-lease=dev',
  'git push github --all',
  'git push --mirror github',
  'git push --mirror origin',
  'git push --mirror',
  'git push --force-with-lease=dev:HEAD',
  'git push github claude-files',
  'git push github private/x',
  'git push github archive/x',
];
/** One command, in every wrapping the rules see through. */
const wrapped = (c: string): string[] => [
  `cd x && ${c}`,
  `cmd /c "${c}"`,
  `cmd.exe /d /s /c "${c}"`,
  `cmd //c "${c}"`,
  `cmd.exe //d //s //c "${c}"`,
  `cmd //c ${c}`,
  `powershell -Command "${c}"`,
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "${c}"`,
  `pwsh -c '${c}'`,
  `bash -lc '${c}'`,
  `bash -euo pipefail -c '${c}'`,
  `bash -eo pipefail -c '${c}'`,
  `bash -ceuo pipefail '${c}'`,
  `bash -c -o pipefail '${c}'`,
  `sh -c "${c}"`,
  c.replace(/\bgit /, 'git.exe '),
  c.replace(/\bgit /, '"C:\\Program Files\\Git\\cmd\\git.exe" '),
];

describe('commits on main', () => {
  it.each(COMMITS)('refuses %s, however it is wrapped', async (c) => {
    for (const line of [c, ...wrapped(c)]) expect(await refused(line)).toContain("'main'");
    expect(await refused(c, facts({ '/repo': 'master' }))).toContain("'master'");
  });

  it.each(COMMITS)('allows %s on dev, on a detached HEAD and in a repository with no commits', async (c) => {
    for (const line of [c, ...wrapped(c)]) await allowed(line, DEV);
    await allowed(c, facts({ '/repo': null }));
    await allowed(c, facts({ '/repo': '' }));
  });

  it.each(['git merge dev', 'git status', 'git log --grep=commit', 'git commit-graph write', 'git cherry-pick --abort', 'git merge --abort', 'command -v git && echo commit', 'git stash', 'npm run git commit'])('allows %s on main', (c) => allowed(c));

  it('tells the model what to do instead', async () => {
    expect(await refused('git commit -m x')).toContain('git switch -c');
  });
});

describe('pushes', () => {
  it.each(PUSHES)('refuses %s, however it is wrapped, on any branch', async (c) => {
    for (const line of [c, ...wrapped(c)]) await refused(line, DEV);
    // No branch is needed to judge one.
    await refused(c, facts({}));
    await refused(c, facts({}), {}, null);
  });

  it.each([
    'git push',
    'git push origin dev',
    'git push -u origin feat/x',
    'git push origin claude-files',
    'git push origin private/x',
    'git push origin --all',
    'git push origin --branches',
    'git push --all',
    'git push --no-mirror origin dev',
    'git push origin mirror',
    'git push origin Private/x',
    'git push origin CLAUDE-FILES',
    'git push github Docs/Archive-notes',
    'git push github Claude-Files-Tool',
    "git push github 'Release/*'",
    'git push --force-with-lease=dev:ABC123',
    'git push --force-with-lease=refs/heads/dev:0123456789abcdef0123456789abcdef01234567 origin dev',
    `git push --force-with-lease=dev:${'a1'.repeat(32)}`,
    'git push "--force-with-lease=dev:abc123" origin dev',
    'git push --force-with-lease=$BRANCH:abc123',
    'git push --force-with-lease=dev:abc123',
    'git push --force-with=dev:abc123',
    'git push --follow-tags origin dev',
    'git push github dev',
    'git push github',
    'git push github HEAD',
    'git push github v1.0',
    'git push -o force origin dev',
    'git push -oforce origin dev',
    'git push --push-option --force origin dev',
    'git push --push-option=ci.skip github dev',
    'git push --no-force origin dev',
    'git push github docs/archive-notes',
    'git push github --tags',
    "git push github 'refs/tags/*'",
    "git push github 'refs/heads/release/*'",
    'echo git push --force-thing',
    'echo git push --force',
    'git log --grep=force',
    'git fetch --force',
    'git tag -f v1',
    'git branch -f x dev',
    'git clean -fd',
  ])('allows %s', (c) => allowed(c, DEV));

  it.each([
    'git push --forc',
    'git push --force-with',
    'git push --mirr github',
    'git push --branches github',
    'git push github dev:private/x',
    'git push github private/x:dev',
    'git push github refs/heads/claude-files',
    'git push github dev:refs/heads/archive/y',
    'git push github refs/remotes/origin/private/x:refs/heads/y',
    "git push github 'refs/heads/*:refs/heads/*'",
    "git push github 'refs/heads/priv*'",
    'git push github dev private/x',
    'git push --repo github --all',
    'git push --repo=github --all',
    'git push -o x github claude-files',
    'git push --push-option x github claude-files',
    'git push -- github claude-files',
    'git push https://github.com/me/x.git private/y',
    'git push git@github.com:me/x.git claude-files',
    'git push github Private/x',
    'git push github CLAUDE-FILES',
    'git push github Claude-Files~1:refs/heads/x',
    'git push github Archive/old',
    'git push github dev:refs/heads/PRIVATE/x',
    'git push github dev:Refs/Heads/Archive/x',
    "git push github 'Archive/*'",
    "git push github 'refs/heads/PRIV*'",
    "git push github 'Claude*:Claude*'",
  ])('refuses %s', async (c) => void (await refused(c, DEV)));

  it.each(['git push --mirror', 'git push --mirror origin', 'git push origin --mirror', 'git push --mirr gitea', 'git push --mi origin', 'git push --m', 'git push --mirror https://git.example/x.git', 'git push --repo=origin --mirror'])(
    'calls %s a force push, whatever the remote',
    async (c) => expect(await refused(c, DEV)).toContain('force push')
  );

  it.each([
    '--force-with-lease=dev:$SHA',
    '--force-with-lease=dev:${SHA}',
    '"--force-with-lease=dev:$SHA"',
    '--force-with-lease=dev:$(git rev-parse origin/dev)',
    '"--force-with-lease=dev:$(git rev-parse origin/dev)"',
    '--force-with-lease=dev:`git rev-parse origin/dev`',
    '--force-with-lease=dev:origin/dev',
    '--force-with-lease=dev:dev',
    '--force-with-lease=dev:HEAD~1',
    '--force-with-lease=dev:',
    '--force-with-lease=:abc123',
    '--force-with-lease=dev:abc12',
    '--force-with-lease=dev:abc123~1',
    '--force-with-lease=dev:abc123$X',
    `--force-with-lease=dev:${'a'.repeat(65)}`,
    '--force-with-l=dev:origin/dev',
    '--force-with-lease=dev:abc123 --force-with-lease=x:HEAD',
  ])('refuses %s, whose expected commit is not a literal id', async (o) => {
    for (const c of [`git push ${o} origin dev`, `git push origin dev ${o}`]) expect(await refused(c, DEV)).toContain('without the commit it expects');
  });

  it('judges a push of the branch you are on by its name', async () => {
    for (const c of ['git push github', 'git push -u github HEAD', 'git push github @', 'git push github HEAD:dev', 'git push --repo=github', 'git push --repo github', 'git push github "$(git branch --show-current)"']) {
      await refused(c, PRIVATE);
      await refused(c, facts({ '/repo': 'claude-files' }));
      await refused(c, facts({ '/repo': 'archive/old' }));
      for (const name of ['Private/plan', 'CLAUDE-FILES', 'Archive/old']) await refused(c, facts({ '/repo': name }));
      await allowed(c, DEV);
    }
    await allowed('git push origin', PRIVATE);
    await allowed('git push github --tags', PRIVATE);
    expect(await refused('git switch private/x && git push github', DEV)).toContain(GIT_BRANCH_UNCHECKED);
    await refused('git switch -c private/x && git push github', DEV);
    expect(await refused('git push github', facts({}))).toContain(GIT_BRANCH_UNCHECKED);
  });
});

describe('which folder', () => {
  it.each([
    'cd /other && git commit',
    'cd /other; git commit',
    'pushd /other && git commit',
    'git -C /other commit',
    'git -C /ot -C ../other commit',
    'git --git-dir=/other/.git commit',
    'git --git-dir /other/.git commit',
    'GIT_DIR=/other/.git git commit',
    'export GIT_DIR=/other/.git; git commit',
    'cd sub; cd ../../other && git commit',
    'cd /other || exit 1; git commit',
    'bash -c "cd /other && git commit"',
    '(cd /other && git commit)',
    'cd "/other" && git commit',
    'cd -- /other && git commit',
    'env -C /other git commit',
  ])('%s is judged by /other', async (c) => {
    await allowed(c, MAIN);
    expect(await refused(c, DEV)).toContain("'main'");
  });

  it.each(['(cd /other); git commit', 'cd /other | cat; git commit', 'pushd /other; popd; git commit', 'cd /other || git commit', 'bash -c "cd /other"; git commit', 'git --work-tree=/other commit'])(
    '%s is judged by the folder it starts in',
    async (c) => {
      expect(await refused(c, MAIN)).toContain("'main'");
      await allowed(c, DEV);
    }
  );

  it.each(['cd $X && git commit','cd - && git commit', 'git -C $X commit', 'GIT_DIR=$X git commit', 'cd ~/x && git commit', 'cd /missing && git commit', 'cd wor* && git commit', 'popd; git commit'])(
    "%s can't be worked out",
    async (c) => {
      expect(await refused(c, DEV)).toContain(GIT_BRANCH_UNCHECKED);
    }
  );

  it('knows ~ when told the home folder, and nothing without a folder', async () => {
    await allowed('cd ~/x && git commit', facts({ '/home/me': 'dev' }), { home: '/home/me' });
    expect(await refused('git commit', DEV, {}, null)).toContain(GIT_BRANCH_UNCHECKED);
    await allowed('cd $X && git push origin dev && git status', DEV);
  });

  it('reads Windows folders in each shell', async () => {
    const win = facts({ 'E:\\Git\\app': 'main', 'E:\\Git\\other': 'dev' });
    const cwd = 'E:\\Git\\app';
    await allowed('cd /e/Git/other && git commit', win, {}, cwd);
    await allowed('cd "E:\\Git\\other" && git commit', win, {}, cwd);
    await allowed('cd /d E:\\Git\\other && git commit', win, { shell: 'cmd' }, cwd);
    await allowed('cd ..\\other & git commit', win, { shell: 'cmd' }, cwd);
    await allowed('Set-Location -LiteralPath E:\\Git\\other; git commit', win, { shell: 'powershell' }, cwd);
    await allowed('sl ..\\other; git commit', win, { shell: 'powershell' }, cwd);
    // cmd's cd doesn't change the drive without /d.
    expect(await refused('cd D:\\x && git commit', win, { shell: 'cmd' }, cwd)).toContain("'main'");
    const ps: GitRuleOptions = { shell: 'powershell' };
    for (const more of ['-ErrorAction Stop', '-ea Stop', '-ErrorAction:Stop -Verbose', '-PassThru -OutVariable o']) {
      await allowed(`Set-Location E:\\Git\\other ${more}; git commit`, win, ps, cwd);
      await allowed(`Set-Location ${more} -Path E:\\Git\\other; git commit`, win, ps, cwd);
      expect(await refused(`Set-Location E:\\Git\\app\\src ${more}; git commit`, win, ps, 'E:\\Git\\other')).toContain("'main'");
    }
    expect(await refused('Set-Location E:\\Git\\other -Nonsense x; git commit', win, ps, cwd)).toContain(GIT_BRANCH_UNCHECKED);
    // A share is never touched to find out.
    const spy = vi.fn(async () => true);
    expect(await refused('git -C //host/share commit', { hasHead: spy, branch: async () => 'dev' }, {}, cwd)).toContain(GIT_BRANCH_UNCHECKED);
    expect(spy).not.toHaveBeenCalled();
  });

  it("maps the sandbox's folders back to this machine's", async () => {
    const win = facts({ 'E:\\Git\\app': 'main', 'E:\\Git\\other': 'dev' });
    const box: GitRuleOptions = { sandbox: true };
    await allowed('cd /mnt/e/Git/other && git commit', win, box, 'E:\\Git\\other');
    await allowed('cd ../other && git commit', win, box, 'E:\\Git\\app');
    expect(await refused('cd /mnt/e/Git/app/src && git commit', win, box, 'E:\\Git\\other')).toContain("'main'");
    expect(await refused('cd /tmp/x && git commit', win, box, 'E:\\Git\\other')).toContain(GIT_BRANCH_UNCHECKED);
    // With file access off the command has none of this machine's folders, whatever it names.
    expect(await refused('cd /mnt/e/Git/other && git commit', win, box, null)).toContain(GIT_BRANCH_UNCHECKED);
  });
});

describe('a branch changed on the same line', () => {
  it.each([
    'git checkout main && git commit',
    'git switch main; git commit',
    'git checkout -q main; git commit',
    '(git checkout main) && git commit',
    'git checkout main 2>&1 | tail -1; git commit',
    'git switch -c x main && git switch main && git commit',
    'git worktree add ../w main && cd ../w && git commit',
    'git branch -m main && git commit',
    'git symbolic-ref HEAD refs/heads/main && git commit',
    'git checkout MAIN && git commit',
  ])('%s is refused from dev', async (c) => {
    expect((await refused(c, DEV)).toLowerCase()).toContain("'main'");
  });

  it.each([
    'git switch -c x && git commit',
    'git checkout -b x && git add . && git commit',
    'git checkout -qb x && git commit',
    'git switch dev && git commit',
    'git checkout dev; git commit',
    'git branch x && git checkout x && git commit',
    'git switch dev || git switch -c dev; git commit',
    'git switch -c x && cd sub && git commit',
    'git checkout --detach && git commit',
    'git checkout -t origin/feat/y && git commit',
    'git worktree add ../w -b feat/y && cd ../w && git commit',
    'mkdir ../n && cd ../n && git init && git add . && git commit -m first',
  ])('%s is allowed from main', (c) => allowed(c));

  it.each([
    'git checkout -- a.txt && git commit',
    'git checkout . && git commit',
    'git checkout README.md && git commit',
    'git checkout dev -- a.txt && git commit',
    'git switch -c x && cd /repo && git switch main && git commit',
    'git worktree add .wt/new -b feat/y && git commit',
    'cd .wt/x && git switch -c y && cd /repo && git commit',
  ])('%s is still on main', async (c) => void (await refused(c)));

  it.each(['git checkout $B && git commit', 'git switch - && git commit', 'git switch nosuch; git commit'])("%s can't be worked out", async (c) => {
    expect(await refused(c, DEV)).toContain(GIT_BRANCH_UNCHECKED);
  });
});

describe('the top of the repository, asked for on the line', () => {
  const TOP = 'git rev-parse --show-toplevel';
  it.each([`cd "$(${TOP})" && git commit`, `cd $(${TOP}) && git commit`, `cd "$( git  rev-parse --show-toplevel )"; git commit`, `git -C "$(${TOP})" commit`, `pushd "$(${TOP})" && git commit`, `cd sub && cd "$(${TOP})" && git commit`])('%s', async (c) => {
    await allowed(c, DEV);
    expect(await refused(c, MAIN)).toContain("'main'");
    // The question is about the folder the shell is in, not the one the line starts in.
    await allowed(`cd /other && ${c}`, MAIN);
    expect(await refused(`cd /other && ${c}`, DEV)).toContain("'main'");
  });

  it("is the shell's own folder's, whatever git or env is told", async () => {
    expect(await refused(`git -C /other -C "$(${TOP})" commit`, MAIN)).toContain("'main'");
    expect(await refused(`env -C /other git -C "$(${TOP})" commit`, MAIN)).toContain("'main'");
  });

  it('in PowerShell, with the path git prints on Windows', async () => {
    const win = (branch: string): GitFacts => ({ ...facts({ 'E:\\Git\\app': branch }), root: async () => 'E:/Git/app' });
    const cwd = 'E:\\Git\\app\\src';
    for (const [shell, c] of [
      ['powershell', `Set-Location (${TOP}); git commit`],
      ['powershell', `Set-Location "$(${TOP})" -ErrorAction Stop; git commit`],
      ['posix', `cd "$(${TOP})" && git commit`],
    ] as const) {
      await allowed(c, win('dev'), { shell }, cwd);
      expect(await refused(c, win('main'), { shell }, cwd)).toContain("'main'");
    }
    await allowed(`cd "$(${TOP})" && git commit`, win('dev'), { sandbox: true }, cwd);
  });

  it('with a folder below it, or with its errors thrown away', async () => {
    for (const c of [`cd "$(${TOP})/sub/folder" && git commit`, `cd $(${TOP})/sub && git commit`, `git -C "$(${TOP} 2>/dev/null)/sub" commit`, `cd "$(${TOP} 2>/dev/null)" && git commit`, `cd "$(${TOP} 2> /dev/null)"/sub; git commit`]) {
      await allowed(c, DEV);
      expect(await refused(c, MAIN)).toContain("'main'");
      await allowed(`cd /other && ${c}`, MAIN);
    }
    // Judged by the folder it comes to, not by the top.
    await allowed(`cd "$(${TOP})/.wt/x" && git commit`, MAIN);
    expect(await refused(`cd /repo/.wt/x && cd "$(git rev-parse --show-toplevel)/../.." && git commit`, MAIN)).toContain("'main'");
    const win: GitFacts = { ...facts({ 'E:\\Git\\app': 'main', 'E:\\Git\\app\\sub': 'dev' }), root: async () => 'E:/Git/app' };
    await allowed(`cd "$(${TOP})/sub" && git commit`, win, {}, 'E:\\Git\\app');
    await allowed(`Set-Location "$(${TOP})\\sub"; git commit`, win, { shell: 'powershell' }, 'E:\\Git\\app');
  });

  it.each([
    `cd "$(${TOP})sub" && git commit`,
    `cd "$(${TOP})/$X" && git commit`,
    `cd "$(${TOP})/$(echo x)" && git commit`,
    `cd "$(${TOP})$(echo /x)" && git commit`,
    `cd $(${TOP})/s* && git commit`,
    `cd "$(${TOP} 2>/tmp/x)" && git commit`,
    `cd "$(${TOP} >/dev/null)" && git commit`,
    `cd "$(git -C /x rev-parse --show-toplevel)" && git commit`,
    `cd $X && cd "$(${TOP})" && git commit`,
    `export GIT_DIR=/repo/.git; cd "$(${TOP})"; unset GIT_DIR; git commit`,
    `export GIT_WORK_TREE=/repo; cd "$(${TOP})" && git commit`,
    `git worktree add sub main && cd sub && cd "$(${TOP})" && git commit`,
  ])("%s still can't be worked out", async (c) => {
    expect(await refused(c, c.includes('GIT_DIR') ? facts({}) : DEV)).toContain(GIT_BRANCH_UNCHECKED);
  });

  it('is refused when git has no answer', async () => {
    const { root: _none, ...noRoot } = DEV;
    expect(await refused(`cd "$(${TOP})" && git commit`, noRoot)).toContain(GIT_BRANCH_UNCHECKED);
    expect(await refused(`cd "$(${TOP})" && git commit`, { ...DEV, root: async () => Promise.reject(new Error('no')) })).toContain(GIT_BRANCH_UNCHECKED);
  });
});

describe('a repository made in a new temporary folder', () => {
  // These were allowed on main too. But when mktemp fails, bash's `cd ""` works and stays put, so the commit
  // goes on the branch of the folder the line started in: that branch has to allow it.
  it.each([
    'cd "$(mktemp -d)" && git init -q && git commit --allow-empty -m x',
    'cd $(mktemp -d) && git init -b main && git add . && git commit -m x && git commit -m y',
    'cd "$(mktemp -d /tmp/x.XXXXXX)" && git init --initial-branch=main; git commit -m x',
    'cd "$(mktemp -d -p "${TMPDIR:-/tmp}")" && git init; git commit -m x',
    'cd "$(mktemp -dt x.XXXXXX)" && git init && git commit -m x',
    'cd "$(mktemp -dp /tmp "$NAME.XXXXXX" 2>/dev/null)" && git init && git commit -m x',
    'cd "$(mktemp --directory --tmpdir=/tmp)" && git init && git commit -m x',
    '(cd "$(mktemp -d)" && git init && git commit -m x)',
    'cd "$(mktemp -d)" && git init && git commit -m x',
    'cd "$(mktemp -d -p /missing)" && git init && git commit -m x',
    'cd "$(mktemp -d --tmpdir=/missing)" && git init && git commit -m x',
    'cd "$(mktemp -d)" && git init; git commit -m x',
    'cd "$(mktemp -d)" && cd "$(mktemp -d)" && git init && git commit -m x',
    'cd "$(mktemp -d)" && git init && cd "$(mktemp -d)" && git init && git commit -m x',
  ])('%s is allowed only where a commit would be', async (c) => {
    await allowed(c, DEV);
    await allowed(c, facts({ '/repo': null }));
    expect(await refused(c)).toContain("'main'");
    expect(await refused(c, facts({ '/repo': 'master' }))).toContain("'master'");
    expect(await refused(c, facts({}))).toContain(GIT_BRANCH_UNCHECKED);
    expect(await refused(c, DEV, {}, null)).toContain(GIT_BRANCH_UNCHECKED);
  });

  it('counts the folder the shell was in, and the branch the line put it on', async () => {
    const make = 'cd "$(mktemp -d)" && git init && git commit -m x';
    await allowed(`cd /other && ${make}`);
    expect(await refused(`cd /other && ${make}`, DEV)).toContain("'main'");
    expect(await refused(`cd $X && ${make}`, DEV)).toContain(GIT_BRANCH_UNCHECKED);
    await allowed(`git switch -c x && ${make}`);
    expect(await refused(`git checkout main && ${make}`, DEV)).toContain("'main'");
  });

  it('is refused after a switch that could have put the first folder on main', async () => {
    const inNew = (c: string): string => `cd "$(mktemp -d)" && git init && ${c} && git commit -m x`;
    for (const c of ['git checkout main', 'git checkout -b main', 'git switch -cmaster', 'git branch -M main', 'git symbolic-ref HEAD refs/heads/main', 'git checkout --track origin/main', 'git checkout $X', 'git switch -', '(git checkout main)']) {
      expect(await refused(inNew(c), DEV)).toContain(GIT_BRANCH_UNCHECKED);
    }
    await allowed(inNew('git checkout -b feat/y'), DEV);
    // What was switched in the new folder says nothing of the first.
    expect(await refused(inNew('git checkout -b feat/y'))).toContain("'main'");
    expect(await refused('(cd "$(mktemp -d)" && git init && git switch -c x); git commit -m x')).toContain("'main'");
  });

  it.each([
    'git -C . checkout main',
    'git --git-dir=.git branch -M main',
    'env -C . git checkout main',
    '(cd . && git checkout main)',
    'GIT_DIR=.git git checkout main',
    'GIT_DIR=$X git checkout main',
    'git -C $X switch -c main',
    '(cd sub && git checkout $X)',
    "bash -c 'cd . && git checkout main'",
  ])('notices the switch in %s', async (c) => {
    expect(await refused(`cd "$(mktemp -d)" && git init && ${c} && git commit -m x`, DEV)).toContain(GIT_BRANCH_UNCHECKED);
    expect(await refused(`(cd "$(mktemp -d)" && git init && ${c}); git commit -m x`, DEV)).toContain(GIT_BRANCH_UNCHECKED);
  });

  it('is not put off by a switch known to be somewhere else, or by files', async () => {
    for (const c of ['git -C /other checkout main', '(cd /other && git checkout main)', 'git checkout -- $F', 'git checkout -- main', 'git -C . checkout -- $F']) {
      await allowed(`cd "$(mktemp -d)" && git init && ${c} && git commit -m x`, DEV);
      await allowed(`(cd "$(mktemp -d)" && git init && ${c}); git commit -m x`, DEV);
    }
    expect(await refused('cd "$(mktemp -d)" && git init && git -C /repo checkout main && git commit -m x', DEV)).toContain("'main'");
    expect(await refused('cd "$(mktemp -d)" && git init && git checkout $X -- $F && git commit -m x', DEV)).toContain(GIT_BRANCH_UNCHECKED);
  });

  it('leaves the folder before it unchecked after such a switch, for the rest of the line', async () => {
    const both = facts({ '/repo': 'dev', '/other': 'dev' });
    const stray = 'cd "$(mktemp -d)" && git init && git checkout -b main';
    for (const c of [
      '(cd "$(mktemp -d)" && git init && git checkout main); git commit -m x',
      `${stray} && cd /repo && git commit -m x`,
      `${stray} && git -C /repo/sub commit -m x`,
      `cd sub && ${stray} && cd /repo && git commit -m x`,
      `cd "$(mktemp -d)" && ${stray} && cd /repo && git commit -m x`,
      // Without `&&` a failure goes on in the first folder as well.
      'cd "$(mktemp -d)"; git init; git checkout -b main; cd /repo && git commit -m x',
      'cd "$(mktemp -d --suffix x)" && git init && git checkout -b main && cd /repo && git commit -m x',
      'cd "$(mktemp -d)/x"; git checkout main; cd /repo && git commit -m x',
    ]) {
      expect(await refused(c, both)).toContain(GIT_BRANCH_UNCHECKED);
    }
    await allowed(`${stray} && cd /other && git commit -m x`, both);
    // Until the line says which branch that folder is on.
    await allowed(`${stray} && cd /repo && git switch -c y && git commit -m x`, both);
  });

  it('takes a main branch named by git init on a feature branch', async () => {
    await allowed('cd "$(mktemp -d)" && git init -b main && git commit -m x', facts({ '/repo': 'feat/x' }));
    await allowed('cd "$(mktemp -d)" && git init --initial-branch=main && git commit -m x', facts({ '/repo': 'feat/x' }));
  });

  it.each([
    'cd "$(mktemp -d)" && git commit -m x',
    'cd $X && git init && git commit -m x',
    'cd "$(mktemp -d; echo /repo)" && git init && git commit -m x',
    'cd "$(mktemp -d)" && git init && cd $X && git commit -m x',
    'cd "$(mktemp -d)" && git init && git -C $X commit -m x',
    'cd "$(mktemp -d)" && git -C $X init && git commit -m x',
    'cd "$(mktemp -d)" && git init $X && git commit -m x',
    'cd "$(mktemp -d)" && git init --separate-git-dir $X && git commit -m x',
    // The `cd` may have failed, and then these run where the line started.
    'cd "$(mktemp -d)"; git init && git commit -m x',
    'cd "$(mktemp -d)" || exit 1; git init; git commit -m x',
    // No new folder, or none that is printed: `cd ""` stays where it is.
    'cd "$(mktemp -du)" && git init && git commit -m x',
    'cd "$(mktemp -d --dry-run)" && git init && git commit -m x',
    'cd "$(mktemp -d --help)" && git init && git commit -m x',
    'cd "$(mktemp -d --suffix x)" && git init && git commit -m x',
    'cd "$(mktemp -d plain)" && git init && git commit -m x',
    'cd "$(mktemp -d $X)" && git init && git commit -m x',
    'cd "$(mktemp -d -p $X)" && git init && git commit -m x',
    'cd "$(mktemp -d a.XXXXXX b.XXXXXX)" && git init && git commit -m x',
    'cd "$(mktemp -d >/dev/null)" && git init && git commit -m x',
    'cd "$(mktemp -d -p)" && git init && git commit -m x',
    'cd "$(mktemp -d)" && git init && GIT_DIR=$X git commit -m x',
  ])("%s can't be worked out", async (c) => {
    expect(await refused(c)).toContain(GIT_BRANCH_UNCHECKED);
  });

  it('is judged as ever once the line leaves it', async () => {
    expect(await refused('cd "$(mktemp -d)" && git init && cd /repo && git commit -m x')).toContain("'main'");
    expect(await refused('(cd "$(mktemp -d)" && git init); git commit -m x')).toContain("'main'");
    // A folder in Git Bash's /tmp may be there already, and then `git init` changes nothing.
    expect(await refused('cd /tmp/x && git init && git commit', facts({ 'E:\\r': 'dev' }), {}, 'E:\\r')).toContain(GIT_BRANCH_UNCHECKED);
  });
});

describe('functions defined on the line', () => {
  it.each([
    'f() { git push --force; }; f',
    'f(){ git push --force; }; f',
    'f () { echo a; git push --force; }; f',
    'function f { git push --force; }',
    'function f() { git push --force; }; f',
    'f() ( git push --force ); f',
    'f()\n{\n  git push --force\n}\nf',
    'if true; then f() { git push --force; }; fi',
    'f() { :; }; git push --force',
    'a() { b; }; b() { git push --force; }; a',
    'git() { command git "$@"; }; git push --force',
  ])('refuses %s', async (c) => void (await refused(c, DEV)));

  it('judges a body where it is called', async () => {
    await allowed('f() { git commit -m x; }; cd /other && f');
    expect(await refused('f() { git commit -m x; }; cd /other && f', DEV)).toContain("'main'");
    expect(await refused('f() { git commit -m x; }; f')).toContain("'main'");
    await allowed('f() { cd /other; }; f; git commit');
    // Only defined, it moves nothing.
    expect(await refused('f() { cd /other; }; git commit')).toContain("'main'");
    expect(await refused('f() {\n  cd /other\n}\ngit commit')).toContain("'main'");
    await allowed('retry() { git fetch || retry; }; retry && git commit', DEV);
    await allowed('a=(); f() { echo "git push --force"; }; f && git commit', DEV);
  });

  it('takes `function f {` for one only where a command starts', async () => {
    // Plain words of `echo`, so the `cd` after them is one that runs.
    for (const c of ['echo function f {', 'echo "function" f {', 'echo a function f {']) expect(await refused(`cd /other; { ${c}; cd /repo; }; git commit -m x`, MAIN), c).toContain("'main'");
    for (const c of ['if true; then function f { git push --force; }; f; fi', '{ function f { git push --force; }; f; }']) await refused(c, DEV);
  });

  it('in PowerShell', async () => {
    for (const c of ['function f { git push --force }; f', 'function f{ git push --force }; f']) await refused(c, DEV, { shell: 'powershell' });
    await allowed('function f { git status }; f', DEV, { shell: 'powershell' });
  });
});

describe('commands that only look', () => {
  it.each(['git commit --dry-run', 'git commit -a --dry-run -m "$MSG"', 'git commit --help', 'git commit -h', 'git revert --help', 'git --help commit', 'git help commit', 'git push --help'])('allows %s on main', (c) => allowed(c));

  it.each(['git commit -m --dry-run', 'git commit -am --dry-run', 'git commit --message --dry-run', 'git commit -m x -- --dry-run', 'git commit --dry-run --no-dry-run', 'git commit $X --dry-run', 'git commit -m -h', 'git commit -m --help', 'git commit --dry-run; git commit'])(
    'refuses %s on main',
    async (c) => void (await refused(c))
  );
});

describe('text that is not a command', () => {
  const text = 'stop git push --force; git commit on main && git push -f';
  it.each([
    `git commit -m "${text}"`,
    `git commit -m '${text}'`,
    `git commit -F - <<'EOF'\n${text}\ndon't (really\nEOF\n`,
    `git commit -m "$(cat <<'EOF'\n${text}\ndon't\ngit push --force\nEOF\n)"`,
    `cat > notes.md <<EOF\ngit push --force\nEOF\ngit status`,
    `cat <<-EOF\n\tgit push --force\n\tEOF\ngit status`,
    `grep -r "git push --force" .`,
    `# git push --force\nls`,
    `gh pr create --title x --body "run git push --force"`,
    `git commit -am 'x' > out.txt 2>&1`,
    `git commit -m $'it\\'s; git push -f'`,
    `git commit -m $'a\\ngit push --force'`,
    `cat <<< "git push --force"`,
    `git commit -F - <<< "${text}"`,
    `git commit -m "$(cat <<'EOF'\n${text}\nEOF)" && git status`,
    `echo coproc git push --force`,
  ])('%s', (c) => allowed(c, DEV));

  it('in PowerShell and cmd', async () => {
    const ps: GitRuleOptions = { shell: 'powershell' };
    await allowed(`git commit -m @'\n${text}\nit's\n'@\ngit status`, DEV, ps);
    await allowed(`git commit -m "a \`"b\`"; git push --force"`, DEV, ps);
    await allowed(`git commit -m “${text}”`, DEV, ps);
    await allowed(`git commit -m ‘a ‘‘b’’; git push --force’`, DEV, ps);
    await allowed(`git commit -m "it’s; git push --force"`, DEV, ps);
    await allowed(`git commit -m @‘\n${text}\n’@\ngit status`, DEV, ps);
    await allowed(`<# git push --force #> git status`, DEV, ps);
    await allowed(`git show 'HEAD@{1}'; git show stash@{0}`, DEV, ps);
    await allowed(`git commit -m "${text}"`, DEV, { shell: 'cmd' });
    await allowed(`echo git push --force`, DEV, { shell: 'cmd' });
  });
});

describe('ways of writing the same command', () => {
  it.each([
    'g\\it push --force',
    'g"i"t push --force',
    'git pu\\\nsh --force',
    'git \\\n  push --force',
    'git push "--force"',
    'call git push --force',
    'env A=b git push --force',
    'env -u A git push --force',
    'command git push --force',
    'sudo -u me git push --force',
    'time git push --force',
    'exec git push --force',
    'nohup git push --force &',
    'timeout 60 git push --force',
    'nice -n 5 git push --force',
    'git --no-pager -c a.b=c push --force',
    'git -c alias.x=push x --force',
    "git -c alias.x='push --force' x",
    "git -c alias.x='!git push --force' x",
    '(git push --force)',
    '{ git push --force; }',
    'if true; then git push --force; fi',
    'for r in a b; do git push $r --force; done',
    'x=$(git push --force)',
    'echo "`git push --force`"',
    'echo "$(git push --force)"',
    'cat <(git push --force)',
    'cat <<EOF\n$(git push --force)\nEOF',
    'bash <<EOF\ngit push --force\nEOF',
    "bash -c 'bash -c \"git push --force\"'",
    'eval "git push --force"',
    'git status & git push --force',
    'git status | git push --force',
    'git status\ngit push --force',
    'git push --force>log',
    'case x in x) git push --force;; esac',
    '/usr/bin/git push --force',
    'stdbuf -oL git push --force',
    'stdbuf -o L git push --force',
    'coproc git push --force',
    'coproc P { git push --force; }',
    'bash <<< "git push --force"',
    "bash -s <<< 'git push --force'",
    'bash -s x <<EOF\ngit push --force\nEOF',
    'bash -login -c "git push --force"',
    'bash --norc -O extglob -c "git push --force"',
    `bash -c "$(cat <<'EOF'\ngit push --force\nEOF\n)"`,
    `eval "$(cat <<'EOF'\ngit push --force\nEOF\n)"`,
    `git commit -m "$(cat <<'EOF'\ntext\nEOF)"; git push --force`,
    `git commit -m "$(cat <<-EOF\n\ttext\n\tEOF)" && git push --force`,
    "bash -c $'cd x\\ngit push --force'",
    "bash -c $'git\\tpush --force'",
    "$'\\x67it' push $'--\\146orce'",
    // The shift is not a heredoc, so the next line is still a command.
    'echo $((1<<2))\ngit push --force',
  ])('%s', async (c) => void (await refused(c, DEV)));

  it('in cmd and PowerShell', async () => {
    for (const c of [
      'g^it push --force',
      '@git push --force',
      'if exist x git push --force',
      'if exist x (git push --force) else echo no',
      'for %i in (a b) do git push %i --force',
      'start "" /b git push --force',
      'C:\\Git\\cmd\\git.exe push --force',
      'GIT push --force',
      'set X=1& git push --force',
      "echo 'a & git push --force & b'",
    ])
      await refused(c, DEV, { shell: 'cmd' });
    for (const c of [
      '& git push --force',
      "& 'C:\\Program Files\\Git\\cmd\\git.exe' push --force",
      'g`it push --force',
      'if ($x) { git push --force }',
      '$out = git push --force',
      '$out = (git push --force)',
      'try { git push --force } catch { }',
      '1..2 | ForEach-Object { git push --force }',
      "iex 'git push --force'",
      '. git push --force',
      'git push “--force”',
      'echo “a”; git push --force',
      'echo ‘a’; git push --force',
      "echo ‘a'; git push --force",
      'iex “git push --force”',
      'echo @‘\na\n’@; git push --force',
      'git push `\n --force',
    ])
      await refused(c, DEV, { shell: 'powershell' });
    expect(await refused('cd (Join-Path a b); git commit', DEV, { shell: 'powershell' })).toContain(GIT_BRANCH_UNCHECKED);
    await refused('git push github (git branch --show-current)', PRIVATE, { shell: 'powershell' });
    await refused("$env:GIT_DIR = '/other/.git'; git commit", DEV, { shell: 'powershell' });
    await refused('set GIT_DIR=/other/.git&& git commit', DEV, { shell: 'cmd' });
  });
});

describe('PowerShell blocks with no space before the brace', () => {
  const ps: GitRuleOptions = { shell: 'powershell' };
  const blocks = (c: string): string[] => [
    `if ($x){${c}}`,
    `if($x){${c}}`,
    `if ($x){ ${c} }`,
    `if ($x){\n  ${c}\n}`,
    `if ($x){echo a}else{${c}}`,
    `if ($x){echo a}elseif ($y){${c}}`,
    `if ($x) {echo a} else{${c}}`,
    `if ($x){if ($y){${c}}}`,
    `if ($x){echo '}'; ${c}}`,
    `if (Test-Path "a b"){${c}}`,
    `try{${c}}catch{echo no}`,
    `try{echo a}catch{${c}}`,
    `try{echo a}catch [System.Exception]{${c}}`,
    `try{echo a}finally{${c}}`,
    `foreach ($r in $all){${c}}`,
    `foreach($r in $all){${c}}`,
    `for ($i=0; $i -lt 2; $i++){${c}}`,
    `while($true){${c}; break}`,
    `do{${c}}while($false)`,
    `switch ($x){1{${c}}}`,
    `switch($x){'a'{echo a} default{${c}}}`,
    `1..2 | %{${c}}`,
    `1..2 | ForEach-Object{${c}}`,
    `1..2 | ForEach-Object -Process{${c}}`,
    `1..2 | ?{${c}}`,
    `&{${c}}`,
    `.{${c}}`,
    `Measure-Command{${c}}`,
    `Measure-Command{echo '}'; ${c}}`,
    `Invoke-Command -ScriptBlock:{${c}}`,
    `$out=if ($x){${c}}`,
    `$b={${c}}; & $b`,
    `if ($x){$h=@{a=1; b='}'}}; ${c}`,
    `$h=@{b='}'}; ${c}`,
    `if ($x){echo a}; ${c}`,
  ];

  it.each(['git push --force', 'git push --mirror', 'git commit -m x', "git commit -m 'a } b'"])('looks inside for %s', async (c) => {
    for (const line of blocks(c)) await refused(line, MAIN, ps);
    await refused(`powershell -Command "if (1){${c}}"`);
  });

  it('allows ordinary work in them', async () => {
    for (const c of ['git commit -m x', 'git push origin dev', "git commit -m 'no git push --force; here'", 'git status']) for (const line of blocks(c)) await allowed(line, DEV, ps);
  });

  it('follows a folder or a branch changed in one, as with a space', async () => {
    for (const space of ['', ' ']) {
      await allowed(`if ($x)${space}{cd /other}; git commit`, MAIN, ps);
      expect(await refused(`if ($x)${space}{cd /other}; git commit`, DEV, ps)).toContain("'main'");
      await allowed(`if ($x)${space}{git switch -c y}; git commit`, MAIN, ps);
    }
  });

  it.each([
    "$h = @{a='git push --force'; b=2}; git status",
    '$h=@{git=1; commit=2}; git status',
    'Invoke-Thing @{a=1}; git commit -m x',
    '$h=@{a=@{b=1}}; git commit -m x',
    'git show stash@{0}',
    'git log HEAD@{1}..HEAD',
    'git rev-parse HEAD^{commit}',
    'git rev-parse main@{upstream}; git commit -m x',
    'echo ${git push --force}',
    'echo ${env:X}; git commit -m x',
    'echo a${x}b; git commit -m x',
    'echo $x.{git push --force}',
    'echo $x.{a}.b; git commit -m x',
    "echo 'if ($x){git push --force}'",
    'echo "if (1){git push --force}"',
    'git commit -m "if (1){git push --force}"',
    "git log --format='{git push --force}'",
  ])('reads %s as it is written', (c) => allowed(c, DEV, ps));

  it('still sees what follows a brace in an argument', async () => {
    for (const c of ['git push origin x{0} --force', 'git show stash@{0}; git push --force', 'echo $x.{a}; git push --force', 'echo ${x}; git push --force']) await refused(c, DEV, ps);
  });

  it('quickly, however many there are', async () => {
    for (const part of ['a{', 'if ($x){', 'a{}', '%{a}', '@{', '}']) {
      const from = Date.now();
      await judge(`${part.repeat(Math.floor(90_000 / part.length))} git status`, DEV, ps);
      expect(Date.now() - from, part).toBeLessThan(1500);
    }
  });
});

describe('cost and failure', () => {
  it('asks nothing for a line with no git, or one no rule is about', async () => {
    const f: GitFacts = { hasHead: vi.fn(async () => true), branch: vi.fn(async () => 'main') };
    expect(mayRunGit('npm test && echo commit')).toBe(false);
    expect(mayRunGit('g^it commit')).toBe(true);
    await allowed('npm test', f);
    await allowed('git status && git push origin dev', f);
    expect(f.hasHead).not.toHaveBeenCalled();
    expect(f.branch).not.toHaveBeenCalled();
  });

  it("refuses a commit when git can't be asked, and lets everything else through", async () => {
    const broken: GitFacts = { hasHead: async () => Promise.reject(new Error('no git')), branch: async () => Promise.reject(new Error('no git')) };
    expect(await refused('git commit', broken)).toContain("OtherBench couldn't check which branch this is on.");
    await allowed('git status; git merge dev; git push origin dev', broken);
  });

  it('refuses commit and push commands it cannot read, and no others', async () => {
    const deep = '$('.repeat(500);
    await refused(`${deep} git push origin dev`, DEV);
    await allowed(`${deep} git status`, DEV);
  });

  /** Every folder is a repository on dev, and every question is counted. */
  const counted = (): { f: GitFacts; asked: () => number } => {
    let n = 0;
    const f: GitFacts = { hasHead: async () => (n++, true), branch: async () => (n++, 'dev'), root: async (dir) => (n++, dir), hasBranch: async () => (n++, true) };
    return { f, asked: () => n };
  };

  it('asks each question once, however often the line needs it', async () => {
    const { f, asked } = counted();
    await allowed('git switch a && git commit; git switch b && git commit; '.repeat(50), f);
    expect(asked()).toBeLessThanOrEqual(5);
  });

  it('stops asking after a number of questions, and refuses the commits it could not check', async () => {
    const { f, asked } = counted();
    expect(await refused(Array.from({ length: 100 }, (_, i) => `git -C /r${i} commit`).join('; '), f)).toContain(GIT_BRANCH_UNCHECKED);
    expect(asked()).toBeLessThanOrEqual(40);
    // A branch named on the line doesn't stand in for an answer that was never got.
    expect(await refused(`${Array.from({ length: 45 }, (_, i) => `git switch b${i}`).join('; ')}; git switch -c x && git commit`, counted().f)).toContain(GIT_BRANCH_UNCHECKED);
    // Ten repositories on one line is ordinary work.
    await allowed(Array.from({ length: 10 }, (_, i) => `git -C /r${i} commit`).join('; '), counted().f);
  });

  it('gives git one time limit for the whole line', async () => {
    vi.useFakeTimers();
    try {
      const signals: (AbortSignal | undefined)[] = [];
      const slow: GitFacts = { hasHead: (_dir, signal) => (signals.push(signal), new Promise((done) => setTimeout(() => done(true), 4000))), branch: async () => 'dev' };
      const answer = judge('git -C /a commit; git -C /b commit; git -C /c commit; git -C /d commit', slow);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await answer).toContain(GIT_BRANCH_UNCHECKED);
      expect(signals).toHaveLength(3);
      expect(signals[2]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends at once when the reply is stopped', async () => {
    const stop = new AbortController();
    let given: AbortSignal | undefined;
    const answer = judge('git commit', { hasHead: (_dir, signal) => ((given = signal), new Promise(() => {})), branch: async () => 'dev' }, { signal: stop.signal });
    await Promise.resolve();
    stop.abort();
    expect(await answer).toContain(GIT_BRANCH_UNCHECKED);
    expect(given?.aborted).toBe(true);
    const { f, asked } = counted();
    expect(await refused('git commit', f, { signal: stop.signal })).toContain(GIT_BRANCH_UNCHECKED);
    expect(asked()).toBe(0);
  });

  it.each(['cd a;', 'pushd a;', 'f() { cd a; }; f;', '(cd a);', 'A=1 ', '{ ', 'git switch -c x; git commit;', 'git worktree add w x; git commit;', "bash -c 'cd a';", 'git status `'])('is quick on a line of nothing but "%s"', async (part) => {
    for (const times of [900, Math.floor(90_000 / part.length), 20_000]) {
      const from = Date.now();
      await judge(`${part.repeat(times)} git status`, DEV);
      expect(Date.now() - from, `${times} times`).toBeLessThan(1500);
    }
  });

  it('reads no script over and over', async () => {
    const from = Date.now();
    await judge(`f() { bash -c '${'echo a '.repeat(10_000)}'; }; ${'f;'.repeat(1900)} git status`, DEV);
    expect(Date.now() - from).toBeLessThan(1500);
  });

  it('refuses a commit or push in a line too long to check, and nothing else', async () => {
    await allowed(`${'cd a;'.repeat(20_000)} git status`, DEV);
    for (const c of ['git commit', 'git push origin dev']) {
      expect(await refused(`${'cd a;'.repeat(20_000)} ${c}`, DEV)).toContain('too long');
      expect(await refused(`${'cd a;'.repeat(3000)} ${c}`, DEV)).toContain('too long');
      expect(await refused(`echo ${'a'.repeat(100_001)}; ${c}`, DEV)).toContain('too long');
      await allowed(`echo ${'a'.repeat(50_000)}; ${'echo a;'.repeat(500)} ${c}`, DEV);
    }
    // `push` written in escapes. Text in `$'...'` with none in it is what it says.
    expect(await refused(`echo ${'a'.repeat(100_001)}; git $'\\x70ush' origin dev`, DEV)).toContain('too long');
    await allowed(`echo ${'a'.repeat(100_001)}; git log $'a'`, DEV);
  });

  it('a command run apart from the shell does not move it', async () => {
    for (const c of ['stdbuf -oL cd /other; git commit', 'coproc cd /other; git commit', 'env cd /other; git commit']) expect(await refused(c), c).toContain("'main'");
    await allowed('command cd /other && git commit');
    await allowed('builtin cd /other && git commit');
  });

  it('reads a long line quickly', async () => {
    const from = Date.now();
    await allowed(`git log ${'a "b" $c '.repeat(9_000)}`, DEV);
    expect(Date.now() - from).toBeLessThan(3000);
  });
});
