import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { AddonReleaser, AddonReleaseCommand } from '@otherbench/addon-api';
import { withoutServerSecrets } from '@otherbench/core/domain/child-env.js';
import { appRepoGitArgs, hardenedGitArgs, UNSAFE_GIT_ENV } from '@otherbench/core/domain/hardened-git.js';
import { isReleaseCommandApproved, subfolderProblem } from '@otherbench/core/domain/release-commands.js';
import type { Sandbox } from '@otherbench/core/ports/sandbox.js';
import type { ReleaseCommandStore } from '@otherbench/core/ports/store.js';
import { systemProgram } from '@otherbench/tools/system-program.js';
import { ExecutableNotFoundError, resolveExecutable } from '@otherbench/tools/mcp/spawn.js';
import { runProcess, type RunResult } from '../code/process.js';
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
}

export function createReleaser(d: ReleaserDeps): AddonReleaser {
  const base = d.run ?? runProcess;
  // Every git call starts in the root (never the app's or a copy's folder), which may not exist yet.
  const run: typeof runProcess = (command, args, opts) => {
    mkdirSync(d.root, { recursive: true });
    return base(command, args, opts);
  };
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
  /** The release's copy: directly in the root, a real folder, never a link. */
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
    if (!st.isDirectory() || st.isSymbolicLink() || !lstatSync(join(folder, '.git')).isDirectory()) throw new ReleaseError("The release's copy is not a plain folder, so it isn't used.");
    return folder;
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
      return d.commands.list(appId).map((c) => ({ id: c.id, name: c.name, purpose: c.purpose, place: c.place, approved: isReleaseCommandApproved(c) }));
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
      await must(copy(dest, ['config', 'otherbench.releaseBranches', `${o.devBranch} ${o.mainBranch}`]), 'Recording the branches');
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
      const [devBranch] = (await must(copy(folder, ['config', '--get', 'otherbench.releaseBranches']), 'Reading the branches')).trim().split(' ');
      if (!devBranch) throw new ReleaseError("The release's copy doesn't say its branches.");
      const tags = (await must(copy(folder, ['tag', '--merged', `refs/heads/${devBranch}`, '--sort=-v:refname', '--list', 'v[0-9]*', '[0-9]*']), 'Listing version tags')).split(/\r?\n/).map((t) => t.trim()).filter((t) => TAG.test(t));
      const lastTag = tags[0] ?? null;
      const range = lastTag ? `refs/tags/${lastTag}..refs/heads/${devBranch}` : `refs/heads/${devBranch}`;
      const out = await must(copy(folder, ['log', '--no-merges', '-n', '500', '--format=%s%x1f%b%x1e', range]), 'Reading the history');
      const commits = out.split('\x1e').map((e) => e.replace(/^\s+/, '')).filter(Boolean).map((e) => {
        const [subject = '', body = ''] = e.split('\x1f');
        return { subject: subject.trim().slice(0, 300), body: body.trim().slice(0, 2000) };
      });
      return { lastTag, commits };
    },

    async run(o) {
      const c = d.commands.get(o.commandId);
      if (!c || c.appId !== o.appId) return { ok: false, summary: 'There is no such release command for this app.' };
      if (!isReleaseCommandApproved(c)) return { ok: false, summary: `"${c.name}" is not approved as it is now, so it was not run. Approve it at this machine first.` };
      const folder = folderOf(o.releaseId);
      if (subfolderProblem(c.subfolder) !== null) return { ok: false, summary: 'Its folder is not one OtherBench accepts.' };
      const cwd = c.subfolder === '' ? folder : join(folder, ...c.subfolder.split('/'));
      if (!existsSync(cwd) || relative(realpathSync.native(folder), realpathSync.native(cwd)).startsWith('..')) return { ok: false, summary: `The folder ${c.subfolder} is not in the app.` };
      const timeoutMs = c.timeoutMinutes * MINUTE;
      if (c.place === 'sandbox') {
        if (!d.sandbox) return { ok: false, summary: 'There is no sandbox on this machine, so it could not run.' };
        try {
          const r = await d.sandbox.run({ chatId: `release-${o.releaseId}`, command: c.command, timeoutMs, fs: 'readwrite', workspaceRoot: cwd, folders: [], allowedHosts: [], signal: o.signal ?? new AbortController().signal, askHost: async () => false });
          return summary(r.exitCode === 0 && !r.timedOut, r.timedOut, r.exitCode ?? r.signal, r.output);
        } catch (err) {
          return { ok: false, summary: `It couldn't run: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      if (process.platform !== 'win32') {
        const r = await run('/bin/sh', ['-c', c.command], { cwd, timeoutMs, env: withoutServerSecrets(process.env) });
        return summary(r.code === 0 && !r.timedOut, r.timedOut, r.code, `${r.stdout}\n${r.stderr}`);
      }
      const r = await run(systemProgram('cmd.exe'), ['/d', '/s', '/c', c.command], { cwd, timeoutMs, env: withoutServerSecrets(process.env) });
      return summary(r.code === 0 && !r.timedOut, r.timedOut, r.code, `${r.stdout}\n${r.stderr}`);
    },

    async commit(o) {
      const folder = folderOf(o.releaseId);
      const paths = o.paths.map((p) => p.replace(/\\/g, '/'));
      if (paths.length === 0 || paths.length > 50 || paths.some((p) => p === '' || subfolderProblem(p) !== null)) throw new ReleaseError('The paths to commit are not ones OtherBench accepts.');
      const message = checkedMessage(o.message);
      await must(copy(folder, ['add', '-A', '--', ...paths]), 'Adding the release files');
      const staged = (await must(copy(folder, ['diff', '--cached', '--no-renames', '--name-only', '-z']), 'Listing what changed')).split('\0').filter(Boolean);
      if (staged.length === 0) throw new ReleaseError('Nothing changed in the release files, so there is nothing to commit.');
      const outside = staged.filter((f) => !paths.some((p) => f === p || f.startsWith(`${p}/`)));
      if (outside.length > 0) throw new ReleaseError(`The commit would hold files that are not release files (${outside.slice(0, 5).join(', ')}).`);
      await must(copy(folder, ['commit', '-q', '--no-verify', '--no-gpg-sign', '-m', message]), 'Committing the release files');
      return { commit: (await must(copy(folder, ['rev-parse', 'HEAD']), 'Reading the commit')).trim() };
    },

    async mergeAndTag(o) {
      const folder = folderOf(o.releaseId);
      if (!TAG.test(o.tag)) throw new ReleaseError(`"${o.tag.slice(0, 60)}" is not a version tag OtherBench accepts.`);
      const [devBranch, mainBranch] = (await must(copy(folder, ['config', '--get', 'otherbench.releaseBranches']), 'Reading the branches')).trim().split(' ');
      if (!devBranch || !mainBranch) throw new ReleaseError("The release's copy doesn't say its branches.");
      const exists = (await copy(folder, ['rev-parse', '--verify', '--quiet', `refs/tags/${o.tag}`])).stdout.trim();
      if (exists) throw new ReleaseError(`The tag ${o.tag} already exists, so it was not made again.`);
      const hasMain = (await copy(folder, ['rev-parse', '--verify', '--quiet', `refs/heads/${mainBranch}`])).stdout.trim() !== '';
      if (!hasMain) throw new ReleaseError(`There is no ${mainBranch} to merge into.`);
      await must(copy(folder, ['checkout', '-q', mainBranch]), `Checking out ${mainBranch}`);
      const merged = await copy(folder, ['merge', '--no-ff', '--no-edit', '--no-verify', '-m', checkedMessage(o.message), devBranch]);
      if (merged.code !== 0) {
        await copy(folder, ['merge', '--abort']);
        throw new ReleaseError(`Merging ${devBranch} into ${mainBranch} failed, so nothing was tagged: ${(merged.stdout || merged.stderr).trim().split(/\r?\n/).slice(-2).join(' ')}`);
      }
      await must(copy(folder, ['tag', '-a', '--no-sign', '-m', checkedMessage(o.tagMessage), '--', o.tag, 'HEAD']), `Tagging ${o.tag}`);
      return { merge: (await must(copy(folder, ['rev-parse', 'HEAD']), 'Reading the merge')).trim() };
    },

    async push(o) {
      const fail = (note: string) => ({ ok: false as const, note: scrubCredentials(note).slice(0, 1000) });
      try {
        const repo = appRepo(o.appId);
        const folder = folderOf(o.releaseId);
        await checkRemote(repo, o.remote);
        if (o.branches.length === 0 && !o.tag) return fail('Nothing to push.');
        for (const b of o.branches) if (!isSafeBranchName(b.name) || (b.old !== null && !COMMIT.test(b.old))) return fail('The branches to push are not ones OtherBench accepts.');
        if (o.tag !== undefined && !TAG.test(o.tag)) return fail('The tag is not one OtherBench accepts.');
        // What goes: the copy's own branches and tag, taken into the app's repository under private refs first.
        const tips = new Map<string, string>();
        for (const b of o.branches) tips.set(b.name, (await must(copy(folder, ['rev-parse', '--verify', `refs/heads/${b.name}^{commit}`]), `Reading ${b.name}`)).trim());
        const tagObject = o.tag ? (await must(copy(folder, ['rev-parse', '--verify', `refs/tags/${o.tag}`]), `Reading ${o.tag}`)).trim() : null;
        const gitDir = join(folder, '.git');
        const specs = [...o.branches.map((b) => `+refs/heads/${b.name}:${privateRef(o.releaseId, `out/${b.name}`)}`), ...(o.tag ? [`+refs/tags/${o.tag}:${privateRef(o.releaseId, `out-tag/${o.tag}`)}`] : [])];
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
    },
  };
}

function summary(ok: boolean, timedOut: boolean, code: number | string | null, output: string): { ok: boolean; summary: string } {
  const text = scrubCredentials(output.replace(/\r\n/g, '\n').trim());
  const tail = text.length > OUTPUT_TAIL ? `…${text.slice(-OUTPUT_TAIL)}` : text;
  return { ok, summary: `${timedOut ? 'It timed out.' : `It exited with ${code ?? 'no code'}.`}\n${tail}`.trim() };
}

function checkedMessage(m: string): string {
  if (typeof m !== 'string' || m.trim() === '' || m.length > MESSAGE_MAX || m.includes('\0')) throw new ReleaseError('A commit or tag message is 1 to 4000 characters.');
  return m;
}
