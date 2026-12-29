import { randomBytes } from 'node:crypto';
import { appendFileSync, constants as fsConstants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { withoutServerSecrets } from '@otherbench/core/domain/child-env.js';
import { isCiConfigPath, jobGitProblem, plantedCommandInFolder, plantedCommandReason } from '@otherbench/core/domain/job.js';
import type { GitFacts } from '@otherbench/core/domain/git-rules.js';
import { appRepoGitArgs, hardenedGitArgs, UNSAFE_GIT_ENV } from '@otherbench/core/domain/hardened-git.js';
import { importsOf, resolveImport } from '@otherbench/core/domain/project-rules.js';
import { ExecutableNotFoundError, resolveExecutable } from '@otherbench/tools/mcp/spawn.js';
import { runProcess, type RunResult } from '../code/process.js';
import { refuseNetworkGit, type NetworkGitOptions } from './network-git.js';
import { RepoReader } from './repo-reader.js';

export { importsOf, resolveImport };

/**
 * Git on this machine for job folders (docs/features/jobs.md).
 * A job's sandboxed commands can write anything in its folder that the
 * sandbox doesn't protect, so every call here:
 *
 *   - starts the git found on PATH from OtherBench's own folder, never from
 *     the job folder (Windows would look for `git.exe` there first), and
 *     refuses a job folder whose top level holds a file that could stand in
 *     for a program (`plantedCommandInFolder`; a plain folder of that name is no risk);
 *   - names the repository with `--git-dir`, after checking `.git` is a real
 *     folder (not a link, a junction or a `gitdir:` file pointing elsewhere),
 *     and never lets git look upwards for one;
 *   - runs with `hardenedGitArgs`: hooks from an empty folder, no
 *     fsmonitor, no credential helper, no ext:: protocol;
 *   - drops every environment variable that would steer git or start a
 *     program (`UNSAFE_GIT_ENV`), and turns prompts and the pager off.
 *
 * On a job folder only read-only commands that never read the working tree
 * run (`rev-parse`, `log`, `diff` between two commits with `--no-ext-diff
 * --no-textconv`), so no clean or smudge filter ever runs. The only other
 * calls are the clone that makes the folder (from the app's own repository,
 * before any job has touched it) and `fetchInto`, which fetches one branch
 * from the job folder into the app's repository and touches nothing else.
 */

/** A git ref name a job may use: letters, digits and `. _ / -`, as the contract allows, and nothing git would read as an option or a range. */
export function isSafeBranchName(name: unknown): name is string {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._/-]{1,200}$/.test(name)) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.split('/').some((s) => s === '' || s.startsWith('.'))) return false;
  return name !== 'HEAD' && name !== '@';
}

/** The sandbox's protected paths at a folder's top level (sandbox/resources/agent-core.mjs PROTECTED_PATHS), as exclude patterns. */
export const SANDBOX_PLACEHOLDERS: readonly string[] = [
  '/.gitconfig',
  '/.gitmodules',
  '/.bashrc',
  '/.bash_profile',
  '/.profile',
  '/.zshrc',
  '/.zprofile',
  '/.ripgreprc',
  '/.mcp.json',
  '/CLAUDE.md',
  '/CLAUDE.local.md',
  '/AGENTS.md',
  '/AGENTS.override.md',
  '/.vscode/',
  '/.idea/',
  '/.claude/',
];

/** A commit id as git prints it: lowercase hex, 7 to 64 characters. */
export const COMMIT_ID = /^[0-9a-f]{7,64}$/;

export class JobGitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobGitError';
  }
}

export interface CommitSummary {
  sha: string;
  subject: string;
}

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
  text: string;
}

/**
 * What a sync came to (`JobGit.syncBranch`). `already`: the public copy had the commit, so nothing was pushed.
 * `note` is fixed words and short commit ids, safe to send on; `detail` is git's own output, for this machine only.
 */
export interface SyncOutcome {
  outcome: 'pushed' | 'diverged' | 'failed';
  already: boolean;
  note: string;
  detail: string;
  /** It failed reaching or pushing to a remote: trying again later may work. */
  retryable: boolean;
}

const MAX_COMMITS = 200;
const DIFFSTAT_TEXT_MAX = 20_000;
const MINUTE = 60_000;
/** The publish step's push and its ls-remote reads. */
const PUSH_TIMEOUT_MS = 120_000;
/**
 * For git that only reads a repository, whoever's it is: a partial clone doesn't fetch what it lacks, and should an
 * older git not know that setting, no protocol is allowed (none is called "none"). The repository's own config can
 * outrank `protocol.allow`, but not this.
 */
export const NO_FETCH_ENV: Readonly<Record<string, string>> = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
/** One question for the git safety rules; a command waits for it. */
const FACTS_TIMEOUT_MS = 10_000;
/** The base branch's fetch from the app's remote. */
const FETCH_TIMEOUT_MS = 90_000;

/** A git remote name OtherBench will pass to git: letters, digits and `. _ -`, not starting with `-` or `.`. */
export function isSafeRemoteName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name);
}

/** The prefix of OtherBench's own job branches (`job/<id>`); no add-on may have it. */
export const OWN_JOB_BRANCH_PREFIX = 'job';

export interface JobGitOptions {
  /** OtherBench's own folder for job git: holds the empty hooks folder, and is every call's working folder. */
  root: string;
  /**
   * The first part of every job branch this JobGit makes, fetches or pushes (`<prefix>/<job id>`), fixed by
   * OtherBench for whoever uses it (an add-on gets its own). Lower case letters, digits and dashes.
   */
  branchPrefix: string;
  /** Tests: a runner in place of `runProcess`. */
  run?: typeof runProcess;
  /** Tests: the git to run. Defaults to the one on PATH. */
  gitPath?: string;
  /** Tests: what reads a link, in place of the file system's. */
  linkTarget?: NetworkGitOptions['linkTarget'];
  /**
   * Runs a fixed command in a job chat's sandbox, in its folder, with no network (`updateBranch` merges there, never on
   * this machine). Null when the chat isn't a job chat for that folder or there is no sandbox. Without it, `updateBranch`
   * says it can't.
   */
  sandboxRun?: (o: { chatId: string; folder: string; command: string; signal?: AbortSignal }) => Promise<{ exitCode: number | null; output: string; timedOut: boolean } | null>;
}

/** What bringing a job's branch up to date came to (`JobGit.updateBranch`). `note` is fixed words and short commit ids. */
export type UpdateOutcome =
  | { ok: true; base: string; merged: boolean; conflicts: string[]; note: string }
  | { ok: false; note: string };

/** The most conflicted paths an update reports by name. */
const MAX_CONFLICT_NAMES = 200;
/** The longest the merge in the sandbox may run. */
const UPDATE_MERGE_MS = 600_000;

export class JobGit {
  readonly noHooksDir: string;
  private readonly root: string;
  private readonly run: typeof runProcess;
  private gitPath: string | null;
  private readonly linkTarget: NetworkGitOptions['linkTarget'];
  // A true private field behind a getter: an add-on is handed this object, and must not be able to move its prefix.
  readonly #branchPrefix: string;
  readonly #sandboxRun: JobGitOptions['sandboxRun'];

