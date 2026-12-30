import { opendir, stat } from 'node:fs/promises';
import { join, posix, relative, win32 } from 'node:path';
import { isSecretAgentPath, pathSegments } from '@otherbench/core/domain/agent-tools.js';

/** Enough for a project's own source, and well under a second. */
const MAX_ENTRIES = 20_000;

/**
 * Whether a search of everything in `path` can show no secret, because there is none in it: no `.env`, no certificates
 * folder, and none of `secretFolders`.
 *
 * ripgrep passes over hidden files, but not when an ignore file says to read one (`!.env`), and such a file can be in
 * any folder on the way, above the search or the user's own. So what it would read isn't worked out: only what is there
 * counts. A link isn't followed, as ripgrep doesn't. False as well for a tree too big to look through, one that can't be
 * read, and any `.claude` folder itself.
 */
export async function holdsNoSecret(path: string, secretFolders: readonly string[], maxEntries = MAX_ENTRIES): Promise<boolean> {
  try {
    if (!(await stat(path)).isDirectory()) return !isSecretAgentPath(path);
    if (pathSegments(path).at(-1) === '.claude' || secretFolders.some((folder) => isInside(path, folder))) return false;
    const folders = [path];
    let left = maxEntries;
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
      for await (const entry of await opendir(folder, { bufferSize: 256 })) {
        const full = join(folder, entry.name);
        if (left-- <= 0 || isSecretAgentPath(full)) return false;
        if (entry.isDirectory()) folders.push(full);
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether `path` is `folder` or in it, by their text; in any letter case on Windows. */
export function isInside(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === '' || (!/^\.\.([\\/]|$)/.test(rel) && !win32.isAbsolute(rel) && !posix.isAbsolute(rel));
}
