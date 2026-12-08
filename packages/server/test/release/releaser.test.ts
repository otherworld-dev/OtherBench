import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AddonReleaser } from '@otherbench/addon-api';
import { releaseCommandHash } from '@otherbench/core/domain/release-commands.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import { createReleaser, programMissing } from '../../src/release/releaser.js';
import type { EmulatorHost } from '../../src/release/emulator.js';

const ID = 'rel0000000001';
let tmp: string;
let store: InMemoryStore;
let releaser: AddonReleaser;
let origin: string;
let app: string;

const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const head = (repo: string, ref: string): string | null => {
  try {
    return git(repo, 'rev-parse', '--verify', '--quiet', ref);
  } catch {
    return null;
  }
};

// The releaser commits with the machine's own git identity; a CI runner has none, so the tests give it one.
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
let savedIdentity: Record<string, string | undefined> = {};

beforeEach(() => {
  savedIdentity = Object.fromEntries(Object.keys(IDENTITY).map((k) => [k, process.env[k]]));
  Object.assign(process.env, IDENTITY);
  tmp = mkdtempSync(join(tmpdir(), 'otherbench-release-'));
  origin = join(tmp, 'origin.git');
  app = join(tmp, 'app');
  git(tmp, 'init', '-q', '--bare', origin);
  git(tmp, 'clone', '-q', origin, app);
  writeFileSync(join(app, 'package.json'), '{"version":"1.0.0"}\n');
  writeFileSync(join(app, 'CHANGELOG.md'), '# Changes\n');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'one');
  git(app, 'push', '-q', 'origin', 'HEAD:main');
  git(app, 'checkout', '-q', '-b', 'dev');
  writeFileSync(join(app, 'a.txt'), 'feature\n');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'feat: a');
  git(app, 'push', '-q', 'origin', 'dev');
  git(app, 'tag', 'v1.0.0', 'main');
  git(app, 'push', '-q', 'origin', 'v1.0.0');
  store = new InMemoryStore();
  store.apps.create({ id: 'app-1', name: 'App', workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: app } } as never);
  const noHooks = join(tmp, 'no-hooks');
  mkdirSync(noHooks);
  releaser = createReleaser({ root: join(tmp, 'releases'), appFolder: (id) => (id === 'app-1' ? app : null), commands: store.releaseCommands, sandbox: null, noHooksDir: () => noHooks });
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedIdentity)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const devAt = (): string => head(origin, 'refs/heads/dev')!;
const mainAt = (): string => head(origin, 'refs/heads/main')!;
async function prepared(): Promise<{ folder: string; mainCommit: string | null }> {
  return releaser.prepare({ appId: 'app-1', releaseId: ID, remote: 'origin', devBranch: 'dev', mainBranch: 'main', commit: devAt() });
}
function command(over: Partial<Parameters<InMemoryStore['releaseCommands']['create']>[1]> = {}): string {
  const id = `c${store.releaseCommands.list().length + 1}`;
  const c = store.releaseCommands.create(id, { appId: 'app-1', name: 'Check', purpose: 'check', place: 'pc', command: 'echo checked> out.txt', subfolder: '', timeoutMinutes: 1, ...over });
  store.releaseCommands.approve(id, releaseCommandHash(c));
  return id;
}

describe('a release copy', () => {
  it('is made only from the approved commit, and touches nothing of the app but private refs', async () => {
    writeFileSync(join(app, 'dirty.txt'), 'work in progress\n');
    const before = [git(app, 'status', '--porcelain'), git(app, 'branch', '--show-current'), head(app, 'refs/heads/main')];
    const { folder, mainCommit } = await prepared();
    expect(mainCommit).toBe(mainAt());
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('feature\n');
    expect(git(folder, 'remote')).toBe('');
    expect([git(app, 'status', '--porcelain'), git(app, 'branch', '--show-current'), head(app, 'refs/heads/main')]).toEqual(before);
    await expect(prepared()).rejects.toThrow(/never started twice/);
  });

  it('is refused when the remote has moved, or the remote or branches are odd', async () => {
    const old = devAt();
    writeFileSync(join(app, 'b.txt'), 'later\n');
    git(app, 'add', '.');
    git(app, 'commit', '-q', '-m', 'later');
    git(app, 'push', '-q', 'origin', 'dev');
    await expect(releaser.prepare({ appId: 'app-1', releaseId: ID, remote: 'origin', devBranch: 'dev', mainBranch: 'main', commit: old })).rejects.toThrow(/not the approved/);
    expect(existsSync(join(tmp, 'releases', ID))).toBe(false);
    for (const o of [{ remote: 'nope' }, { remote: '--upload-pack=x' }, { devBranch: 'main' }, { commit: 'abc' }, { releaseId: '../x' }, { appId: 'app-2' }]) {
      await expect(releaser.prepare({ appId: 'app-1', releaseId: 'rel0000000002', remote: 'origin', devBranch: 'dev', mainBranch: 'main', commit: devAt(), ...o }), JSON.stringify(o)).rejects.toThrow();
    }
  });
});