  constructor(o: JobGitOptions) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(o.branchPrefix)) throw new JobGitError(`"${o.branchPrefix}" is not a job branch prefix OtherBench accepts.`);
    this.#branchPrefix = o.branchPrefix;
    this.#sandboxRun = o.sandboxRun;
    this.root = o.root;
    this.noHooksDir = join(o.root, 'no-git-hooks');
    this.run = o.run ?? runProcess;
    this.gitPath = o.gitPath ?? null;
    this.linkTarget = o.linkTarget;
  }

  /**
   * The empty hooks folder, made if need be and emptied if anything is in it
   * (nothing but OtherBench should ever write there). Called before every use.
   */
  /** The first part of every job branch this JobGit makes, fetches or pushes. Fixed when it is made. */
  get branchPrefix(): string {
    return this.#branchPrefix;
  }

  /** The branch a job's work goes on: `<prefix>/<job id>`. */
  jobBranchFor(jobId: string): string {
    return `${this.branchPrefix}/${jobId}`;
  }

  ensureNoHooksDir(): string {
    mkdirSync(this.noHooksDir, { recursive: true });
    for (const name of readdirSync(this.noHooksDir)) rmSync(join(this.noHooksDir, name), { recursive: true, force: true });
    return this.noHooksDir;
  }

  /** The environment every job git call gets: the server's minus its secrets and anything that steers git. */
  env(): Record<string, string> {
    const base = withoutServerSecrets(process.env);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(base)) if (value !== undefined && !UNSAFE_GIT_ENV.test(key)) env[key] = value;
    return {
      ...env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      GIT_OPTIONAL_LOCKS: '0',
      GCM_INTERACTIVE: 'never',
      NoDefaultCurrentDirectoryInExePath: '1',
      // A job can write refs/replace and .git/info/grafts, which would make a commit read as another: the repository's
      // rules, the commits and the diffstat are always the objects' own.
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_GRAFT_FILE: join(this.root, 'no-grafts'),
    };
  }

  private git(): string {
    if (this.gitPath !== null) return this.gitPath;
    try {
      this.gitPath = resolveExecutable('git');
    } catch (err) {
      if (err instanceof ExecutableNotFoundError) throw new JobGitError('Git is not installed on this machine (it is not on PATH).');
      throw err;
    }
    return this.gitPath;
  }

  /** One git call: hardened, from OtherBench's own folder unless `cwd` (a folder OtherBench trusts) is given. */
  private async exec(args: string[], o: { cwd?: string; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<RunResult> {
    const noHooks = this.ensureNoHooksDir();
    return this.run(this.git(), [...hardenedGitArgs(noHooks), '--no-pager', ...args], { cwd: o.cwd ?? this.root, timeoutMs: o.timeoutMs ?? MINUTE, env: { ...this.env(), ...o.env }, ...(o.signal ? { signal: o.signal } : {}) });
  }

  private async must(args: string[], what: string, o: { cwd?: string; timeoutMs?: number } = {}): Promise<string> {
    const r = await this.exec(args, o);
    if (r.code !== 0) {
      const why = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ') || `exit ${String(r.code)}`;
      throw new JobGitError(`${what} failed${r.timedOut ? ' (timed out)' : ''}: ${scrubCredentials(why)}`);
    }
    return r.stdout;
  }

  /**
   * The job folder's `.git`, once it is known to be a real folder in a folder
   * whose top level holds nothing that could stand in for a program. Throws otherwise.
   */
  private gitDirOf(folder: string): string {
    const gitDir = join(folder, '.git');
    let st;
    try {
      st = lstatSync(gitDir);
    } catch {
      throw new JobGitError(`${folder} has no .git folder.`);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new JobGitError(`${folder}'s .git is not a plain folder, so OtherBench won't read it.`);
    const problem = jobGitProblem(folder);
    if (problem !== null) throw new JobGitError(problem);
    const planted = plantedCommandInFolder(folder);
    if (planted !== null) throw new JobGitError(plantedCommandReason(planted));
    return gitDir;
  }

  /** A read-only command on a job folder's repository, with no working tree. */
  private readJob(folder: string, args: string[]): Promise<string> {
    const gitDir = this.gitDirOf(folder);
    return this.must([`--git-dir=${gitDir}`, ...args], `git ${args[0] ?? ''}`);
  }

  /**
   * The commit a new job starts from, fresh where it can be: `baseBranch` is
   * fetched from the app repository's `remote` into that remote's
   * remote-tracking ref only (never a local branch, the working tree or a
   * checkout), with the user's own credentials, hooks and fsmonitor off, and
   * a time limit. If the fetch fails (offline, the remote down, no such
   * remote) the local branch is used instead, and the note says so. Runs
   * before any job has touched anything; both names are checked first, so no
   * text from a job ever reaches git as anything but a plain branch name.
   */
  async baseFor(o: { appRepo: string; remote: string; baseBranch: string }): Promise<{ commit: string; fetch: { ok: boolean; note: string } }> {
    if (!isSafeBranchName(o.baseBranch)) throw new JobGitError(`"${o.baseBranch}" is not a branch name OtherBench accepts.`);
    const short = (sha: string): string => sha.slice(0, 7);
    let why: string;
    if (!isSafeRemoteName(o.remote)) {
      why = `"${o.remote}" is not a remote name OtherBench accepts`;
    } else {
      const remotes = (await this.execApp(o.appRepo, ['remote'])).stdout.split(/\r?\n/).map((r) => r.trim());
      if (!remotes.includes(o.remote)) {
        why = `the app's repository has no remote called ${o.remote}`;
      } else {
        const tracking = `refs/remotes/${o.remote}/${o.baseBranch}`;
        // --refmap= : the remote's configured refspecs (a mirror's could name local branches) have no say in what is written.
        const fetched = await this.execApp(o.appRepo, ['fetch', '--refmap=', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--quiet', '--', o.remote, `+refs/heads/${o.baseBranch}:${tracking}`], FETCH_TIMEOUT_MS);
        if (fetched.code === 0) {
          const sha = (await this.execApp(o.appRepo, ['rev-parse', '--verify', '--quiet', `${tracking}^{commit}`])).stdout.trim();
          if (COMMIT_ID.test(sha)) return { commit: sha, fetch: { ok: true, note: `${o.remote}/${o.baseBranch} at ${short(sha)}` } };
          why = `${tracking} couldn't be read after the fetch`;
        } else {
          why = fetched.timedOut ? 'the fetch timed out' : scrubCredentials((fetched.stderr || fetched.stdout).trim().split(/\r?\n/).slice(-1)[0] ?? '').slice(0, 300) || `the fetch failed (exit ${String(fetched.code)})`;
        }
      }
    }
    const local = (await this.execApp(o.appRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${o.baseBranch}^{commit}`])).stdout.trim();
    if (!COMMIT_ID.test(local)) throw new JobGitError(`Couldn't fetch ${o.baseBranch} (${why}), and the app's repository has no local branch ${o.baseBranch} either.`);
    return { commit: local, fetch: { ok: false, note: `Couldn't fetch ${o.baseBranch} from ${o.remote} (${why}); started from the local branch at ${short(local)}.` } };
  }

  /** A call on the app's own repository: trusted, so its credentials work, but still no hook, fsmonitor or ext:: protocol. */
  private async execApp(appRepo: string, args: string[], timeoutMs = MINUTE, env: Record<string, string> = {}): Promise<RunResult> {
    const noHooks = this.ensureNoHooksDir();
    return this.run(this.git(), [...appRepoGitArgs(noHooks), '--no-pager', '-C', appRepo, ...args], { cwd: this.root, timeoutMs, env: { ...this.env(), ...env } });
  }

  /**
   * What the git safety rules ask about the folder a command runs in (docs/features/git-rules.md). Any folder, trusted
   * or not: every call is the hardened kind, and none of these reads the working tree or runs a hook, an alias or
   * fsmonitor, fetches anything, nor starts in a repository that leads to another machine (network-git.ts). Throws when git can't say, a
   * missing folder included. `signal` stops the git that is running.
   */
  branchFacts(): GitFacts {
    const inFolder = async (dir: string, signal: AbortSignal | undefined, args: string[], env: Record<string, string> = {}): Promise<RunResult> => {
      await refuseNetworkGit(dir, { readConfig: (file) => this.readConfig(file, signal), linkTarget: this.linkTarget });
      return this.exec(['-C', dir, ...args], { timeoutMs: FACTS_TIMEOUT_MS, env: { ...NO_FETCH_ENV, ...env }, signal });
    };
    const ask = async (dir: string, signal: AbortSignal | undefined, args: string[], okCodes: number[] = []): Promise<RunResult> => {
      const r = await inFolder(dir, signal, args);
      if (r.code !== 0 && !okCodes.includes(r.code ?? -1)) throw new JobGitError(`git ${args[0] ?? ''} failed: ${r.stderr.trim()}`);
      return r;
    };
    return {
      hasHead: async (dir, signal) => {
        const r = await inFolder(dir, signal, ['rev-parse', '--verify', '--quiet', 'HEAD'], { LC_ALL: 'C' });
        if (r.code === 0) return true;
        // 1: no commit yet. Outside any repository there is nothing to commit to either.
        if (r.code === 1 || /not a git repository/i.test(r.stderr)) return false;
        throw new JobGitError(`git rev-parse failed: ${r.stderr.trim()}`);
      },
      branch: async (dir, signal) => {
        const r = await ask(dir, signal, ['symbolic-ref', '--quiet', 'HEAD'], [1]);
        return r.code === 0 ? r.stdout.trim().replace(/^refs\/heads\//, '') : null;
      },
      root: async (dir, signal) => {
        const r = await inFolder(dir, signal, ['rev-parse', '--show-toplevel'], { LC_ALL: 'C' });
        if (/not a git repository/i.test(r.stderr)) throw new JobGitError(`${dir} isn't a git repository.`);
        if (r.code !== 0) throw new JobGitError(`git rev-parse failed: ${r.stderr.trim()}`);
        return r.stdout.trim();
      },
      hasBranch: async (dir, name, signal) => {
        if (!isSafeBranchName(name)) return false;
        const refs = (await ask(dir, signal, ['for-each-ref', '--format=%(refname)', `refs/heads/${name}`, `refs/remotes/*/${name}`])).stdout.split(/\r?\n/);
        return refs.some((ref) => ref === `refs/heads/${name}` || (ref.startsWith('refs/remotes/') && ref.split('/').slice(3).join('/') === name));
      },
    };
  }

  /** What one config file says itself, as git reads it; its includes are not followed, and no folder's repository is opened. */
  private async readConfig(file: string, signal: AbortSignal | undefined): Promise<[string, string][]> {
    const r = await this.exec(['config', '--file', file, '--no-includes', '--null', '--list'], { timeoutMs: FACTS_TIMEOUT_MS, signal });
    if (r.code !== 0 || r.truncated) throw new JobGitError(`git config failed: ${r.stderr.trim()}`);
    return r.stdout.split('\0').flatMap((entry): [string, string][] => {
      const at = entry.indexOf('\n');
      return at === -1 ? [] : [[entry.slice(0, at), entry.slice(at + 1)]];
    });
  }

  /** Reads app repositories at a commit, from their objects only. `folders` are the ones it may read. */
  repoReader(folders: () => readonly string[]): RepoReader {
    return new RepoReader({
      folders,
      baseFor: (o) => this.baseFor(o),
      // A partial clone must not fetch the objects it lacks: reading stays off the network.
      git: (appRepo, args) => this.execApp(appRepo, args, MINUTE, { GIT_NO_LAZY_FETCH: '1' }),
    });
  }

  /**
   * Makes a job's folder: a local clone of the app's repository (objects
   * copied, never hard-linked, so nothing the job does to them reaches the
   * app's repository), checked out as LF as stored, on a new branch cut at
   * `startCommit` (from `baseFor`), with no remotes, and committing as the
   * app's repository does. `dest` must not exist yet. Returns the base commit.
   */
  async cloneForJob(o: { source: string; dest: string; startCommit: string; branch: string }): Promise<{ baseCommit: string }> {
    if (!isSafeBranchName(o.branch)) throw new JobGitError(`"${o.branch}" is not a branch name OtherBench accepts.`);
    assertCommit(o.startCommit);
    await this.must(['-C', o.source, 'cat-file', '-e', `${o.startCommit}^{commit}`], "Finding the base commit in the app's repository");
    mkdirSync(dirname(o.dest), { recursive: true });
    await this.must(['clone', '--local', '--no-hardlinks', '--no-checkout', '--no-tags', '--config', 'core.autocrlf=false', '--', o.source, o.dest], 'Cloning the app', {
      cwd: dirname(o.dest),
      timeoutMs: 10 * MINUTE,
    });
    const name = (await this.exec(['-C', o.source, 'config', '--get', 'user.name'])).stdout.trim() || 'OtherBench';
    const email = (await this.exec(['-C', o.source, 'config', '--get', 'user.email'])).stdout.trim() || 'otherbench@localhost';
    const gitDir = this.gitDirOf(o.dest);
    const inDest = (args: string[]): string[] => [`--git-dir=${gitDir}`, `--work-tree=${o.dest}`, ...args];
    await this.must(inDest(['checkout', '-q', '-b', o.branch, o.startCommit]), `Making branch ${o.branch}`, { cwd: dirname(o.dest) });
    for (const remote of (await this.must(inDest(['remote']), 'Listing remotes')).split('\n').map((r) => r.trim()).filter(Boolean)) {
      await this.must(inDest(['remote', 'remove', '--', remote]), `Removing remote ${remote}`);
    }
    await this.must(inDest(['config', 'user.name', name]), 'Setting the commit name');
    await this.must(inDest(['config', 'user.email', email]), 'Setting the commit email');
    // While a sandboxed command runs, the sandbox puts placeholders over the protected paths it keeps the command
    // off (.gitconfig, .bashrc, CLAUDE.md, AGENTS.md, .vscode…), which git there sees as new files: kept out of `git add -A`.
    appendFileSync(join(gitDir, 'info', 'exclude'), `\n# Sandbox placeholders (OtherBench, job)\n${SANDBOX_PLACEHOLDERS.join('\n')}\n`);
    const baseCommit = (await this.readJob(o.dest, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    if (!COMMIT_ID.test(baseCommit)) throw new JobGitError(`git gave an odd base commit: ${baseCommit.slice(0, 80)}`);
    return { baseCommit };
  }

  /** The commit a branch of the job folder is at, or null when it has none. */
  async headOf(folder: string, branch: string): Promise<string | null> {
    if (!isSafeBranchName(branch)) throw new JobGitError(`"${branch}" is not a branch name OtherBench accepts.`);
    const gitDir = this.gitDirOf(folder);
    const r = await this.exec([`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
    const sha = r.stdout.trim();
    return r.code === 0 && COMMIT_ID.test(sha) ? sha : null;
  }

  /** The commits on `head` that `base` doesn't have, newest first, at most 200. */
  async commits(folder: string, base: string, head: string): Promise<CommitSummary[]> {
    assertCommit(base);
    assertCommit(head);
    const out = await this.readJob(folder, ['log', '--no-decorate', '--no-show-signature', '--no-color', `--max-count=${MAX_COMMITS}`, '--format=%H%x1f%s', `${base}..${head}`]);
    return out
      .split('\n')
      .filter((line) => line.includes('\x1f'))
      .map((line) => {
        const [sha = '', subject = ''] = line.split('\x1f');
        return { sha: sha.trim(), subject: subject.trim() };
      })
      .filter((c) => COMMIT_ID.test(c.sha));
  }

  /** `diff --stat base...head`, with its totals. Two commits only: the working tree is never read. */
  async diffstat(folder: string, base: string, head: string): Promise<DiffStat> {
    assertCommit(base);
    assertCommit(head);
    const range = `${base}...${head}`;
    const numstat = await this.readJob(folder, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--numstat', range]);
    let files = 0;
    let insertions = 0;
    let deletions = 0;
    for (const line of numstat.split('\n')) {
      const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
      if (!m) continue;
      files += 1;
      if (m[1] !== '-') insertions += Number(m[1]);
      if (m[2] !== '-') deletions += Number(m[2]);
    }
    const text = await this.readJob(folder, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat=120', '--stat-count=200', range]);
    return { files, insertions, deletions, text: text.length > DIFFSTAT_TEXT_MAX ? `${text.slice(0, DIFFSTAT_TEXT_MAX)}\n... cut` : text.trimEnd() };
  }

  /**
   * The repository's own rules: `CLAUDE.md` and `.claude/CLAUDE.md` as they are
   * in `commit`, read as objects (`cat-file blob`: never the working tree, which
   * the job can change, and no filter), with the files they import by `@path`
   * (Claude Code's syntax, outside code), resolved inside the same commit and
   * the repository only, up to four imports deep, all within `max` characters.
   * Null when the commit has neither file.
   */
  async repoRules(folder: string, commit: string, max = RULES_MAX): Promise<{ text: string; files: string[]; cut: boolean } | null> {
    assertCommit(commit);
    const gitDir = this.gitDirOf(folder);
    const read = async (path: string): Promise<string | null> => {
      const r = await this.exec([`--git-dir=${gitDir}`, 'cat-file', 'blob', `${commit}:${path}`]);
      return r.code === 0 ? r.stdout : null;
    };
    const parts: string[] = [];
    const files: string[] = [];
    const seen = new Set<string>();
    let size = 0;
    let cut = false;
    const add = async (path: string, from: string | null, depth: number): Promise<void> => {
      if (cut || seen.has(path) || depth > 4) return;
      seen.add(path);
      const text = await read(path);
      if (text === null) return;
      files.push(path);
      const heading = `### ${path}${from ? ` (imported by ${from})` : ''}\n\n`;
      const room = max - size - heading.length;
      if (room <= 0) {
        cut = true;
        return;
      }
      const body = text.length > room ? text.slice(0, room) : text;
      if (body.length < text.length) cut = true;
      parts.push(`${heading}${body.trimEnd()}`);
      size += heading.length + body.length;
      for (const imported of importsOf(text)) {
        const resolved = resolveImport(path, imported);
        if (resolved !== null) await add(resolved, path, depth + 1);
      }
    };
    await add('CLAUDE.md', null, 0);
    await add('.claude/CLAUDE.md', null, 0);
    return files.length === 0 ? null : { text: parts.join('\n\n'), files, cut };
  }

  /**
   * Publishes a finished job's branch (docs/features/jobs.md,
   * "Publishing"): the job folder's `branch` must be exactly at `headCommit`;
   * that commit is fetched into the app repository under a private ref
   * (`refs/otherbench-jobs/<prefix>/<jobId>`: no local branch, no checkout, no working tree or
   * index touched, hooks off, verified after) and pushed from there to
   * `remote` as `refs/heads/<branch>` and nothing else: no tags, no other
   * refs, no submodules, no push options, no LFS, hooks off, no prompt, a time
   * limit. Never forced: the push carries a lease that the remote ref must not
   * exist, so it can only ever create it; one already at `headCommit` is
   * "already there", one at any other commit is refused. The remote ref is read
   * back before success is claimed. `remote` must be one of the app
   * repository's own remotes; the branch is OtherBench's own (`<prefix>/<id>`),
   * and nothing here takes a ref, remote or URL from the job.
   *
   * A continued job works in its first job's folder, on its first job's
   * branch: `branchJobId` is that first job, and the branch must be exactly its
   * own. That the two are one chain is the caller's to know, from its own
   * records; checked here is that the folder is the one made for that job (it
   * has its name). The private ref stays the published job's.
   *
   * `earlier` (a continued job only): the commits earlier jobs of the same
   * chain were published at, as the caller's own records have them. When the
   * remote already has the branch at one of them, and that commit is an
   * ancestor of `headCommit`, the branch is moved on as a fast-forward, with a
   * lease pinned to that commit, so it can't overwrite anything else. Any other
   * commit there is still refused.
   */
  async publish(o: { appRepo: string; folder: string; jobId: string; branchJobId?: string; branch: string; headCommit: string; remote: string; earlier?: readonly string[] }): Promise<{ ok: true; already: boolean } | { ok: false; note: string }> {
    const fail = (note: string): { ok: false; note: string } => ({ ok: false, note: scrubCredentials(note).slice(0, 1000) });
    if (!/^[a-z0-9]{10,40}$/.test(o.jobId)) return fail('The job id is not one OtherBench accepts.');
    const owner = o.branchJobId ?? o.jobId;
    if (owner !== o.jobId) {
      if (!/^[a-z0-9]{10,40}$/.test(owner)) return fail("The id of the branch's job is not one OtherBench accepts.");
      if (basename(o.folder) !== owner) return fail(`The job folder isn't the one made for ${owner}, whose branch this is.`);
    }
    if (!isSafeBranchName(o.branch) || o.branch !== this.jobBranchFor(owner)) return fail(`"${o.branch}" is not a job branch.`);
    if (!COMMIT_ID.test(o.headCommit) || o.headCommit.length !== 40) return fail('The commit to push is not a full commit id.');
    const earlier = o.earlier ?? [];
    if (earlier.length > 0 && owner === o.jobId) return fail('Only a continued job can move on a branch an earlier job published.');
    if (earlier.length > 50 || earlier.some((c) => typeof c !== 'string' || !/^[0-9a-f]{40}$/.test(c))) return fail('The earlier jobs\' commits are not full commit ids.');
    if (!isSafeRemoteName(o.remote)) return fail(`"${o.remote}" is not a remote name OtherBench accepts.`);
    const remotes = (await this.execApp(o.appRepo, ['remote'])).stdout.split(/\r?\n/).map((r) => r.trim());
    if (!remotes.includes(o.remote)) return fail(`The app's repository has no remote called ${o.remote}.`);

    // 3. The job folder's branch is exactly the reviewed commit (guarded, object-level, no working tree).
    let tip: string | null;
    try {
      tip = await this.headOf(o.folder, o.branch);
    } catch (err) {
      return fail(`The job folder couldn't be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (tip === null) return fail(`The job folder has no branch ${o.branch}.`);
    if (tip !== o.headCommit) return fail(`${o.branch} in the job folder is at ${tip.slice(0, 7)}, not the reviewed ${o.headCommit.slice(0, 7)}: it moved after the result was sent, so nothing was pushed.`);

    // 4. Into the app repository, under a private ref only: fetched, never checked out or merged.
    const privateRef = `refs/otherbench-jobs/${this.branchPrefix}/${o.jobId}`;
    const gitDir = this.gitDirOf(o.folder);
    const fetched = await this.exec(['-C', o.appRepo, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', '--', gitDir, `+refs/heads/${o.branch}:${privateRef}`], { timeoutMs: 5 * MINUTE });
    if (fetched.code !== 0) return fail(`Fetching ${o.branch} from the job folder failed: ${(fetched.stderr || fetched.stdout).trim().slice(-300)}`);
    const inApp = (await this.execApp(o.appRepo, ['rev-parse', '--verify', '--quiet', `${privateRef}^{commit}`])).stdout.trim();
    if (inApp !== o.headCommit) return fail(`The fetched ${privateRef} is at ${inApp.slice(0, 7) || 'nothing'}, not ${o.headCommit.slice(0, 7)}.`);

    // 4b. No CI config in any commit the remote doesn't already have, as far as the app repository knows it: the forge
    // would run a changed pipeline with the repository's secrets. Checked on the commits themselves (each against every
    // parent, renames as add and delete), so a file a sandboxed command wrote and committed is caught as well as one a
    // file tool wrote. Only the remote's own branches count as already there, never this prefix's job branches there,
    // and never a local branch, which could be a job branch fetched in for review; so a local branch ahead of the
    // remote counts as new too, which only ever refuses more.
    const changed = await this.execApp(o.appRepo, [
      'log', '-m', '--no-renames', '--name-only', '-z', '--format=', o.headCommit,
      '--not', `--exclude=${o.remote}/${this.branchPrefix}/*`, `--remotes=${o.remote}/*`,
    ]);
    if (changed.code !== 0) return fail(`The job's changes couldn't be listed: ${(changed.stderr || changed.stdout).trim().slice(-300)}`);
    const ci = [...new Set(changed.stdout.split('\0').map((p) => p.trim()).filter((p) => p !== '' && isCiConfigPath(p)))];
    if (ci.length > 0) return fail(`The job changed CI config (${ci.slice(0, 5).join(', ')}${ci.length > 5 ? ', …' : ''}), which the remote would run with the repository's secrets, so nothing was pushed.`);

    // 5. The remote's ref first: there at the commit is success, there at anything else is refused.
    const dest = `refs/heads/${o.branch}`;
    const before = await this.remoteRef(o.appRepo, o.remote, dest);
    if ('error' in before) return fail(before.error);
    if (before.sha === o.headCommit) return { ok: true, already: true };
    // The lease: the remote ref must not exist (a new branch), or must still be at the earlier job's commit.
    let lease = '';
    if (before.sha !== null) {
      if (!earlier.includes(before.sha)) return fail(`${o.remote} already has ${o.branch} at ${before.sha.slice(0, 7)}, not ${o.headCommit.slice(0, 7)}. OtherBench never overwrites a branch, so nothing was pushed.`);
      if (!(await this.isAncestor(o.appRepo, before.sha, o.headCommit))) return fail(`${o.remote} has ${o.branch} at ${before.sha.slice(0, 7)}, which ${o.headCommit.slice(0, 7)} doesn't build on, so it can't be moved on without overwriting. Nothing was pushed.`);
      lease = before.sha;
    }
    const pushed = await this.pushOne(o.appRepo, o.remote, o.headCommit, dest, lease);
    if (pushed.code !== 0) {
      return fail(`Pushing to ${o.remote} failed${pushed.timedOut ? ' (timed out)' : ''}: ${(pushed.stderr || pushed.stdout).trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 600)}`);
    }

    // 6. Read back: success only if the remote has it at exactly the commit.
    const after = await this.remoteRef(o.appRepo, o.remote, dest);
    if ('error' in after) return fail(`The push seemed to work, but ${o.remote} couldn't be read back: ${after.error}`);
    if (after.sha !== o.headCommit) return fail(`After the push ${o.remote} has ${o.branch} at ${after.sha?.slice(0, 7) ?? 'nothing'}, not ${o.headCommit.slice(0, 7)}.`);
    return { ok: true, already: false };
  }

  /**
   * The one push recipe: `commit` to `dest` (a `refs/heads/` name) on `remote` and nothing else. No `+`, so git itself
   * refuses anything but a fast-forward; and a lease, so the remote ref must still be at `lease` (empty: must not
   * exist). No tags, submodules, push options, signing, LFS or hooks.
   */
  private pushOne(appRepo: string, remote: string, commit: string, dest: string, lease: string): Promise<RunResult> {
    if (!/^[0-9a-f]{40}$/.test(commit) || (lease !== '' && !/^[0-9a-f]{40}$/.test(lease)) || !dest.startsWith('refs/heads/') || !isSafeBranchName(dest.slice('refs/heads/'.length)) || !isSafeRemoteName(remote)) {
      throw new JobGitError('OtherBench refused to build that push.');
    }
    return this.execApp(
      appRepo,
      [
        '-c', 'push.followTags=false',
        '-c', 'push.recurseSubmodules=no',
        '-c', 'push.pushOption=',
        '-c', 'push.gpgSign=false',
        'push', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--no-signed',
        `--force-with-lease=${dest}:${lease}`,
        '--', remote, `${commit}:${dest}`,
      ],
      PUSH_TIMEOUT_MS,
      { GIT_LFS_SKIP_PUSH: '1' }
    );
  }

  /** Whether `ancestor` is `descendant` or one of its ancestors, in the app repository. False when git can't tell (a commit it hasn't got). */
  private async isAncestor(appRepo: string, ancestor: string, descendant: string): Promise<boolean> {
    const r = await this.execApp(appRepo, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return r.code === 0;
  }

  /**
   * Brings an app's working branch to one commit on both its development repository (`from`) and its public copy
   * (`to`) (docs/features/jobs.md, "Syncing to the public copy"), the same fixed recipe every time, by commit id:
   * nothing is checked out, merged or rebased, and the working tree, the index and local branches are never touched.
   *
   *   1. `branch` is fetched from both remotes into private refs. The public copy must already have the branch (a sync
   *      never makes one), and `headCommit` must be on one of the two.
   *   2. Each side that lacks `headCommit` must have a tip that `headCommit` builds on; otherwise the two have diverged
   *      and nothing is changed at all.
   *   3. The side that lacks it is moved on to `headCommit` as a fast-forward, with a lease pinned to the tip just read:
   *      the public copy after a merge in the development repository (the usual case), or the development repository
   *      after a merge made on the public copy (bringing it in). At most one push, then a read-back.
   *
   * `note` is fixed words with short commit ids only, for sending on; `detail` is git's own output, credentials masked,
   * for this machine's log only. `retryable`: it failed reaching or pushing to a remote, where trying again later may
   * work. Pushing the same commit again is harmless, so a repeat is safe.
   */
  async syncBranch(o: { appRepo: string; from: string; to: string; branch: string; headCommit: string }): Promise<SyncOutcome> {
    const failed = (note: string, detail = '', retryable = false): SyncOutcome => ({ outcome: 'failed', already: false, note, detail: scrubCredentials(detail).slice(0, 2000), retryable });
    const short = (sha: string): string => sha.slice(0, 10);
    if (!isSafeBranchName(o.branch)) return failed('The branch is not a name OtherBench accepts.');
    if (o.branch.startsWith(`${this.branchPrefix}/`) || o.branch.startsWith(`${OWN_JOB_BRANCH_PREFIX}/`)) return failed('A job branch is never pushed to the public copy.');
    if (!/^[0-9a-f]{40}$/.test(o.headCommit)) return failed('The commit to push is not a full commit id.');
    if (!isSafeRemoteName(o.from) || !isSafeRemoteName(o.to)) return failed('A remote name is not one OtherBench accepts.');
    if (o.from === o.to) return failed('The development repository and the public copy are the same remote.');
    const remotes = (await this.execApp(o.appRepo, ['remote'])).stdout.split(/\r?\n/).map((r) => r.trim());
    if (!remotes.includes(o.from) || !remotes.includes(o.to)) return failed("The app's repository is missing one of the two remotes.");
    const dest = `refs/heads/${o.branch}`;
    const fetch = async (remote: string): Promise<{ sha: string | null } | { error: string; detail: string }> => {
      const there = await this.remoteRef(o.appRepo, remote, dest);
      if ('error' in there) return { error: `Reading ${o.branch} on ${remote} failed.`, detail: there.error };
      if (there.sha === null) return { sha: null };
      const ref = `refs/otherbench-sync/${this.branchPrefix}/${remote}/${o.branch}`;
      // --refmap= : the remote's own refspecs have no say in what is written; only the private ref is.
      const r = await this.execApp(o.appRepo, ['fetch', '--refmap=', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--quiet', '--', remote, `+${dest}:${ref}`], FETCH_TIMEOUT_MS);
      if (r.code !== 0) return { error: `Fetching ${o.branch} from ${remote} failed${r.timedOut ? ' (timed out)' : ''}.`, detail: r.stderr || r.stdout };
      const sha = (await this.execApp(o.appRepo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).stdout.trim();
      return /^[0-9a-f]{40}$/.test(sha) ? { sha } : { error: `${ref} couldn't be read after the fetch.`, detail: '' };
    };

    // 1. Both sides as they are now.
    const dev = await fetch(o.from);
    if ('error' in dev) return failed(dev.error, dev.detail, true);
    if (dev.sha === null) return failed(`The development repository (${o.from}) has no branch ${o.branch}, so nothing was pushed.`);
    const pub = await fetch(o.to);
    if ('error' in pub) return failed(pub.error, pub.detail, true);
    if (pub.sha === null) return failed(`${o.to} has no branch ${o.branch}. A sync only moves a branch that is already there, so nothing was pushed.`);
    const onDev = await this.isAncestor(o.appRepo, o.headCommit, dev.sha);
    const onPub = await this.isAncestor(o.appRepo, o.headCommit, pub.sha);
    if (onDev && onPub) {
      const further = pub.sha === o.headCommit ? '' : ` and is further on, at ${short(pub.sha)}`;
      return { outcome: 'pushed', already: true, note: `${o.to} already had ${short(o.headCommit)} on ${o.branch}${further}.`, detail: '', retryable: false };
    }
    if (!onDev && !onPub) return failed(`${short(o.headCommit)} is on ${o.branch} in neither the development repository nor ${o.to}, so nothing was pushed.`);

    // 2. The side that lacks it must be behind it, not off on its own.
    const [side, tip, label] = onDev ? [o.to, pub.sha, o.to] : [o.from, dev.sha, 'the development repository'];
    if (!(await this.isAncestor(o.appRepo, tip, o.headCommit))) {
      return { outcome: 'diverged', already: false, note: `${label}'s ${o.branch} (at ${short(tip)}) has commits the other side lacks, so it can't be moved on to ${short(o.headCommit)} without a merge. Nothing was changed.`, detail: '', retryable: false };
    }

    // 3. One fast-forward, pinned to the tip just read, then read back.
    const pushed = await this.pushOne(o.appRepo, side, o.headCommit, dest, tip);
    if (pushed.code !== 0) return failed(`Pushing ${o.branch} to ${side} was refused or failed${pushed.timedOut ? ' (timed out)' : ''}; nothing was forced.`, pushed.stderr || pushed.stdout, true);
    const after = await this.remoteRef(o.appRepo, side, dest);
    if ('error' in after) return failed(`The push seemed to work, but ${side} couldn't be read back.`, after.error, true);
    if (after.sha !== o.headCommit) return failed(`After the push ${side} has ${o.branch} at ${after.sha ? short(after.sha) : 'nothing'}, not ${short(o.headCommit)}.`, '', true);
    const note = onDev
      ? `Pushed ${o.branch} to ${o.to} at ${short(o.headCommit)}, a fast-forward from ${short(tip)}.`
      : `Brought ${o.to}'s ${o.branch} into the development repository: a fast-forward from ${short(tip)} to ${short(o.headCommit)}.`;
    return { outcome: 'pushed', already: false, note, detail: '', retryable: false };
  }

  /**
   * Brings a continued job's branch up to date (docs/features/jobs.md, "Bringing a job's branch up to date"), before
   * its chat carries on: exactly `commit`, which must be on `sourceBranch` of the app's development remote `remote`, is
   * merged into the job's branch. A merge, never a rebase; nothing is pushed or forced, and the chat never runs it.
   *
   *   1. On the app's repository (trusted; its working tree, index and local branches are never touched):
   *      `sourceBranch` is fetched from `remote` into a private ref, and the job branch from the job folder (the safe
   *      way round, as `publish` does). `commit` must be on the fetched branch. If the job branch has it already,
   *      nothing more is done. The merge must not need to write a file the sandbox keeps a job off (CLAUDE.md, AGENTS.md,
   *      .gitmodules, .vscode…): there it would fail half-way, so it is refused here first.
   *   2. A bundle of what the job folder lacks (`commit`'s history less the job branch's) is made in OtherBench's own
   *      folder and copied into the job folder's `.git` under a new random name.
   *   3. In the job chat's sandbox, with no network (a merge reads and writes the working tree, so never on this
   *      machine, where a filter could run): the branch must be checked out, with no uncommitted change to a tracked
   *      file and nothing half-done; the bundle is fetched and `commit` merged with a fixed message, hooks off.
   *      Conflicts are left in the working tree, for the chat to resolve.
   *   4. Read back from the objects: a clean merge must be a new tip whose parents are exactly the old tip and `commit`;
   *      a merge with conflicts must have left the branch where it was, with `commit` being merged.
   *
   * The bundle and the private refs are removed afterwards, whatever happened. `branchJobId` and the folder check are
   * as in `publish`: a continued job works in its first job's folder, on that job's branch.
   */
  async updateBranch(o: { appRepo: string; remote: string; sourceBranch: string; commit: string; folder: string; jobId: string; branchJobId?: string; branch: string; chatId: string; signal?: AbortSignal }): Promise<UpdateOutcome> {
    const fail = (note: string): UpdateOutcome => ({ ok: false, note: scrubCredentials(note).slice(0, 1000) });
    const short = (sha: string): string => sha.slice(0, 10);
    const sandboxRun = this.#sandboxRun;
    if (!sandboxRun) return fail("This OtherBench can't merge in a job's sandbox, so the branch wasn't brought up to date.");
    if (!/^[a-z0-9]{10,40}$/.test(o.jobId)) return fail('The job id is not one OtherBench accepts.');
    const owner = o.branchJobId ?? o.jobId;
    if (!/^[a-z0-9]{10,40}$/.test(owner)) return fail("The id of the branch's job is not one OtherBench accepts.");
    if (basename(o.folder) !== owner) return fail(`The job folder isn't the one made for ${owner}, whose branch this is.`);
    if (!isSafeBranchName(o.branch) || o.branch !== this.jobBranchFor(owner)) return fail(`"${o.branch}" is not a job branch.`);
    if (!isSafeBranchName(o.sourceBranch) || o.sourceBranch.startsWith(`${this.branchPrefix}/`) || o.sourceBranch.startsWith(`${OWN_JOB_BRANCH_PREFIX}/`)) {
      return fail('The branch to bring the job up to date with is not one OtherBench accepts.');
    }
    if (!/^[0-9a-f]{40}$/.test(o.commit)) return fail('The commit to merge is not a full commit id.');
    if (!isSafeRemoteName(o.remote)) return fail(`"${o.remote}" is not a remote name OtherBench accepts.`);
    const remotes = (await this.execApp(o.appRepo, ['remote'])).stdout.split(/\r?\n/).map((r) => r.trim());
    if (!remotes.includes(o.remote)) return fail(`The app's repository has no remote called ${o.remote}.`);

    const refs = `refs/otherbench-update/${this.branchPrefix}/${o.jobId}`;
    const sourceRef = `${refs}/source`;
    const jobRef = `${refs}/job`;
    const baseRef = `${refs}/base`;
    const name = `otherbench-update-${randomBytes(12).toString('hex')}.bundle`;
    const made = join(this.root, 'update-bundles', name);
    let copied: string | null = null;
    try {
      // 1. The job branch, read from its objects, then fetched into the app's repository under a private ref.
      let tip: string | null;
      let gitDir: string;
      try {
        tip = await this.headOf(o.folder, o.branch);
        gitDir = this.gitDirOf(o.folder);
      } catch (err) {
        return fail(`The job folder couldn't be read: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (tip === null || tip.length !== 40) return fail(`The job folder has no branch ${o.branch}.`);
      const fromJob = await this.exec(['-C', o.appRepo, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', '--', gitDir, `+refs/heads/${o.branch}:${jobRef}`], { timeoutMs: 5 * MINUTE });
      if (fromJob.code !== 0) return fail(`Reading ${o.branch} from the job folder failed: ${(fromJob.stderr || fromJob.stdout).trim().slice(-300)}`);
      const inApp = (await this.execApp(o.appRepo, ['rev-parse', '--verify', '--quiet', `${jobRef}^{commit}`])).stdout.trim();
      if (inApp !== tip) return fail(`${o.branch} moved while it was being read, so it wasn't brought up to date.`);

      // The development repository's branch, by its own fetch: `commit` must be on it.
      const fetched = await this.execApp(o.appRepo, ['fetch', '--refmap=', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--quiet', '--', o.remote, `+refs/heads/${o.sourceBranch}:${sourceRef}`], FETCH_TIMEOUT_MS);
      if (fetched.code !== 0) {
        const why = fetched.timedOut ? 'it timed out' : scrubCredentials((fetched.stderr || fetched.stdout).trim().split(/\r?\n/).slice(-1)[0] ?? '').slice(0, 300) || `exit ${String(fetched.code)}`;
        return fail(`${o.sourceBranch} couldn't be fetched from the development repository (${o.remote}): ${why}. The branch wasn't brought up to date.`);
      }
      const known = await this.execApp(o.appRepo, ['cat-file', '-e', `${o.commit}^{commit}`]);
      if (known.code !== 0 || !(await this.isAncestor(o.appRepo, o.commit, sourceRef))) {
        return fail(`${short(o.commit)} is not on ${o.sourceBranch} in the development repository (${o.remote}), so the branch wasn't brought up to date.`);
      }
      if (await this.isAncestor(o.appRepo, o.commit, tip)) return { ok: true, base: o.commit, merged: false, conflicts: [], note: `${o.branch} already has ${short(o.commit)}, so nothing was merged.` };

      // What the merge would write that the sandbox keeps a job off: refused before anything is changed.
      const mergeBase = (await this.execApp(o.appRepo, ['merge-base', tip, o.commit])).stdout.trim();
      if (!/^[0-9a-f]{40}$/.test(mergeBase)) return fail(`${o.branch} and ${short(o.commit)} have no history in common, so they can't be merged.`);
      const changed = await this.execApp(o.appRepo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', mergeBase, o.commit]);
      if (changed.code !== 0) return fail(`What ${short(o.commit)} changes couldn't be listed: ${(changed.stderr || changed.stdout).trim().slice(-300)}`);
      const kept = changed.stdout.split('\0').filter((p) => p !== '' && isSandboxProtected(p));
      if (kept.length > 0) {
        return fail(`Bringing the branch up to date would change ${kept.slice(0, 5).join(', ')}${kept.length > 5 ? ', …' : ''}, which a job's sandbox can't write, so it wasn't merged. Start a fresh job from ${o.sourceBranch} instead.`);
      }

      // 2. The bundle: only what the job folder lacks, into its .git under a name nothing there can have taken.
      const marked = await this.execApp(o.appRepo, ['update-ref', '--no-deref', baseRef, o.commit]);
      if (marked.code !== 0) return fail(`The commit to merge couldn't be marked: ${(marked.stderr || marked.stdout).trim().slice(-300)}`);
      mkdirSync(dirname(made), { recursive: true });
      const bundled = await this.execApp(o.appRepo, ['bundle', 'create', '--quiet', made, baseRef, `^${tip}`], 5 * MINUTE);
      if (bundled.code !== 0) return fail(`The commits to merge couldn't be bundled: ${(bundled.stderr || bundled.stdout).trim().slice(-300)}`);
      const dest = join(gitDir, name);
      copyFileSync(made, dest, fsConstants.COPYFILE_EXCL);
      copied = dest;
      if (o.signal?.aborted) return fail('The job was stopped before the merge.');

      // 3. The merge, in the job's sandbox.
      const message = `Merge ${o.sourceBranch} at ${short(o.commit)} into ${o.branch}`;
      const ran = await sandboxRun({ chatId: o.chatId, folder: o.folder, command: updateMergeCommand({ branch: o.branch, bundle: name, ref: baseRef, commit: o.commit, message }), ...(o.signal ? { signal: o.signal } : {}) });
      if (ran === null) return fail("The job's sandbox couldn't be used, so the branch wasn't brought up to date.");
      if (ran.timedOut) return fail('The merge in the sandbox timed out.');
      const said = /^OTHERBENCH-UPDATE: ([a-z-]+)\s*$/m.exec(ran.output)?.[1] ?? null;
      const tail = ran.output.replace(/^OTHERBENCH-[A-Z]+: .*$/gm, '').trim().split(/\r?\n/).slice(-6).map((l) => l.trim()).join(' ').slice(0, 500);
      const refusal: Record<string, string> = {
        'not-on-branch': `The job folder isn't on ${o.branch}, so it wasn't brought up to date.`,
        busy: "The job folder has a merge, rebase or cherry-pick half done, so it wasn't brought up to date.",
        dirty: "The job folder has uncommitted changes to tracked files, so it wasn't brought up to date.",
        'fetch-failed': `The commits to merge couldn't be read into the job folder${tail ? `: ${tail}` : ''}.`,
        'merge-failed': `git couldn't start the merge${tail ? `: ${tail}` : ''}. Nothing was merged.`,
      };
      if (said !== 'merged' && said !== 'conflicts') return fail(said !== null && refusal[said] ? refusal[said] : `The merge in the sandbox ended oddly (exit ${String(ran.exitCode)})${tail ? `: ${tail}` : ''}.`);

      // 4. Read back from the objects.
      const head = await this.headOf(o.folder, o.branch);
      if (said === 'merged') {
        const parents = head === null ? [] : (await this.readJob(o.folder, ['rev-list', '--parents', '--max-count=1', head])).trim().split(/\s+/);
        if (head === null || parents.length !== 3 || parents[1] !== tip || parents[2] !== o.commit) return fail(`After the merge ${o.branch} isn't a merge of ${short(tip)} and ${short(o.commit)}, so the update can't be trusted.`);
        return { ok: true, base: o.commit, merged: true, conflicts: [], note: `Merged ${o.sourceBranch} at ${short(o.commit)} into ${o.branch} cleanly (${short(head)}).` };
      }
      const merging = readMergeHead(gitDir);
      if (head !== tip || merging !== o.commit) return fail(`The merge stopped on conflicts, but ${o.branch} isn't left as it should be, so the update can't be trusted.`);
      const conflicts = [...new Set([...ran.output.matchAll(/^OTHERBENCH-CONFLICT: (.+?)\s*$/gm)].map((m) => m[1] ?? '').filter((p) => p !== ''))];
      const shown = conflicts.slice(0, MAX_CONFLICT_NAMES);
      return { ok: true, base: o.commit, merged: true, conflicts: shown, note: `Merging ${o.sourceBranch} at ${short(o.commit)} into ${o.branch} left ${conflicts.length} conflicted file${conflicts.length === 1 ? '' : 's'} to resolve.` };
    } catch (err) {
      return fail(`The branch couldn't be brought up to date: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      for (const ref of [sourceRef, jobRef, baseRef]) await this.execApp(o.appRepo, ['update-ref', '--no-deref', '-d', ref]).catch(() => undefined);
      rmSync(made, { force: true });
      if (copied !== null) rmSync(copied, { force: true });
    }
  }

  /** One ref on a remote, by `ls-remote` (the user's own credentials, hooks off). `sha` null when it isn't there. */
  private async remoteRef(appRepo: string, remote: string, ref: string): Promise<{ sha: string | null } | { error: string }> {
    const r = await this.execApp(appRepo, ['ls-remote', '--refs', '--', remote, ref], PUSH_TIMEOUT_MS);
    if (r.code !== 0) return { error: `Reading ${ref} on ${remote} failed${r.timedOut ? ' (timed out)' : ''}: ${scrubCredentials((r.stderr || r.stdout).trim()).slice(-300)}` };
    for (const line of r.stdout.split(/\r?\n/)) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && sha && COMMIT_ID.test(sha)) return { sha };
    }
    return { sha: null };
  }

  /**
   * Fetches `branch` from the job folder into the app's repository, as a
   * branch of the same name, fast-forward only. Never checks it out and never
   * merges it. The app's repository is OtherBench's to trust; the job folder
   * only serves its objects (git's upload-pack ignores a repository's own
   * pack hooks), and is checked as every job git call checks it.
   */
  async fetchInto(o: { appRepo: string; folder: string; branch: string }): Promise<string> {
    if (!isSafeBranchName(o.branch) || !o.branch.startsWith(`${this.branchPrefix}/`)) throw new JobGitError(`"${o.branch}" is not a job branch.`);
    const gitDir = this.gitDirOf(o.folder);
    await this.must(['-C', o.appRepo, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', gitDir, `refs/heads/${o.branch}:refs/heads/${o.branch}`], `Fetching ${o.branch}`, {
      timeoutMs: 5 * MINUTE,
    });
    const sha = (await this.must(['-C', o.appRepo, 'rev-parse', '--verify', `refs/heads/${o.branch}^{commit}`], 'Reading the fetched branch')).trim();
    if (!COMMIT_ID.test(sha)) throw new JobGitError('git gave an odd commit for the fetched branch.');
    return sha;
  }
}

/** The most of the repository's own rules a job's message carries. */
export const RULES_MAX = 16_000;

/** A URL's user and password, as git can print them in an error (`https://user:token@host/…`), masked. */
export function scrubCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@');
}

/**
 * The paths below a job folder the sandbox keeps a command off, as the sandbox's agent lists them
 * (sandbox/resources/agent-core.mjs PROTECTED_PATHS; a test checks the two agree). It compares them without case.
 */
export const SANDBOX_PROTECTED_PATHS: readonly string[] = [
  '.git/hooks',
  '.git/config',
  '.gitmodules',
  '.gitconfig',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.ripgreprc',
  '.mcp.json',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  'AGENTS.override.md',
  '.vscode',
  '.idea',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/hooks',
  '.claude/commands',
  '.claude/agents',
  '.claude/skills',
];

/** Whether a repository path (`/`-separated, from the top) is one the sandbox keeps a job's commands off, or is inside one. */
export function isSandboxProtected(path: string): boolean {
  const p = path.toLowerCase();
  return SANDBOX_PROTECTED_PATHS.some((q) => {
    const l = q.toLowerCase();
    return p === l || p.startsWith(`${l}/`);
  });
}

/**
 * The fixed shell recipe `updateBranch` runs in a job's sandbox (bash, in the job folder, no network). Every value is
 * checked to be plain (branch, ref and message letters, digits and `. _ / -` and spaces; a bundle name and commit in
 * hex) before it is put between single quotes. It prints `OTHERBENCH-UPDATE: <word>` once, and with conflicts one
 * `OTHERBENCH-CONFLICT: <path>` a file.
 */
export function updateMergeCommand(o: { branch: string; bundle: string; ref: string; commit: string; message: string }): string {
  if (!isSafeBranchName(o.branch) || !/^otherbench-update-[0-9a-f]{24}\.bundle$/.test(o.bundle) || !/^refs\/otherbench-update\/[a-z0-9/-]+\/base$/.test(o.ref) || !/^[0-9a-f]{40}$/.test(o.commit) || !/^[A-Za-z0-9._/ -]{1,300}$/.test(o.message)) {
    throw new JobGitError('OtherBench refused to build that merge.');
  }
  return [
    'export GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_EDITOR=true GIT_MERGE_AUTOEDIT=no GIT_OPTIONAL_LOCKS=0',
    'say() { echo "OTHERBENCH-UPDATE: $1"; }',
    `if [ "$(git symbolic-ref -q HEAD)" != 'refs/heads/${o.branch}' ]; then say not-on-branch; exit 3; fi`,
    'if [ -e .git/MERGE_HEAD ] || [ -e .git/CHERRY_PICK_HEAD ] || [ -e .git/REVERT_HEAD ] || [ -e .git/rebase-merge ] || [ -e .git/rebase-apply ]; then say busy; exit 3; fi',
    'if [ -n "$(git status --porcelain=v1 --untracked-files=no)" ]; then say dirty; exit 3; fi',
    `if ! git fetch --quiet --no-tags --no-recurse-submodules '.git/${o.bundle}' '${o.ref}'; then say fetch-failed; exit 3; fi`,
    // git's own words are kept back (a merge with many conflicts says a lot), and shown only when it couldn't merge.
    `if out=$(git -c commit.gpgSign=false -c merge.autoStash=false -c core.quotepath=off merge --no-ff --no-verify --no-edit --no-stat -m '${o.message}' '${o.commit}' 2>&1); then say merged; exit 0; fi`,
    "if [ -e .git/MERGE_HEAD ]; then say conflicts; git -c core.quotepath=off diff --name-only --diff-filter=U | sed 's/^/OTHERBENCH-CONFLICT: /'; exit 0; fi",
    `printf '%s\\n' "$out" | tail -n 6`,
    'say merge-failed',
    'exit 3',
  ].join('\n');
}

/** The commit `.git/MERGE_HEAD` names, read as a plain file (never a link), or null. */
function readMergeHead(gitDir: string): string | null {
  const path = join(gitDir, 'MERGE_HEAD');
  try {
    if (!lstatSync(path).isFile()) return null;
    const first = readFileSync(path, 'utf8').split(/\r?\n/)[0]?.trim() ?? '';
    return /^[0-9a-f]{40}$/.test(first) ? first : null;
  } catch {
    return null;
  }
}

function assertCommit(sha: string): void {
  if (!COMMIT_ID.test(sha)) throw new JobGitError(`"${sha.slice(0, 80)}" is not a commit id.`);
}

/**
 * Hosts the install command may reach, for that step only: package
 * registries, and the GitHub download hosts Composer fetches packages from.
 * The job's own turn and its test command reach nothing.
 */
export const INSTALL_HOSTS: readonly string[] = [
  'registry.npmjs.org',
  'repo.packagist.org',
  'packagist.org',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'pypi.org',
  'files.pythonhosted.org',
];
