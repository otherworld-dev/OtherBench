import { createHash } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isProtectedAgentPath, isSecretAgentPath, setupFolderTail } from '@otherbench/core/domain/agent-tools.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import type { SetupChecked, SetupFile } from '@otherbench/core/ports/store.js';
import { openVerified } from '@otherbench/tools/fs-tools.js';

/** Files, folders and links looked at in one folder; past this the rest is left and the scan says so. */
export const MAX_ENTRIES = 20_000;
/** A bigger file can be kept but not undone. */
export const MAX_UNDO_BYTES = 2 * 1024 * 1024;
/** The most bytes kept for undoing one folder's files. */
const MAX_KEPT_BYTES = 32 * 1024 * 1024;
/** The most bytes read in one scan; a file past it is told by its size and times. */
const MAX_READ_TOTAL = 128 * 1024 * 1024;

const SKIPPED: ReadonlySet<string> = new Set(['.git', 'node_modules', 'dist', 'target']);

/** Setup files by `pathKey`. */
export type SetupFiles = Map<string, Omit<SetupFile, 'afterHash'>>;

export interface SetupScan {
  files: SetupFiles;
  /** Those the walk came to by itself. The others are in `files` only because a setup link leads to them, or were known before. */
  own: ReadonlySet<string>;
  checked: SetupChecked;
}

/** Two spellings of one file on Windows are one key. */
export const pathKey = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path);

export const contentHash = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const isGone = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '');

// A listing gives long names, so a `~1` in one is part of the name and hides nothing.
const judged = (path: string): string => path.replaceAll('~', '-');

/** Whether a path in `root` is a file this watch covers: one that sets up an AI, and not a secret. */
export function isWatchedPath(root: string, rel: string): boolean {
  return isProtectedAgentPath(judged(`${setupFolderTail(root)}/${rel}`)) && !isSecretAgentPath(join(root, rel));
}

/** Whether a scan of `outer` also looks at everything in `inner` (both with links resolved). Not a worktree: only its own setup files are looked at from outside. */
export function scanCovers(outer: string, inner: string): boolean {
  if (pathKey(outer) === pathKey(inner)) return true;
  const rel = relative(outer, inner);
  if (rel.startsWith('..') || rel === inner) return false;
  return setupFolderTail(rel) === '' && !rel.split(sep).some((s) => SKIPPED.has(s.toLowerCase()));
}

export interface Fingerprint {
  /** Null when nothing is there. */
  hash: string | null;
  /** The content, when it was read and is small enough to keep. */
  bytes: Uint8Array | null;
  size: number;
}

const GONE: Fingerprint = { hash: null, bytes: null, size: 0 };

/**
 * What is at `rel` in `root` now. A link is told by where it points
 * (`link:<target>`) and never followed; a file by its content, read through the verified open; one that
 * can't be read that way (a hard link, a locked file), or `byStat`, by its
 * size, times and identity.
 */
