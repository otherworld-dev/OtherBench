import type { ReleaseCommand, ReleaseCommandFields } from '../../domain/release-commands.js';

/**
 * Release commands (migration 063, core domain/release-commands.ts): saved and approved at this machine, never synced.
 * Only OtherBench's own settings routes write them.
 */
export interface ReleaseCommandStore {
  /** One app's, or every app's, oldest first. */
  list(appId?: string): ReleaseCommand[];
  get(id: string): ReleaseCommand | null;
  /** Saved unapproved. */
  create(id: string, fields: ReleaseCommandFields): ReleaseCommand;
  /** Changes it; it is approved afterwards only if what decides what runs is unchanged (the hash still matches). */
  update(id: string, fields: Partial<Omit<ReleaseCommandFields, 'appId'>>): ReleaseCommand;
  /** Records the approval of exactly `hash`. Refused (returns null) unless it is the command's current hash. */
  approve(id: string, hash: string): ReleaseCommand | null;
  delete(id: string): void;
  /** An app's commands go with it. */
  deleteForApp(appId: string): void;
}