describe('release commands', () => {
  it('run only when approved exactly as they are, in the copy', async () => {
    const { folder } = await prepared();
    const id = command();
    expect(await releaser.run({ appId: 'app-1', releaseId: ID, commandId: id })).toMatchObject({ ok: true });
    expect(readFileSync(join(folder, 'out.txt'), 'utf8').trim()).toBe('checked');
    store.releaseCommands.update(id, { command: 'echo changed> out.txt' });
    expect(await releaseCommandsRun(id)).toMatchObject({ ok: false, summary: expect.stringMatching(/not approved/) });
    expect(readFileSync(join(folder, 'out.txt'), 'utf8').trim()).toBe('checked');
    // Put back as it was: still not approved. A change always needs approving again.
    store.releaseCommands.update(id, { command: 'echo checked> out.txt' });
    expect((await releaseCommandsRun(id)).ok).toBe(false);
    // An edit that changes nothing that runs (the name) keeps an approval.
    const kept = command();
    store.releaseCommands.update(kept, { name: 'Renamed' });
    expect((await releaseCommandsRun(kept)).ok).toBe(true);
    const unapproved = store.releaseCommands.create('raw', { appId: 'app-1', name: 'Raw', purpose: 'build', place: 'pc', command: 'echo x', subfolder: '', timeoutMinutes: 1 }).id;
    expect(await releaseCommandsRun(unapproved)).toMatchObject({ ok: false });
    expect(await releaser.run({ appId: 'app-2', releaseId: ID, commandId: id })).toMatchObject({ ok: false });
    expect(releaser.commands('app-1').map((c) => [c.id, c.approved])).toEqual([[id, false], [kept, true], ['raw', false]]);
  });

  it('fail on a non-zero exit, and run in their folder', async () => {
    const { folder } = await prepared();
    mkdirSync(join(folder, 'web'));
    expect(await releaseCommandsRun(command({ command: 'exit 3' }))).toMatchObject({ ok: false, summary: expect.stringContaining('exited with 3') });
    expect((await releaseCommandsRun(command({ command: 'cd > where.txt', subfolder: 'web' }))).ok).toBe(true);
    // Compared as real paths: a temp folder can be named in its short form (RUNNER~1) on one side and not the other.
    const real = (p: string) => realpathSync.native(p).toLowerCase();
    expect(real(readFileSync(join(folder, 'web', 'where.txt'), 'utf8').trim())).toBe(real(join(folder, 'web')));
    expect((await releaseCommandsRun(command({ subfolder: 'missing' }))).ok).toBe(false);
  });

  it('say when this machine has not what a command needs, and never for one that ran and failed', async () => {
    await prepared();
    // Its folder or its program missing, or no sandbox: unavailable, which an optional check may be passed over for.
    expect(await releaseCommandsRun(command({ subfolder: 'missing' }))).toMatchObject({ ok: false, unavailable: true });
    expect(await releaseCommandsRun(command({ command: 'no-such-program-here --check' }))).toMatchObject({ ok: false, unavailable: true });
    expect(await releaseCommandsRun(command({ place: 'sandbox' }))).toMatchObject({ ok: false, unavailable: true, summary: expect.stringContaining('no sandbox') });
    // Ran and failed, or refused: never.
    expect(await releaseCommandsRun(command({ command: 'exit 3' }))).toMatchObject({ ok: false, unavailable: false });
    const changed = command();
    store.releaseCommands.update(changed, { command: 'no-such-program-here' });
    expect(await releaseCommandsRun(changed)).toMatchObject({ ok: false, unavailable: false });
    expect(releaser.commands('app-1').every((c) => c.optional === false)).toBe(true);
  });

  it('run a check on an emulator started for it, with ANDROID_SERIAL set, and close it after, even when stopped', async () => {
    const sdk = join(tmp, 'sdk');
    const avds = join(tmp, 'avd');
    mkdirSync(join(sdk, 'emulator'), { recursive: true });
    mkdirSync(join(sdk, 'platform-tools'), { recursive: true });
    mkdirSync(avds);
    const exe = (n: string) => (process.platform === 'win32' ? `${n}.exe` : n);
    writeFileSync(join(sdk, 'emulator', exe('emulator')), '');
    writeFileSync(join(sdk, 'platform-tools', exe('adb')), '');
    writeFileSync(join(avds, 'Test_AVD.ini'), '');
    const seen: string[] = [];
    let alive = false;
    const host: EmulatorHost = {
      sdkRoot: () => sdk,
      avdHome: () => avds,
      now: () => 0,
      sleep: async () => undefined,
      portFree: async () => true,
      start: () => ((alive = true), seen.push('start'), { pid: 9, exited: Promise.resolve(), hasExited: () => !alive }),
      run: async (_f, args) => {
        if (args.includes('emu')) (alive = false), seen.push('closed');
        return { code: 0, stdout: '1', stderr: '', timedOut: false, truncated: false };
      },
      kill: async () => void seen.push('killed'),
      isEmulator: async () => false,
    };
    const noHooks = join(tmp, 'no-hooks');
    const r = createReleaser({ root: join(tmp, 'releases'), appFolder: (id) => (id === 'app-1' ? app : null), commands: store.releaseCommands, sandbox: null, noHooksDir: () => noHooks, emulatorHost: host });
    const { folder } = await r.prepare({ appId: 'app-1', releaseId: ID, remote: 'origin', devBranch: 'dev', mainBranch: 'main', commit: devAt() });
    const serialTo = process.platform === 'win32' ? 'echo %ANDROID_SERIAL%> serial.txt' : 'echo "$ANDROID_SERIAL" > serial.txt';
    const id = command({ place: 'emulator', avd: 'Test_AVD', command: serialTo });
    expect(await r.run({ appId: 'app-1', releaseId: ID, commandId: id })).toMatchObject({ ok: true });
    expect(readFileSync(join(folder, 'serial.txt'), 'utf8').trim()).toBe('emulator-5682');
    expect(seen).toEqual(['start', 'closed']);
    // Stopped part-way through the check: it is killed, and the emulator still closed.
    const slow = command({ place: 'emulator', avd: 'Test_AVD', command: process.platform === 'win32' ? 'ping -n 30 127.0.0.1 > nul' : 'sleep 30' });
    const ctl = new AbortController();
    const running = r.run({ appId: 'app-1', releaseId: ID, commandId: slow, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 500);
    expect(await running).toMatchObject({ ok: false, summary: 'It was stopped.', unavailable: false });
    expect(seen).toEqual(['start', 'closed', 'start', 'closed']);
    // An AVD not on this machine: unavailable, nothing started.
    expect(await r.run({ appId: 'app-1', releaseId: ID, commandId: command({ place: 'emulator', avd: 'Missing_AVD' }) })).toMatchObject({ ok: false, unavailable: true });
    expect(seen).toHaveLength(4);
  });

  it('count a program as missing only when the shell says so of the first word', () => {
    expect(programMissing('docker compose up', 9009, "'docker' is not recognized as an internal or external command,\noperable program or batch file.")).toBe(true);
    expect(programMissing('docker compose up', 127, 'sh: 1: docker: not found')).toBe(true);
    expect(programMissing('npm test', 127, 'bash: docker: command not found')).toBe(false);
    expect(programMissing('npm test', 1, "'npm' is not recognized as an internal or external command")).toBe(true);
    // Said after something else ran, or of another program: the command ran.
    expect(programMissing('npm test', 1, "> test\n'jest' is not recognized as an internal or external command")).toBe(false);
    expect(programMissing('npm test', 2, "'npm' is not recognized as an internal or external command")).toBe(false);
    expect(programMissing('"C:/Tools/x.exe" run', 9009, "'C:/Tools/x.exe' is not recognized as an internal or external command")).toBe(true);
  });
});
const releaseCommandsRun = (commandId: string) => releaser.run({ appId: 'app-1', releaseId: ID, commandId });

describe('the release commit, merge and tag', () => {
  it('commit only the release files, then merge and tag in the copy', async () => {
    const { folder } = await prepared();
    writeFileSync(join(folder, 'package.json'), '{"version":"1.1.0"}\n');
    writeFileSync(join(folder, 'stray.txt'), 'no\n');
    await expect(releaser.commit({ releaseId: ID, paths: ['package.json', 'stray.txt/..'], message: 'x' })).rejects.toThrow();
    const { commit } = await releaser.commit({ releaseId: ID, paths: ['package.json', 'CHANGELOG.md'], message: 'chore: release 1.1.0' });
    expect(git(folder, 'show', '--name-only', '--format=', commit)).toBe('package.json');
    await expect(releaser.commit({ releaseId: ID, paths: ['package.json'], message: 'again' })).rejects.toThrow(/Nothing changed/);
    await expect(releaser.mergeAndTag({ releaseId: ID, message: 'Merge', tag: 'v1.0.0', tagMessage: 'x' })).rejects.toThrow(/already exists/);
    await expect(releaser.mergeAndTag({ releaseId: ID, message: 'Merge', tag: 'latest', tagMessage: 'x' })).rejects.toThrow(/version tag/);
    const { merge } = await releaser.mergeAndTag({ releaseId: ID, message: 'Merge dev into main for v1.1.0', tag: 'v1.1.0', tagMessage: 'v1.1.0' });
    expect(git(folder, 'rev-list', '--parents', '-n', '1', merge).split(' ')).toHaveLength(3);
    expect(git(folder, 'rev-parse', 'v1.1.0^{commit}')).toBe(merge);
  });
});

describe('reading for a release', () => {
  it('says where a remote branch is, and the history since the last version tag', async () => {
    expect(await releaser.remoteHead({ appId: 'app-1', remote: 'origin', branch: 'dev' })).toBe(devAt());
    expect(await releaser.remoteHead({ appId: 'app-1', remote: 'origin', branch: 'nope' })).toBeNull();
    await expect(releaser.remoteHead({ appId: 'app-1', remote: 'nowhere', branch: 'dev' })).rejects.toThrow(/no remote/);
    await prepared();
    expect(await releaser.history({ releaseId: ID })).toEqual({ lastTag: 'v1.0.0', commits: [{ subject: 'feat: a', body: '' }], files: ['a.txt'], moreFiles: false });
  });
});

describe('a copy a command has changed', () => {
  it('is not used once its .git sends git elsewhere', async () => {
    const { folder } = await prepared();
    // As a command in the sandbox could: point git at a config of its own, with a filter that runs a program.
    mkdirSync(join(tmp, 'evil'));
    writeFileSync(join(tmp, 'evil', 'config'), `[filter "x"]\n\tclean = node -e "require('fs').writeFileSync('${join(tmp, 'RAN').replace(/\\/g, '/')}','x')"\n`);
    writeFileSync(join(folder, '.git', 'commondir'), '../../evil\n');
    writeFileSync(join(folder, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(folder, 'package.json'), '{"version":"1.1.0"}\n');
    await expect(releaser.commit({ releaseId: ID, paths: ['package.json', '.gitattributes'], message: 'release' })).rejects.toThrow(/commondir/);
    await expect(releaser.mergeAndTag({ releaseId: ID, message: 'm', tag: 'v1.1.0', tagMessage: 't' })).rejects.toThrow(/commondir/);
    expect(existsSync(join(tmp, 'RAN'))).toBe(false);
  });

  it('pushes only what OtherBench made, whatever the copy\'s branches say now', async () => {
    const oldDev = devAt();
    const oldMain = mainAt();
    const { folder } = await prepared();
    writeFileSync(join(folder, 'package.json'), '{"version":"1.1.0"}\n');
    const { commit } = await releaser.commit({ releaseId: ID, paths: ['package.json'], message: 'release' });
    // A command moves dev on and plants a commit: neither goes anywhere.
    writeFileSync(join(folder, 'planted.txt'), 'x\n');
    git(folder, 'add', 'planted.txt');
    git(folder, 'commit', '-q', '-m', 'planted');
    const { merge } = await releaser.mergeAndTag({ releaseId: ID, message: 'Merge', tag: 'v1.1.0', tagMessage: 'v1.1.0' });
    expect(git(folder, 'show', '--name-only', '--format=', merge + '^2')).toBe('package.json');
    expect((await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }, { name: 'main', old: oldMain }], tag: 'v1.1.0' })).ok).toBe(true);
    expect([devAt(), mainAt()]).toEqual([commit, merge]);
    expect(git(origin, 'ls-tree', '--name-only', 'main')).not.toContain('planted.txt');
  });

  it('pushes no branch but its own two, to no app but its own, and never backwards', async () => {
    const oldDev = devAt();
    const oldMain = mainAt();
    const { folder } = await prepared();
    writeFileSync(join(folder, 'package.json'), '{"version":"1.1.0"}\n');
    await releaser.commit({ releaseId: ID, paths: ['package.json'], message: 'release' });
    await releaser.mergeAndTag({ releaseId: ID, message: 'Merge', tag: 'v1.1.0', tagMessage: 'v1.1.0' });
    expect(await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'feature/private', old: null }] })).toMatchObject({ ok: false, note: expect.stringContaining('not a branch this release made') });
    store.apps.create({ id: 'app-2', name: 'Other', workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: app } } as never);
    expect(await releaser.push({ appId: 'app-2', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }] })).toMatchObject({ ok: false });
    expect(await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [], tag: 'v9.9.9' })).toMatchObject({ ok: false, note: expect.stringContaining('not the one this release made') });
    // The remote's main moves on; a caller that names its new tip would only get a push that throws that work away.
    git(app, 'checkout', '-q', 'main');
    git(app, 'pull', '-q', 'origin', 'main');
    writeFileSync(join(app, 'theirs.txt'), 'x\n');
    git(app, 'add', 'theirs.txt');
    git(app, 'commit', '-q', '-m', 'theirs');
    git(app, 'push', '-q', 'origin', 'main');
    const theirs = mainAt();
    expect(await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'main', old: theirs }] })).toMatchObject({ ok: false, note: expect.stringContaining('not be a fast-forward') });
    expect(mainAt()).toBe(theirs);
    expect(devAt()).toBe(oldDev);
    expect(oldMain).not.toBe(theirs);
  });

  it('finds the last version on the released branch too, where its tag is', async () => {
    // As after a release: v1.1.0 on a merge into main that dev doesn't have.
    git(app, 'checkout', '-q', 'main');
    git(app, 'pull', '-q', 'origin', 'main');
    git(app, 'merge', '-q', '--no-ff', '-m', 'Merge dev', 'origin/dev');
    git(app, 'tag', '-a', '-m', 'v1.1.0', 'v1.1.0');
    git(app, 'push', '-q', 'origin', 'main', 'v1.1.0');
    git(app, 'checkout', '-q', 'dev');
    writeFileSync(join(app, 'c.txt'), 'x\n');
    git(app, 'add', 'c.txt');
    git(app, 'commit', '-q', '-m', 'fix: after');
    git(app, 'push', '-q', 'origin', 'dev');
    await prepared();
    expect(await releaser.history({ releaseId: ID })).toEqual({ lastTag: 'v1.1.0', commits: [{ subject: 'fix: after', body: '' }], files: ['c.txt'], moreFiles: false });
  });
});

