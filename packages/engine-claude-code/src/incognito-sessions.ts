import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** Whether a path another chat would open is an incognito chat's session, or the folder that holds one, which a search would read. */
export function incognitoSessionCheck(sessionsFolder: string): (path: string) => boolean {
  const isMarked = (name: string): boolean => existsSync(join(sessionsFolder, name, MARK));
  const real = realFolder(sessionsFolder);
  return (path) => {
    const names = relativeSegments(real, path);
    if (names === null) return false;
    const [first] = names;
    if (first !== undefined) return isMarked(first.replace(/\.jsonl.*$/i, ''));
    try {
      return readdirSync(sessionsFolder).some(isMarked);
    } catch {
      return false;
    }
  };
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
