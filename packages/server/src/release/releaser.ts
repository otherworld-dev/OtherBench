import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { AddonReleaser, AddonReleaseCommand } from '@otherbench/addon-api';
import { withoutServerSecrets } from '@otherbench/core/domain/child-env.js';
import { appRepoGitArgs, hardenedGitArgs, UNSAFE_GIT_ENV } from '@otherbench/core/domain/hardened-git.js';
import { jobGitProblem } from '@otherbench/core/domain/job.js';
import { isReleaseCommandApproved, subfolderProblem } from '@otherbench/core/domain/release-commands.js';
import type { Sandbox } from '@otherbench/core/ports/sandbox.js';
import type { ReleaseCommandStore } from '@otherbench/core/ports/store.js';
import { systemProgram } from '@otherbench/tools/system-program.js';
import { ExecutableNotFoundError, resolveExecutable } from '@otherbench/tools/mcp/spawn.js';
import { runProcess, type RunResult } from '../code/process.js';
import { closeLeftEmulators, machineEmulatorHost, withEmulator, type EmulatorHost } from './emulator.js';
import { isSafeBranchName, isSafeRemoteName, scrubCredentials } from '../jobs/git.js';

/**
 * Releasing an app for an add-on (docs/features/release-commands.md). Everything a release changes happens in its own
 * copy of the app, `<root>/<release id>`, and the only things that leave this machine are `push`'s:
 *
 *  - `prepare` checks the remote's working branch is at exactly the approved commit, then copies the app from it;
 *  - `run` runs one of the app's release commands, only if it is saved and approved at this machine as it is now;
 *  - `commit` commits only the paths it is given, `mergeAndTag` merges the working branch into the released one and
 *    tags the merge, both in the copy;
 *  - `push` sends the copy's branches and tag to one of the app's remotes, each branch only from the commit the caller
 *    says the remote has (never forced, so fast-forward only) and the tag only if the remote hasn't one of that name,
 *    then reads the remote back.
 *
 * Git on the app's repository runs with the user's own credentials but none of its hooks or monitor; the copy's git
 * runs with nothing from the copy. A release command runs as the user, in the copy, as he would run it himself.
 */

const COMMIT = /^[0-9a-f]{40}$/;
const RELEASE_ID = /^[a-z0-9]{10,40}$/;
const TAG = /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const MINUTE = 60_000;
const NETWORK_TIMEOUT_MS = 3 * MINUTE;
const OUTPUT_TAIL = 4000;
const MESSAGE_MAX = 4000;
const FILES_MAX = 2000;

export class ReleaseError extends Error {
  constructor(message: string) {
    super(scrubCredentials(message).slice(0, 1000));
    this.name = 'ReleaseError';
  }
}

export interface ReleaserDeps {
  /** Where this add-on's release copies go: only folders directly in it are ever written or run in. */
  root: string;
  /** The app's folder on this machine, or null. */
  appFolder: (appId: string) => string | null;
  commands: ReleaseCommandStore;
  sandbox: Sandbox | null;
  /** An empty folder only OtherBench writes: git's hooks are looked for here. */
  noHooksDir: () => string;
  /** Tests: the git to run, and a runner in place of runProcess. */
  gitPath?: string;
  run?: typeof runProcess;
  /** Tests: this machine's Android SDK, emulator and processes. */
  emulatorHost?: EmulatorHost;
}

