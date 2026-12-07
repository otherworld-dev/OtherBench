import { createHash } from 'node:crypto';

/**
 * Release commands (docs/features/release-commands.md): the commands an add-on may have OtherBench run to release an
 * app (its checks, build, signing and publishing), saved and approved at this machine, one app at a time. They are kept
 * on this machine only, never synced, and only ever written through OtherBench's own settings: nothing an add-on is
 * sent, and nothing a chat writes, can add or change one.
 *
 * An approval is a hash of exactly what was approved (the text, where it runs, its folder, its time limit). A command
 * changed in any of those after it was approved is no longer approved, and is refused until it is approved again.
 */

export const RELEASE_COMMAND_PURPOSES = ['check', 'build', 'sign', 'publish'] as const;
export type ReleaseCommandPurpose = (typeof RELEASE_COMMAND_PURPOSES)[number];
/** `sandbox`: OtherBench's Linux sandbox, with no network. `pc`: this machine, as the user, with their access. */
export const RELEASE_COMMAND_PLACES = ['sandbox', 'pc'] as const;
export type ReleaseCommandPlace = (typeof RELEASE_COMMAND_PLACES)[number];

export const RELEASE_COMMAND_LIMITS = Object.freeze({ name: 80, command: 2000, subfolder: 200, minMinutes: 1, maxMinutes: 120 });

export interface ReleaseCommand {
  id: string;
  appId: string;
  name: string;
  purpose: ReleaseCommandPurpose;
  place: ReleaseCommandPlace;
  command: string;
  /** Where it runs, inside the release's copy of the app: '' for the top. */
  subfolder: string;
  timeoutMinutes: number;
  /**
   * A check only: when OtherBench can't run it here (no sandbox, its folder or its program missing), the release goes on
   * and reports it as not run. One that runs and fails still stops the release. Part of what is approved.
   */
  optional: boolean;
  /** The hash of what was approved, or null. Compare with `releaseCommandHash`: it is approved only while they match. */
  approvedHash: string | null;
  approvedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type ReleaseCommandFields = Pick<ReleaseCommand, 'appId' | 'name' | 'purpose' | 'place' | 'command' | 'subfolder' | 'timeoutMinutes'> & { optional?: boolean };

/**
 * The hash an approval is of: everything that decides what runs, and where, and whether a check may be left out. `optional`
 * is in it only when set, so approvals made before it existed still hold.
 */
export function releaseCommandHash(c: Pick<ReleaseCommand, 'appId' | 'purpose' | 'place' | 'command' | 'subfolder' | 'timeoutMinutes'> & { optional?: boolean }): string {
  return createHash('sha256').update(JSON.stringify(['release-command/1', c.appId, c.purpose, c.place, c.command, c.subfolder, c.timeoutMinutes, ...(c.optional === true ? ['optional'] : [])])).digest('hex');
}

/** Approved, and not changed since. */
export function isReleaseCommandApproved(c: ReleaseCommand): boolean {
  return c.approvedHash !== null && c.approvedHash === releaseCommandHash(c);
}

/** Why these fields can't be saved, or null. */
export function releaseCommandProblem(f: Partial<ReleaseCommandFields>): string | null {
  const L = RELEASE_COMMAND_LIMITS;
  if (typeof f.name !== 'string' || f.name.trim() === '' || f.name.length > L.name || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(f.name)) return `A name is 1 to ${L.name} characters on one line.`;
  if (!RELEASE_COMMAND_PURPOSES.includes(f.purpose as ReleaseCommandPurpose)) return `What it is for is one of: ${RELEASE_COMMAND_PURPOSES.join(', ')}.`;
  if (!RELEASE_COMMAND_PLACES.includes(f.place as ReleaseCommandPlace)) return `Where it runs is one of: ${RELEASE_COMMAND_PLACES.join(', ')}.`;
  // No control or invisible character: what is shown to approve must be all that runs.
  if (typeof f.command !== 'string' || f.command.trim() === '' || f.command.length > L.command || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(f.command)) return `A command is 1 to ${L.command} characters on one line, with no control or invisible characters.`;
  if (typeof f.subfolder !== 'string' || subfolderProblem(f.subfolder) !== null) return subfolderProblem(String(f.subfolder ?? '')) ?? 'The folder is not one OtherBench accepts.';
  if (f.optional !== undefined && typeof f.optional !== 'boolean') return 'Optional is yes or no.';
  if (f.optional === true && f.purpose !== 'check') return 'Only a check can be optional.';
  if (typeof f.timeoutMinutes !== 'number' || !Number.isInteger(f.timeoutMinutes) || f.timeoutMinutes < L.minMinutes || f.timeoutMinutes > L.maxMinutes) return `A time limit is a whole number of minutes from ${L.minMinutes} to ${L.maxMinutes}.`;
  return null;
}

/** A folder inside the app: relative, forward slashes, no `.` or `..` parts, nothing hidden. '' is the top. */
export function subfolderProblem(s: string): string | null {
  if (s === '') return null;
  if (s.length > RELEASE_COMMAND_LIMITS.subfolder || !/^[A-Za-z0-9_][A-Za-z0-9 ._/-]*$/.test(s)) return 'A folder is a path inside the app, such as web or packages/app.';
  if (s.split('/').some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.') || p.endsWith(' ') || p.endsWith('.'))) return 'A folder is a path inside the app, such as web or packages/app.';
  return null;
}
