import { lstat, readlink } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';
import { isNetworkPath } from '../shared/notes-home.js';

/** More links than this on the way to one place is a loop. */
const MAX_LINKS = 40;

/** Why a path isn't one on this machine: it leads to 'another-computer', or where it leads 'cannot-tell' (no access, or links in a circle). */
export type NotLocal = 'another-computer' | 'cannot-tell';

/**
 * `path` with every link in it followed, each only read and none opened before it is known where it goes; what isn't
 * there stays as written. Null when it leads to another computer, where only looking signs in, or that can't be told.
 */
export async function localPath(path: string): Promise<string | null> {
  const found = await followLinks(path);
  return 'path' in found ? found.path : null;
}

/** The same, saying why when there is none. */
export async function followLinks(path: string): Promise<{ path: string } | { not: NotLocal }> {
  if (isNetworkPath(path)) return { not: 'another-computer' };
  let full = resolve(path);
  for (let links = 0; links <= MAX_LINKS; links++) {
    const next = await firstLink(full);
    if (next === undefined) return { path: full };
    if (typeof next !== 'string') return next;
    full = next;
  }
  return { not: 'cannot-tell' };
}

/** `path` with its first link replaced by where that goes; undefined when it has none. */
async function firstLink(path: string): Promise<string | { not: NotLocal } | undefined> {
  if (isNetworkPath(path)) return { not: 'another-computer' };
  const { root } = parse(path);
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  let at = root;
  for (const [i, part] of parts.entries()) {
    const next = join(at, part);
    try {
      if ((await lstat(next)).isSymbolicLink()) {
        const target = await readlink(next);
        return isNetworkPath(target) ? { not: 'another-computer' } : resolve(at, target, ...parts.slice(i + 1));
      }
    } catch (err) {
      return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') ? undefined : { not: 'cannot-tell' };
    }
    at = next;
  }
  return undefined;
}
