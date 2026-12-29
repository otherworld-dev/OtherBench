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
  /** Every folder allowed at some time, as it was then or not: in lower case on Windows. */
  folders(): string[];
}

const KEY = 'projectLibraryTrust';
/** The most folders remembered; those allowed longest ago go first and ask again. */
export const MAX_TRUSTED_FOLDERS = 500;

/** Kept as a machine-local value (`SettingsRepo.setValue`), so allowing a folder here never allows it on a paired machine. */
export function createProjectTrust(settings: Pick<SettingsRepo, 'getValue' | 'setValue'>): ProjectTrust {
  const read = (): Map<string, string> => {
    const value = settings.getValue(KEY);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return new Map();
    return new Map(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  };
  return {
    allowed: (folder, hash) => hash !== '' && read().get(folderKey(folder)) === hash,
    allow(folder, hash) {
      const all = read();
      const key = folderKey(folder);
      // Taken out first, so it goes to the end as the latest.
      all.delete(key);
      all.set(key, hash);
      settings.setValue(KEY, Object.fromEntries([...all].slice(-MAX_TRUSTED_FOLDERS)));
    },
    folders: () => [...read().keys()],
  };
}

/** One key for every spelling of a folder: Windows takes either slash and any case. */
function folderKey(folder: string): string {
  const path = resolve(folder);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}
