import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveExecutable } from '@otherbench/tools/mcp/spawn.js';
import { codexEnv } from './child-env.js';

/**
 * Whether git, run in `cwd` to read something, runs no program that a repository's settings name. Even `git status`
 * does when they say so (`core.fsmonitor`), as do `diff` and `log` (`diff.x.textconv`), and a repository can be made
 * inside another by writing a few files.
 *
 * So the nearest repository has to be one of the chat's own folders, whose settings Codex's sandbox keeps read-only,
 * and every setting in it one of those below, which are only text or a switch. Nor may it hold another repository: git
 * goes into each one its index names, with or without `.gitmodules`, and that one's settings can be anything. The user's
 * own settings, outside the repository, are the user's, but for those that can name a file in it: see `hooksRunNothing`.
 */
export async function gitRunsNothing(cwd: string, folders: readonly string[]): Promise<boolean> {
  try {
    const top = repositoryOf(cwd);
    if (top === null || !folders.some((folder) => relative(folder, top) === '')) return false;
    if (existsSync(join(top, '.gitmodules'))) return false;
    const { own, common } = gitFolders(join(top, '.git'));
    if (!isRepository(own, common)) return false;
    const files = [join(common, 'config'), join(own, 'config.worktree')];
    return files.every((file) => !existsSync(file) || isHarmless(readFileSync(file, 'utf8'))) && keepsOnlyFiles(own) && (await hooksRunNothing(top));
  } catch {
    return false;
  }
}

/** What git asks of a repository's folder. One without it git passes over, and uses one further up that nobody has looked at. */
function isRepository(own: string, common: string): boolean {
  if (!/^(ref:\s*refs\/|[\da-f]{40})/.test(readFileSync(join(own, 'HEAD'), 'utf8'))) return false;
  return ['objects', 'refs'].every((name) => statSync(join(common, name)).isDirectory());
}

/**
 * Of git's hooks, a command that only reads can run these two: `post-index-change`, since `status` and `diff` write the
 * index anew, and the program `core.fsmonitor` names. Where the hooks are, and those names, can come from the user's own
 * settings and still be a path in the repository (`.husky`), so git is asked, which runs nothing for either.
 */
async function hooksRunNothing(top: string): Promise<boolean> {
  const [hooks, monitor, named] = await Promise.all([
    askGit(top, 'rev-parse', '--git-path', 'hooks'),
    askGit(top, 'config', '--get', 'core.fsmonitor'),
    // A hook can also be a command in the settings, since git 2.54.
    askGit(top, 'config', '--get-regexp', '^hook\\..*\\.event$', 'post-index-change'),
  ]);
  if (!hooks || named !== '' || monitor === null || !/^(|true|false|yes|no|on|off|\d+)$/i.test(monitor)) return false;
  return !['post-index-change', 'post-index-change.exe'].some((name) => existsSync(join(resolve(top, hooks), name)));
}

/** What git answers in `top`, with the settings a git that Codex runs would have: empty for one that isn't set, null when it can't. */
function askGit(top: string, ...args: string[]): Promise<string | null> {
  return new Promise((done) => {
    const env = codexEnv(process.env, {}, '');
    execFile(resolveExecutable('git', { env }), ['-C', top, ...args], { env, encoding: 'utf8', timeout: 10_000, windowsHide: true }, (err, out) => done(err === null ? out.replace(/\r?\n$/, '') : err.code === 1 && out === '' ? '' : null));
  });
}

/** A file, one that can be run, and a link. Not 160000, another repository, nor 40000, a folder whose files aren't listed. */
const FILE_MODES = new Set([0o100644, 0o100755, 0o120000]);

/**
 * Whether git's index holds nothing but files. Not so for one that isn't written as expected (in two parts, or with
 * SHA-256 names). Read here, since git itself could run something for it.
 */
function keepsOnlyFiles(git: string): boolean {
  const path = join(git, 'index');
  if (!existsSync(path)) return true;
  const index = readFileSync(path);
  const version = index.readUInt32BE(4);
  if (index.toString('latin1', 0, 4) !== 'DIRC' || version < 2 || version > 4) return false;
  let at = 12;
  for (let left = index.readUInt32BE(8); left > 0; left--) {
    if (!FILE_MODES.has(index.readUInt32BE(at + 24))) return false;
    let from = at + 62 + ((index.readUInt16BE(at + 60) & 0x4000) !== 0 ? 2 : 0);
    // First how much of the name before to drop, in as many bytes as that takes.
    if (version === 4) while ((index.readUInt8(from++) & 0x80) !== 0);
    const end = index.indexOf(0, from);
    if (end === -1) return false;
    at = version === 4 ? end + 1 : at + ((end - at + 8) & ~7);
  }
  // What follows, up to the 20-byte sum at the end. A name in small letters changes what the list means.
  while (at < index.length - 20) {
    if (!/^[A-Z]/.test(index.toString('latin1', at, at + 4))) return false;
    at += 8 + index.readUInt32BE(at + 4);
  }
  return at === index.length - 20;
}

/** The folder of the repository git would use, or null when there is none or it is a bare one. */
function repositoryOf(cwd: string): string | null {
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git'))) return folder;
    // Git takes a folder with these for a repository without its usual `.git`.
    if (existsSync(join(folder, 'HEAD')) || dirname(folder) === folder) return null;
  }
}

/** The folder with a working tree's own part of the repository, and the one with what all its working trees share. */
function gitFolders(git: string): { own: string; common: string } {
  let own = git;
  if (statSync(git).isFile()) {
    // A worktree: the file says where its part of the repository is.
    const target = /^gitdir: ([A-Za-z]:[\\/][^\r\n]*|\/(?!\/)[^\r\n]*)\r?\n?$/.exec(readFileSync(git, 'utf8'))?.[1];
    if (target === undefined) throw new Error('not a worktree that can be followed');
    own = target;
  }
  const shared = join(own, 'commondir');
  return { own, common: existsSync(shared) ? resolve(own, readFileSync(shared, 'utf8').trim()) : own };
}

const HARMLESS: Record<string, RegExp> = {
  core: /^(repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|autocrlf|safecrlf|eol|longpaths|precomposeunicode|quotepath|protectntfs|compression)$/,
  user: /^(name|email)$/,
  // Not `promisor`, with which reading a commit can fetch it, by a command if the address is one.
  remote: /^(url|fetch|pushurl|tagopt|prune|gh-resolved)$/,
  branch: /^[a-z\d-]+$/,
  pull: /^(rebase|ff)$/,
  push: /^(default|autosetupremote|followtags)$/,
  extensions: /^(worktreeconfig|objectformat)$/,
};

/** Whether every setting in a git config file is a known harmless one. */
function isHarmless(config: string): boolean {
  let section = '';
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || /^[#;]/.test(line)) continue;
    const header = /^\[([\w.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\]$/.exec(line);
    if (header) {
      section = (header[1] ?? '').toLowerCase();
      continue;
    }
    // A line that goes on to the next could hide one.
    const name = /^([A-Za-z][\w-]*)\s*(=|$)/.exec(line)?.[1]?.toLowerCase();
    if (name === undefined || line.endsWith('\\') || !Object.hasOwn(HARMLESS, section) || HARMLESS[section]?.test(name) !== true) return false;
  }
  return true;
}