export async function fingerprint(root: string, rel: string, byStat = false): Promise<Fingerprint> {
  const path = join(root, rel);
  let stat;
  try {
    stat = await lstat(path, { bigint: true });
    if (stat.isSymbolicLink()) return { hash: `link:${await readlink(path)}`, bytes: null, size: 0 };
  } catch (err) {
    if (isGone(err)) return GONE;
    throw err;
  }
  if (stat.isDirectory()) return { hash: 'folder', bytes: null, size: 0 };
  const size = Number(stat.size);
  const told: Fingerprint = { hash: `stat:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, bytes: null, size };
  if (byStat || !stat.isFile() || stat.nlink > 1n) return told;
  try {
    const { handle } = await openVerified(root, rel, constants.O_RDONLY, { check: (resolved) => requireHere(path, resolved) });
    try {
      if (size <= MAX_UNDO_BYTES) {
        const bytes = await handle.readFile();
        return { hash: contentHash(bytes), bytes: bytes.length <= MAX_UNDO_BYTES ? bytes : null, size: bytes.length };
      }
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
      return { hash: `sha256:${hash.digest('hex')}`, bytes: null, size };
    } finally {
      await handle.close();
    }
  } catch (err) {
    return isGone(err) ? GONE : told;
  }
}

/** Refuses a path that leads anywhere but to itself (a folder in it became a link), and any secret. */
export function requireHere(path: string, resolved: string): void {
  if (pathKey(resolved) !== pathKey(path) || isSecretAgentPath(resolved)) throw new Error('This path leads somewhere else.');
}

interface Place {
  /** Relative to the root, with `/`; '' for the root. */
  rel: string;
  /** Reached by a link at a setup path, so everything in it counts. */
  linked: boolean;
  /** `trees`: a `worktrees` folder, which only leads to those in it. `tree`: a worktree, of which only its own setup files and folders count. */
  only?: 'trees' | 'tree';
}

/** More links than this on the way to one place is a loop. */
const MAX_LINKS = 40;

/** Every link in `root` on the way to `rel` (itself included), in order, and whether the way leads out of `root`. */
async function linksOnWay(root: string, rel: string): Promise<{ links: string[]; out: boolean }> {
  const links: string[] = [];
  let todo = rel.split('/');
  let at = root;
  while (todo.length > 0) {
    const next = join(at, todo.shift()!);
    let target: string;
    try {
      if (!(await lstat(next)).isSymbolicLink()) {
        at = next;
        continue;
      }
      target = resolve(at, await readlink(next));
    } catch (err) {
      return { links, out: !isGone(err) };
    }
    links.push(relative(root, next).split(sep).join('/'));
    const inside = relative(pathKey(root), pathKey(target));
    if (links.length > MAX_LINKS || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return { links, out: true };
    todo = [...relative(root, target).split(sep).filter(Boolean), ...todo];
    at = root;
  }
  return { links, out: false };
}

/**
 * Finds every setup file in `root`: at its top, in its setup folders, and in
 * every folder below except `.git`, `node_modules`, `dist` and `target`. Of a
 * worktree in `.claude/worktrees` or `.codex/worktrees`, only the setup files
 * and folders at its own top. Links are never followed out of `root` (`checked`
 * then says `links`); one at a setup path that leads to somewhere inside it
 * brings that place in, and any other link on the way there. `root` must have
 * its links resolved. Throws when `root` itself can't be read.
 *
 * With `known`, the files as they were before: each is told the way it was
 * then, whether or not the walk would reach it, and a link that was changed
 * since isn't followed (what it now leads to was there all along).
 */
export async function scanSetup(root: string, known?: SetupFiles, limits: { entries?: number } = {}): Promise<SetupScan> {
  const max = limits.entries ?? MAX_ENTRIES;
  const files: SetupFiles = new Map();
  const own = new Set<string>();
  const visited = new Set<string>();
  let kept = 0;
  let read = 0;
  let entries = 0;
  let unread = false;
  let topDone = false;
  let outside = false;

  const look = async (rel: string): Promise<void> => {
    const key = pathKey(rel);
    if (files.has(key)) return;
    const before = known?.get(key)?.beforeHash;
    const seen = await fingerprint(root, rel, before ? before.startsWith('stat:') : read > MAX_READ_TOTAL);
    if (seen.hash === null || (seen.hash === 'folder' && !before)) return;
    if (seen.hash.startsWith('sha256:')) read += seen.size;
    const keep = seen.bytes !== null && kept + seen.bytes.length <= MAX_KEPT_BYTES;
    if (keep) kept += seen.bytes!.length;
    files.set(key, { path: rel, before: keep ? seen.bytes : null, beforeHash: seen.hash });
  };

  const changedSince = (rel: string): boolean => known !== undefined && known.get(pathKey(rel))?.beforeHash !== files.get(pathKey(rel))?.beforeHash;

  // The top and its setup folders first, then its worktrees, then the folders below, then what tools installed inside setup folders.
  const top: Place[] = [{ rel: '', linked: false }];
  const trees: Place[] = [];
  const below: Place[] = [];
  const last: Place[] = [];

  const followLink = async (rel: string, queue: Place[]): Promise<void> => {
    if (changedSince(rel)) return;
    const way = await linksOnWay(root, rel);
    for (const link of way.links) {
      if (isSecretAgentPath(join(root, link))) return;
      // A link further along that is pointed elsewhere changes the setup just as much as the first.
      await look(link);
      if (changedSince(link)) return;
    }
    let target: string;
    try {
      target = containPath(root, rel);
    } catch {
      outside ||= way.out;
      return;
    }
    const at = relative(root, target).split(sep).join('/');
    if (at === '' || isSecretAgentPath(target)) return;
    const stat = await lstat(target).catch(() => null);
    if (stat?.isDirectory()) queue.push({ rel: at, linked: true });
    else if (stat?.isFile()) await look(at);
  };

  const visit = async (place: Place, mine: Place[]): Promise<void> => {
    const key = pathKey(place.rel);
    if (visited.has(key) && !place.linked) return;
    if (visited.has(`linked:${key}`)) return;
    visited.add(place.linked ? `linked:${key}` : key);
    let listing: Dirent[];
    try {
      listing = await readdir(join(root, place.rel), { withFileTypes: true });
    } catch (err) {
      if (place.rel === '') throw err;
      if (!isGone(err)) unread = true;
      return;
    }
    listing.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of listing) {
      if (++entries > max) return;
      const rel = place.rel === '' ? entry.name : `${place.rel}/${entry.name}`;
      if (isSecretAgentPath(join(root, rel))) continue;
      if (place.only === 'trees') {
        if (entry.isDirectory()) mine.push({ rel, linked: false, only: 'tree' });
        continue;
      }
      const watched = place.linked || isWatchedPath(root, rel);
      if (!entry.isDirectory()) {
        if (!watched) continue;
        await look(rel);
        if (!place.linked) own.add(pathKey(rel));
        if (entry.isSymbolicLink()) await followLink(rel, mine);
        continue;
      }
      if (place.only === 'tree' && setupFolderTail(entry.name) === '') continue;
      const inSetup = place.linked || setupFolderTail(rel) !== '' || isWatchedPath(root, `${rel}/x`);
      if (!inSetup) {
        if (!SKIPPED.has(entry.name.toLowerCase())) below.push({ rel, linked: false });
        continue;
      }
      if (!place.linked && !isWatchedPath(root, `${rel}/x`)) {
        // Scratch and plans are left; worktrees are not.
        if (isWorktreesFolder(`${setupFolderTail(root)}/${rel}`)) (mine === top ? trees : mine).push({ rel, linked: false, only: 'trees' });
        continue;
      }
      (SKIPPED.has(entry.name.toLowerCase()) ? last : mine).push({ rel, linked: place.linked });
    }
  };

  if (known) for (const file of known.values()) await look(file.path);
  for (const queue of [top, trees, below, last]) {
    // Each grows while it is walked, and only adds to itself or a later one.
    for (const place of queue) {
      if (entries > max) break;
      await visit(place, queue);
    }
    if (queue === top) topDone = entries <= max && !unread;
  }
  const all = entries <= max && !unread;
  return { files, own, checked: all ? (outside ? 'links' : 'all') : topDone ? 'top' : 'part' };
}

/** A folder git worktrees for an AI's helpers are kept in: `.claude/worktrees` or `.codex/worktrees`. */
const isWorktreesFolder = (path: string): boolean => /(?:^|\/)\.(?:claude|codex)\/worktrees$/i.test(path);

/** Whether a scan that only did the top would still have seen this path. */
export function isTopPath(rel: string): boolean {
  const segments = rel.toLowerCase().split('/');
  return segments.length === 1 || (setupFolderTail(segments[0]!) !== '' && segments[1] !== 'worktrees' && !segments.some((s) => SKIPPED.has(s)));
}

/** The real place of a file to write or delete: its folder must lead to itself. */
export function placeOf(root: string, rel: string): string {
  const path = join(root, rel);
  requireHere(dirname(path), containPath(root, dirname(path)));
  requireHere(root, containPath(root, '.'));
  return path;
}