export function createReleaser(d: ReleaserDeps): AddonReleaser {
  const base = d.run ?? runProcess;
  // Every git call starts in the root (never the app's or a copy's folder), which may not exist yet.
  const run: typeof runProcess = (command, args, opts) => {
    mkdirSync(d.root, { recursive: true });
    return base(command, args, opts);
  };
  const emulators = d.emulatorHost ?? machineEmulatorHost(base);
  const emulatorFile = (): string => join(d.root, 'emulators.json');
  // An emulator a release started before OtherBench stopped part-way: closed now, before anything else is done.
  const leftClosed = existsSync(emulatorFile()) ? closeLeftEmulators(emulators, emulatorFile()).catch(() => 0) : Promise.resolve(0);
  let gitPath = d.gitPath ?? null;
  const git = (): string => {
    if (gitPath !== null) return gitPath;
    try {
      gitPath = resolveExecutable('git');
    } catch (err) {
      if (err instanceof ExecutableNotFoundError) throw new ReleaseError('Git is not installed on this machine (it is not on PATH).');
      throw err;
    }
    return gitPath;
  };
  const env = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(withoutServerSecrets(process.env))) if (v !== undefined && !UNSAFE_GIT_ENV.test(k)) out[k] = v;
    return { ...out, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GCM_INTERACTIVE: 'never', NoDefaultCurrentDirectoryInExePath: '1', GIT_LFS_SKIP_PUSH: '1' };
  };
  /** Git on the app's own repository: the user's credentials, no hooks. */
  const app = (repo: string, args: string[], timeoutMs = MINUTE): Promise<RunResult> =>
    run(git(), [...appRepoGitArgs(d.noHooksDir()), '--no-pager', '-C', repo, ...args], { cwd: d.root, timeoutMs, env: env() });
  /** Git on a release copy: nothing from it is run. */
  const copy = (folder: string, args: string[], timeoutMs = MINUTE): Promise<RunResult> =>
    run(git(), [...hardenedGitArgs(d.noHooksDir()), '--no-pager', `--git-dir=${join(folder, '.git')}`, `--work-tree=${folder}`, ...args], { cwd: d.root, timeoutMs, env: env() });
  const must = async (p: Promise<RunResult>, what: string): Promise<string> => {
    const r = await p;
    if (r.code !== 0) throw new ReleaseError(`${what} failed${r.timedOut ? ' (timed out)' : ''}: ${(r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(' ')}`);
    return r.stdout;
  };

  const appRepo = (appId: string): string => {
    const folder = d.appFolder(appId);
    if (!folder) throw new ReleaseError("The app has no folder on this machine.");
    return folder;
  };
  /**
   * The release's copy: directly in the root, a real folder, never a link, and a `.git` that sends git nowhere else
   * (no commondir, worktree config or the like: a command in the sandbox could write those, and they would point this
   * machine's git at config of its choosing, with its filters and merge drivers).
   */
  const folderOf = (releaseId: string, exists = true): string => {
    if (!RELEASE_ID.test(releaseId)) throw new ReleaseError('That is not a release id OtherBench accepts.');
    const folder = join(d.root, releaseId);
    if (!exists) return folder;
    let st;
    try {
      st = lstatSync(folder);
    } catch {
      throw new ReleaseError('There is no copy of the app for this release.');
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new ReleaseError("The release's copy is not a plain folder, so it isn't used.");
    const problem = jobGitProblem(folder);
    if (problem !== null) throw new ReleaseError(`The release's copy was changed where OtherBench doesn't let it be, so it isn't used: ${problem}`);
    return folder;
  };

  /**
   * What OtherBench made for a release, kept beside the copy (never in it: nothing a command runs can change it). Every
   * later step goes by these commits, never by what the copy's refs say, since a command can move those.
   */
  interface State {
    appId: string;
    devBranch: string;
    mainBranch: string;
    /** The working branch as OtherBench last left it: the approved commit, then its own release commit. */
    dev: string;
    /** The released branch as the remote had it, and the merge OtherBench made on it. */
    mainCommit: string | null;
    main: string | null;
    tag: string | null;
    tagObject: string | null;
  }
  const stateFile = (releaseId: string): string => join(d.root, `${releaseId}.release.json`);
  const stateOf = (releaseId: string): State => {
    folderOf(releaseId, false);
    let s: State;
    try {
      s = JSON.parse(readFileSync(stateFile(releaseId), 'utf8')) as State;
    } catch {
      throw new ReleaseError('There is no record of this release here.');
    }
    if (!isSafeBranchName(s.devBranch) || !isSafeBranchName(s.mainBranch) || !COMMIT.test(s.dev)) throw new ReleaseError("This release's record doesn't check out.");
    return s;
  };
  const saveState = (releaseId: string, s: State): void => writeFileSync(stateFile(releaseId), JSON.stringify(s));
  const forApp = (s: State, appId: string): void => {
    if (s.appId !== appId) throw new ReleaseError('That release is not one of this app.');
  };
  const privateRef = (releaseId: string, what: string): string => `refs/otherbench-release/${releaseId}/${what}`;

  /** Refs on a remote by ls-remote: name -> sha. */
  const remoteRefs = async (repo: string, remote: string, refs: string[]): Promise<Map<string, string>> => {
    const out = await must(app(repo, ['ls-remote', '--', remote, ...refs], NETWORK_TIMEOUT_MS), `Reading ${remote}`);
    const map = new Map<string, string>();
    for (const line of out.split(/\r?\n/)) {
      const [sha, name] = line.trim().split(/\s+/);
      if (sha && name && /^[0-9a-f]{40}$/.test(sha)) map.set(name, sha);
    }
    return map;
  };
  const checkRemote = async (repo: string, remote: string): Promise<void> => {
    if (!isSafeRemoteName(remote)) throw new ReleaseError(`"${remote}" is not a remote name OtherBench accepts.`);
    const names = (await must(app(repo, ['remote']), 'Listing remotes')).split(/\r?\n/).map((r) => r.trim());
    if (!names.includes(remote)) throw new ReleaseError(`The app's repository has no remote called ${remote}.`);
  };

  return {
    commands(appId: string): AddonReleaseCommand[] {
      return d.commands.list(appId).map((c) => ({ id: c.id, name: c.name, purpose: c.purpose, place: c.place, optional: c.optional, approved: isReleaseCommandApproved(c) }));
    },

    async prepare(o) {
      const repo = appRepo(o.appId);
      if (!isSafeBranchName(o.devBranch) || !isSafeBranchName(o.mainBranch) || o.devBranch === o.mainBranch) throw new ReleaseError('The branches are not ones OtherBench accepts.');
      if (!COMMIT.test(o.commit)) throw new ReleaseError('The commit is not a full commit id.');
      await checkRemote(repo, o.remote);
      const dest = folderOf(o.releaseId, false);
      if (existsSync(dest)) throw new ReleaseError('There is already a copy for this release; a release is never started twice.');
      const dev = `refs/heads/${o.devBranch}`;
      const main = `refs/heads/${o.mainBranch}`;
      const there = await remoteRefs(repo, o.remote, [dev, main]);
      const devAt = there.get(dev) ?? null;
      if (devAt !== o.commit) throw new ReleaseError(`${o.devBranch} on ${o.remote} is at ${devAt?.slice(0, 7) ?? 'nothing'}, not the approved ${o.commit.slice(0, 7)}, so nothing was done.`);
      const mainAt = there.get(main) ?? null;
      // Into private refs of the app's repository only: never a branch of its, never its working tree.
      await must(
        app(repo, ['fetch', '--refmap=', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', '--', o.remote, `+${dev}:${privateRef(o.releaseId, 'dev')}`, ...(mainAt ? [`+${main}:${privateRef(o.releaseId, 'main')}`] : [])], NETWORK_TIMEOUT_MS),
        `Fetching from ${o.remote}`
      );
      const fetched = (await must(app(repo, ['rev-parse', '--verify', `${privateRef(o.releaseId, 'dev')}^{commit}`]), 'Reading the fetched branch')).trim();
      if (fetched !== o.commit) throw new ReleaseError(`What was fetched is ${fetched.slice(0, 7)}, not ${o.commit.slice(0, 7)}.`);
      mkdirSync(dirname(dest), { recursive: true });
      await must(run(git(), [...appRepoGitArgs(d.noHooksDir()), 'clone', '--quiet', '--local', '--no-hardlinks', '--no-checkout', '--config', 'core.autocrlf=false', '--', repo, dest], { cwd: d.root, timeoutMs: 10 * MINUTE, env: env() }), 'Copying the app');
      await must(copy(dest, ['fetch', '--no-tags', '--update-head-ok', '--quiet', '--', repo, `+${privateRef(o.releaseId, 'dev')}:${dev}`, ...(mainAt ? [`+${privateRef(o.releaseId, 'main')}:${main}`] : [])]), 'Taking the branches into the copy');
      await must(copy(dest, ['checkout', '-q', '-f', o.devBranch]), `Checking out ${o.devBranch}`);
      for (const remote of (await must(copy(dest, ['remote']), 'Listing the copy\'s remotes')).split(/\r?\n/).map((r) => r.trim()).filter(Boolean)) await must(copy(dest, ['remote', 'remove', '--', remote]), 'Removing a remote');
      for (const key of ['user.name', 'user.email']) {
        const v = (await app(repo, ['config', '--get', key])).stdout.trim();
        if (v) await must(copy(dest, ['config', key, v]), `Setting ${key}`);
      }
      saveState(o.releaseId, { appId: o.appId, devBranch: o.devBranch, mainBranch: o.mainBranch, dev: o.commit, mainCommit: mainAt, main: null, tag: null, tagObject: null });
      return { folder: dest, mainCommit: mainAt };
    },

    async remoteHead(o) {
      const repo = appRepo(o.appId);
      if (!isSafeBranchName(o.branch)) throw new ReleaseError('That is not a branch OtherBench accepts.');
      await checkRemote(repo, o.remote);
      const ref = `refs/heads/${o.branch}`;
      return (await remoteRefs(repo, o.remote, [ref])).get(ref) ?? null;
    },

    async history(o) {
      const folder = folderOf(o.releaseId);
      const s = stateOf(o.releaseId);
      // A release's tag is on the merge into the released branch, which the working branch never has: both are looked at.
      const listed = async (on: string): Promise<string[]> => (await must(copy(folder, ['tag', '--merged', on, '--list', 'v[0-9]*', '[0-9]*']), 'Listing version tags')).split(/\r?\n/).map((t) => t.trim()).filter((t) => TAG.test(t));
      const tags = [...new Set([...(await listed(s.dev)), ...(s.mainCommit ? await listed(s.mainCommit) : [])])].filter((t) => !t.includes('-')).sort(byVersion);
      const lastTag = tags[0] ?? null;
      const range = lastTag ? `refs/tags/${lastTag}..${s.dev}` : s.dev;
      const out = await must(copy(folder, ['log', '--no-merges', '-n', '500', '--format=%s%x1f%b%x1e', range]), 'Reading the history');
      const commits = out.split('\x1e').map((e) => e.replace(/^\s+/, '')).filter(Boolean).map((e) => {
        const [subject = '', body = ''] = e.split('\x1f');
        return { subject: subject.trim().slice(0, 300), body: body.trim().slice(0, 2000) };
      });
      // The files changed since that tag (a build script among them is worth a warning): names only, never their text.
      let files: string[] = [];
      let moreFiles = false;
      if (lastTag) {
        const names = (await must(copy(folder, ['diff', '--no-renames', '--name-only', '-z', `refs/tags/${lastTag}`, s.dev, '--']), 'Listing the changed files')).split('\0').filter(Boolean);
        moreFiles = names.length > FILES_MAX;
        files = names.slice(0, FILES_MAX).map((f) => f.slice(0, 400));
      }
      return { lastTag, commits, files, moreFiles };
    },

    async run(o) {
      const c = d.commands.get(o.commandId);
      if (!c || c.appId !== o.appId) return { ok: false, summary: 'There is no such release command for this app.', unavailable: false };
      if (!isReleaseCommandApproved(c)) return { ok: false, summary: `"${c.name}" is not approved as it is now, so it was not run. Approve it at this machine first.`, unavailable: false };
      const folder = folderOf(o.releaseId);
      forApp(stateOf(o.releaseId), o.appId);
      if (subfolderProblem(c.subfolder) !== null) return { ok: false, summary: 'Its folder is not one OtherBench accepts.', unavailable: false };
      if (!existsSync(join(folder, ...c.subfolder.split('/')))) return { ok: false, summary: `The folder ${c.subfolder} is not in the app.`, unavailable: true };
      // Where it really is, links followed: inside the copy, on its drive, or it doesn't run.
      const cwd = realpathSync.native(join(folder, ...c.subfolder.split('/')));
      const rel = relative(realpathSync.native(folder), cwd);
      if (rel.startsWith('..') || isAbsolute(rel)) return { ok: false, summary: `The folder ${c.subfolder} is not in the app.`, unavailable: false };
      const timeoutMs = c.timeoutMinutes * MINUTE;
      if (c.place === 'sandbox') {
        if (!d.sandbox) return { ok: false, summary: 'There is no sandbox on this machine, so it could not run.', unavailable: true };
        try {
          const r = await d.sandbox.run({ chatId: `release-${o.releaseId}`, command: c.command, timeoutMs, fs: 'readwrite', workspaceRoot: cwd, folders: [], allowedHosts: [], signal: o.signal ?? new AbortController().signal, askHost: async () => false });
          return summary(c.command, r.exitCode === 0 && !r.timedOut, r.timedOut, r.exitCode ?? r.signal, r.output);
        } catch (err) {
          return { ok: false, summary: `It couldn't run: ${err instanceof Error ? err.message : String(err)}`, unavailable: true };
        }
      }
      const onPc = async (extra: Record<string, string> = {}): Promise<{ ok: boolean; summary: string; unavailable: boolean }> => {
        const env = { ...withoutServerSecrets(process.env), ...extra } as Record<string, string>;
        const r = process.platform !== 'win32' ? await run('/bin/sh', ['-c', c.command], { cwd, timeoutMs, env, ...(o.signal ? { signal: o.signal } : {}) }) : await run(systemProgram('cmd.exe'), ['/d', '/s', '/c', c.command], { cwd, timeoutMs, env, ...(o.signal ? { signal: o.signal } : {}) });
        if (r.aborted) return { ok: false, summary: 'It was stopped.', unavailable: false };
        return summary(c.command, r.code === 0 && !r.timedOut, r.timedOut, r.code, `${r.stdout}\n${r.stderr}`);
      };
      if (c.place !== 'emulator') return onPc();
      // On an emulator OtherBench starts for it, and always closes after.
      await leftClosed;
      const e = await withEmulator({ host: emulators, stateFile: emulatorFile(), avd: c.avd, signal: o.signal ?? new AbortController().signal }, (serial) => onPc({ ANDROID_SERIAL: serial }));
      if (!e.started) return { ok: false, summary: e.summary, unavailable: e.unavailable };
      return e.value;
    },

    async commit(o) {
      const folder = folderOf(o.releaseId);
      const s = stateOf(o.releaseId);
      if (s.main !== null) throw new ReleaseError('This release was already merged, so nothing more is committed.');
      // On the working branch, where OtherBench left it: a command may have moved it.
      const head = (await copy(folder, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim();
      const on = (await copy(folder, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim();
      if (head !== s.dev || on !== `refs/heads/${s.devBranch}`) throw new ReleaseError(`The copy is not on ${s.devBranch} at ${s.dev.slice(0, 7)} any more, so nothing was committed.`);
      const paths = o.paths.map((p) => p.replace(/\\/g, '/'));
      if (paths.length === 0 || paths.length > 50 || paths.some((p) => p === '' || subfolderProblem(p) !== null)) throw new ReleaseError('The paths to commit are not ones OtherBench accepts.');
      const message = checkedMessage(o.message);
      await must(copy(folder, ['add', '-A', '--', ...paths]), 'Adding the release files');
      const staged = (await must(copy(folder, ['diff', '--cached', '--no-renames', '--name-only', '-z']), 'Listing what changed')).split('\0').filter(Boolean);
      if (staged.length === 0) throw new ReleaseError('Nothing changed in the release files, so there is nothing to commit.');
      const outside = staged.filter((f) => !paths.some((p) => f === p || f.startsWith(`${p}/`)));
      if (outside.length > 0) throw new ReleaseError(`The commit would hold files that are not release files (${outside.slice(0, 5).join(', ')}).`);
      await must(copy(folder, ['commit', '-q', '--no-verify', '--no-gpg-sign', '-m', message]), 'Committing the release files');
      const made = (await must(copy(folder, ['rev-parse', 'HEAD']), 'Reading the commit')).trim();
      // The commit itself, not the index: one parent, the one before, and only the release files changed.
      const parents = (await must(copy(folder, ['rev-list', '--parents', '-n', '1', made]), 'Reading the commit')).trim().split(' ').slice(1);
      const changed = (await must(copy(folder, ['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', s.dev, made]), 'Reading the commit')).split('\0').filter(Boolean);
      if (parents.length !== 1 || parents[0] !== s.dev || changed.some((f) => !paths.some((p) => f === p || f.startsWith(`${p}/`)))) throw new ReleaseError('The release commit holds more than the release files, so it is not used.');
      saveState(o.releaseId, { ...s, dev: made });
      return { commit: made };
    },

    async mergeAndTag(o) {
      const folder = folderOf(o.releaseId);
      if (!TAG.test(o.tag)) throw new ReleaseError(`"${o.tag.slice(0, 60)}" is not a version tag OtherBench accepts.`);
      const s = stateOf(o.releaseId);
      if (s.main !== null) throw new ReleaseError('This release was already merged and tagged.');
      if (s.mainCommit === null) throw new ReleaseError(`There is no ${s.mainBranch} to merge into.`);
      const exists = (await copy(folder, ['rev-parse', '--verify', '--quiet', `refs/tags/${o.tag}`])).stdout.trim();
      if (exists) throw new ReleaseError(`The tag ${o.tag} already exists, so it was not made again.`);
      // From the commits OtherBench has on record, whatever the copy's branches say now.
      await must(copy(folder, ['checkout', '-q', '-f', '-B', s.mainBranch, s.mainCommit]), `Checking out ${s.mainBranch}`);
      const merged = await copy(folder, ['merge', '--no-ff', '--no-edit', '--no-verify', '-m', checkedMessage(o.message), s.dev]);
      if (merged.code !== 0) {
        await copy(folder, ['merge', '--abort']);
        throw new ReleaseError(`Merging ${s.devBranch} into ${s.mainBranch} failed, so nothing was tagged: ${(merged.stdout || merged.stderr).trim().split(/\r?\n/).slice(-2).join(' ')}`);
      }
      const merge = (await must(copy(folder, ['rev-parse', 'HEAD']), 'Reading the merge')).trim();
      const parents = (await must(copy(folder, ['rev-list', '--parents', '-n', '1', merge]), 'Reading the merge')).trim().split(' ').slice(1);
      if (parents.length !== 2 || parents[0] !== s.mainCommit || parents[1] !== s.dev) throw new ReleaseError('The merge is not of the two branches as OtherBench had them, so it is not used.');
      await must(copy(folder, ['tag', '-a', '--no-sign', '-m', checkedMessage(o.tagMessage), '--', o.tag, merge]), `Tagging ${o.tag}`);
      const tagObject = (await must(copy(folder, ['rev-parse', '--verify', `refs/tags/${o.tag}`]), `Reading ${o.tag}`)).trim();
      if ((await must(copy(folder, ['rev-parse', '--verify', `${tagObject}^{commit}`]), `Reading ${o.tag}`)).trim() !== merge) throw new ReleaseError(`The tag ${o.tag} is not on the merge.`);
      saveState(o.releaseId, { ...s, main: merge, tag: o.tag, tagObject });
      return { merge };
    },

    async push(o) {
      const fail = (note: string) => ({ ok: false as const, note: scrubCredentials(note).slice(0, 1000) });
      try {
        const repo = appRepo(o.appId);
        const folder = folderOf(o.releaseId);
        const s = stateOf(o.releaseId);
        forApp(s, o.appId);
        await checkRemote(repo, o.remote);
        if (o.branches.length === 0 && !o.tag) return fail('Nothing to push.');
        if (new Set(o.branches.map((b) => b.name)).size !== o.branches.length) return fail('A branch is named twice.');
        for (const b of o.branches) if (!isSafeBranchName(b.name) || (b.old !== null && !COMMIT.test(b.old))) return fail('The branches to push are not ones OtherBench accepts.');
        if (o.tag !== undefined && (!TAG.test(o.tag) || o.tag !== s.tag || !s.tagObject)) return fail('The tag is not the one this release made.');
        // What goes: only the commits OtherBench made for this release, never what the copy's refs say.
        const tips = new Map<string, string>();
        for (const b of o.branches) {
          const tip = b.name === s.devBranch ? s.dev : b.name === s.mainBranch ? s.main : null;
          if (tip === null) return fail(`${b.name} is not a branch this release made, so nothing was pushed.`);
          // Only forward: the commit the remote has now must be in what goes, or the push would throw work away.
          if (b.old !== null && (await copy(folder, ['merge-base', '--is-ancestor', b.old, tip])).code !== 0) return fail(`${b.name} would not be a fast-forward of ${b.old.slice(0, 7)}, so nothing was pushed.`);
          tips.set(b.name, tip);
        }
        const tagObject = o.tag ? s.tagObject : null;
        const gitDir = join(folder, '.git');
        const specs = [...o.branches.map((b) => `+${tips.get(b.name)}:${privateRef(o.releaseId, `out/${b.name}`)}`), ...(o.tag && tagObject ? [`+${tagObject}:${privateRef(o.releaseId, `out-tag/${o.tag}`)}`] : [])];
        await must(app(repo, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', '--', gitDir, ...specs], 5 * MINUTE), 'Taking the release into the app');
        // The remote first: each branch where the caller says it is (or already where it is going), the tag new.
        const refs = [...o.branches.map((b) => `refs/heads/${b.name}`), ...(o.tag ? [`refs/tags/${o.tag}`] : [])];
        const before = await remoteRefs(repo, o.remote, refs);
        const updates: string[] = [];
        const leases: string[] = [];
        for (const b of o.branches) {
          const ref = `refs/heads/${b.name}`;
          const now = before.get(ref) ?? null;
          if (now === tips.get(b.name)) continue;
          if (now !== b.old) return fail(`${b.name} on ${o.remote} is at ${now?.slice(0, 7) ?? 'nothing'}, not ${b.old?.slice(0, 7) ?? 'nothing'} as expected, so nothing was pushed.`);
          updates.push(`${tips.get(b.name)}:${ref}`);
          leases.push(`--force-with-lease=${ref}:${b.old ?? ''}`);
        }
        if (o.tag && tagObject) {
          const ref = `refs/tags/${o.tag}`;
          const now = before.get(ref) ?? null;
          if (now !== null && now !== tagObject) return fail(`${o.remote} already has a tag ${o.tag} that is not this release's, so nothing was pushed.`);
          if (now === null) {
            updates.push(`${tagObject}:${ref}`);
            leases.push(`--force-with-lease=${ref}:`);
          }
        }
        if (updates.length === 0) return { ok: true as const, already: true };
        const pushed = await app(
          repo,
          ['-c', 'push.followTags=false', '-c', 'push.recurseSubmodules=no', '-c', 'push.pushOption=', '-c', 'push.gpgSign=false', 'push', '--atomic', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--no-signed', ...leases, '--', o.remote, ...updates],
          NETWORK_TIMEOUT_MS
        );
        if (pushed.code !== 0) return fail(`Pushing to ${o.remote} failed${pushed.timedOut ? ' (timed out)' : ''}: ${(pushed.stderr || pushed.stdout).trim().split(/\r?\n/).slice(-3).join(' ')}`);
        const after = await remoteRefs(repo, o.remote, refs);
        for (const b of o.branches) if (after.get(`refs/heads/${b.name}`) !== tips.get(b.name)) return fail(`After the push ${o.remote} has ${b.name} at ${after.get(`refs/heads/${b.name}`)?.slice(0, 7) ?? 'nothing'}, not the release's.`);
        if (o.tag && after.get(`refs/tags/${o.tag}`) !== tagObject) return fail(`After the push ${o.remote} does not have the tag ${o.tag} as made.`);
        return { ok: true as const, already: false };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async discard(o) {
      const folder = folderOf(o.releaseId, false);
      const repo = d.appFolder(o.appId);
      if (repo) {
        const refs = (await app(repo, ['for-each-ref', '--format=%(refname)', `refs/otherbench-release/${o.releaseId}/`])).stdout.split(/\r?\n/).filter(Boolean);
        for (const ref of refs) await app(repo, ['update-ref', '-d', ref]);
      }
      // Only the copy, directly in the root, never through a link.
      const parent = resolve(dirname(folder));
      if (parent === resolve(d.root) && existsSync(folder) && !lstatSync(folder).isSymbolicLink()) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
      rmSync(stateFile(o.releaseId), { force: true });
    },
  };
}

/** Newest version first. */
function byVersion(a: string, b: string): number {
  const v = (t: string): number[] => t.replace(/^v/, '').split(/[-+]/)[0]!.split('.').map(Number);
  const [x, y] = [v(a), v(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i]! - x[i]!;
  return 0;
}

function summary(command: string, ok: boolean, timedOut: boolean, code: number | string | null, output: string): { ok: boolean; summary: string; unavailable: boolean } {
  const text = scrubCredentials(output.replace(/\r\n/g, '\n').trim());
  const tail = text.length > OUTPUT_TAIL ? `…${text.slice(-OUTPUT_TAIL)}` : text;
  return { ok, summary: `${timedOut ? 'It timed out.' : `It exited with ${code ?? 'no code'}.`}\n${tail}`.trim(), unavailable: !ok && !timedOut && programMissing(command, code, text) };
}

/**
 * Whether the command failed only because the program it starts isn't on this machine: the shell's own "not found"
 * (cmd exits 1 for it under /c, or 9009; sh 127), naming the command's first word, as the very first thing said. A
 * program it starts in turn doesn't count.
 */
export function programMissing(command: string, code: number | string | null, output: string): boolean {
  if (code !== 1 && code !== 9009 && code !== 127) return false;
  const first = /^\s*"?([^\s"&|<>()^;]{1,200})/.exec(command)?.[1];
  if (!first) return false;
  const line = output.trimStart().split('\n', 1)[0]!.trimEnd();
  if (code === 127) return line.endsWith(`${first}: not found`) || line.endsWith(`${first}: command not found`);
  return line.startsWith(`'${first}' is not recognized as an internal or external command`);
}

function checkedMessage(m: string): string {
  if (typeof m !== 'string' || m.trim() === '' || m.length > MESSAGE_MAX || m.includes('\0')) throw new ReleaseError('A commit or tag message is 1 to 4000 characters.');
  return m;
}
