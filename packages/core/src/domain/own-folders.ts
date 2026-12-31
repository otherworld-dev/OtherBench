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
  /** The library of skills and commands, open inside `folders`: its files are only instructions, and a loaded skill's have to be readable. */
  library?: string | null;
}

export const ownFolderRefusal = (path: string): string => `"${path}" is in one of OtherBench's own folders, which it keeps from every AI.`;

/**
 * Whether a path is closed, as a check for one tool call: links, short names and substituted drives are followed on
 * both sides. `open` are the chat's own folders, which stay open inside `folders`, as the library does. One that is a
 * closed folder, or around it, opens nothing there. What can't be told is closed.
 */
export function ownFolderCheck({ folders, always, library }: OwnFolders, open: readonly (string | null | undefined)[]): (path: string) => boolean {
  if (folders.length === 0 && always.length === 0) return () => false;
  let closed: string[];
  let shut: string[];
  try {
    closed = folders.map(finalPath);
    shut = always.map(finalPath);
  } catch {
    return () => true;
  }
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
    return closed.some((folder) => within(folder, real) && !places.some((place) => within(place, real) && (relativeSegments(folder, place)?.length ?? 0) > 0));
  };
  return (path) => {
    try {
      const opened = windowsName(path);
      return isIn(path) || (opened !== path && isIn(opened));
    } catch {
      return true;
    }
  };
}

/** The name most Windows programs open for a path: Node keeps an ending dot or space and a stream (`data.`, `data::$DATA`), they don't. */
function windowsName(path: string): string {
  if (process.platform !== 'win32') return path;
  const [root = '', ...names] = resolve(path).split('\\');
  // `.. ` can be taken for `..`, so where it leads can't be told.
  if (names.some((name) => /^\.{2,}[. ]*$/.test(name))) throw new Error('unclear path');
  return [root, ...names.map((name) => name.replace(/:.*$/, '').replace(/[. ]+$/, ''))].join('\\');
}

/** Where a path really is, short names and substituted drives followed too (`containPath` leaves those). What isn't there yet is named in the nearest folder that is. */
function finalPath(path: string): string {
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
