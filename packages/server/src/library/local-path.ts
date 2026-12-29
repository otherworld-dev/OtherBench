import { lstat, readlink } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';
import { isNetworkPath } from '../shared/notes-home.js';

/** More links than this on the way to one place is a loop. */
const MAX_LINKS = 40;

/**
 * `path` with every link in it followed, each only read and none opened before it is known where it goes; what isn't
 * there stays as written. Null when it leads to another computer, where only looking signs in, or that can't be told.
 */
export async function localPath(path: string): Promise<string | null> {
  if (isNetworkPath(path)) return null;
  let full = resolve(path);
  for (let links = 0; links <= MAX_LINKS; links++) {
    const next = await firstLink(full);
    if (next === undefined) return full;
    if (next === null || isNetworkPath(next)) return null;
    full = next;
  }
  return null;
}

/** `path` with its first link replaced by where that goes; undefined when it has none, null when that can't be told or is another computer. */
async function firstLink(path: string): Promise<string | null | undefined> {
  if (isNetworkPath(path)) return null;
  const { root } = parse(path);
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  let at = root;
  for (const [i, part] of parts.entries()) {
    const next = join(at, part);
    try {
      if ((await lstat(next)).isSymbolicLink()) {
        const target = await readlink(next);
        return isNetworkPath(target) ? null : resolve(at, target, ...parts.slice(i + 1));
      }
    } catch (err) {
      return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') ? undefined : null;
    }
    at = next;
  }
  return undefined;
}
