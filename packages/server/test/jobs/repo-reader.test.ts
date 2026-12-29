import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobGit } from '../../src/jobs/git.js';
import { isSecretPath, READ_MAX_BYTES, type RepoReader } from '../../src/jobs/repo-reader.js';

let tmp: string;
let app: string;
let origin: string;
let markers: string;
let reader: RepoReader;
let commit: string;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'otherbench-reader-'));
  app = join(tmp, 'app');
  origin = join(tmp, 'origin.git');
  markers = join(tmp, 'markers');
  mkdirSync(markers);
  mkdirSync(join(tmp, 'ob'));
  git(tmp, 'init', '-q', '--bare', '-b', 'dev', origin);
  git(tmp, 'clone', '-q', origin, app);
  git(app, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(app, 'scripts'));
  writeFileSync(join(app, 'scripts', 'deploy.sh'), 'echo Deploy\ngit push vps main\n');
  writeFileSync(join(app, 'CHANGELOG.md'), '# Changelog\n');
  writeFileSync(join(app, '.env'), 'DEPLOY_PASSWORD=hunter2\n');
  writeFileSync(join(app, '.env.example'), 'DEPLOY_PASSWORD=\n');
  writeFileSync(join(app, 'app.key'), 'deploy key\n');
  writeFileSync(join(app, 'logo.bin'), Buffer.from([1, 0, 2, 0]));
  writeFileSync(join(app, 'big.txt'), 'x'.repeat(READ_MAX_BYTES + 1));
  git(app, 'add', '-f', '.');
  // A link in the repository, made without needing the right to make one on this machine.
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: app, input: '../outside.txt', encoding: 'utf8' }).trim();
  git(app, 'update-index', '--add', '--cacheinfo', `120000,${blob},link.txt`);
  git(app, 'commit', '-q', '-m', 'base');
  git(app, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
  git(app, 'push', '-q', 'origin', 'dev');
  commit = git(app, 'rev-parse', 'HEAD');
  reader = new JobGit({ root: join(tmp, 'ob'), branchPrefix: 'test' }).repoReader(() => [app]);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('RepoReader', () => {
  it('opens a branch at the remote, leaving the checkout, index, branch and work in progress as they were', async () => {
    const other = join(tmp, 'other');
    git(tmp, 'clone', '-q', origin, other);
    writeFileSync(join(other, 'CHANGELOG.md'), '# Newer\n');
    git(other, 'commit', '-q', '-am', 'newer');
    git(other, 'push', '-q', 'origin', 'dev');
    writeFileSync(join(app, 'CHANGELOG.md'), 'half written\n');
    writeFileSync(join(app, 'wip.txt'), 'mine\n');
    const before = { head: git(app, 'rev-parse', 'HEAD'), status: git(app, 'status', '--porcelain') };
    const opened = await reader.open({ appRepo: app, remote: 'origin', branch: 'dev' });
    expect(opened.fetch.ok).toBe(true);
    expect(opened.commit).toBe(git(other, 'rev-parse', 'HEAD'));
    expect(await reader.read(app, opened.commit, 'CHANGELOG.md')).toBe('# Newer\n');
    expect((await reader.files(app, opened.commit)).map((f) => f.path)).not.toContain('wip.txt');
    expect({ head: git(app, 'rev-parse', 'HEAD'), status: git(app, 'status', '--porcelain') }).toEqual(before);
    expect(readFileSync(join(app, 'CHANGELOG.md'), 'utf8')).toBe('half written\n');
  });

  it('lists ordinary files only: no secrets, no links', async () => {
    expect((await reader.files(app, commit)).map((f) => f.path)).toEqual(['.env.example', 'CHANGELOG.md', 'big.txt', 'logo.bin', 'scripts/deploy.sh']);
  });

  it('reads a listed text file only', async () => {
    expect(await reader.read(app, commit, 'scripts/deploy.sh')).toBe('echo Deploy\ngit push vps main\n');
    for (const path of ['.env', 'app.key', 'link.txt', '../app/CHANGELOG.md', join(app, 'CHANGELOG.md'), 'scripts', 'HEAD:CHANGELOG.md', '--help', '', 'changelog.md']) {
      await expect(reader.read(app, commit, path), path).rejects.toThrow(/no file/);
    }
    await expect(reader.read(app, commit, 'logo.bin')).rejects.toThrow(/not a text file/);
    await expect(reader.read(app, commit, 'big.txt')).rejects.toThrow(/only files up to/);
  });

  it('searches the commit, never a secret file, and takes the text as it is', async () => {
    expect(await reader.search(app, commit, 'deploy')).toEqual([
      { path: '.env.example', line: 1, text: 'DEPLOY_PASSWORD=' },
      { path: 'scripts/deploy.sh', line: 1, text: 'echo Deploy' },
    ]);
    expect(await reader.search(app, commit, 'hunter2')).toEqual([]);
    expect(await reader.search(app, commit, '--open-files-in-pager=calc')).toEqual([]);
    expect(await reader.search(app, commit, '.*')).toEqual([]);
    expect(await reader.search(app, commit, 'deploy', 1)).toHaveLength(1);
    await expect(reader.search(app, commit, 'a\nb')).rejects.toThrow(/one line/);
  });

  it('runs no filter, textconv or hook the repository or its config names', async () => {
    const marker = (name: string): string => `node -e "require('fs').writeFileSync('${join(markers, name).replace(/\\/g, '/')}','x')"`;
    writeFileSync(join(app, '.gitattributes'), '*.md filter=bait diff=bait\n');
    writeFileSync(join(app, 'CHANGELOG.md'), '# Changelog 2\n');
    git(app, 'add', '.gitattributes', 'CHANGELOG.md');
    git(app, 'commit', '-q', '-m', 'attributes');
    const at = git(app, 'rev-parse', 'HEAD');
    git(app, 'config', 'filter.bait.smudge', marker('smudge'));
    git(app, 'config', 'filter.bait.clean', marker('clean'));
    git(app, 'config', 'diff.bait.textconv', marker('textconv'));
    writeFileSync(join(app, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\n${marker('hook')}\n`);
    await reader.open({ appRepo: app, remote: 'origin', branch: 'dev' });
    expect(await reader.read(app, at, 'CHANGELOG.md')).toBe('# Changelog 2\n');
    expect(await reader.search(app, at, 'changelog 2')).toHaveLength(1);
    expect(readdirSync(markers)).toEqual([]);
  });

  it("refuses a folder that isn't an app's, and anything but a full commit id", async () => {
    await expect(reader.files(tmp, commit)).rejects.toThrow(/isn't one of this machine's apps/);
    await expect(reader.open({ appRepo: origin, remote: 'origin', branch: 'dev' })).rejects.toThrow(/isn't one of/);
    await expect(reader.tags(tmp)).rejects.toThrow(/isn't one of/);
    for (const bad of ['HEAD', 'dev', commit.slice(0, 7), '--all']) await expect(reader.files(app, bad)).rejects.toThrow(/full commit id/);
  });

  it("refuses an app folder inside a bigger repository, and one that is in none", async () => {
    const jg = new JobGit({ root: join(tmp, 'ob'), branchPrefix: 'test' });
    const inside = jg.repoReader(() => [join(app, 'scripts'), tmp]);
    for (const read of [() => inside.files(join(app, 'scripts'), commit), () => inside.read(join(app, 'scripts'), commit, 'CHANGELOG.md'), () => inside.search(join(app, 'scripts'), commit, 'deploy'), () => inside.tags(join(app, 'scripts')), () => inside.open({ appRepo: join(app, 'scripts'), remote: 'origin', branch: 'dev' })]) {
      await expect(read()).rejects.toThrow(/top folder/);
    }
    await expect(inside.files(tmp, commit)).rejects.toThrow(/failed|top folder/);
  });

  it('reads an app folder that is a worktree', async () => {
    const wt = join(tmp, 'wt');
    git(app, 'worktree', 'add', '-q', '--detach', wt);
    const reader2 = new JobGit({ root: join(tmp, 'ob'), branchPrefix: 'test' }).repoReader(() => [wt]);
    expect((await reader2.files(wt, commit)).length).toBe(5);
  });

  it('moves no local branch, even when the remote is configured as a mirror', async () => {
    const other = join(tmp, 'other');
    git(tmp, 'clone', '-q', origin, other);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'newer');
    git(other, 'push', '-q', 'origin', 'dev');
    git(app, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
    git(app, 'checkout', '-q', '--detach');
    const opened = await reader.open({ appRepo: app, remote: 'origin', branch: 'dev' });
    expect(opened.commit).toBe(git(other, 'rev-parse', 'HEAD'));
    expect(git(app, 'rev-parse', 'refs/heads/dev')).toBe(commit);
    // Control: without --refmap= the same fetch moves it.
    git(app, 'fetch', '-q', 'origin', '+refs/heads/dev:refs/remotes/origin/dev');
    expect(git(app, 'rev-parse', 'refs/heads/dev')).toBe(opened.commit);
  });

  it('lists tags', async () => {
    expect(await reader.tags(app)).toEqual([{ name: 'v1.0.0', date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) as string }]);
  });
});

describe('isSecretPath', () => {
  it('knows the usual secret files, in any folder and case', () => {
    for (const p of ['.env', 'a/.ENV.production', 'x/server.pem', 'id_ed25519', 'deploy/id_rsa.pub', '.npmrc', 'android/keystore.properties', 'a/release.jks', '.ssh/config', 'secrets.yml', 'credentials.json', 'appstore.token', 'x/.git/config', '.envrc', 'deploy/prod.env', 'infra/prod.tfvars', 'a/x.auto.tfvars.json', 'auth.json', '.docker/config.json', 'appsettings.json', 'src/appsettings.Production.json', 'web/wp-config.php', '.claude/certificates/README.md', 'a/.Claude/Certificates/x/k.txt']) expect(isSecretPath(p), p).toBe(true);
    for (const p of ['.env.example', 'src/environment.ts', 'docs/secrets-policy.md', 'src/keyboard.ts', 'package.json', 'tokenizer.py', 'a/.gitignore', 'wp-config-sample.php', 'src/auth.ts', 'config.json', 'docker/config.json', '.claude/settings.json', 'docs/certificates/a.md', '.claude/x/certificates/a.md']) expect(isSecretPath(p), p).toBe(false);
  });
});
