import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { withoutServerSecrets } from '@otherbench/core/domain/child-env.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { isRemoteName, isRemoteUrl, sameRemoteUrl, sanitizeRemoteUrl } from '@otherbench/core/domain/app-remotes.js';
import type { AppRemote, GitBranchInfo, GitBranchList, GitCommit, GitErrorCode, GitLocalStats, GitRemotesView, GitRemoteState, GitStatus } from '@otherbench/core/types/code.js';
import { ExecutableNotFoundError, resolveExecutable } from '@otherbench/tools/mcp/spawn.js';
import { LOG_FORMAT, parseBranches, parseLog, parseRemotes, parseRemotesRaw, parseStatusV2, redactUrls, sumNumstat, weeklyCounts } from './git-parse.js';
import { ExecutableMissingError, runProcess, STDOUT_CAP_BYTES, type RunResult } from './process.js';

/**
 * The Code tab's git service (spec 2026-10-20-code-tab-design, Goal 2): the
 * machine's own `git`, run as fixed argv lists. Nothing the UI sends is ever
 * spliced into a command line:
 *
 *  - Every call goes through run(), which prepends one fixed prefix (GIT_PREFIX)
 *    and one environment (gitEnv), and spawns without a shell. Nothing here has
 *    a terminal to answer a prompt or page, so those are switched off.
 *  - A file path from the UI goes through containPath against the app's
 *    resolved root, then is handed to git after a `--` as a literal pathspec,
 *    so it can only ever be a file, never an option or a pattern. A path that
 *    escapes is `bad-path`.
 *  - A branch name is refused if empty or starting with `-` (it would be read as
 *    an option) and must pass `git check-ref-format --branch`; otherwise
 *    `bad-branch`.
 *  - The app's folder must be its repository's top level (requireTopLevel).
 *
 * Every function takes the app's resolved absolute root and runs git there.
 */

export type { GitErrorCode } from '@otherbench/core/types/code.js';

export class GitError extends Error {
  constructor(
    readonly code: GitErrorCode,
    message: string,
    readonly stderr?: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

const GIT_ENV_EXTRAS: Record<string, string> = {
  GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  NO_COLOR: '1',
};

/**
 * Variables that would point git at some other repository, index, object store
 * or configuration than the app's folder. A server started from inside a git
 * hook, or with GIT_DIR exported, must not let that redirect the Code tab.
 * Matched in any letter case (Windows treats names that way). GIT_CONFIG*
 * (GIT_CONFIG_COUNT/KEY_n/VALUE_n, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM...)
 * is dropped as a whole family.
 */
const GIT_STRIPPED_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
]);

/** The environment every git process gets: the server's, minus its secrets and repo-redirecting variables, plus the no-prompt settings. */
export function gitEnv(base: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(withoutServerSecrets(base))) {
    const upper = name.toUpperCase();
    if (GIT_STRIPPED_ENV.has(upper) || upper.startsWith('GIT_CONFIG')) continue;
    out[name] = value;
  }
  return { ...out, ...GIT_ENV_EXTRAS };
}

/**
 * The one fixed prefix on every git call: no pager; literal pathspecs, so a
 * file named `[a].txt` or `*.md` is that file and not a pattern; unquoted
 * paths; no fsmonitor, which a repo's config could otherwise use to run a
 * program on every `status`; no colour codes. Hooks and clean/smudge filters
 * stay enabled, as when the user runs git in a terminal (a documented known
 * gap, not closed here).
 */
const GIT_PREFIX = [
  '--no-pager',
  '--literal-pathspecs',
  '-c',
  'core.quotepath=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'color.ui=false',
];

/** Reads and short writes get the default; fetch/push/pull talk to a network, so they get longer. */
const NETWORK_TIMEOUT_MS = 120_000;
/** Most untracked files a whole-tree diff will spawn git for. */
const MAX_UNTRACKED_DIFFS = 200;
const UNTRACKED_PARALLELISM = 8;
export const DIFF_TRUNCATED_MARKER = '... diff truncated';
const NOT_A_REPO = 'Not a git repository (the app folder must be the top folder of its repository)';

let gitExe: string | undefined;
/** Resolved once per process: a walk of PATH on disk, too slow to repeat for every call. */
function gitExecutable(): string {
  if (gitExe === undefined) {
    try {
      gitExe = resolveExecutable('git');
    } catch (err) {
      if (err instanceof ExecutableNotFoundError) throw gitMissing();
      throw err;
    }
  }
  return gitExe;
}

