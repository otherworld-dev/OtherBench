/**
 * Whether a path is in OtherBench's own library of skills and commands, `<data folder>/library`: every AI follows what
 * is there, so a write into it is asked about as one to `.claude/skills` is. Told by which folder it is and not by its
 * name, so a link, another letter case, a short name and another drive letter for the same place all count.
 */
import { realpathSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { pathSegments } from '../agent-tools.js';

/** Which folder or file this is, links followed, or null when nothing is there or it can't be told. */
function identity(path: string): string | null {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    // Some file systems number nothing.
    return ino === 0n ? realpathSync.native(path).toLowerCase() : `${dev}:${ino}`;
  } catch {
    return null;
  }
}

/** A path and every folder it is in, the innermost first. */
function andAbove(path: string): string[] {
  const all = [path];
  for (let at = path; dirname(at) !== at; ) all.push((at = dirname(at)));
  return all;
}

/**
 * Whether any of `paths` (absolute) is the library or in it. Each folder on the way to a path is compared with the
 * library and with each folder the library is in, with the names below compared as Windows opens them: so it holds
 * before the library is there too, and for a name only some programs take for it (`library.`).
 */
export function isInLibrary(library: string, paths: readonly string[]): boolean {
  const root = resolve(library);
  const places = new Map<string, string[]>();
  for (const start of new Set([root, realOf(root)])) {
    for (const folder of andAbove(start)) {
      const id = identity(folder);
      if (id !== null && !places.has(id)) places.set(id, pathSegments(relative(folder, start)));
    }
  }
  return paths.some((path) => {
    // Windows takes `.. ` for `..`, so the names can't be told: it counts, as in `isProtectedAgentPath`.
    if (path.split(/[\\/]+/).some((s) => /^\.{2,}[. ]*$/.test(s))) return true;
    return andAbove(resolve(path)).some((folder) => {
      const id = identity(folder);
      const below = id === null ? undefined : places.get(id);
      if (below === undefined) return false;
      const names = pathSegments(relative(folder, resolve(path)));
      return below.every((name, n) => names[n] === name);
    });
  });
}

function realOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}
