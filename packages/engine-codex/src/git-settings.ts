import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

/**
 * Whether git, run in `cwd` to read something, runs no program that a repository's settings name. Even `git status`
 * does when they say so (`core.fsmonitor`), as do `diff` and `log` (`diff.x.textconv`), and a repository can be made
 * inside another by writing a few files.
 *
 * So the nearest repository has to be one of the chat's own folders, whose settings Codex's sandbox keeps read-only,
 * and every setting in it one of those below, which are only text or a switch. The user's own settings, outside the
 * repository, are the user's.
 */
export function gitRunsNothing(cwd: string, folders: readonly string[]): boolean {
  try {
    const top = repositoryOf(cwd);
    if (top === null || !folders.some((folder) => relative(folder, top) === '')) return false;
    // A submodule has settings of its own.
    if (existsSync(join(top, '.gitmodules'))) return false;
    const files = settingsFiles(join(top, '.git'));
    return files.every((file) => !existsSync(file) || isHarmless(readFileSync(file, 'utf8')));
  } catch {
    return false;
  }
}

/** The folder of the repository git would use, or null when there is none or it is a bare one. */
function repositoryOf(cwd: string): string | null {
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git'))) return folder;
    // Git takes a folder with these for a repository without its usual `.git`.
    if (existsSync(join(folder, 'HEAD')) || dirname(folder) === folder) return null;
  }
}

function settingsFiles(git: string): string[] {
  let own = git;
  if (statSync(git).isFile()) {
    // A worktree: the file says where its part of the repository is.
    const target = /^gitdir: ([A-Za-z]:[\\/][^\r\n]*|\/(?!\/)[^\r\n]*)\r?\n?$/.exec(readFileSync(git, 'utf8'))?.[1];
    if (target === undefined) throw new Error('not a worktree that can be followed');
    own = target;
  }
  const shared = join(own, 'commondir');
  const common = existsSync(shared) ? resolve(own, readFileSync(shared, 'utf8').trim()) : own;
  return [join(common, 'config'), join(own, 'config.worktree')];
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