function gitMissing(): GitError {
  return new GitError('git-missing', 'Git is not installed, or is not on the PATH.');
}

/** Every git invocation goes through here, so the prefix, environment and error mapping are applied exactly once. */
async function run(
  root: string,
  args: string[],
  opts: { timeoutMs?: number; okCodes?: number[]; indexFile?: string; env?: Record<string, string>; signal?: AbortSignal; onStderr?: (text: string) => void } = {}
): Promise<RunResult> {
  const exe = gitExecutable();
  let result: RunResult;
  try {
    result = await runProcess(exe, [...GIT_PREFIX, ...args], {
      cwd: root,
      // indexFile is only ever a scratch index this module made (partialCommit), never anything from outside.
      env: { ...gitEnv(), ...(opts.indexFile === undefined ? {} : { GIT_INDEX_FILE: opts.indexFile }), ...(opts.env ?? {}) },
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      ...(opts.onStderr !== undefined ? { onStderr: opts.onStderr } : {}),
    });
  } catch (err) {
    if (err instanceof ExecutableMissingError) throw gitMissing();
    // A .cmd/.bat shim that cannot be spawned directly (EINVAL), EACCES, and the like.
    const reason = err instanceof Error ? err.message : String(err);
    throw new GitError('git-failed', `Could not start git: ${redactUrls(reason)}`);
  }
  if (result.aborted) throw new GitError('git-failed', 'Cancelled.');
  if (result.timedOut) throw new GitError('git-failed', `git ${args[0] ?? ''} timed out.`, redactUrls(result.stderr));
  if (result.code !== 0 && !(opts.okCodes ?? []).includes(result.code ?? -1)) {
    const stderr = redactUrls(result.stderr);
    if (/not a git repository/i.test(stderr)) throw new GitError('not-a-repo', NOT_A_REPO, stderr);
    throw new GitError('git-failed', firstLine(stderr) || `git ${args[0] ?? ''} failed.`, stderr);
  }
  return result;
}

/**
 * The line of git's stderr that says what went wrong: the first `error:` or
 * `fatal:` line, else the first that isn't a `warning:` or `hint:` (git prints
 * those ahead of the real error, such as the CRLF warning on Windows), else the
 * first line of any kind.
 */
export function firstLine(s: string): string {
  const lines = s.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  return (
    lines.find((l) => /^(error|fatal):/i.test(l)) ??
    lines.find((l) => !/^(warning|hint):/i.test(l)) ??
    lines[0] ??
    ''
  );
}

