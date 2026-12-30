import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isSecretAgentPath } from '@otherbench/core/domain/agent-tools.js';

/**
 * Whether git, run in `cwd` to read something, runs no program that a repository's settings name. Even `git status`
 * does when they say so (`core.fsmonitor`), as do `diff` and `log` (`diff.x.textconv`), and a repository can be made
 * inside another by writing a few files.
 *
 * So the nearest repository has to be one of the chat's own folders, whose settings Codex's sandbox keeps read-only,
 * and every setting in it one of those below, which are only text or a switch. Nor may it hold another repository: git
 * goes into each one its index names, with or without `.gitmodules`, and that one's settings can be anything. The user's
 * own settings, outside the repository, are the user's.
 */
export function gitRunsNothing(cwd: string, folders: readonly string[]): boolean {
  try {
    const top = repositoryOf(cwd);
    if (top === null || !folders.some((folder) => relative(folder, top) === '')) return false;
    if (existsSync(join(top, '.gitmodules'))) return false;
    const { own, common } = gitFolders(join(top, '.git'));
    const files = [join(common, 'config'), join(own, 'config.worktree')];
    return files.every((file) => !existsSync(file) || isHarmless(readFileSync(file, 'utf8'))) && indexedFiles(own) !== null;
  } catch {
    return false;
  }
}

/** Whether the repository `cwd` is in keeps a file no AI may read, which a search of it would show. True when that can't be told. */
export function gitKeepsSecret(cwd: string): boolean {
  try {
    const top = repositoryOf(cwd);
    return top === null || indexedFiles(gitFolders(join(top, '.git')).own)?.some(isSecretAgentPath) !== false;
  } catch {
    return true;
  }
}

/** A file, one that can be run, and a link. Not 160000, another repository, nor 40000, a folder whose files aren't listed. */
const FILE_MODES = new Set([0o100644, 0o100755, 0o120000]);

/**
 * The files in git's index, or null when it holds anything but files, or isn't written as expected (one in two parts,
 * or with SHA-256 names). Read here, since git itself could run something for it.
 */
function indexedFiles(git: string): string[] | null {
  const path = join(git, 'index');
  if (!existsSync(path)) return [];
  const index = readFileSync(path);
  const version = index.readUInt32BE(4);
  if (index.toString('latin1', 0, 4) !== 'DIRC' || version < 2 || version > 4) return null;
  const names: string[] = [];
  let at = 12;
  let name = Buffer.alloc(0);
  for (let left = index.readUInt32BE(8); left > 0; left--) {
    if (!FILE_MODES.has(index.readUInt32BE(at + 24))) return null;
    let from = at + 62 + ((index.readUInt16BE(at + 60) & 0x4000) !== 0 ? 2 : 0);
    let kept = 0;
    if (version === 4) {
      // How much of the name before to drop; the rest of it is this one's start.
      let byte = index.readUInt8(from++);
      let drop = byte & 0x7f;
      while ((byte & 0x80) !== 0) {
        byte = index.readUInt8(from++);
        drop = (drop + 1) * 128 + (byte & 0x7f);
      }
      kept = name.length - drop;
    }
    const end = index.indexOf(0, from);
    if (end === -1 || kept < 0) return null;
    name = Buffer.concat([name.subarray(0, kept), index.subarray(from, end)]);
    names.push(name.toString('utf8'));
    at = version === 4 ? end + 1 : at + ((end - at + 8) & ~7);
  }
  // What follows, up to the 20-byte sum at the end. A name in small letters changes what the list means.
  while (at < index.length - 20) {
    if (!/^[A-Z]/.test(index.toString('latin1', at, at + 4))) return null;
    at += 8 + index.readUInt32BE(at + 4);
  }
  return at === index.length - 20 ? names : null;
}

/** The folder of the repository git would use, or null when there is none or it is a bare one. */
export function repositoryOf(cwd: string): string | null {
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
