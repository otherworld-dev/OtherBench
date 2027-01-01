/**
 * OtherBench's own folders (its data folder and the folder of its secrets), which no AI's file tool may open anything
 * in. Asked where AI tools run, never in `containPath`: a person may look there.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { relativeSegments } from './workspace.js';

export interface OwnFolders {
  /** Closed, but for a chat's own folder strictly inside one (a job's, an add-on's). */
  folders: readonly string[];
  /** Files and folders closed to every chat, whatever its folder: a link can put one outside `folders`, or a chat's folder can be one. */
  always: readonly string[];
  /**
   * What in a folder holds secrets, by name, where `*` stands for anything and an ending `/` marks a folder: closed as
   * `always` is, and what Claude Code's own searches are told to leave out. `folder` is a real path.
   */
  secrets?: readonly { folder: string; names: readonly string[] }[];
  /** Told of a folder or file that can't be found, so that everything is closed. */
  onUnresolved?: (path: string) => void;
  /** The library of skills and commands, open inside `folders`: its files are only instructions, and a loaded skill's have to be readable. */
  library?: string | null;
}

/** Why a path is closed: it is in one of OtherBench's own folders, or in one of memory notes (`closedNotesCheck`), or it is another, incognito chat's conversation, or that can't be told. */
export type Closed = 'own' | 'notes' | 'incognito' | 'unknown';

export const ownFolderRefusal = (path: string, why: Closed): string =>
  why === 'incognito' ? `"${path}" holds an incognito chat's conversation, which no other chat opens. Name a file or a folder beside it instead.` : why === 'notes' ? `"${path}" is in a folder of memory notes, which an incognito chat doesn't open.` : why === 'own' ? `"${path}" is in one of OtherBench's own folders, which it keeps from every AI.` : `"${path}" couldn't be checked against OtherBench's own folders, which it keeps from every AI.`;

/**
 * Whether and why a path is closed (null: it isn't), as a check for one tool call: links, short names and substituted drives are followed on
 * both sides. `open` are the chat's own folders, which stay open inside `folders`, as the library does. One that is a
 * closed folder, or around it, opens nothing there. What can't be told is closed.
 */
export function ownFolderCheck({ folders, always, secrets = [], library, onUnresolved }: OwnFolders, open: readonly (string | null | undefined)[]): (path: string) => Closed | null {
  if (folders.length === 0 && always.length === 0 && secrets.length === 0) return () => null;
  let unresolved = false;
  const find = (path: string): string => {
    try {
      return finalPath(path);
    } catch {
      unresolved = true;
      onUnresolved?.(path);
      return path;
    }
  };
  const closed = folders.map(find);
  const shut = always.map(find);
  const named = secrets.map(({ folder, names }) => ({ folder: find(folder), names: names.map(nameTest) }));
  if (unresolved) return () => 'unknown';
  const places = [...open, library].flatMap((place) => {
    try {
      return place ? [finalPath(place)] : [];
    } catch {
      return [];
    }
  });
  const within = (folder: string, path: string): boolean => relativeSegments(folder, path) !== null;
  const isIn = (path: string): boolean => {
    const real = finalPath(path);
    if (shut.some((one) => within(one, real))) return true;
    if (named.some(({ folder, names }) => names.some((is) => is(relativeSegments(folder, real)?.[0] ?? '')))) return true;
    return closed.some((folder) => within(folder, real) && !places.some((place) => within(place, real) && (relativeSegments(folder, place)?.length ?? 0) > 0));
  };
  return (path) => {
    try {
      const opened = windowsName(path);
      return isIn(path) || (opened !== path && isIn(opened)) ? 'own' : null;
    } catch {
      return 'unknown';
    }
  };
}

/** Whether a path is in one of the folders of notes an incognito chat keeps closed (`ToolContext.closedNotes`), whatever the chat's own folder. */
export function closedNotesCheck(folders: readonly string[] | undefined): (path: string) => Closed | null {
  if (!folders || folders.length === 0) return () => null;
  const check = ownFolderCheck({ folders, always: [] }, []);
  return (path) => (check(path) === 'own' ? 'notes' : check(path));
}

function nameTest(pattern: string): (name: string) => boolean {
  const parts = pattern.replace(/\/$/, '').split('*').map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
  const whole = new RegExp(`^${parts.join('.*')}$`, 'is');
  return (name) => whole.test(name);
}

/** The name most Windows programs open for a path: Node keeps an ending dot or space and a stream (`data.`, `data::$DATA`), they don't. */
export function windowsName(path: string): string {
  if (process.platform !== 'win32') return path;
  const [root = '', ...names] = resolve(path).split('\\');
  // `.. ` can be taken for `..`, so where it leads can't be told.
  if (names.some((name) => /^\.{2,}[. ]*$/.test(name))) throw new Error('unclear path');
  return [root, ...names.map((name) => name.replace(/:.*$/, '').replace(/[. ]+$/, ''))].join('\\');
}

/** Where a path really is, short names and substituted drives followed too (`containPath` leaves those). What isn't there yet is named in the nearest folder that is. */
export function finalPath(path: string): string {
  const missing: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      return join(realpathSync.native(at), ...missing);
    } catch (err) {
      // A link that leads nowhere is there itself, so where it would lead isn't known.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || isThere(at) || dirname(at) === at) throw err;
      missing.unshift(basename(at));
    }
  }
}

function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
