import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { uptime } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

/**
 * One OtherBench server process per database, enforced.
 *
 * `openDatabase`'s WAL mode and busy timeout happily let a second process
 * open the same file, and `createContainer` reconciles every `streaming`
 * row as abandoned before it binds a port -- so a second launch (even one
 * about to fail with `EADDRINUSE`) used to flip a still-live first process's
 * stream to `error` underneath it (see container.ts). Since the desktop app
 * and `npm run serve` default to the same `~/.otherbench/otherbench.db`, that stopped
 * being a theoretical case. This lock is taken before anything touches the
 * store and held until `close()`.
 *
 * What counts is a lock the operating system holds for the process, on the
 * sibling file `<db>.running` (`takeOsLock`). It goes when the process does,
 * however that ends, so a crashed server never keeps the next one out. The
 * file itself is empty and stays.
 *
 * `<db>.lock`, created with `O_EXCL` and holding `{pid, startedAt, osLock}`,
 * says who has it. A process id alone can't be trusted for that: Windows
 * hands a dead server's id to another program, sometimes within the hour,
 * and one of another user's can't even be told from ours (EPERM). So the id
 * only decides for a lock without `osLock`: one an older OtherBench wrote,
 * or one from a folder where the operating system gives no lock. Those are
 * stale when the holder isn't running, when they were written before the
 * machine last booted, or when they can't be parsed (a crash between create
 * and write). Older versions go by the id too, so they still keep out of a
 * database this one has open.
 */

export class DatabaseLockedError extends Error {
  readonly lockPath: string;
  readonly holderPid: number;
  readonly holderStartedAt: number;

  /** `byIdOnly`: only the process id says it is running, so the lock may be left over and the message says what to do. */
  constructor(dbPath: string, holderPid: number, holderStartedAt: number, byIdOnly = true) {
    const lockPath = lockPathFor(dbPath);
    super(
      `Database "${dbPath}" is already in use by another OtherBench server${holderPid > 0 ? ` (pid ${holderPid})` : ''}. Stop that process first.` +
        (byIdOnly
          ? ' If no OtherBench server is running, the lock is left over from a crash ' +
            `whose process id has since been reused: delete "${lockPath}" and try again.`
          : '')
    );
    this.name = 'DatabaseLockedError';
    this.lockPath = lockPath;
    this.holderPid = holderPid;
    this.holderStartedAt = holderStartedAt;
  }
}

export interface DbLock {
  readonly path: string;
  /** Removes the lock file if it is still ours. Safe to call more than once. */
  release(): void;
}

export interface DbLockDeps {
  pid?: number;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  /** When the machine last booted, in epoch ms. */
  bootedAt?: () => number;
}

interface LockContents {
  pid: number;
  startedAt: number;
  /** The holder also has the operating system's lock, so that one says whether it is still running. */
  osLock?: boolean;
}

/** Locks this process holds. Kept here as an unreferenced one would be collected, and the lock lost with it. */
const holding = new Set<DatabaseSync>();
/** SQLite's code for "another connection has it"; an extended code carries it in its low byte. */
const SQLITE_BUSY = 5;
/** Long enough for another start that is only looking (`liveLockHolder`) to let go. */
const OS_LOCK_WAIT_MS = 250;

/**
 * The operating system's lock for `dbPath`, by way of an empty SQLite file held in an exclusive transaction: Node has
 * no file locks of its own. (On Linux and macOS such a lock also goes when its process opens and closes the file
 * by another way, so nothing else may touch it.) `busy` when another process has it, null where there is none to be had.
 */
