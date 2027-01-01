import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finalPath, windowsName } from '@otherbench/core/domain/own-folders.js';
import { relativeSegments } from '@otherbench/core/domain/workspace.js';

/**
 * An app's incognito chat runs in the app's folder, so Claude Code keeps its conversation where it keeps those of every
 * other chat there (`projects/<name>`), which they may read. It is marked with an empty file in the session's own folder,
 * beside what Claude Code puts there: that outlives the chat, and holds for another OtherBench on this computer.
 */
const MARK = '.otherbench-incognito';

/** Marks a session as an incognito chat's. Throws when it can't, as the chat would then be readable by others. */
export function markIncognitoSession(sessionsFolder: string, sessionId: string): void {
  const folder = join(sessionsFolder, sessionId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, MARK), '');
}

/**
 * Whether a path another chat would open is an incognito chat's session, for any folder's chats (`projects/<name>/<session>`),
 * or a folder that holds one, which a search would read. What can't be told is. Not for a folder around the Claude config
 * folder: a chat working in one searches all of it.
 */
export function incognitoSessionCheck(sessionsFolder: string): (path: string) => boolean {
  const projects = dirname(sessionsFolder);
  const isMarked = (project: string, session: string): boolean => existsSync(join(projects, project, session, MARK));
  const holdsMarked = (project: string): boolean => namesIn(join(projects, project)).some((session) => isMarked(project, session));
  const isIncognitos = (path: string): boolean => {
    const names = relativeSegments(finalPath(projects), finalPath(path));
    if (names === null) return false;
    const [project, session] = names;
    if (project === undefined) return namesIn(projects).some(holdsMarked);
    return session === undefined ? holdsMarked(project) : isMarked(project, session.replace(/\.jsonl.*$/i, ''));
  };
  return (path) => {
    try {
      return isIncognitos(path) || isIncognitos(windowsName(path));
    } catch {
      return true;
    }
  };
}

/** What is in a folder; nothing when it isn't there or is a file. */
function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return [];
    throw err;
  }
}

/** Where Claude Code puts a session's long tool output, to be read from there. */
export const savedOutputFolder = (sessionsFolder: string, sessionId: string): string => join(sessionsFolder, sessionId, 'tool-results');

export function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}