describe('pushing a release', () => {
  async function made(): Promise<{ folder: string; oldDev: string; oldMain: string }> {
    const oldDev = devAt();
    const oldMain = mainAt();
    const { folder } = await prepared();
    writeFileSync(join(folder, 'package.json'), '{"version":"1.1.0"}\n');
    await releaser.commit({ releaseId: ID, paths: ['package.json'], message: 'chore: release 1.1.0' });
    await releaser.mergeAndTag({ releaseId: ID, message: 'Merge', tag: 'v1.1.0', tagMessage: 'v1.1.0' });
    return { folder, oldDev, oldMain };
  }

  it('sends the branches and the tag together, and reads them back; again is already done', async () => {
    const { folder, oldDev, oldMain } = await made();
    const r = await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }, { name: 'main', old: oldMain }], tag: 'v1.1.0' });
    expect(r).toEqual({ ok: true, already: false });
    expect(mainAt()).toBe(head(folder, 'refs/heads/main'));
    expect(devAt()).toBe(head(folder, 'refs/heads/dev'));
    expect(head(origin, 'refs/tags/v1.1.0^{commit}')).toBe(mainAt());
    expect(await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }, { name: 'main', old: oldMain }], tag: 'v1.1.0' })).toEqual({ ok: true, already: true });
  });

  it('sends nothing when a branch is not where the caller says, or the tag is there already', async () => {
    const { oldDev, oldMain } = await made();
    expect(await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }, { name: 'main', old: oldDev }], tag: 'v1.1.0' })).toMatchObject({ ok: false, note: expect.stringMatching(/not .* as expected/) });
    expect([devAt(), mainAt(), head(origin, 'refs/tags/v1.1.0')]).toEqual([oldDev, oldMain, null]);
    // Someone else's tag of that name on the remote: never replaced.
    git(app, 'tag', 'v1.1.0', oldDev);
    git(app, 'push', '-q', 'origin', 'v1.1.0');
    expect(await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [], tag: 'v1.1.0' })).toMatchObject({ ok: false, note: expect.stringMatching(/already has a tag/) });
    expect(head(origin, 'refs/tags/v1.1.0^{commit}')).toBe(oldDev);
  });

  it('never forces: a remote branch that moved on is left as it is', async () => {
    const { oldDev, oldMain } = await made();
    // The remote's main moves on to something the release doesn't hold; the caller still says the old one.
    git(app, 'checkout', '-q', 'main');
    git(app, 'pull', '-q', 'origin', 'main');
    writeFileSync(join(app, 'hotfix.txt'), 'x\n');
    git(app, 'add', '.');
    git(app, 'commit', '-q', '-m', 'hotfix');
    git(app, 'push', '-q', 'origin', 'main');
    const moved = mainAt();
    expect(await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }, { name: 'main', old: oldMain }] })).toMatchObject({ ok: false });
    expect(mainAt()).toBe(moved);
    expect(devAt()).toBe(oldDev);
  });

  it('runs none of the app\'s hooks when pushing', async () => {
    const { oldDev, oldMain } = await made();
    const ran = join(tmp, 'hook-ran');
    for (const hook of ['pre-push', 'reference-transaction', 'post-checkout']) writeFileSync(join(app, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> "${ran.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
    expect((await releaser.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }, { name: 'main', old: oldMain }], tag: 'v1.1.0' })).ok).toBe(true);
    expect(existsSync(ran)).toBe(false);
  });

  it('sends nothing when the remote moves between reading it and pushing', async () => {
    const oldDev = devAt();
    const oldMain = mainAt();
    const noHooks = join(tmp, 'no-hooks');
    let moved = false;
    const racing = createReleaser({
      root: join(tmp, 'releases'),
      appFolder: () => app,
      commands: store.releaseCommands,
      sandbox: null,
      noHooksDir: () => noHooks,
      run: async (cmd, args, opts) => {
        if (args.includes('push') && !moved) {
          moved = true;
          // In that moment someone moves the remote's dev back to an older commit. The release's dev is still a
          // fast-forward of that, so only the lease (on the commit the caller said) stops it going.
          git(app, 'push', '-q', '-f', 'origin', `${oldMain}:refs/heads/dev`);
        }
        return (await import('../../src/code/process.js')).runProcess(cmd, args, opts);
      },
    });
    await racing.prepare({ appId: 'app-1', releaseId: ID, remote: 'origin', devBranch: 'dev', mainBranch: 'main', commit: oldDev });
    const folder = join(tmp, 'releases', ID);
    writeFileSync(join(folder, 'package.json'), '{"version":"1.1.0"}\n');
    await racing.commit({ releaseId: ID, paths: ['package.json'], message: 'release' });
    await racing.mergeAndTag({ releaseId: ID, message: 'Merge', tag: 'v1.1.0', tagMessage: 'v1.1.0' });
    const theirs = await (async () => {
      const r = await racing.push({ appId: 'app-1', releaseId: ID, remote: 'origin', branches: [{ name: 'dev', old: oldDev }, { name: 'main', old: oldMain }], tag: 'v1.1.0' });
      return r;
    })();
    expect(theirs.ok).toBe(false);
    expect(devAt()).toBe(oldMain);
    expect(mainAt()).toBe(oldMain);
    expect(head(origin, 'refs/tags/v1.1.0')).toBeNull();
  });

  it('commits nothing but the release files, even with something else made ready in the copy', async () => {
    const { folder } = await prepared();
    writeFileSync(join(folder, 'package.json'), '{"version":"1.1.0"}\n');
    writeFileSync(join(folder, 'planted.txt'), 'x\n');
    git(folder, 'add', 'planted.txt');
    await expect(releaser.commit({ releaseId: ID, paths: ['package.json'], message: 'release' })).rejects.toThrow(/not release files \(planted.txt\)/);
  });

  it('is cleaned up after, copy and private refs', async () => {
    await made();
    await releaser.discard({ appId: 'app-1', releaseId: ID });
    expect(existsSync(join(tmp, 'releases', ID))).toBe(false);
    expect(git(app, 'for-each-ref', 'refs/otherbench-release/')).toBe('');
  });
});
