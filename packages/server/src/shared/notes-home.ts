import { statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { hasShortNameSegment, isSecretAgentPath } from '@otherbench/core/domain/agent-tools.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { claudeProjectName } from '@otherbench/engine-claude-code/skill-folders.js';
import { readRuleFile } from './rule-file.js';

/** The most of the notes index (`MEMORY.md`) a prompt carries, apart from the rules' own limit. */
export const NOTES_INDEX_LIMIT = 25_000;

const SETTING = 'autoMemoryDirectory';

/**
 * The folder a project's notes are kept in, links resolved: `.agents/memory`
 * when it exists; else the `autoMemoryDirectory` setting (the project's local
 * file, its shared one, then the user's own); else Claude Code's own memory
 * folder for the chat's folder. Null when none exists.
 *
 * A project may be someone else's, and what it names is read into the prompt
 * and written by `save_note`: its choice counts only inside the chat's folder
 * or the Claude config folder's `projects/`. The user's own may be anywhere.
 */
export function notesHome(i: { workspaceRoot: string; configDir: string }): string | null {
  const projects = join(i.configDir, 'projects');
  const project = (file: string): string | null => {
    const dir = settingIn(i.workspaceRoot, file);
    return dir === null ? null : (folderInside(i.workspaceRoot, dir) ?? folderInside(projects, dir));
  };
  const user = (): string | null => {
    const dir = settingIn(i.configDir, 'settings.json');
    return dir === null ? null : folder(dir);
  };
  return (
    folderInside(i.workspaceRoot, join(i.workspaceRoot, '.agents', 'memory')) ??
    project('.claude/settings.local.json') ??
    project('.claude/settings.json') ??
    user() ??
    folder(join(projects, claudeProjectName(i.workspaceRoot), 'memory'))
  );
}

/** The absolute folder a settings file names, or null: no such file, not JSON, not set, or a relative path. */
function settingIn(root: string, file: string): string | null {
  const read = readRuleFile(root, file);
  if (typeof read === 'string') return null;
  try {
    const settings: unknown = JSON.parse(read.text);
    const dir = typeof settings === 'object' && settings !== null ? (settings as Record<string, unknown>)[SETTING] : undefined;
    return typeof dir === 'string' && isAbsolute(dir) ? dir : null;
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

/** `folder`, only when it is inside `root` (and isn't `root` itself), as written and once links are resolved. */
function folderInside(root: string, dir: string): string | null {
  // Judged on the text first: looking at a network path (`\\server\share`) already signs in to that server.
  if (/^[\\/]{2}/.test(dir) && !isWithin(root, dir)) return null;
  try {
    const realRoot = containPath(root, '.');
    const real = containPath(root, dir);
    // A short name (`CERTIF~1`) could be a secret folder's.
    return isWithin(realRoot, real) && !hasShortNameSegment(relative(realRoot, real)) ? folder(real) : null;
  } catch {
    return null;
  }
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !/^\.\.([\\/]|$)/.test(rel) && !isAbsolute(rel);
}