const canonical = (p: string): string => {
  const real = realpathSync.native(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
};

/**
 * The app's folder must be its repository's top level. git would otherwise
 * quietly work on a parent repository when the app folder is a plain folder
 * inside one, committing and diffing files the app never owned.
 */
async function requireTopLevel(root: string): Promise<void> {
  const r = await run(root, ['rev-parse', '--show-toplevel']);
  let same = false;
  try {
    same = canonical(r.stdout.trim()) === canonical(root);
  } catch {
    same = false;
  }
  if (!same) throw new GitError('not-a-repo', NOT_A_REPO);
}

/**
 * containPath is only the yes/no check. What git receives is the path as the
 * user wrote it, relative to the root as given, with `/` separators:
 * containPath returns the symlink-resolved target, which would make git act on
 * a link's target, and would not even be relative to the root when the root
 * itself is reached through a junction.
 */
function pathspec(root: string, candidate: string): string {
  try {
    containPath(root, candidate);
  } catch {
    throw new GitError('bad-path', `"${candidate}" is outside the project folder.`);
  }
  const rel = relative(resolve(root), resolve(root, candidate));
  return rel === '' ? '.' : rel.split(sep).join('/');
}

/**
 * Commits only `specs` (spec 2026-10-20-code-tab-design, Goal 2: commit the
 * checked files), through a scratch index built from HEAD, the way
 * `git commit --only` works inside, but without `--only` itself, which refuses
 * two things the git panel offers:
 *
 *  - a case-only rename (`Foo.txt` to `foo.txt`) on a case-insensitive disk,
 *    where it stops with "will not add file alias";
 *  - a file untracked with `git rm --cached`, which it adds straight back from
 *    the disk and then finds nothing to commit.
 *
 * Status says what each spec is. A rename's old side, and a deletion (staged
 * or on disk only), are removed from the scratch index first; everything else
 * is added from the disk. The real index is then set to the new HEAD for those
 * paths, so they show as committed, and its other staged changes stay as they
 * were.
 */
async function partialCommit(root: string, message: string, specs: string[]): Promise<void> {
  const status = parseStatusV2((await run(root, ['status', '--porcelain=v2', '--untracked-files=normal', '-z'])).stdout);
  const removed = new Set<string>();
  for (const f of status.files) {
    if (f.origPath !== undefined) removed.add(f.origPath);
    if (f.index === 'D' || f.worktree === 'D') removed.add(f.path);
  }
  const removals = specs.filter((s) => removed.has(s));
  const additions = specs.filter((s) => !removed.has(s));

  const scratch = join(tmpdir(), `otherbench-commit-${randomUUID()}.index`);
  try {
    const seed = (await hasHead(root)) ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'];
    await run(root, seed, { indexFile: scratch });
    if (removals.length > 0) {
      await run(root, ['rm', '--cached', '--quiet', '--ignore-unmatch', '-r', '--', ...removals], { indexFile: scratch });
    }
    if (additions.length > 0) await run(root, ['add', '--', ...additions], { indexFile: scratch });
    // "Nothing to commit" is exit 1 with the reason on stdout, not stderr.
    const r = await run(root, ['commit', '-m', message], { indexFile: scratch, okCodes: [1] });
    if (r.code !== 0) throw new GitError('git-failed', firstLine(r.stdout) || 'Nothing to commit.', redactUrls(r.stdout + r.stderr));
  } finally {
    rmSync(scratch, { force: true });
    rmSync(`${scratch}.lock`, { force: true });
  }
  await run(root, ['reset', '-q', '--', ...specs]);
}

async function checkBranch(root: string, name: string): Promise<void> {
  if (name === '' || name.startsWith('-')) throw new GitError('bad-branch', `"${name}" is not a valid branch name.`);
  const r = await run(root, ['check-ref-format', '--branch', name], { okCodes: [1, 128] });
  if (r.code !== 0) throw new GitError('bad-branch', `"${name}" is not a valid branch name.`, r.stderr);
}

async function hasHead(root: string): Promise<boolean> {
  const r = await run(root, ['rev-parse', '--verify', '-q', 'HEAD'], { okCodes: [1] });
  return r.code === 0;
}

/**
 * Flags every diff here passes. The `a/`/`b/` prefixes are pinned because the
 * web's `parseUnifiedDiff` reads paths from them, and a user's
 * `diff.mnemonicPrefix` (`i/`, `w/`, `c/`) or `diff.noprefix` would otherwise
 * change them (spec 2026-10-20-code-tab-design, Goal 2: the git panel shows
 * each file's real diff).
 */
const DIFF_FLAGS = ['diff', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

/** A new file has no diff against HEAD; show it the way git would against an empty file. */
async function untrackedDiff(root: string, spec: string): Promise<string> {
  // `--no-index` exits 1 when the files differ, which is the normal case here.
  const r = await run(root, [...DIFF_FLAGS, '--no-index', '--', '/dev/null', spec], { okCodes: [1] });
  return r.stdout;
}

export const git = {
  async status(root: string): Promise<GitStatus> {
    await requireTopLevel(root);
    const r = await run(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z']);
    // A cut-off record would parse as a wrong path; refuse rather than show half a list.
    if (r.truncated) throw new GitError('git-failed', 'status output too large');
    return parseStatusV2(r.stdout);
  },

  /**
   * Unified diff vs HEAD, staged changes included, plus untracked files. The
   * whole result is bounded: stdout is capped, at most MAX_UNTRACKED_DIFFS
   * untracked files are diffed, and a cut ends with DIFF_TRUNCATED_MARKER so
   * the UI can say so.
   */
  async diff(root: string, path?: string): Promise<string> {
    await requireTopLevel(root);
    const spec = path === undefined ? undefined : pathspec(root, path);
    const scope = spec === undefined ? [] : ['--', spec];
    // Unborn branch: there is no HEAD to compare to, so the staged diff is all there is.
    const base = (await hasHead(root)) ? [...DIFF_FLAGS, 'HEAD'] : [...DIFF_FLAGS, '--cached'];
    const tracked = await run(root, [...base, ...scope]);
    let out = tracked.stdout;
    let truncated = tracked.truncated;

    const others = await run(root, ['ls-files', '--others', '--exclude-standard', '-z', ...scope]);
    // Entries ending in "/" are untracked nested repositories, not files.
    const files = others.stdout.split('\0').filter((f) => f !== '' && !f.endsWith('/'));
    const over = files.length > MAX_UNTRACKED_DIFFS;
    let cut = false;
    const wanted = files.slice(0, MAX_UNTRACKED_DIFFS);
    for (let i = 0; i < wanted.length && !cut; i += UNTRACKED_PARALLELISM) {
      const parts = await Promise.all(wanted.slice(i, i + UNTRACKED_PARALLELISM).map((f) => untrackedDiff(root, f)));
      for (const part of parts) {
        if (Buffer.byteLength(out) + Buffer.byteLength(part) > STDOUT_CAP_BYTES) {
          cut = true;
          break;
        }
        out += part;
      }
    }
    if (!truncated && !cut && !over) return out;
    return `${out}${out === '' || out.endsWith('\n') ? '' : '\n'}${DIFF_TRUNCATED_MARKER}\n`;
  },

  async commit(root: string, message: string, paths: string[] | 'all'): Promise<{ sha: string }> {
    if (message.trim() === '') throw new GitError('git-failed', 'A commit needs a message.');
    await requireTopLevel(root);
    if (paths === 'all') {
      await run(root, ['add', '-A']);
      await run(root, ['commit', '-m', message]);
    } else {
      if (paths.length === 0) throw new GitError('git-failed', 'Choose at least one file to commit.');
      await partialCommit(root, message, paths.map((p) => pathspec(root, p)));
    }
    const head = await run(root, ['rev-parse', 'HEAD']);
    return { sha: head.stdout.trim() };
  },

  async pull(root: string): Promise<{ output: string }> {
    await requireTopLevel(root);
    const r = await run(root, ['pull', '--ff-only'], { timeoutMs: NETWORK_TIMEOUT_MS });
    return { output: redactUrls((r.stdout + r.stderr).trim()) };
  },

  /**
   * With `remote` (the Git tab's "push to"): the current branch to that remote, which must be one of the folder's
   * own. It becomes the branch's upstream only when the branch has none; an existing upstream is never changed.
   */
  async push(root: string, opts: { setUpstream?: boolean; remote?: string } = {}): Promise<{ output: string }> {
    await requireTopLevel(root);
    let args = opts.setUpstream ? ['push', '-u', 'origin', 'HEAD'] : ['push'];
    if (opts.remote !== undefined) {
      const remote = opts.remote;
      const known = parseRemotes((await run(root, ['remote', '-v'])).stdout);
      if (!isRemoteName(remote) || !known.some((r) => r.name === remote)) throw new GitError('bad-remote', `This folder has no remote named "${remote}".`);
      const status = parseStatusV2((await run(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=no', '-z'])).stdout);
      args = status.upstream === null ? ['push', '-u', remote, 'HEAD'] : ['push', remote, 'HEAD'];
    }
    const r = await run(root, args, { timeoutMs: NETWORK_TIMEOUT_MS });
    return { output: redactUrls((r.stdout + r.stderr).trim()) };
  },

  async branches(root: string): Promise<{ name: string; current: boolean }[]> {
    await requireTopLevel(root);
    const r = await run(root, ['branch', '--format=%(HEAD)%00%(refname:short)']);
    return parseBranches(r.stdout);
  },

  async checkout(root: string, branch: string): Promise<void> {
    await requireTopLevel(root);
    await checkBranch(root, branch);
    await run(root, ['switch', branch]);
  },

  async createBranch(root: string, branch: string): Promise<void> {
    await requireTopLevel(root);
    await checkBranch(root, branch);
    await run(root, ['switch', '-c', branch]);
  },

  async remotes(root: string): Promise<{ name: string; url: string }[]> {
    await requireTopLevel(root);
    const r = await run(root, ['remote', '-v']);
    return parseRemotes(r.stdout);
  },

  // --- App repos and the Git tab (spec 2026-12-08-git-tab-design) ----------------------------------------------

  /**
   * The folder's remotes with each URL as its config has it, for recording them on the app (`storableRemotes` takes
   * any credential out). Never for anything shown: `remotes` is the redacted list.
   */
  async remotesRaw(root: string): Promise<AppRemote[]> {
    await requireTopLevel(root);
    return parseRemotesRaw((await run(root, ['remote', '-v'])).stdout);
  },

  /** What is at `path`, as far as setting a repo up there goes. Something that isn't a folder counts as `not-repo`. */
  async folderState(path: string): Promise<FolderKind> {
    let entries: string[];
    try {
      if (!statSync(path).isDirectory()) return 'not-repo';
      entries = readdirSync(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
      throw new GitError('git-failed', `OtherBench can't read ${path}.`);
    }
    if (entries.length === 0) return 'empty';
    try {
      await requireTopLevel(path);
      return 'repo';
    } catch (err) {
      if (err instanceof GitError && err.code === 'not-a-repo') return 'not-repo';
      throw err;
    }
  },

  /**
   * Clones `from` into `target` and adds `others` as further remotes. `target` must not exist or must be empty, and
   * is the caller's to contain. Only https and ssh are allowed as transports (`ext::` would run a program), there
   * are no submodules, and prompts are off as everywhere, so a machine that isn't signed in fails with git's own
   * message instead of waiting. A clone that fails removes the folder it made, and only if it made it.
   */
  async clone(
    target: string,
    from: AppRemote,
    others: readonly AppRemote[],
    opts: { allowLocal?: boolean; /** Stops the clone; what it made is removed, as for any failed clone. */ signal?: AbortSignal; /** git's latest progress line ("Receiving objects: 42% ..."), credentials redacted. */ onProgress?: (line: string) => void } = {}
  ): Promise<{ output: string }> {
    for (const r of [from, ...others]) checkRemote(r, opts);
    const parent = dirname(target);
    const state = await this.folderState(target);
    if (state !== 'missing' && state !== 'empty') throw new GitError('git-failed', `${target} already has files in it, so nothing was cloned there.`);
    try {
      mkdirSync(parent, { recursive: true });
    } catch {
      throw new GitError('bad-path', `OtherBench couldn't make the folder ${parent}.`);
    }
    let r: RunResult;
    try {
      const onProgress = opts.onProgress;
      // `--progress`: git only reports progress to a terminal unless told to, and this has none.
      r = await run(parent, ['-c', 'protocol.ext.allow=never', 'clone', '--progress', '--origin', from.name, '--no-recurse-submodules', '--', from.url, target], {
        timeoutMs: CLONE_TIMEOUT_MS,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        ...(onProgress !== undefined ? { onStderr: (text: string) => reportProgress(text, onProgress) } : {}),
        env: { GIT_ALLOW_PROTOCOL: opts.allowLocal === true ? 'https:ssh:file' : 'https:ssh' },
      });
    } catch (err) {
      undoClone(target, state);
      throw err;
    }
    // The clone is there now, so a remote that can't be added is said, not thrown: the app must still be pointed at it.
    const notAdded: string[] = [];
    for (const o of others) {
      // A Cancel that arrives while the remotes are being added still cancels: the clone is taken away again.
      if (opts.signal?.aborted) {
        undoClone(target, state);
        throw new GitError('git-failed', 'Cancelled.');
      }
      try {
        await run(target, ['remote', 'add', '--', o.name, o.url]);
      } catch {
        notAdded.push(o.name);
      }
    }
    const output = redactUrls((r.stdout + r.stderr).trim());
    return { output: notAdded.length === 0 ? output : `${output}\nCould not add the remote ${notAdded.join(', ')}.`.trim() };
  },

  /** Makes the folder a repo and adds `remotes`. Nothing is committed or pushed. */
  async init(root: string, remotes: readonly AppRemote[], opts: { allowLocal?: boolean } = {}): Promise<void> {
    for (const r of remotes) checkRemote(r, opts);
    if ((await this.folderState(root)) === 'repo') throw new GitError('git-failed', 'This folder is already a git repository.');
    await run(root, ['init']);
    for (const r of remotes) await run(root, ['remote', 'add', '--', r.name, r.url]);
  },

  /**
   * Adds each of `remotes` the folder lacks, and sets the URL of each that differs only when its name is in
   * `mayChange`: the remotes whose old and new address the user was shown before clicking. Stored remotes can arrive
   * by sync, so an address already in the folder is never replaced on their say alone. Never removes one.
   */
  async applyRemotes(
    root: string,
    remotes: readonly AppRemote[],
    opts: { allowLocal?: boolean; mayChange?: ReadonlySet<string> } = {}
  ): Promise<{ added: string[]; changed: string[] }> {
    for (const r of remotes) checkRemote(r, opts);
    const here = await this.remotesRaw(root);
    const added: string[] = [];
    const changed: string[] = [];
    for (const r of remotes) {
      const existing = here.find((h) => h.name === r.name);
      if (!existing) {
        await run(root, ['remote', 'add', '--', r.name, r.url]);
        added.push(r.name);
        continue;
      }
      // Compared with any credential taken out, as the stored one has none: a folder whose own config carries a token
      // is the same remote, and rewriting it would throw the token away. One OtherBench wouldn't store at all (http://,
      // a local path) is the folder's own choice and is left as it is.
      const comparable = sanitizeRemoteUrl(existing.url, opts);
      if (comparable !== null && !sameRemoteUrl(comparable, r.url) && opts.mayChange?.has(r.name) === true) {
        await run(root, ['remote', 'set-url', '--', r.name, r.url]);
        changed.push(r.name);
      }
    }
    return { added, changed };
  },

  /** Every remote. Nothing is merged; this only brings the remote-tracking refs up to date. */
  async fetch(root: string): Promise<{ output: string }> {
    await requireTopLevel(root);
    const r = await run(root, ['fetch', '--all'], { timeoutMs: NETWORK_TIMEOUT_MS });
    return { output: redactUrls((r.stdout + r.stderr).trim()) };
  },

  /**
   * Where the current branch stands against each remote, from the local remote-tracking refs alone: nothing here
   * talks to a remote, so it is as fresh as the last fetch, whose time comes with it.
   */
  async remotesView(root: string): Promise<GitRemotesView> {
    await requireTopLevel(root);
    const status = parseStatusV2((await run(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=no', '-z'])).stdout);
    const list = parseRemotes((await run(root, ['remote', '-v'])).stdout);
    const head = await hasHead(root);
    const remotes: GitRemoteState[] = [];
    for (const r of list) {
      const state: GitRemoteState = { name: r.name, url: r.url, tracked: false, ahead: 0, behind: 0 };
      // A name git itself listed, but still only ever inside one argv value that can't be read as an option.
      const ref = status.branch === null ? null : `refs/remotes/${r.name}/${status.branch}`;
      if (head && ref !== null && (await run(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { okCodes: [1, 128] })).code === 0) {
        const m = /^(\d+)\s+(\d+)/.exec((await run(root, ['rev-list', '--left-right', '--count', `HEAD...${ref}`])).stdout);
        state.tracked = true;
        state.ahead = m ? Number(m[1]) : 0;
        state.behind = m ? Number(m[2]) : 0;
      } else if (head) {
        state.ahead = Number((await run(root, ['rev-list', '--count', 'HEAD', '--not', `--remotes=${r.name}`])).stdout.trim()) || 0;
      }
      remotes.push(state);
    }
    return { branch: status.branch, upstream: status.upstream, remotes, lastFetchedAt: await lastFetchedAt(root) };
  },

  /** The current branch's log, newest first: `limit` commits (at most LOG_PAGE_MAX) after skipping `skip`. */
  async log(root: string, opts: { skip?: number; limit?: number } = {}): Promise<{ commits: GitCommit[]; more: boolean }> {
    await requireTopLevel(root);
    if (!(await hasHead(root))) return { commits: [], more: false };
    const skip = Math.max(0, Math.floor(opts.skip ?? 0));
    const limit = Math.min(LOG_PAGE_MAX, Math.max(1, Math.floor(opts.limit ?? 50)));
    // Commits on no remote: only the newest matter for a mark beside a row.
    // With no remote at all there is nowhere to push to, so nothing is marked.
    const hasRemote = (await run(root, ['remote'])).stdout.trim() !== '';
    const unpushed = new Set(
      hasRemote ? (await run(root, ['rev-list', `--max-count=${UNPUSHED_MAX}`, 'HEAD', '--not', '--remotes'])).stdout.split('\n').filter((l) => l !== '') : []
    );
    // One more than asked for, to know whether there are more.
    const r = await run(root, ['log', `--skip=${skip}`, `--max-count=${limit + 1}`, `--format=${LOG_FORMAT}`, 'HEAD']);
    const commits = parseLog(r.stdout, unpushed);
    return { commits: commits.slice(0, limit), more: commits.length > limit };
  },

  /** One commit and its diff (against its first parent for a merge), bounded like every diff here. */
  async show(root: string, sha: string): Promise<{ commit: GitCommit; diff: string }> {
    if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new GitError('bad-commit', `"${sha}" is not a commit hash.`);
    await requireTopLevel(root);
    const meta = await run(root, ['log', '-1', `--format=${LOG_FORMAT}`, `${sha}^{commit}`], { okCodes: [128] });
    const commit = meta.code === 0 ? parseLog(meta.stdout, new Set())[0] : undefined;
    if (!commit) throw new GitError('bad-commit', `There is no commit ${sha} in this repository.`);
    const r = await run(root, ['show', '--format=', '--diff-merges=first-parent', ...DIFF_FLAGS.slice(1), commit.sha, '--']);
    const diff = r.truncated ? `${r.stdout}${r.stdout.endsWith('\n') ? '' : '\n'}${DIFF_TRUNCATED_MARKER}\n` : r.stdout;
    return { commit, diff };
  },

  /** Stats from the local repo alone. A repo with no commits answers zeros. */
  async stats(root: string, nowMs: number = Date.now()): Promise<GitLocalStats> {
    await requireTopLevel(root);
    const empty: GitLocalStats = { commits30d: 0, weekly: new Array<number>(STATS_WEEKS).fill(0), lastCommitAt: null, branches: 0, unmerged: null, defaultBranch: null, latestTag: null, lines30d: { added: 0, removed: 0 } };
    if (!(await hasHead(root))) return empty;
    const lines = async (args: string[], okCodes: number[] = []): Promise<string[]> => (await run(root, args, { okCodes })).stdout.split('\n').filter((l) => l !== '');
    const commits30d = Number((await lines(['rev-list', '--count', '--since=30.days', 'HEAD']))[0]) || 0;
    const weekly = weeklyCounts((await run(root, ['log', `--since=${STATS_WEEKS * 7}.days`, '--format=%ct', 'HEAD'])).stdout, Math.floor(nowMs / 1000), STATS_WEEKS);
    const last = Number((await lines(['log', '-1', '--format=%ct', 'HEAD']))[0]);
    const heads = await lines(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);

    const defaultRef = await defaultBranchRef(root, heads);
    const unmerged = defaultRef === null ? null : (await lines(['for-each-ref', `--no-merged=${defaultRef}`, '--format=%(refname:short)', 'refs/heads'])).length;

    const tag = (await lines(['describe', '--tags', '--abbrev=0', 'HEAD'], [128]))[0] ?? null;
    const latestTag = tag === null ? null : { name: tag, commitsSince: Number((await lines(['rev-list', '--count', `refs/tags/${tag}..HEAD`], [128]))[0]) || 0 };

    const numstat = await run(root, ['log', '--since=30.days', '--numstat', '--format=', 'HEAD']);
    return {
      commits30d,
      weekly,
      lastCommitAt: Number.isFinite(last) ? last : null,
      branches: heads.length,
      unmerged,
      defaultBranch: defaultRef === null ? null : shortDefault(defaultRef),
      latestTag,
      lines30d: numstat.truncated ? null : sumNumstat(numstat.stdout),
    };
  },

  /**
   * Every local branch, newest commit first, with how it stands against the default branch: commits ahead and
   * behind, and whether everything on it is already merged there. With no default branch the comparison is left
   * out (null), never guessed.
   */
  async branchList(root: string): Promise<GitBranchList> {
    await requireTopLevel(root);
    const format = '%(HEAD)%00%(refname:short)%00%(objectname:short)%00%(committerdate:unix)%00%(upstream:short)%00%(contents:subject)%1e';
    const out = (await run(root, ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads'])).stdout;
    const rows = out
      .split('\x1e')
      .map((rec) => rec.replace(/^\n+/, '').split('\0'))
      .filter((f) => f.length >= 6 && f[1]);
    const names = rows.map((f) => f[1]!);
    const baseRef = await defaultBranchRef(root, names);
    const merged = new Set(
      baseRef === null ? [] : (await run(root, ['for-each-ref', `--merged=${baseRef}`, '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter((l) => l !== '')
    );
    const branches: GitBranchInfo[] = [];
    for (const f of rows.slice(0, BRANCH_LIST_MAX)) {
      const name = f[1]!;
      let ahead: number | null = null;
      let behind: number | null = null;
      if (baseRef !== null) {
        // A name git itself listed, and only ever inside `refs/heads/...`, so it can't be read as an option.
        const m = /^(\d+)\s+(\d+)/.exec((await run(root, ['rev-list', '--left-right', '--count', `refs/heads/${name}...${baseRef}`])).stdout);
        ahead = m ? Number(m[1]) : 0;
        behind = m ? Number(m[2]) : 0;
      }
      const at = Number(f[3]);
      branches.push({
        name,
        current: f[0] === '*',
        short: f[2] ?? '',
        at: Number.isFinite(at) ? at : 0,
        upstream: f[4] ? f[4] : null,
        subject: f[5] ?? '',
        ahead,
        behind,
        merged: baseRef === null ? null : merged.has(name),
      });
    }
    return { base: baseRef === null ? null : shortDefault(baseRef), branches, truncated: rows.length > BRANCH_LIST_MAX };
  },

  /**
   * Deletes a local branch the safe way (`git branch -d`): git refuses one whose commits aren't merged, and its
   * refusal is shown as it is. Never the branch that is checked out, and never anything on a remote.
   */
  async deleteBranch(root: string, branch: string): Promise<void> {
    await requireTopLevel(root);
    // `@{-1}` and its kind pass git's own name check by expanding to some other branch; a delete names its branch outright.
    if (branch.includes('@{')) throw new GitError('bad-branch', `"${branch}" is not a branch name.`);
    await checkBranch(root, branch);
    const status = parseStatusV2((await run(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=no', '-z'])).stdout);
    if (status.branch === branch) throw new GitError('git-failed', `"${branch}" is the branch you are on. Switch to another one first.`);
    await run(root, ['branch', '-d', '--', branch]);
  },

  /** Commits on HEAD since the tag `tag` (a release's, from GitHub); null when this folder doesn't have that tag. */
  async commitsSinceTag(root: string, tag: string): Promise<number | null> {
    if (tag === '' || /[\0\s]/.test(tag)) return null;
    await requireTopLevel(root);
    // Always inside `refs/tags/...`, so whatever GitHub called the tag can't be read as an option.
    const r = await run(root, ['rev-list', '--count', `refs/tags/${tag}..HEAD`], { okCodes: [128, 129] });
    const n = Number(r.stdout.trim());
    return r.code === 0 && Number.isFinite(n) ? n : null;
  },
};

export type FolderKind = 'missing' | 'empty' | 'repo' | 'not-repo';

/**
 * The default branch as a full ref: what a remote's HEAD points at (origin's first, else any remote's, which a clone
 * under another name sets), else a local main or master; null when there is none. `heads` is the local branch names.
 */
async function defaultBranchRef(root: string, heads: readonly string[]): Promise<string | null> {
  const remoteHeads = (await run(root, ['for-each-ref', '--format=%(symref)', 'refs/remotes'])).stdout.split('\n').filter((l) => l !== '');
  const remoteHead = remoteHeads.find((r) => r.startsWith('refs/remotes/origin/')) ?? remoteHeads[0] ?? null;
  return remoteHead ?? (heads.includes('main') ? 'refs/heads/main' : heads.includes('master') ? 'refs/heads/master' : null);
}

/** A default branch ref as its plain name: `main` for `refs/heads/main` and for `refs/remotes/origin/main`. */
function shortDefault(ref: string): string {
  return ref.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/[^/]+\//, '');
}

/** Most branches the Branches view lists, newest first. */
const BRANCH_LIST_MAX = 60;

/**
 * Takes away what a failed or cancelled clone left. A folder the clone made is removed; one that was there, empty,
 * is emptied again and kept (a killed git leaves a half-written `.git` in it, and it would no longer count as
 * empty, so the clone couldn't be tried again). `before` is what the target was when the clone started, which is
 * what makes everything in it now the clone's own.
 */
function undoClone(target: string, before: FolderKind): void {
  try {
    if (before === 'missing') rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    else if (before === 'empty') for (const entry of readdirSync(target)) rmSync(join(target, entry), { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A file still held open (Windows, after a timeout): what git left stays, and git's own failure is what is reported.
  }
}

/** git rewrites its progress line in place with carriage returns: the last piece that says something is the current one. */
function reportProgress(text: string, report: (line: string) => void): void {
  const line = text.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l !== '').at(-1);
  if (line !== undefined) report(redactUrls(line).slice(0, 200));
}

/** A clone talks to a network and brings a whole history. */
const CLONE_TIMEOUT_MS = 600_000;
const LOG_PAGE_MAX = 100;
const UNPUSHED_MAX = 1000;
const STATS_WEEKS = 12;

/** A remote about to become argv values: checked here whatever the caller already did (a synced row is not trusted). */
function checkRemote(r: AppRemote, opts: { allowLocal?: boolean }): void {
  if (!isRemoteName(r.name)) throw new GitError('bad-remote', `"${r.name}" is not a remote name OtherBench will use.`);
  if (!isRemoteUrl(r.url, opts)) throw new GitError('bad-remote', `The URL of "${r.name}" is not one OtherBench will use: only https://, ssh:// and user@host:path, with no password in it.`);
}

/** When the folder last fetched: FETCH_HEAD's time, which every fetch and pull rewrites. */
async function lastFetchedAt(root: string): Promise<number | null> {
  try {
    const rel = (await run(root, ['rev-parse', '--git-path', 'FETCH_HEAD'])).stdout.trim();
    return rel === '' ? null : Math.floor(statSync(resolve(root, rel)).mtimeMs);
  } catch {
    return null;
  }
}
