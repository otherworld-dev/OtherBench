import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative } from 'node:path';
import { hasShortNameSegment, isProtectedAgentPath, isSecretAgentPath } from '@otherbench/core/domain/agent-tools.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { claudeProjectName } from '@otherbench/engine-claude-code/skill-folders.js';
import { readRuleFile } from './rule-file.js';

export const NOTES_SETTING = 'autoMemoryDirectory';

export interface Places {
  workspaceRoot: string;
  configDir: string;
  /** Whether a path is in OtherBench's own folders, where a project may not choose to keep its notes. */
  isClosed?: (path: string) => boolean;
}

/**
 * The folder a project's notes are kept in, links resolved: `.agents/memory`
 * when it exists; else the `autoMemoryDirectory` setting (the project's local
 * file, then the user's own); else Claude Code's own memory folder for the
 * chat's folder. Null when none exists. In the project's shared
 * `.claude/settings.json` Claude Code ignores that setting, so it isn't read.
 *
 * A project may be someone else's, and what it names is read into the prompt
 * and written by `save_note`: its choice counts only inside the chat's folder,
 * never in the Claude config folder's `projects/`, where other projects' notes
 * and transcripts are. The user's own may be anywhere. A folder where a note
 * would be a file an agent reads as its setup is refused, whoever chose it.
 */
export function notesHome(i: Places): string | null {
  const own = folderInside(i.workspaceRoot, join(i.workspaceRoot, '.agents', 'memory'));
  return own !== null && i.isClosed?.(own) !== true ? own : claudeNotesHome(i);
}

/** The same without `.agents/memory`: where Claude Code keeps the project's notes, which only the settings can move. */
export function claudeNotesHome(i: Places): string | null {
  const user = (): string | null => {
    const dir = userNotesSetting(i.configDir);
    return dir === null ? null : outsideSetup(dir);
  };
  const outsideSetup = (dir: string): string | null => {
    const found = folder(dir);
    return found === null || holdsSetup(found, i) ? null : found;
  };
  return projectNotesHome(i) ?? user() ?? outsideSetup(join(i.configDir, 'projects', claudeProjectName(i.workspaceRoot), 'memory'));
}

/**
 * Every folder an AI may keep notes on `workspaceRoot` in, there or not, for the Claude config folder of each account:
 * closed to an app's incognito chat (docs/features/incognito-chat.md). Claude Code's own one is its whole project
 * folder, with the earlier chats' transcripts. A setting that names the chat's folder, or one around it, is left out,
 * as is one on a drive or share that isn't there: nothing in it can be read, and a check against it would fail for every file.
 */
export function notesPlaces(workspaceRoot: string, configDirs: readonly string[]): string[] {
  const local = settingIn(workspaceRoot, '.claude/settings.local.json');
  // A project may be someone else's, and what is named here is looked up on disk: another machine would be signed in to.
  const project = local !== null && isNetworkPath(local) && !isWithin(workspaceRoot, local) ? null : local;
  const named = [project, ...configDirs.map(userNotesSetting)];
  const chosen = named.filter((dir): dir is string => dir !== null && relative(workspaceRoot, dir) !== '' && !isWithin(dir, workspaceRoot) && existsSync(parse(dir).root));
  const usual = [join(workspaceRoot, '.agents', 'memory'), join(workspaceRoot, '.claude', 'memory'), ...configDirs.map((dir) => join(dir, 'projects', claudeProjectName(workspaceRoot)))];
  return [...new Set([...usual, ...chosen])];
}

/** Only the folder the project's own local setting names, when it may be used. */
export function projectNotesHome(i: Places): string | null {
  const dir = settingIn(i.workspaceRoot, '.claude/settings.local.json');
  const found = dir === null ? null : folderInside(i.workspaceRoot, dir);
  return found === null || i.isClosed?.(found) === true || holdsSetup(found, i) ? null : found;
}

/** The folder the user's own settings name, wherever it is, or null. */
export const userNotesSetting = (configDir: string): string | null => settingIn(configDir, 'settings.json');

/** `\\host\share` in any spelling. Judged by the text, since only looking at one signs in to that machine. */
export const isNetworkPath = (path: string): boolean => process.platform === 'win32' && /^([\\/]{2}|[\\/]\?\?[\\/])/.test(path);

/** A folder as the setting names it, with a leading `~/` as the home folder, as Claude Code reads it. */
export const fromHome = (dir: string): string => (dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir);

/** The absolute folder a settings file names, or null: no such file, not JSON, not set, or a relative path. */
function settingIn(root: string, file: string): string | null {
  const read = readRuleFile(root, file);
  if (typeof read === 'string') return null;
  try {
    const settings: unknown = JSON.parse(read.text);
    const value = typeof settings === 'object' && settings !== null ? (settings as Record<string, unknown>)[NOTES_SETTING] : undefined;
    const dir = typeof value === 'string' ? fromHome(value) : '';
    return isAbsolute(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** `dir` with its links resolved, when it is a folder that is there and isn't a secret one. */
function folder(dir: string): string | null {
  try {
    const real = containPath(dir, '.');
    return statSync(real).isDirectory() && !isSecretAgentPath(real) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Whether a note in `dir` (links resolved) would be a file an agent reads as
 * its setup: a command, an agent, a skill (`isProtectedAgentPath`). Judged from
 * the chat's folder and from the config folder, whatever that one is called,
 * when `dir` is in them, and by its whole path when it is in neither.
 */
function holdsSetup(dir: string, i: { workspaceRoot: string; configDir: string }): boolean {
  const isSetup = (path: string): boolean => isProtectedAgentPath(join(path, 'x.md'));
  try {
    const workspace = containPath(i.workspaceRoot, '.');
    const config = existsSync(i.configDir) ? containPath(i.configDir, '.') : null;
    const inWorkspace = isWithin(workspace, dir);
    if (inWorkspace && isSetup(relative(workspace, dir))) return true;
    if (config !== null && isWithin(config, dir)) return isSetup(join('.claude', relative(config, dir)));
    // Short names spelled out first; a `~` still there is only part of a name, not one that hides another.
    return !inWorkspace && isSetup(realpathSync.native(dir).replaceAll('~', '-'));
  } catch {
    return true;
  }
}

/** `folder`, only when it is inside `root` (and isn't `root` itself) and holds no agent setup there, as written and once links are resolved. */
function folderInside(root: string, dir: string): string | null {
  if (isNetworkPath(dir) && !isWithin(root, dir)) return null;
  try {
    const realRoot = containPath(root, '.');
    const real = containPath(root, dir);
    // A short name (`CERTIF~1`) could be a secret folder's.
    if (!isWithin(realRoot, real) || hasShortNameSegment(relative(realRoot, real))) return null;
    // As written too: `.claude/commands` may be a link to a folder with a harmless name.
    if ([relative(realRoot, real), ...(isWithin(root, dir) ? [relative(root, dir)] : [])].some((path) => isProtectedAgentPath(join(path, 'x.md')))) return null;
    return folder(real);
  } catch {
    return null;
  }
}

/** Whether `path` is somewhere below `root`, by its text alone. */
export function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !/^\.\.([\\/]|$)/.test(rel) && !isAbsolute(rel);
}
