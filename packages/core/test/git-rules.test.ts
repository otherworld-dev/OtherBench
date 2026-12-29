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
  'git push github claude-files',
  'git push github private/x',
  'git push github archive/x',
];
/** One command, in every wrapping the rules see through. */
const wrapped = (c: string): string[] => [
  `cd x && ${c}`,
  `cmd /c "${c}"`,
  `cmd.exe /d /s /c "${c}"`,
  `powershell -Command "${c}"`,
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "${c}"`,
  `pwsh -c '${c}'`,
  `bash -lc '${c}'`,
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
  ])('refuses %s', async (c) => void (await refused(c, DEV)));

  it('judges a push of the branch you are on by its name', async () => {
    for (const c of ['git push github', 'git push -u github HEAD', 'git push github @', 'git push github HEAD:dev', 'git push --repo=github', 'git push --repo github', 'git push github "$(git branch --show-current)"']) {
      await refused(c, PRIVATE);
      await refused(c, facts({ '/repo': 'claude-files' }));
      await refused(c, facts({ '/repo': 'archive/old' }));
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

  it.each(['cd $X && git commit', 'cd "$(git rev-parse --show-toplevel)" && git commit', 'cd - && git commit', 'git -C $X commit', 'GIT_DIR=$X git commit', 'cd ~/x && git commit', 'cd /missing && git commit', 'cd wor* && git commit', 'popd; git commit'])(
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
  ])('%s', (c) => allowed(c, DEV));

  it('in PowerShell and cmd', async () => {
    const ps: GitRuleOptions = { shell: 'powershell' };
    await allowed(`git commit -m @'\n${text}\nit's\n'@\ngit status`, DEV, ps);
    await allowed(`git commit -m "a \`"b\`"; git push --force"`, DEV, ps);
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
      'git push `\n --force',
    ])
      await refused(c, DEV, { shell: 'powershell' });
    expect(await refused('cd (Join-Path a b); git commit', DEV, { shell: 'powershell' })).toContain(GIT_BRANCH_UNCHECKED);
    await refused('git push github (git branch --show-current)', PRIVATE, { shell: 'powershell' });
    await refused("$env:GIT_DIR = '/other/.git'; git commit", DEV, { shell: 'powershell' });
    await refused('set GIT_DIR=/other/.git&& git commit', DEV, { shell: 'cmd' });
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

  it('reads a long line quickly', async () => {
    const from = Date.now();
    await allowed(`git log ${'a "b" $c '.repeat(20_000)}`, DEV);
    expect(Date.now() - from).toBeLessThan(3000);
  });
});
