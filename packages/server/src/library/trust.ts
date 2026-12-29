import { resolve } from 'node:path';
import type { SettingsRepo } from '@otherbench/core/ports/store.js';

/**
 * Which projects' own skills and commands may be used. A project may be someone else's and its skills are
 * instructions the AIs follow, so each library folder (`.agents/skills`, `.agents/commands`) is allowed apart, as it
 * is: `hash` is of everything in it, and any change asks again.
 */
export interface ProjectTrust {
  allowed(folder: string, hash: string): boolean;
  allow(folder: string, hash: string): void;
  /** Takes an allow back. The folder stays known (`folders`), so what was made of it can be cleared away. */
  takeBack(folder: string): void;
  /** The folders allowed now, as they were or not. */
  allowedFolders(): string[];
  /** Every folder allowed at some time, as it was then or not, taken back or not. */
  folders(): string[];
}

const KEY = 'projectLibraryTrust';
/** The most folders remembered; those allowed longest ago go first and ask again. */
export const MAX_TRUSTED_FOLDERS = 500;

/** `hash` is '' once taken back; `folder` is as it was written, for whoever looks at the list. */
interface Entry {
  hash: string;
  folder: string;
}

/** Kept as a machine-local value (`SettingsRepo.setValue`), so allowing a folder here never allows it on a paired machine. */
export function createProjectTrust(settings: Pick<SettingsRepo, 'getValue' | 'setValue'>): ProjectTrust {
  const read = (): Map<string, Entry> => {
    const value = settings.getValue(KEY);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return new Map();
    return new Map(
      Object.entries(value).flatMap(([key, entry]): [string, Entry][] => {
        const { hash, folder } = (typeof entry === 'object' && entry !== null ? entry : {}) as Partial<Record<keyof Entry, unknown>>;
        return typeof hash === 'string' && typeof folder === 'string' ? [[key, { hash, folder }]] : [];
      })
    );
  };
  const put = (folder: string, hash: string): void => {
    const all = read();
    const key = folderKey(folder);
    const known = all.get(key)?.folder;
    // Taken out first, so it goes to the end as the latest.
    all.delete(key);
    all.set(key, { hash, folder: known ?? resolve(folder) });
    settings.setValue(KEY, Object.fromEntries([...all].slice(-MAX_TRUSTED_FOLDERS)));
  };
  return {
    allowed: (folder, hash) => hash !== '' && read().get(folderKey(folder))?.hash === hash,
    allow: put,
    takeBack(folder) {
      if (read().has(folderKey(folder))) put(folder, '');
    },
    allowedFolders: () => [...read().values()].filter((entry) => entry.hash !== '').map((entry) => entry.folder),
    folders: () => [...read().values()].map((entry) => entry.folder),
  };
}

/** One key for every spelling of a folder: Windows takes either slash and any case. */
function folderKey(folder: string): string {
  const path = resolve(folder);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}
