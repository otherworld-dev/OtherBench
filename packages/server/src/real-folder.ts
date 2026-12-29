import { realpathSync } from 'node:fs';

/** A folder's real path (on-disk case, a mapped drive as its UNC path), as the sandbox mounts it; the path itself when that can't be read. */
export function realFolderPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}