function takeOsLock(dbPath: string): DatabaseSync | 'busy' | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(`${dbPath}.running`, { timeout: OS_LOCK_WAIT_MS });
    // The journal of the transaction in memory, so that no file of it is left behind.
    db.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;');
    // A file we may only read is opened read-only without a word, and there the line above locks nobody out. A write
    // fails then (never committed, so the file stays empty).
    db.exec('PRAGMA user_version = 1');
    holding.add(db);
    return db;
  } catch (err) {
    db?.close();
    return ((err as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY ? 'busy' : null;
  }
}

function releaseOsLock(db: DatabaseSync | null): void {
  if (db && holding.delete(db)) db.close();
}

function lockPathFor(dbPath: string): string {
  return `${dbPath}.lock`;
}

/** `kill(pid, 0)` sends nothing; it only reports whether the process exists. EPERM means it does, just not ours. */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Accurate to a second or so; the slack in {@link isHeld} covers that, and a
 * small clock correction between the lock being written and now.
 */
function machineBootedAt(): number {
  return Date.now() - uptime() * 1000;
}

const BOOT_SLACK_MS = 60_000;

function isHeld(holder: LockContents, isAlive: (pid: number) => boolean, bootedAt: () => number): boolean {
  return holder.startedAt >= bootedAt() - BOOT_SLACK_MS && isAlive(holder.pid);
}

function readLock(path: string): LockContents | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      Number.isInteger((parsed as LockContents).pid) &&
      typeof (parsed as LockContents).startedAt === 'number'
    ) {
      return parsed as LockContents;
    }
    return null;
  } catch {
    return null;
  }
}

function tryCreate(path: string, contents: LockContents): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeSync(fd, JSON.stringify(contents));
  } finally {
    closeSync(fd);
  }
  return true;
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** The pid of the live process holding `dbPath`'s lock, or null when none does. */
export function liveLockHolder(
  dbPath: string,
  isAlive: (pid: number) => boolean = processIsAlive,
  bootedAt: () => number = machineBootedAt
): number | null {
  const holder = readLock(lockPathFor(dbPath));
  if (!holder) return null;
  // Only for a lock that has one: asking makes the file, and this may be an older version's folder.
  if (holder.osLock) {
    const taken = takeOsLock(dbPath);
    if (taken === 'busy') return holder.pid;
    if (taken) {
      releaseOsLock(taken);
      return null;
    }
  }
  return isHeld(holder, isAlive, bootedAt) ? holder.pid : null;
}

/**
 * Takes the lock for `dbPath`, or throws {@link DatabaseLockedError} if a
 * live process holds it. Returns `null` for `:memory:`, which no other
 * process can open.
 */
export function acquireDbLock(dbPath: string, deps: DbLockDeps = {}): DbLock | null {
  if (dbPath === ':memory:') return null;

  const isAlive = deps.isAlive ?? processIsAlive;
  const bootedAt = deps.bootedAt ?? machineBootedAt;
  const path = lockPathFor(dbPath);

  const osLock = takeOsLock(dbPath);
  if (osLock === 'busy') {
    const holder = readLock(path);
    throw new DatabaseLockedError(dbPath, holder?.pid ?? -1, holder?.startedAt ?? 0, false);
  }
  const ours: LockContents = { pid: deps.pid ?? process.pid, startedAt: (deps.now ?? Date.now)(), ...(osLock ? { osLock: true } : {}) };

  try {
    if (!tryCreate(path, ours)) {
      const holder = readLock(path);
      // We have the operating system's lock, so a holder that had it is gone, whatever its id is now.
      const gone = osLock !== null && holder?.osLock === true;
      if (holder && !gone && isHeld(holder, isAlive, bootedAt)) {
        throw new DatabaseLockedError(dbPath, holder.pid, holder.startedAt);
      }
      // Stale: take it over. If another process took it over in between, the
      // second exclusive create fails and that process is now the live holder.
      unlinkIfPresent(path);
      if (!tryCreate(path, ours)) {
        const racer = readLock(path);
        throw new DatabaseLockedError(dbPath, racer?.pid ?? -1, racer?.startedAt ?? 0);
      }
    }
  } catch (err) {
    releaseOsLock(osLock);
    throw err;
  }

  let released = false;
  return {
    path,
    release() {
      if (released) return;
      released = true;
      try {
        const current = readLock(path);
        if (current && current.pid === ours.pid && current.startedAt === ours.startedAt) {
          unlinkIfPresent(path);
        }
      } finally {
        releaseOsLock(osLock);
      }
    },
  };
}
